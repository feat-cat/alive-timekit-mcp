/**
 * Streamable HTTP MCP server — the surface alive's MCP client talks to.
 *
 * Wire protocol (matches alive's `_mcp.ts` client):
 *   POST <url>  Content-Type: application/json
 *   body = JSON-RPC 2.0 request { jsonrpc, id, method, params? }
 *
 *   initialize                -> { result: { protocolVersion, capabilities,
 *                                  serverInfo } }  (captures Mcp-Session-Id)
 *   notifications/initialized -> 204/empty (no id, fire-and-forget)
 *   tools/list                -> { result: { tools: [{ name, description,
 *                                  inputSchema }] } }
 *   tools/call                -> { result: { content: [{ type:'text', text }],
 *                                  isError? } }
 *
 * This is a STATELESS server: it accepts every session id and does not track
 * handshake state, because it runs on a serverless runtime where a separate
 * long-lived session per request is wasteful. alive re-initializes per request
 * (its client captures the session id) — we simply accept and respond.
 */
import { putEntry, getEntry, deleteEntry, listEntries, putHeartbeat } from './store.ts'
import type { TimerEntry, TimerType } from './types.ts'
import type { Env } from './env.ts'
import { nextFire, cronPeriodMs } from './cron.ts'
import { armHeartbeatOnce, clearDeliveryError } from './dispatch.ts'

export const PROTOCOL_VERSION = '2025-03-26'

/** Max scheduling look-ahead (bounds the KV table size). Countdown/schedule only. */
const MAX_DUE_FUTURE_MS = 30 * 24 * 60 * 60 * 1000
/** Minimum accepted heartbeat period (1 week) — prevents a chatter-spam heartbeat. */
const MIN_HEARTBEAT_MS = 7 * 24 * 60 * 60 * 1000

const TYPES: TimerType[] = ['countdown', 'schedule', 'stopwatch']

/**
 * Tell the Durable Object owning this entry to arm (setAlarm) its due-time
 * callback. KV is written first (it stays the source of truth); this call only
 * schedules the "wake me at dueAt" callback.
 */
async function doArm(env: Env, id: string, dueAt: number): Promise<boolean> {
  const stub = env.TIMER_DO.get(env.TIMER_DO.idFromName(id))
  const res = await stub.fetch('https://do/arm', {
    method: 'POST',
    body: JSON.stringify({ op: 'arm', id, dueAt }),
  })
  return res.ok
}

/** Tell the Durable Object owning this entry to drop its alarm (deleteAlarm). */
async function doCancel(env: Env, id: string): Promise<boolean> {
  const stub = env.TIMER_DO.get(env.TIMER_DO.idFromName(id))
  const res = await stub.fetch('https://do/cancel', {
    method: 'POST',
    body: JSON.stringify({ op: 'cancel', id }),
  })
  return res.ok
}

interface McpRequest {
  jsonrpc?: string
  id?: number | string
  method?: string
  params?: Record<string, unknown>
}

interface ToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  run: (env: Env, args: Record<string, unknown>) => Promise<{ content: string; isError?: boolean }>
}

