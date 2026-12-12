/**
 * KV-backed storage for the scheduler center.
 *
 * Records live in the SCHEDULE_KV namespace:
 *
 *   timers/<id>    a unified timer entry (`TimerEntry`): countdown / schedule /
 *                  stopwatch. One id, one type. This is what the new timer tool
 *                  group reads and writes.
 *   heartbeat      a single heartbeat schedule config (`HeartbeatConfig`).
 *
 * The legacy `timers:`/`alarms:`/`schedules:` (one-shot `ScheduledEntry`) and
 * `dnd` (DND mask) helpers are retained below for alive-side reference — the
 * new MCP tools do not call them.
 *
 * KV is eventually-consistent and low-frequency here (writes happen only when
 * the AI sets/clears something; every due check is a read), so it is fine.
 * All values are JSON strings.
 */
import type { TimerEntry, HeartbeatConfig, ScheduledEntry, DndMask, FireKind } from './types'
import type { Env } from './env'

const ENTRY_PREFIX = 'timers:'
const HEARTBEAT_KEY = 'heartbeat'
const TIMER_PREFIX = 'timers:'
const ALARM_PREFIX = 'alarms:'
const SCHEDULE_PREFIX = 'schedules:'
const DND_KEY = 'dnd'

export function kv(env: Env): KVNamespace {
  return env.SCHEDULE_KV
}

function toJson<T>(value: unknown): string | null {
  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

function fromJson<T>(raw: string | null): T | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

/** List every key under a prefix (bounded to a sane limit). */
async function listKeys(env: Env, prefix: string, limit = 500): Promise<string[]> {
  const out: string[] = []
  let cursor: string | undefined
  for (;;) {
    const page = await kv(env).list({ prefix, cursor, limit: Math.min(limit, 1000) })
    out.push(...page.keys.map((k) => k.name))
    if (!page.list_complete) cursor = page.cursor
    else break
    if (out.length >= limit) break
  }
  return out
}

/* ------------------------------------------------------------------ */
/* Unified timer entries (countdown / schedule / stopwatch)            */
/* ------------------------------------------------------------------ */

export async function putEntry(env: Env, entry: TimerEntry): Promise<void> {
  await kv(env).put(`${ENTRY_PREFIX}${entry.id}`, toJson(entry) ?? '{}')
}

export async function getEntry(env: Env, id: string): Promise<TimerEntry | null> {
  return fromJson<TimerEntry>(await kv(env).get(`${ENTRY_PREFIX}${id}`))
}

export async function deleteEntry(env: Env, id: string): Promise<void> {
  await kv(env).delete(`${ENTRY_PREFIX}${id}`)
}

/** Every unified timer entry (bounded). */
export async function listEntries(env: Env): Promise<TimerEntry[]> {
  const out: TimerEntry[] = []
  for (const key of await listKeys(env, ENTRY_PREFIX)) {
    const entry = fromJson<TimerEntry>(await kv(env).get(key))
    if (entry) out.push(entry)
  }
  return out
}

/* ------------------------------------------------------------------ */
/* Heartbeat schedule config (single record)                           */
/* ------------------------------------------------------------------ */

export async function putHeartbeat(env: Env, cfg: HeartbeatConfig): Promise<void> {
  await kv(env).put(HEARTBEAT_KEY, toJson(cfg) ?? '{}')
}

export async function getHeartbeat(env: Env): Promise<HeartbeatConfig | null> {
  return fromJson<HeartbeatConfig>(await kv(env).get(HEARTBEAT_KEY))
}

export async function clearHeartbeat(env: Env): Promise<void> {
  await kv(env).delete(HEARTBEAT_KEY)
}

/* ------------------------------------------------------------------ */
/* Legacy one-shot timers (alive-side reference only)                  */
/* ------------------------------------------------------------------ */

export async function putTimer(env: Env, entry: ScheduledEntry): Promise<void> {
  await kv(env).put(`${TIMER_PREFIX}${entry.id}`, toJson(entry) ?? '{}')
}

export async function getTimer(env: Env, id: string): Promise<ScheduledEntry | null> {
  return fromJson<ScheduledEntry>(await kv(env).get(`${TIMER_PREFIX}${id}`))
}

export async function deleteTimer(env: Env, id: string): Promise<void> {
  await kv(env).delete(`${TIMER_PREFIX}${id}`)
}

/** Every non-triggered, non-expired timer. */
export async function listTimers(env: Env): Promise<ScheduledEntry[]> {
  const out: ScheduledEntry[] = []
  for (const key of await listKeys(env, TIMER_PREFIX)) {
    const entry = fromJson<ScheduledEntry>(await kv(env).get(key))
    if (entry) out.push(entry)
  }
  return out
}

/* ------------------------------------------------------------------ */
/* Alarms (one-shot)                                                  */
/* ------------------------------------------------------------------ */

export async function putAlarm(env: Env, entry: ScheduledEntry): Promise<void> {
  await kv(env).put(`${ALARM_PREFIX}${entry.id}`, toJson(entry) ?? '{}')
}

export async function getAlarm(env: Env, id: string): Promise<ScheduledEntry | null> {
  return fromJson<ScheduledEntry>(await kv(env).get(`${ALARM_PREFIX}${id}`))
}

export async function deleteAlarm(env: Env, id: string): Promise<void> {
  await kv(env).delete(`${ALARM_PREFIX}${id}`)
}

export async function listAlarms(env: Env): Promise<ScheduledEntry[]> {
  const out: ScheduledEntry[] = []
  for (const key of await listKeys(env, ALARM_PREFIX)) {
    const entry = fromJson<ScheduledEntry>(await kv(env).get(key))
    if (entry) out.push(entry)
  }
  return out
}

/* ------------------------------------------------------------------ */
/* Schedules (cron-expression based)                                  */
/* ------------------------------------------------------------------ */

export async function putSchedule(env: Env, entry: ScheduledEntry): Promise<void> {
  await kv(env).put(`${SCHEDULE_PREFIX}${entry.id}`, toJson(entry) ?? '{}')
}

export async function getSchedule(env: Env, id: string): Promise<ScheduledEntry | null> {
  return fromJson<ScheduledEntry>(await kv(env).get(`${SCHEDULE_PREFIX}${id}`))
}

export async function deleteSchedule(env: Env, id: string): Promise<void> {
  await kv(env).delete(`${SCHEDULE_PREFIX}${id}`)
}

export async function listSchedules(env: Env): Promise<ScheduledEntry[]> {
  const out: ScheduledEntry[] = []
  for (const key of await listKeys(env, SCHEDULE_PREFIX)) {
    const entry = fromJson<ScheduledEntry>(await kv(env).get(key))
    if (entry) out.push(entry)
  }
  return out
}

/* ------------------------------------------------------------------ */
/* DND mask (single record)                                           */
/* ------------------------------------------------------------------ */

export async function putDnd(env: Env, mask: DndMask): Promise<void> {
  await kv(env).put(DND_KEY, toJson(mask) ?? '{}')
}

export async function getDnd(env: Env): Promise<DndMask | null> {
  return fromJson<DndMask>(await kv(env).get(DND_KEY))
}

export async function clearDnd(env: Env): Promise<void> {
  await kv(env).delete(DND_KEY)
}

/** Is a given fire source currently blocked by DND? (expired masks are no-ops.) */
export async function isBlocked(env: Env, source: FireKind): Promise<boolean> {
  const mask = await getDnd(env)
  if (!mask) return false
  if (Date.now() >= mask.expiresAt) return false
  return mask.blocked.includes(source)
}