/**
 * TimerDurableObject — event-driven scheduler for alive-timekit-mcp.
 *
 * One DO instance per scheduled entry: idFromName(entry.id) for countdown/
 * schedule entries, plus a fixed idFromName("heartbeat") instance for the
 * periodic heartbeat. The DO owns NO data of its own — KV remains the single
 * source of truth (timer_status etc. still read KV). The DO only guarantees
 * "call me back at exactly dueAt" via setAlarm() (ms precision, event-driven,
 * zero idle cost). Stopwatch entries never own a DO.
 *
 *   fetch()   arm              -> setAlarm(dueAt) for a countdown/schedule
 *             cancel           -> deleteAlarm()
 *             heartbeat_arm    -> setAlarm(next heartbeat fire)
 *   alarm()   due: read the entry from KV and POST the EdgeOne /chat
 *             (unified `[system: timer]` message) for countdown/schedule;
 *             POST the `[system: heartbeat]` message on the heartbeat instance.
 *             A countdown is deleted after fire and NEVER re-armed; a schedule
 *             re-arms its own next cycle from its cron.
 *
 * Request bodies are JSON: { op, id?, dueAt? }. Responses are { ok, error? }.
 */
import { fireCountdown, fireSchedule, advanceHeartbeat } from './dispatch.ts'
import { getEntry } from './store.ts'
import type { Env } from './env.ts'

/** Canonical name of the fixed heartbeat DO instance. */
export const HEARTBEAT_DO_NAME = 'heartbeat'

interface DoRequest {
  op?: string
  id?: string
  dueAt?: number
}

export class TimerDurableObject {
  private readonly env: Env
  private readonly ctx: DurableObjectState

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx
    this.env = env
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const req = (await request.json().catch(() => ({}))) as DoRequest
      switch (req.op) {
        case 'arm':
          return this.armEntry(req.id, req.dueAt)
        case 'cancel':
          return this.cancelEntryAlarm(req.id)
        case 'heartbeat_arm':
          return this.armHeartbeat(req.dueAt)
        default:
          return this.json({ ok: false, error: `unknown op: ${req.op}` }, 400)
      }
    } catch (err) {
      return this.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500)
    }
  }

  /**
   * setAlarm for a countdown/schedule entry. The KV record has already been
   * written by the MCP tool; this only arms the due-time callback.
   */
  private async armEntry(id: string | undefined, dueAt: number | undefined): Promise<Response> {
    if (!id) return this.json({ ok: false, error: 'missing id' }, 400)
    if (typeof dueAt !== 'number' || !Number.isFinite(dueAt)) return this.json({ ok: false, error: 'missing numeric dueAt' }, 400)

    // Validate the KV record exists and is arming-capable before arming.
    const entry = await getEntry(this.env, id)
    if (!entry) return this.json({ ok: false, error: `no entry for ${id}` }, 404)
    if (entry.type === 'stopwatch') return this.json({ ok: false, error: `stopwatch ${id} is never armed` }, 400)

    await this.ctx.storage.setAlarm(dueAt)
    return this.json({ ok: true })
  }

  /** deleteAlarm for an entry being cancelled. KV delete is done by the MCP tool. */
  private async cancelEntryAlarm(id: string | undefined): Promise<Response> {
    if (!id) return this.json({ ok: false, error: 'missing id' }, 400)
    await this.ctx.storage.deleteAlarm()
    return this.json({ ok: true })
  }

  /** Arm the next heartbeat wake on the fixed heartbeat instance. */
  private async armHeartbeat(dueAt: number | undefined): Promise<Response> {
    if (typeof dueAt !== 'number' || !Number.isFinite(dueAt)) return this.json({ ok: false, error: 'missing numeric dueAt' }, 400)
    await this.ctx.storage.setAlarm(dueAt)
    return this.json({ ok: true })
  }

  /**
   * Fired when setAlarm's timestamp passes. Look up the entry in KV (the source
   * of truth) and deliver to EdgeOne; re-arm schedules and heartbeat.
   */
  async alarm(): Promise<void> {
    const name = this.ctx.id.name

    // The fixed heartbeat instance: POST /chat heartbeat, re-arm from its cron.
    if (name === HEARTBEAT_DO_NAME) {
      const next = await advanceHeartbeat(this.env)
      if (next !== null) await this.ctx.storage.setAlarm(next)
      return
    }

    // Ordinary entries: idFromName(entry.id). Probe KV by the DO's name.
    if (!name) return
    const entry = await getEntry(this.env, name)
    if (!entry) return // cancelled or already fired — nothing to do.

    if (entry.type === 'countdown') {
      // S-3: on delivery failure fireCountdown re-arms a retry window itself
      // (or deletes after the retry budget); the DO only supplies setAlarm.
      await fireCountdown(this.env, entry.id, (next) => this.ctx.storage.setAlarm(next))
    } else if (entry.type === 'schedule') {
      // Schedules re-arm their own next cycle inside fireSchedule.
      await fireSchedule(this.env, entry.id, (next) => this.ctx.storage.setAlarm(next))
    }
    // stopwatch entries never own a DO — nothing to deliver here.
  }

  private json(body: Record<string, unknown>, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }
}
