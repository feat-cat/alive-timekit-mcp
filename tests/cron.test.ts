/**
 * Tests for the 5-field basic cron parser (src/cron.ts).
 *
 * NOTE: nextFire evaluates cron fields with LOCAL-time getters (getMinutes,
 * getHours, getDate, getDay, getMonth), matching how a human reads a wall
 * clock. The tests therefore build "from" timestamps with the same local Date
 * constructor and assert against local time, so they are timezone-agnostic.
 *
 * Covers the field syntax the parser accepts (star, numbers, star-slash-n,
 * commas, ranges, and step ranges) plus the semantics that matter to the
 * scheduler: dow 0-6, dom/dow OR semantics when both are restricted, leap
 * years, and the 5-year lookahead horizon.
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { nextFire, cronPeriodMs, parseCron } from '../src/cron.ts'

/** Local Date at the given y-m-d hh:mm (uses the host timezone, like cron). */
function local(y: number, mo: number, d: number, h = 0, mi = 0): number {
  return new Date(y, mo - 1, d, h, mi, 0, 0).getTime()
}

describe('parseCron', () => {
  test('accepts star for every field', () => {
    const f = parseCron('* * * * *')
    assert.ok(f)
    assert.equal(f.min.size, 60)
    assert.equal(f.hour.size, 24)
    assert.equal(f.dom.size, 31)
    assert.equal(f.month.size, 12)
    assert.equal(f.dow.size, 7)
    assert.equal(f.domRestricted, false)
    assert.equal(f.dowRestricted, false)
  })

  test('accepts a single number per field', () => {
    const f = parseCron('30 9 1 1 0')
    assert.ok(f)
    assert.ok(f.min.has(30))
    assert.ok(f.hour.has(9))
    assert.ok(f.dom.has(1))
    assert.ok(f.month.has(1))
    assert.ok(f.dow.has(0))
  })

  test('accepts star-slash-n step syntax', () => {
    const f = parseCron('*/15 * * * *')
    assert.ok(f)
    for (const v of [0, 15, 30, 45]) assert.ok(f.min.has(v))
    assert.equal(f.min.size, 4)
  })

  test('accepts comma lists', () => {
    const f = parseCron('0,30 9,18 * * *')
    assert.ok(f)
    assert.ok(f.min.has(0) && f.min.has(30))
    assert.ok(f.hour.has(9) && f.hour.has(18))
  })

  test('accepts inclusive ranges a-b', () => {
    const f = parseCron('0 9-17 * * 1-5')
    assert.ok(f)
    for (let h = 9; h <= 17; h++) assert.ok(f.hour.has(h))
    for (let d = 1; d <= 5; d++) assert.ok(f.dow.has(d))
  })

  test('accepts step ranges a-b/n', () => {
    const f = parseCron('0 0 1-15/2 * *')
    assert.ok(f)
    for (const d of [1, 3, 5, 7, 9, 11, 13, 15]) assert.ok(f.dom.has(d))
    assert.equal(f.dom.size, 8)
  })

  test('rejects wrong field count', () => {
    assert.equal(parseCron('* * * *'), null)
    assert.equal(parseCron('* * * * * *'), null)
  })

  test('rejects out-of-range values', () => {
    assert.equal(parseCron('60 * * * *'), null) // minute
    assert.equal(parseCron('* 24 * * *'), null) // hour
    assert.equal(parseCron('* * 32 * *'), null) // dom
    assert.equal(parseCron('* * * 13 *'), null) // month
    assert.equal(parseCron('* * * * 7'), null) // dow — 7 is not valid
  })

  test('rejects malformed tokens', () => {
    assert.equal(parseCron('a * * * *'), null)
    assert.equal(parseCron('* 1-2-3 * * *'), null)
    assert.equal(parseCron('*/0 * * * *'), null) // zero step
    assert.equal(parseCron('5-2 * * * *'), null) // lo > hi
  })
})

