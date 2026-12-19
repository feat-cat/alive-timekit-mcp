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
 * `dnd` (DND mask) helpers were removed in L-1 — the unified tool group is the
 * only writer/reader now. Any pre-deployment KV rows under the old prefixes
 * are not read by this service (see README "已知限制").
 *
 * KV is eventually-consistent and low-frequency here (writes happen only when
 * the AI sets/clears something; every due check is a read), so it is fine.
 * All values are JSON strings.
 */
import type { TimerEntry, HeartbeatConfig } from './types.ts'
import type { Env } from './env.ts'

const ENTRY_PREFIX = 'timers:'
const HEARTBEAT_KEY = 'heartbeat'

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