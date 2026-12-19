/**
 * EdgeOne delivery + alarm-driven dispatch for the Durable Object scheduler.
 *
 * This module owns the "when an entry is due, do something" logic. It is
 * called from the Durable Object's alarm() handler (see timer-do.ts), NOT from
 * a per-minute cron — there is no cron trigger anymore.
 *
 * Behavior:
 *   - countdown due  -> POST /chat with the unified `[system: timer]` message
 *                       and `source: 'timer'`, then delete the entry (one-shot,
 *                       never re-armed).
 *   - schedule due   -> POST /chat with the same `[system: timer]` message and
 *                       `source: 'timer'`, then advance `dueAt` from its cron
 *                       and re-arm. A schedule with an invalid/unresolvable cron
 *                       is deleted.
 *   - heartbeat tick -> POST /chat with the `[system: heartbeat]` message and
 *                       `source: 'heartbeat'`, then advance from its cron and
 *                       re-arm on the fixed heartbeat DO instance.
 *   - stopwatch      -> never reaches the DO (pure KV), so no fire handler.
 *
 * DND checks are gone: countdown/schedule/heartbeat always POST /chat. DND
 * judgment moved to the alive side, which keys on the body `source` field
 * (`'timer'` | `'heartbeat'` | `'user'`) to decide what to block/answer.
 *
 * EdgeOne URL / auth come from env vars (EDGEONE_BASE_URL, EDGEONE_AUTH_TOKEN).
 */
import { getEntry, deleteEntry, putEntry, getHeartbeat, putHeartbeat } from './store.ts'
import type { TimerEntry } from './types.ts'
import type { Env } from './env.ts'
import { nextFire } from './cron.ts'

/** Result of one alarm() fire (used by the DO for logging/tests). */
export interface FireResult {
  delivered: number
  blocked: number
  errors: number
  /** Number of delivery failures in a row for one entry (retry backoff). */
  consecutiveErrors?: number
}

/**
 * Retry constants (S-3 / M-6): a failed POST is retried by re-arming the DO a
 * short time later instead of dropping the reminder (countdown) or silently
 * advancing a schedule past an undelivered fire. DO alarms are at-most-once, so
 * the retry window exists only to keep the KV/DO state from permanently
 * diverging; if the destination is down longer than the budget the entry is
 * finally deleted (countdown) or stops re-arming (schedule/heartbeat) and the
 * error is surfaced via the GET status endpoint.
 */
const DELIVERY_RETRY_MS = 60_000
const DELIVERY_RETRY_MAX = 3

/** Error counters exposed by the GET status endpoint (in-memory, per-worker). */
export interface DeliveryErrorCounter {
  [entryId: string]: number
}

/** Per-entry consecutive delivery failures, reset on success. */
const deliveryErrors: DeliveryErrorCounter = {}

export function deliveryErrorCount(id: string): number {
  return deliveryErrors[id] ?? 0
}

function recordDeliveryError(id: string): number {
  const next = (deliveryErrors[id] ?? 0) + 1
  deliveryErrors[id] = next
  return next
}

function recordDeliverySuccess(id: string): void {
  delete deliveryErrors[id]
}

/** Clear the counter when an entry is deleted (keeps the in-memory map small). */
export function clearDeliveryError(id: string): void {
  delete deliveryErrors[id]
}

/** A countdown/schedule entry re-armed for a retry window (kept in KV). */
function toRetryEntry(entry: TimerEntry): TimerEntry {
  return { ...entry, dueAt: Date.now() + DELIVERY_RETRY_MS }
}

function edgeBase(env: Env): string {
  return env.EDGEONE_BASE_URL?.trim() ?? ''
}

/**
 * Conversation id sent on every /chat POST as `makers-conversation-id`.
 * alive's own fixed conversation is SELF_ID = 'eo-self'; EdgeOne's platform
 * layer validates the header (6-36 chars, 400 when missing), so this must
 * ALWAYS be present. Override via EDGEONE_CONVERSATION_ID when alive is
 * reached through a different routing scope.
 */
const DEFAULT_CONVERSATION_ID = 'eo-self'

function edgeHeaders(env: Env): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    // EdgeOne platform layer: REQUIRED on every /chat request. Missing it is a
    // 400 "Invalid makers-conversation-id: header is missing" — which made every
    // countdown/schedule/heartbeat POST fail silently (postChat -> false ->
    // retry x3 -> delete, no reminder ever reached the user).
    'makers-conversation-id': env.EDGEONE_CONVERSATION_ID?.trim() || DEFAULT_CONVERSATION_ID,
  }
  const token = env.EDGEONE_AUTH_TOKEN?.trim()
  if (token) headers.authorization = `Bearer ${token}`
  return headers
}

/** Message source alive's DND logic keys on (see alive agents/_dnd.ts). */
export type ChatSource = 'user' | 'heartbeat' | 'timer'