describe('nextFire', () => {
  test('invalid cron returns null', () => {
    assert.equal(nextFire('not a cron', Date.now()), null)
    assert.equal(nextFire('* * * *', Date.now()), null)
    assert.equal(nextFire('', Date.now()), null)
  })

  test('star-star-star-star-star fires at the next minute boundary', () => {
    // 2026-01-01 12:34:56.789 local -> next whole minute = 12:35:00 local
    const from = local(2026, 1, 1, 12, 34) + 56_789
    assert.equal(nextFire('* * * * *', from), local(2026, 1, 1, 12, 35))
  })

  test('number fields pin the next fire', () => {
    // cron "30 9 * * *" from 08:00 -> 09:30 the same day
    const from = local(2026, 6, 15, 8, 0)
    assert.equal(nextFire('30 9 * * *', from), local(2026, 6, 15, 9, 30))
    // after 09:30 has passed, next fire is the following day 09:30
    const late = local(2026, 6, 15, 10, 0)
    assert.equal(nextFire('30 9 * * *', late), local(2026, 6, 16, 9, 30))
  })

  test('star-slash-n step cadence', () => {
    // */15 * * * * from 12:07 -> 12:15
    const from = local(2026, 6, 15, 12, 7)
    assert.equal(nextFire('*/15 * * * *', from), local(2026, 6, 15, 12, 15))
  })

  test('dow 0-6 semantics (0 = Sunday, 6 = Saturday)', () => {
    // 2026-06-15 is a Monday. cron on dow 1 (Monday): from exactly 00:00 the
    // same-day fire is not strictly after, so it scans to the next Monday.
    const monday = local(2026, 6, 15, 0, 0)
    assert.equal(nextFire('0 0 * * 1', monday), local(2026, 6, 22, 0, 0))
    // From one minute past midnight it still lands next Monday.
    const after = nextFire('0 0 * * 1', monday + 60_000)
    assert.equal(after, local(2026, 6, 22, 0, 0))
    // dow 6 (Saturday) from Monday -> Saturday 00:00
    assert.equal(nextFire('0 0 * * 6', monday), local(2026, 6, 20, 0, 0))
    // dow 0 (Sunday) from Saturday -> Sunday 00:00
    const saturday = local(2026, 6, 20, 0, 0)
    assert.equal(nextFire('0 0 * * 0', saturday), local(2026, 6, 21, 0, 0))
  })

  test('dom/dow OR semantics when both restricted', () => {
    // "0 0 1 * 5": the 1st of the month OR any Friday.
    // 2026-06-01 is a Monday (matches dom=1) and is a fire day.
    const june1 = local(2026, 6, 1, 0, 0)
    assert.equal(nextFire('0 0 1 * 5', june1 - 60_000), june1)
    // 2026-06-05 is a Friday (matches dow=5), and is a fire day.
    const june5 = local(2026, 6, 5, 0, 0)
    assert.equal(nextFire('0 0 1 * 5', june1), june5)
    // A non-1st non-Friday day is NOT a fire: 2026-06-09 (Tue) -> next is the
    // Friday 06-12.
    assert.equal(nextFire('0 0 1 * 5', local(2026, 6, 9, 0, 0)), local(2026, 6, 12, 0, 0))
  })

  test('dom-restricted-only uses dom, dow-restricted-only uses dow', () => {
    // dom only: fires on the 15th regardless of the day of week.
    assert.equal(nextFire('0 0 15 * *', local(2026, 6, 1, 0, 0)), local(2026, 6, 15, 0, 0))
    // dow only: fires on every Friday.
    assert.equal(nextFire('0 0 * * 5', local(2026, 6, 1, 0, 0)), local(2026, 6, 5, 0, 0))
  })

  test('leap year Feb 29', () => {
    // 2028 is a leap year; 2026/2027 are not.
    const from2028 = local(2028, 2, 28, 12, 0)
    assert.equal(nextFire('0 0 29 2 *', from2028), local(2028, 2, 29, 0, 0))
    // 2026 has no Feb 29: from 2026-02-28 the next Feb-29 fire is 2028.
    const from2026 = local(2026, 2, 28, 12, 0)
    assert.equal(nextFire('0 0 29 2 *', from2026), local(2028, 2, 29, 0, 0))
  })

  test('no fire within the 5-year horizon returns null', () => {
    // "0 0 31 2 *" = Feb 31 — never valid, never fires -> null.
    assert.equal(nextFire('0 0 31 2 *', local(2026, 1, 1, 0, 0)), null)
  })
})

describe('cronPeriodMs', () => {
  test('returns the period between two consecutive fires', () => {
    const period = cronPeriodMs('*/15 * * * *', local(2026, 6, 15, 12, 0))
    assert.equal(period, 15 * 60_000)
  })

  test('returns the period for daily', () => {
    const period = cronPeriodMs('0 0 * * *', local(2026, 6, 15, 0, 0))
    assert.equal(period, 24 * 60 * 60_000)
  })

  test('null for an unresolvable cron', () => {
    assert.equal(cronPeriodMs('0 0 31 2 *', local(2026, 1, 1, 0, 0)), null)
    assert.equal(cronPeriodMs('not a cron', Date.now()), null)
  })
})