function id(args: Record<string, unknown>): string | null {
  const v = args.id
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

function num(args: Record<string, unknown>, key: string): number | null {
  const v = args[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function str(args: Record<string, unknown>, key: string): string {
  const v = args[key]
  return typeof v === 'string' ? v.trim() : ''
}

function toText(result: unknown, isError = false): { content: string; isError: boolean } {
  return { content: typeof result === 'string' ? result : JSON.stringify(result), isError }
}

function makeId(): string {
  // L-3: crypto.randomUUID is collision-safe and supported on Workers; the
  // short prefix keeps ids readable/human-addressable (t_ for timer entries).
  const uuid = crypto.randomUUID().replace(/-/g, '')
  return `t_${uuid.slice(0, 16)}`
}

/** Elapsed stopwatch time in ms, including the currently-running segment. */
function elapsedMs(entry: TimerEntry, now: number): number {
  const acc = entry.accumulatedMs ?? 0
  if (entry.state === 'running') return acc + Math.max(0, now - (entry.startAt ?? now))
  return acc
}

/* ------------------------------------------------------------------ */
/* timer_create                                                       */
/* ------------------------------------------------------------------ */

const TIMER_CREATE: ToolDef = {
  name: 'timer_create',
  description:
    '创建一个定时条目（id 通用且唯一，一个 id 只能属于一种 type）。type 必填：countdown | schedule | stopwatch。' +
    'countdown：给 dueAt(epoch 毫秒) 或 delaySeconds(秒)，到点 POST /chat 提醒后删除；可选 note。' +
    'schedule：给 5 段 cron，到点 POST /chat 并按 cron 周期续期；可选 note。' +
    'stopwatch：不给 dueAt/delaySeconds/cron（传了直接报错），从 0 正着计秒表、纯 KV 存储、到点不 POST /chat；只接受可选 note。',
  inputSchema: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: ['countdown', 'schedule', 'stopwatch'], description: '必填。' },
      dueAt: { type: 'number', description: 'countdown 触发时刻(epoch 毫秒)。' },
      delaySeconds: { type: 'number', description: 'countdown 从现在起多少秒后触发。' },
      cron: { type: 'string', description: 'schedule 的 5 段 cron（分 时 日 月 周）。' },
      note: { type: 'string', description: '到时发给 alive 的描述(describe)。' },
      id: { type: 'string', description: '可选自定义 id；缺省自动生成。' },
    },
    required: ['type'],
  },
  run: async (env, args) => {
    const type = str(args, 'type') as TimerType
    if (!TYPES.includes(type)) return toText('type 必须是 countdown/schedule/stopwatch。', true)
    const now = Date.now()
    const tid = id(args) ?? makeId()

    if (type === 'countdown') {
      const dueAt = num(args, 'dueAt')
      const delay = num(args, 'delaySeconds')
      let target = dueAt
      if (target === null && delay !== null) target = now + delay * 1000
      if (target === null) return toText('countdown 需要 dueAt 或 delaySeconds。', true)
      if (target <= now) return toText('dueAt 必须在未来。', true)
      if (target - now > MAX_DUE_FUTURE_MS) return toText('countdown 最远支持 30 天。', true)
      const entry: TimerEntry = {
        id: tid,
        type: 'countdown',
        dueAt: target,
        delaySeconds: delay ?? undefined,
        note: str(args, 'note') || undefined,
        createdAt: now,
      }
      await putEntry(env, entry)
      const armed = await doArm(env, tid, target)
      if (!armed) {
        await deleteEntry(env, tid)
        return toText('已写入但 DO 调度失败，请重试。', true)
      }
      return toText(`countdown 已创建：${tid}，触发 ${new Date(target).toISOString()}。`)
    }

    if (type === 'schedule') {
      const cron = str(args, 'cron')
      if (!cron) return toText('schedule 需要 cron 表达式。', true)
      const next = nextFire(cron, now)
      if (next === null) return toText('cron 表达式无效或无法解析下次触发。', true)
      if (next - now > MAX_DUE_FUTURE_MS) return toText('schedule 下次触发超过 30 天，请检查 cron。', true)
      const entry: TimerEntry = {
        id: tid,
        type: 'schedule',
        cron,
        dueAt: next,
        note: str(args, 'note') || undefined,
        createdAt: now,
      }
      await putEntry(env, entry)
      const armed = await doArm(env, tid, next)
      if (!armed) {
        await deleteEntry(env, tid)
        return toText('已写入但 DO 调度失败，请重试。', true)
      }
      return toText(`schedule 已创建：${tid}，下次触发 ${new Date(next).toISOString()}。`)
    }

    // stopwatch
    if (num(args, 'dueAt') !== null || num(args, 'delaySeconds') !== null || str(args, 'cron')) {
      return toText('stopwatch 不接受时间参数（dueAt/delaySeconds/cron）。', true)
    }
    const entry: TimerEntry = {
      id: tid,
      type: 'stopwatch',
      state: 'stopped',
      accumulatedMs: 0,
      note: str(args, 'note') || undefined,
      createdAt: now,
    }
    await putEntry(env, entry)
    return toText(`stopwatch 已创建：${tid}。`)
  },
}

