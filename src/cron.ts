/**
 * Minimal 5-field cron parser for schedule/heartbeat cadence.
 *
 * Format: "min hour dom month dow"
 *   - min:   0-59
 *   - hour:  0-23
 *   - dom:   1-31
 *   - month: 1-12
 *   - dow:   0-6  (0 = Sunday .. 6 = Saturday)
 *
 * Each field supports:
 *   - "*"              every value
 *   - a number         a single value
 *   - "star slash n"  every n-th value
 *   - "n step"        start at n and step to field max (e.g. dow 1 step 2 = Mon/Wed/Fri)
 *   - "a,b,c"          an explicit list
 *   - "a-b"            an inclusive range (and "a-b step n")
 * Day-of-month and day-of-week follow standard cron semantics: if BOTH are
 * restricted (neither is "*"), a date matches when EITHER matches; if one is
 * "*", only the restricted field matters.
 *
 * This is intentionally basic - no aliases (@daily, etc.), no seconds field.
 * Any string that does not parse cleanly is rejected (returns null).
 */

/** Parse one cron field into the set of matching values, or null if invalid. */
function parseField(field: string, min: number, max: number): Set<number> | null {
  if (field === '*') return allFrom(min, max, 1)
  const out = new Set<number>()
  for (const part of field.split(',')) {
    const m = part.match(/^(\d+|\*)(?:-(\d+))?(?:\/(\d+))?$/)
    if (!m) return null
    let lo: number
    let hi: number
    if (m[1] === '*') {
      lo = min
      hi = m[2] !== undefined ? Number(m[2]) : max
    } else {
      lo = Number(m[1])
      // A step without an explicit range extends to the field max (e.g. `1/2`
      // in dow = every 2 values starting at 1 => {1,3,5}); a plain value (no
      // step, no range) is a single value.
      hi = m[2] !== undefined ? Number(m[2]) : m[3] !== undefined ? max : lo
    }
    const step = m[3] !== undefined ? Number(m[3]) : 1
    if (!(step >= 1) || lo < min || hi > max || lo > hi) return null
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  if (out.size === 0) return null
  return out
}

function allFrom(min: number, max: number, step: number): Set<number> {
  const s = new Set<number>()
  for (let v = min; v <= max; v += step) s.add(v)
  return s
}

export interface CronFields {
  min: Set<number>
  hour: Set<number>
  dom: Set<number>
  month: Set<number>
  dow: Set<number>
  domRestricted: boolean
  dowRestricted: boolean
}

/** Parse a 5-field cron string. Returns the field sets, or null if invalid. */
export function parseCron(cron: string): CronFields | null {
  const fields = cron.trim().split(/\s+/)
  if (fields.length !== 5) return null
  const min = parseField(fields[0], 0, 59)
  const hour = parseField(fields[1], 0, 23)
  const dom = parseField(fields[2], 1, 31)
  const month = parseField(fields[3], 1, 12)
  const dow = parseField(fields[4], 0, 6)
  if (!min || !hour || !dom || !month || !dow) return null
  return {
    min,
    hour,
    dom,
    month,
    dow,
    domRestricted: fields[2] !== '*',
    dowRestricted: fields[4] !== '*',
  }
}

/** 5-year lookahead horizon (seconds) for nextFire - far beyond MAX_DUE_FUTURE. */
const HORIZON_S = 5 * 366 * 24 * 3600

/**
 * Next fire time (epoch ms) strictly after fromMs, or null when the cron is
 * invalid or has no fire within the horizon. Minute precision.
 */
export function nextFire(cron: string, fromMs: number): number | null {
  const f = parseCron(cron)
  if (!f) return null

  const cursor = new Date(fromMs)
  cursor.setSeconds(0, 0)
  cursor.setMilliseconds(0)
  cursor.setTime(cursor.getTime() + 60_000) // start scanning at the next minute
  const end = cursor.getTime() + HORIZON_S * 1000

  while (cursor.getTime() < end) {
    if (
      f.min.has(cursor.getMinutes()) &&
      f.hour.has(cursor.getHours()) &&
      f.month.has(cursor.getMonth() + 1) &&
      domDowOk(f, cursor.getDate(), cursor.getDay())
    ) {
      return cursor.getTime()
    }
    cursor.setTime(cursor.getTime() + 60_000)
  }
  return null
}

function domDowOk(f: CronFields, dom: number, dow: number): boolean {
  if (f.domRestricted && f.dowRestricted) return f.dom.has(dom) || f.dow.has(dow)
  if (f.domRestricted) return f.dom.has(dom)
  if (f.dowRestricted) return f.dow.has(dow)
  return true
}

/** The period (ms) between two consecutive fires, or null if it can't be found. */
export function cronPeriodMs(cron: string, fromMs: number): number | null {
  const a = nextFire(cron, fromMs)
  if (a === null) return null
  const b = nextFire(cron, a + 1)
  if (b === null) return null
  return b - a
}
