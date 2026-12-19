/**
 * alive-timekit-mcp worker entry.
 *
 *   fetch()         MCP endpoint (Streamable HTTP, JSON-RPC 2.0) — the URL
 *                   alive's ALIVE_MCP_SERVERS points at.
 *   GET /__heartbeat boots the fixed "heartbeat" Durable Object once; the DO
 *                   re-arms itself every heartbeat interval (see heartbeat_set).
 *
 * Auth (S-2): every non-OPTIONS request is gated by `MCP_AUTH_TOKEN`. When the
 * secret is set, the request must carry `Authorization: Bearer <token>` (exact,
 * case-sensitive). Unset/empty = open (local dev), matching alive's
 * `ALIVE_AUTH_TOKEN` convention. alive's MCP client sends the token via the
 * `url#token` segment of `ALIVE_MCP_SERVERS` (see eo-agent agents/_mcp.ts).
 *
 * There is NO scheduled() handler and NO cron trigger anymore. Timing is
 * event-driven via Durable Object alarms (see timer-do.ts): each scheduled
 * entry owns a DO instance armed with setAlarm(dueAt), and the DO's alarm()
 * handler delivers to EdgeOne when due. Zero idle cost.
 */
import type { Env } from './env.ts'
import { TimerDurableObject } from './timer-do.ts'

// Wrangler requires Durable Object classes to be exported from the entrypoint.
export { TimerDurableObject }

/** Bearer-token auth guard. Returns a 401 JSON response or null (authorized). */
function requireBearerAuth(request: Request, env: Env): Response | null {
  const token = env.MCP_AUTH_TOKEN?.trim()
  if (!token) return null // unset = open (local dev)
  // Headers may arrive in either casing; read both. Exact, case-sensitive match.
  const header = request.headers.get('authorization') ?? request.headers.get('Authorization') ?? ''
  if (header === `Bearer ${token}`) return null
  return new Response(JSON.stringify({ error: 'unauthorized' }), {
    status: 401,
    headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
  })
}

const JSON_HEADERS = { 'content-type': 'application/json', 'access-control-allow-origin': '*' }

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    // CORS preflight: no auth (a browser client cannot attach the header).
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type,mcp-session-id', 'access-control-allow-methods': 'GET,POST,OPTIONS' },
      })
    }

    // S-2: gate every real request behind the MCP token.
    const denied = requireBearerAuth(request, env)
    if (denied) return denied

    // One-time kick of the periodic heartbeat DO (after deploy). It arms from
    // the stored heartbeat config (see heartbeat_set). If none is configured it
    // reports `ok:false` — configure one via the heartbeat_set tool.
    if (url.pathname === '/__heartbeat') {
      const { armHeartbeatOnce } = await import('./dispatch.ts')
      const ok = await armHeartbeatOnce(env)
      return new Response(JSON.stringify({ ok }), {
        status: ok ? 200 : 500,
        headers: JSON_HEADERS,
      })
    }

    // A lightweight GET health/status probe (also lets you browse the tables).
    if (request.method === 'GET') {
      const { listAll, deliveryErrorCount } = await import('./dispatch.ts')
      const entries = await listAll(env)
      const deliveryErrors: Record<string, number> = {}
      for (const entry of entries) {
        const count = deliveryErrorCount(entry.id)
        if (count > 0) deliveryErrors[entry.id] = count
      }
      const hbErrors = deliveryErrorCount('heartbeat')
      return new Response(
        JSON.stringify({ ok: true, timers: entries, deliveryErrors, ...(hbErrors > 0 ? { heartbeatDeliveryErrors: hbErrors } : {}) }, null, 2),
        { status: 200, headers: JSON_HEADERS },
      )
    }

    // POST = MCP JSON-RPC.
    if (request.method === 'POST') {
      const { handleMcpRequest } = await import('./mcp.ts')
      const body = await request.text()
      return handleMcpRequest(env, body)
    }

    return new Response('method not allowed', { status: 405 })
  },
}