/* ------------------------------------------------------------------ */
/* timer_start / timer_pause / timer_reset                            */
/* ------------------------------------------------------------------ */

const TIMER_START: ToolDef = {
  name: 'timer_start',
  description: '对一个 id 操作。仅对 stopwatch 有效：从暂停/停止 → 运行。countdown/schedule 不支持（返回错误）。',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', description: 'stopwatch id' } },
    required: ['id'],
  },
  run: async (env, args) => {
    const tid = id(args)
    if (!tid) return toText('timer_start 需要 id。', true)
    const entry = await getEntry(env, tid)
    if (!entry) return toText(`未找到 id=${tid}。`, true)
    if (entry.type !== 'stopwatch') return toText('timer_start 仅支持 stopwatch（countdown/schedule 用 timer_create 重建或 timer_reset）。', true)
    if (entry.state === 'running') return toText(`stopwatch ${tid} 已在运行。`)
    await putEntry(env, { ...entry, state: 'running', startAt: Date.now() })
    return toText(`stopwatch ${tid} 已开始。`)
  },
}

const TIMER_PAUSE: ToolDef = {
  name: 'timer_pause',
  description: '对一个 id 操作。仅对 stopwatch 有效：运行 → 暂停（累计已走秒数）。countdown/schedule 返回不支持。',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', description: 'stopwatch id' } },
    required: ['id'],
  },
  run: async (env, args) => {
    const tid = id(args)
    if (!tid) return toText('timer_pause 需要 id。', true)
    const entry = await getEntry(env, tid)
    if (!entry) return toText(`未找到 id=${tid}。`, true)
    if (entry.type !== 'stopwatch') return toText('timer_pause 仅支持 stopwatch。', true)
    if (entry.state !== 'running') return toText('stopwatch 未在运行（timer_start 先开始）。')
    const now = Date.now()
    const acc = (entry.accumulatedMs ?? 0) + Math.max(0, now - (entry.startAt ?? now))
    await putEntry(env, { ...entry, state: 'paused', accumulatedMs: acc, startAt: undefined })
    return toText(`stopwatch ${tid} 已暂停，累计 ${Math.floor(acc / 1000)} 秒。`)
  },
}

const TIMER_RESET: ToolDef = {
  name: 'timer_reset',
  description:
    '对一个 id 操作。stopwatch：清零回 0 停止态。countdown：删除 DO alarm 并重置（保留条目，可重新 timer_start/重建）。' +
    'schedule（填了 cron）直接报错——周期任务请用 timer_cancel。',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', description: 'stopwatch 或 countdown id' } },
    required: ['id'],
  },
  run: async (env, args) => {
    const tid = id(args)
    if (!tid) return toText('timer_reset 需要 id。', true)
    const entry = await getEntry(env, tid)
    if (!entry) return toText(`未找到 id=${tid}。`, true)
    if (entry.type === 'schedule') return toText('timer_reset 不支持 schedule（周期任务），请用 timer_cancel。', true)

    if (entry.type === 'stopwatch') {
      await putEntry(env, { ...entry, state: 'stopped', accumulatedMs: 0, startAt: undefined })
      return toText(`stopwatch ${tid} 已清零（停止态）。`)
    }

    // countdown: drop the DO alarm first. If the DO reject/throw, the KV row is
    // left untouched (S-3: no permanent KV/DO fork — the alarm still owns it).
    const cancelled = await doCancel(env, tid)
    if (!cancelled) return toText('countdown 重置失败：DO 取消失败，KV 未改动，请重试。', true)
    // Reset the due time to the original delay from now (if a delay was given),
    // otherwise drop the alarm and stop scheduling.
    const delay = entry.delaySeconds
    if (typeof delay === 'number' && delay > 0) {
      const dueAt = Date.now() + delay * 1000
      await putEntry(env, { ...entry, dueAt })
      const armed = await doArm(env, tid, dueAt)
      if (!armed) return toText('countdown 已重置但 DO 重新武装失败，请重试。', true)
      clearDeliveryError(tid)
      return toText(`countdown ${tid} 已重置，重新触发 ${new Date(dueAt).toISOString()}。`)
    }
    await deleteEntry(env, tid)
    clearDeliveryError(tid)
    return toText(`countdown ${tid} 已重置并清除（无 delaySeconds，删除条目）。`)
  },
}