/**
 * POST to alive's /chat. The body carries the message AND its `source` so
 * alive's DND gate can classify it (`'timer'` for countdown/schedule fires,
 * `'heartbeat'` for the periodic heartbeat tick). Returns true when the
 * EdgeOne side accepted it.
 */
export async function postChat(env: Env, message: string, source: ChatSource): Promise<boolean> {
  const base = edgeBase(env)
  if (!base) return false
  try {
    const res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: edgeHeaders(env),
      body: JSON.stringify({ message, source }),
    })
    return res.ok || res.status === 204
  } catch {
    return false
  }
}

/**
 * Build the `message` body for a fired countdown/schedule. Structure:
 *
 *   [system: timer]
 *   id: <id>
 *   type: <countdown|schedule>
 *   time: <trigger ISO>
 *   describe: <note>     (omitted when no note)
 *
 * `id`/`type`/`time` are the keys alive's DND logic keys on — keep them.
 */
export function formatSystemMessage(entry: TimerEntry, timeIso: string): string {
  const lines = ['[system: timer]', `id: ${entry.id}`, `type: ${entry.type}`, `time: ${timeIso}`]
  if (entry.note) lines.push(`describe: ${entry.note}`)
  return lines.join('\n')
}

/** Build the `message` body for a heartbeat tick. */
export function formatHeartbeatMessage(timeIso: string): string {
  return `[system: heartbeat]\ntime: ${timeIso}`
}

/**
 * Fire a countdown entry by id. The DO that owns it called us from its alarm().
 * On a successful delivery the entry is deleted (one-shot, never re-armed). On
 * a delivery failure the entry is NOT deleted (S-3): it is re-armed at
 * `now + DELIVERY_RETRY_MS` so the reminder survives a transient outage, and it
 * stays visible in status_list. After `DELIVERY_RETRY_MAX` consecutive failures
 * the entry is finally deleted and the error is surfaced via
 * `deliveryErrorCount` (GET status endpoint).
 *
 * @param rearm callback the DO provides to setAlarm for the retry window.
 */
export async function fireCountdown(
  env: Env,
  id: string,
  rearm: (dueAt: number) => Promise<void>,
): Promise<FireResult> {
  const result: FireResult = { delivered: 0, blocked: 0, errors: 0 }
  const entry = await getEntry(env, id)
  if (!entry || entry.type !== 'countdown') return result
  // Stale alarm (record exists but not yet due) must not fire early.
  if (typeof entry.dueAt !== 'number' || entry.dueAt > Date.now()) return result

  const ok = await postChat(env, formatSystemMessage(entry, new Date().toISOString()), 'timer')
  if (ok) {
    recordDeliverySuccess(id)
    result.delivered += 1
    await deleteEntry(env, id)
    return result
  }

  // Delivery failed — retry later instead of dropping the reminder.
  result.errors += 1
  const failures = recordDeliveryError(id)
  if (failures >= DELIVERY_RETRY_MAX) {
    // Give up: delete the entry so it stops re-arming (no permanent KV/DO fork).
    await deleteEntry(env, id)
    clearDeliveryError(id)
    return result
  }
  const retryDue = Date.now() + DELIVERY_RETRY_MS
  await putEntry(env, { ...entry, dueAt: retryDue })
  try {
    await rearm(retryDue)
  } catch {
    // No alarm armed for the retry — delete to avoid a permanently stuck entry.
    await deleteEntry(env, id)
    clearDeliveryError(id)
  }
  return result
}

/**
 * Fire a schedule entry by id. Deliver, then advance `dueAt` from its cron and
 * re-arm the owning DO for the next fire. A schedule whose cron no longer
 * resolves is deleted after delivering.
 *
 * Ordering (S-3): the DO is re-armed BEFORE the KV dueAt advances, so a failed
 * rearm never leaves KV ahead of the alarm (which would silently stop the
 * schedule forever). On rearm failure the entry is NOT abandoned: KV is moved
 * to a short retry window (`now + DELIVERY_RETRY_MS`, keeping the OLD dueAt
 * behind it) and the DO is re-armed again, matching the delivery-failure path
 * below. If even that retry rearm fails the entry is deleted and the error is
 * counted, so a schedule can never be left with a consumed alarm and no next
 * wake-up.
 *
 * On a delivery failure the cron is NOT advanced: the schedule is re-armed at
 * `now + DELIVERY_RETRY_MS` so the fire is retried instead of skipped. After
 * `DELIVERY_RETRY_MAX` consecutive failures the entry is deleted and the error
 * is surfaced via `deliveryErrorCount`.
 *
 * @param rearm callback the DO provides to setAlarm for the next cycle.
 */
