/**
 * The three kinds of a unified timer entry. A single `id` is shared across all
 * three; an id may belong to exactly one type. DND source semantics live on the
 * alive side (eo-agent agents/_dnd.ts) — alive-timekit-mcp just POSTs a `source` field.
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