/* ------------------------------------------------------------------ */
/* timer_status                                                       */
/* ------------------------------------------------------------------ */

const TIMER_STATUS: ToolDef = {
  name: 'timer_status',
  description: '查询定时条目。可按 type 筛选（countdown/schedule/stopwatch），不传=全部。返回每条 id、type、状态。',
  inputSchema: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: ['countdown', 'schedule', 'stopwatch'], description: '可选，只列该类型。' },
    },
  },
  run: async (env, args) => {
    const typeFilter = str(args, 'type') as TimerType | ''
    if (typeFilter && !TYPES.includes(typeFilter)) return toText('type 筛选只能是 countdown/schedule/stopwatch。', true)
    const entries = await listEntries(env)
    const now = Date.now()
    const filtered = typeFilter ? entries.filter((e) => e.type === typeFilter) : entries
    if (filtered.length === 0) return toText('(空)')
    const lines = filtered.map((e) => {
      const base = `- ${e.type}:${e.id}`
      if (e.type === 'stopwatch') {
        const secs = Math.floor(elapsedMs(e, now) / 1000)
        return `${base} state=${e.state ?? 'stopped'} 累计=${secs}s${e.note ? ` note=${e.note}` : ''}`
      }
      if (e.type === 'countdown') {
        // countdown has no cron — its due time is `dueAt` (P3-2: no dangling `cron=`).
        const when = typeof e.dueAt === 'number' ? new Date(e.dueAt).toISOString() : ''
        return `${base} dueAt=${when}${e.note ? ` note=${e.note}` : ''}`
      }
      const timePart = typeof e.dueAt === 'number' ? ` next=${new Date(e.dueAt).toISOString()}` : ''
      return `${base} cron=${e.cron ?? ''}${timePart}${e.note ? ` note=${e.note}` : ''}`
    })
    return toText(lines.join('\n'))
  },
}

/* ------------------------------------------------------------------ */
/* timer_cancel                                                       */
/* ------------------------------------------------------------------ */

const TIMER_CANCEL: ToolDef = {
  name: 'timer_cancel',
  description: '删除任意 id 的定时条目（countdown/schedule/stopwatch 通用）。countdown/schedule 删 KV + DO deleteAlarm；stopwatch 删 KV。',
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', description: '要取消的 countdown/schedule/stopwatch id' } },
    required: ['id'],
  },
  run: async (env, args) => {
    const tid = id(args)
    if (!tid) return toText('timer_cancel 需要 id。', true)
    const entry = await getEntry(env, tid)
    if (!entry) return toText(`未找到 id=${tid}。`, true)
    if (entry.type !== 'stopwatch') {
      // S-3: only delete KV after the DO alarm is actually dropped, so a failed
      // cancel cannot leave a zombie alarm firing against a deleted row.
      const cancelled = await doCancel(env, tid)
      if (!cancelled) return toText(`取消 ${entry.type} ${tid} 失败：DO 取消失败，KV 未改动，请重试。`, true)
      clearDeliveryError(tid)
    }
    await deleteEntry(env, tid)
    return toText(`已取消 ${entry.type} ${tid}。`)
  },
}

/* ------------------------------------------------------------------ */
/* heartbeat_set                                                      */
/* ------------------------------------------------------------------ */