export async function fireSchedule(
  env: Env,
  id: string,
  rearm: (nextDueAt: number) => Promise<void>,
): Promise<FireResult> {
  const result: FireResult = { delivered: 0, blocked: 0, errors: 0 }
  const entry = await getEntry(env, id)
  if (!entry || entry.type !== 'schedule') return result
  if (typeof entry.dueAt !== 'number' || entry.dueAt > Date.now()) return result

  const ok = await postChat(env, formatSystemMessage(entry, new Date().toISOString()), 'timer')
  if (ok) {
    recordDeliverySuccess(id)
    result.delivered += 1
  } else {
    result.errors += 1
    const failures = recordDeliveryError(id)
    if (failures >= DELIVERY_RETRY_MAX) {
      await deleteEntry(env, id)
      clearDeliveryError(id)
      return result
    }
    const retryDue = Date.now() + DELIVERY_RETRY_MS
    await putEntry(env, { ...entry, dueAt: retryDue })
    try {
      await rearm(retryDue)
    } catch {
      await deleteEntry(env, id)
      clearDeliveryError(id)
    }
    return result
  }

  const next = entry.cron ? nextFire(entry.cron, entry.dueAt) : null
  if (next === null) {
    await deleteEntry(env, id)
    clearDeliveryError(id)
    return result
  }
  // Rearm FIRST; only advance KV after the DO accepted the next alarm.
  try {
    await rearm(next)
  } catch {
    // The DO rejected/missed the rearm — the alarm was consumed, so this is
    // NOT a "KV keeps OLD dueAt and waits" state (that would silently stop the
    // schedule forever). Recover like the delivery-failure path: park KV at a
    // short retry window and re-arm once; if the retry rearm also fails, delete
    // the entry so it stops consuming alarms without ever waking up, and record
    // the delivery error (visible via GET status / deliveryErrorCount).
    result.errors += 1
    const retryDue = Date.now() + DELIVERY_RETRY_MS
    await putEntry(env, { ...entry, dueAt: retryDue })
    try {
      await rearm(retryDue)
      recordDeliveryError(id)
      return result
    } catch {
      await deleteEntry(env, id)
      recordDeliveryError(id)
      return result
    }
  }
  await putEntry(env, { ...entry, dueAt: next })
  return result
}

/**
 * Fire the periodic heartbeat: POST /chat with the fixed heartbeat message,
 * then advance the schedule's cron and return the next fire time so the fixed
 * heartbeat DO re-arms. Returns null when there is no schedule, its cron no
 * longer resolves, or delivery has failed `DELIVERY_RETRY_MAX` times in a row
 * (the caller then stops re-arming, halting the heartbeat until it is
 * re-configured — the error count stays visible via the GET status endpoint).
 */
export async function advanceHeartbeat(env: Env): Promise<number | null> {
  const ok = await postChat(env, formatHeartbeatMessage(new Date().toISOString()), 'heartbeat')
  const cfg = await getHeartbeat(env)
  if (!cfg?.cron) return null
  if (!ok) {
    const failures = recordDeliveryError('heartbeat')
    if (failures >= DELIVERY_RETRY_MAX) return null // counter stays visible via GET status
    const retryDue = Date.now() + DELIVERY_RETRY_MS
    await putHeartbeat(env, { ...cfg, nextAt: retryDue })
    return retryDue
  }
  recordDeliverySuccess('heartbeat')
  // Baseline is the PREVIOUS scheduled fire (`nextAt`), not the wall clock —
  // identical to how fireSchedule advances from `entry.dueAt`. Using Date.now()
  // here would let alarm latency creep the cadence forward or skip a fire.
  const next = nextFire(cfg.cron, cfg.nextAt ?? Date.now())
  if (next === null) return null
  await putHeartbeat(env, { ...cfg, nextAt: next })
  return next
}

/** Milliseconds per minute — kept for boot arming. */
export const MINUTE_MS = 60_000

/** Round a timestamp up to the next whole minute (legacy cadence helper). */
export function nextMinuteAligned(ms: number): number {
  return Math.ceil(ms / MINUTE_MS) * MINUTE_MS
}

/** List all unified timer entries (for a health/status endpoint). */
export async function listAll(env: Env): Promise<TimerEntry[]> {
  const { listEntries } = await import('./store.ts')
  return listEntries(env)
}

/**
 * Arm the fixed heartbeat DO from the stored heartbeat config (used by
 * `GET /__heartbeat` boot and by `heartbeat_set`). Returns false when there is
 * no resolvable cron yet.
 */
export async function armHeartbeatOnce(env: Env): Promise<boolean> {
  const cfg = await getHeartbeat(env)
  if (!cfg?.cron) return false
  const next = nextFire(cfg.cron, Date.now())
  if (next === null) return false
  const { HEARTBEAT_DO_NAME } = await import('./timer-do.ts')
  const stub = env.TIMER_DO.get(env.TIMER_DO.idFromName(HEARTBEAT_DO_NAME))
  const res = await stub.fetch('https://do/heartbeat', {
    method: 'POST',
    body: JSON.stringify({ op: 'heartbeat_arm', dueAt: next }),
  })
  return res.ok
}
