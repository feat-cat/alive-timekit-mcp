/**
 * cf-mcp worker entry.
 *
 *   fetch()         MCP endpoint (Streamable HTTP, JSON-RPC 2.0) — the URL
 *                   alive's ALIVE_MCP_SERVERS points at.
 *   GET /__heartbeat boots the fixed "heartbeat" Durable Object once; the DO
 *                   re-arms itself every heartbeat interval (see heartbeat_set).
 *
 * There is NO scheduled() handler and NO cron trigger anymore. Timing is
 * event-driven via Durable Object alarms (see timer-do.ts): each scheduled
 * entry owns a DO instance armed with setAlarm(dueAt), and the DO's alarm()
 * handler delivers to EdgeOne when due. Zero idle cost.
 */
import type { Env } from './env'
import { TimerDurableObject } from './timer-do'

// Wrangler requires Durable Object classes to be exported from the entrypoint.
export { TimerDurableObject }

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    // One-time kick of the periodic heartbeat DO (after deploy). It arms from
    // the stored heartbeat config (see heartbeat_set). If none is configured it
    // reports `ok:false` — configure one via the heartbeat_set tool.
    if (url.pathname === '/__heartbeat') {
      const { armHeartbeatOnce } = await import('./dispatch')
      const ok = await armHeartbeatOnce(env)
      return new Response(JSON.stringify({ ok }), {
        status: ok ? 200 : 500,
        headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
      })
    }

    // A lightweight GET health/status probe (also lets you browse the tables).
    if (request.method === 'GET') {
      const { listAll } = await import('./dispatch')
      const entries = await listAll(env)
      return new Response(
        JSON.stringify({ ok: true, timers: entries }, null, 2),
        { status: 200, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } },
      )
    }

    // POST = MCP JSON-RPC.
    if (request.method === 'POST') {
      const { handleMcpRequest } = await import('./mcp')
      const body = await request.text()
      return handleMcpRequest(env, body)
    }

    return new Response('method not allowed', { status: 405 })
  },
}