const HEARTBEAT_SET: ToolDef = {
  name: 'heartbeat_set',
  description:
    '设置周期性 heartbeat：给 5 段 cron（如每 1 小时：0 * * * *）。到点 POST /chat 固定 heartbeat 消息并周期续期。' +
    'cron 换算成周期必须 >= 1 周（7 天），否则拒绝。无 id。',
  inputSchema: {
    type: 'object',
    properties: {
      cron: { type: 'string', description: '5 段 cron，周期须 >= 1 周。' },
    },
    required: ['cron'],
  },
  run: async (env, args) => {
    const cron = str(args, 'cron')
    if (!cron) return toText('heartbeat_set 需要 cron。', true)
    const period = cronPeriodMs(cron, Date.now())
    if (period === null) return toText('cron 表达式无效或无法解析。', true)
    if (period < MIN_HEARTBEAT_MS) return toText(`heartbeat 周期必须 >= 1 周（当前 ${Math.floor(period / 86_400_000)} 天）。`, true)

    await putHeartbeat(env, { cron, nextAt: nextFire(cron, Date.now()) ?? undefined, createdAt: Date.now() })
    const ok = await armHeartbeatOnce(env)
    if (!ok) return toText('heartbeat 已配置但 DO 武装失败，请重试。', true)
    return toText(`heartbeat 已设置：${cron}，周期约 ${Math.floor(period / 86_400_000)} 天。`)
  },
}

/* ------------------------------------------------------------------ */
/* status_list (kept, updated)                                        */
/* ------------------------------------------------------------------ */

const STATUS_LIST: ToolDef = {
  name: 'status_list',
  description: '列出当前所有定时条目（countdown/schedule/stopwatch），不含免打扰（dnd 已移到 alive 侧）。',
  inputSchema: { type: 'object', properties: {} },
  run: async (env) => {
    const entries = await listEntries(env)
    return toText(`定时条目：\n${entries.length === 0 ? '(空)' : entries.map((e) => `- ${e.type}:${e.id}`).join('\n')}`)
  },
}

/* ------------------------------------------------------------------ */
/* Tool registry (heartbeat hidden when disabled)                     */
/* ------------------------------------------------------------------ */

function heartbeatEnabled(env: Env): boolean {
  if (env.HEARTBEAT_ENABLED === 'false' || env.HEARTBEAT_ENABLED === '0') return false
  return true
}

const CORE_TOOLS: ToolDef[] = [
  TIMER_CREATE, TIMER_START, TIMER_PAUSE, TIMER_RESET, TIMER_STATUS, TIMER_CANCEL,
  STATUS_LIST,
]

function allTools(env: Env): ToolDef[] {
  return heartbeatEnabled(env) ? [...CORE_TOOLS, HEARTBEAT_SET] : CORE_TOOLS
}

function toolsListResult(env: Env): { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> } {
  return {
    tools: allTools(env).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
  }
}

/* ------------------------------------------------------------------ */
/* Request dispatch                                                   */
/* ------------------------------------------------------------------ */

export function handleMcpRequest(env: Env, bodyText: string): Response | Promise<Response> {
  let req: McpRequest
  try {
    req = JSON.parse(bodyText) as McpRequest
  } catch {
    return jsonRpcError(null, -32700, 'Parse error')
  }
  const method = req.method
  const id = req.id ?? null
  if (method === 'initialize') {
    return jsonRpcResult(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: 'alive-timekit-mcp', version: '0.1.0' },
    })
  }
  if (method === 'notifications/initialized') {
    // Notification: no id, no result body. Fire-and-forget.
    return new Response(null, { status: 204 })
  }
  if (method === 'tools/list') {
    return jsonRpcResult(id, toolsListResult(env))
  }
  if (method === 'tools/call') {
    const params = req.params ?? {}
    const name = typeof params.name === 'string' ? params.name : ''
    const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>
    const tool = allTools(env).find((t) => t.name === name)
    if (!tool) return jsonRpcResult(id, { content: [`Unknown tool: ${name}`], isError: true })
    return tool
      .run(env, args)
      .then((r) => jsonRpcResult(id, { content: [{ type: 'text', text: r.content }], isError: r.isError === true }))
      .catch((err) =>
        jsonRpcResult(id, {
          content: [{ type: 'text', text: `Tool ${name} error: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }),
      )
  }
  if (method === 'ping') {
    return jsonRpcResult(id, {})
  }
  return jsonRpcError(id, -32601, `Method not found: ${method}`)
}

function jsonRpcResult(id: number | string | null, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function jsonRpcError(id: number | string | null, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}
