/**
 * The three kinds of a unified timer entry. A single `id` is shared across all
 * three; an id may belong to exactly one type. DND source semantics are kept in
 * `ScheduledEntry`/`DndMask`/`FireKind` below for alive-side reference — they
 * are no longer exposed by the MCP tools (DND logic moved to alive).
 */
export type TimerType = 'countdown' | 'schedule' | 'stopwatch'

/** Runtime state of a stopwatch (pure KV, never armed on a DO). */
export type TimerState = 'running' | 'paused' | 'stopped'

/**
 * A unified timer entry stored in KV (`timers/<id>`).
 * - countdown: one-shot. `dueAt` (or `delaySeconds`) is when it fires; it then
 *   POSTs /chat and is removed. Armed on the DO owning `id`.
 * - schedule:  repeating. `cron` (5-field) drives cadence; `dueAt` is the next
 *   fire time. On fire it POSTs /chat, advances `dueAt`, re-arms the DO.
 * - stopwatch: forward-running elapsed timer. NEVER armed on a DO; state lives
 *   entirely in KV (`startAt` + `accumulatedMs` + `state`). Never POSTs /chat.
 */
export interface TimerEntry {
  id: string
  type: TimerType
  /** countdown: absolute fire time; schedule: next fire time (epoch ms). */
  dueAt?: number
  /** countdown only: fire this many seconds from now (stored for reset). */
  delaySeconds?: number
  /** schedule only: 5-field cron expression. */
  cron?: string
  /** The note carried to alive when this fires ("describe" line). */
  note?: string
  /** stopwatch: epoch ms when it last resumed running (0 when stopped). */
  startAt?: number
  /** stopwatch: accumulated running ms before the last pause (excl. running). */
  accumulatedMs?: number
  /** stopwatch: current state. */
  state?: TimerState
  /** Created at (epoch ms), informational. */
  createdAt?: number
}

/** Heartbeat schedule config stored in KV (single record). */
export interface HeartbeatConfig {
  /** 5-field cron expression driving the periodic /chat heartbeat. */
  cron: string
  /** Next planned fire time (epoch ms), informational. */
  nextAt?: number
  /** Created at (epoch ms), informational. */
  createdAt?: number
}

/* ------------------------------------------------------------------ */
/* Legacy DND types — kept for alive-side reference (not used by MCP). */
/* ------------------------------------------------------------------ */

/** Fire sources that can be individually blocked by DND. */
export type FireKind = 'user' | 'heartbeat' | 'alarm' | 'timer'

/**
 * A scheduled entry (timer / alarm / schedule) stored in KV.
 * - timer:   one-shot, fires once when `dueAt` passes, then is removed.
 * - alarm:   one-shot, same as a timer but labeled as an alarm.
 * - schedule: cron-expression based, repeats; `dueAt` is the next fire time.
 */
export interface ScheduledEntry {
  id: string
  kind: 'timer' | 'alarm' | 'schedule'
  /** Epoch ms when the entry should fire (next fire for schedules). */
  dueAt: number
  /** The message carried to alive when this fires (e.g. "时间到了：休息"). */
  note?: string
  /** For schedules: the cron expression (kept for rescheduling). */
  cron?: string
  /** Whether a repeating schedule entry has already fired this cycle. */
  fired?: boolean
  /** Created at (epoch ms), informational. */
  createdAt?: number
}

/**
 * DND (do-not-disturb) mask. While unexpired, any fire source listed in
 * `blocked` is suppressed:
 *   - `user`      incoming /chat → alive returns empty (AI "sleeps through")
 *   - `heartbeat` scheduled heartbeat → still runs but is not delivered aloud
 *   - `alarm`/`timer` fire sources → not sent to alive
 * The MCP tool enforces a max duration (e.g. 12h) so the AI cannot brick
 * itself with an eternal DND.
 */
export interface DndMask {
  /** Epoch ms when the DND expires. */
  expiresAt: number
  /** Sources blocked while the mask is active. */
  blocked: FireKind[]
  /** Human note explaining the DND (optional). */
  reason?: string
}