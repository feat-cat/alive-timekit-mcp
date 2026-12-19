/**
 * Tests for EdgeOne delivery + DO re-arming (src/dispatch.ts).
 *
 * `globalThis.fetch` is mocked per test (node:test `mock.method`) so no real
 * network is touched. KV is backed by an in-memory fake matching the
 * `KVNamespace` surface store.ts uses (get/put/delete/list). The `rearm`
 * callback is injected directly, letting the tests assert what the Durable
 * Object would setAlarm.
 */
import { afterEach, beforeEach, describe, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  fireCountdown,
  fireSchedule,
  advanceHeartbeat,
  deliveryErrorCount,
  clearDeliveryError,
} from '../src/dispatch.ts'
import { putEntry, getEntry, deleteEntry, putHeartbeat, getHeartbeat } from '../src/store.ts'
import type { Env } from '../src/env.ts'
import type { TimerEntry } from '../src/types.ts'

/* ------------------------------------------------------------------ */
/* In-memory KVNamespace fake                                          */
/* ------------------------------------------------------------------ */

interface KvKey {
  name: string
}

function makeKv(initial: Record<string, string> = {}): KVNamespace {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    get: async (key: string) => (map.has(key) ? map.get(key) : null),
    put: async (key: string, value: string) => {
      map.set(key, value)
    },
    delete: async (key: string) => {
      map.delete(key)
    },
    list: async (opts?: { prefix?: string }) => {
      const prefix = opts?.prefix ?? ''
      const keys: KvKey[] = [...map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }))
      return { keys, list_complete: true, cursor: '' }
    },
  } as unknown as KVNamespace
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    SCHEDULE_KV: makeKv(),
    TIMER_DO: {} as DurableObjectNamespace,
    EDGEONE_BASE_URL: 'https://alive.test',
    EDGEONE_AUTH_TOKEN: '',
    ...overrides,
  }
}

function makeEntry(partial: Partial<TimerEntry> = {}): TimerEntry {
  return { id: 't_test', type: 'countdown', createdAt: Date.now(), ...partial }
}

/** Reset the per-process deliveryError map between tests. */
beforeEach(() => {
  for (const id of ['t_test', 't_schedule', 'heartbeat']) clearDeliveryError(id)
})
afterEach(() => {
  mock.restoreAll()
})

/* ------------------------------------------------------------------ */
/* fireCountdown                                                       */
/* ------------------------------------------------------------------ */

describe('fireCountdown', () => {
  test('delivers then deletes the entry (one-shot)', async () => {
    const env = makeEnv()
    const entry = makeEntry({ id: 't_test', dueAt: Date.now() - 1000 })
    await putEntry(env, entry)
    const calls: Array<{ url: string; body: string }> = []
    mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), body: String(init?.body ?? '') })
      return new Response('ok', { status: 200 })
    })

    let armed: number | undefined
    const result = await fireCountdown(env, 't_test', async (due) => {
      armed = due
    })
    assert.equal(result.delivered, 1)
    assert.equal(result.errors, 0)
    assert.equal(await getEntry(env, 't_test'), null) // deleted
    assert.equal(armed, undefined) // never re-armed
    assert.equal(calls.length, 1)
    const body = JSON.parse(calls[0].body) as { message: string; source: string }
    assert.equal(body.source, 'timer')
    assert.match(body.message, /\[system: timer\]/)
    assert.match(body.message, /id: t_test/)
  })

  test('stale entry (not yet due) is ignored', async () => {
    const env = makeEnv()
    await putEntry(env, makeEntry({ id: 't_test', dueAt: Date.now() + 60_000 }))
    let fetched = 0
    mock.method(globalThis, 'fetch', async () => {
      fetched += 1
      return new Response('ok', { status: 200 })
    })
    const result = await fireCountdown(env, 't_test', async () => {})
    assert.equal(result.delivered, 0)
    assert.equal(fetched, 0)
    assert.ok(await getEntry(env, 't_test'))
  })

  test('delivery failure re-arms a retry window', async () => {
    const env = makeEnv()
    await putEntry(env, makeEntry({ id: 't_test', dueAt: Date.now() - 1000 }))
    mock.method(globalThis, 'fetch', async () => new Response('boom', { status: 500 }))
    let armed: number | undefined
    const result = await fireCountdown(env, 't_test', async (due) => {
      armed = due
    })
    assert.equal(result.delivered, 0)
    assert.equal(result.errors, 1)
    const kept = await getEntry(env, 't_test')
    assert.ok(kept)
    assert.ok(kept.dueAt !== undefined && kept.dueAt > Date.now()) // retry window in the future
    assert.ok(armed === kept.dueAt)
  })

  test('gives up after DELIVERY_RETRY_MAX failures and deletes', async () => {
    const env = makeEnv()
    await putEntry(env, makeEntry({ id: 't_test', dueAt: Date.now() - 1000 }))
    mock.method(globalThis, 'fetch', async () => new Response('boom', { status: 500 }))
    const rearm = async () => {}
    for (let i = 0; i < 3; i++) {
      await fireCountdown(env, 't_test', rearm)
      // The retry path parks the entry at a FUTURE dueAt, so the next attempt
      // would be rejected as stale. Simulate the retry window passing.
      const kept = await getEntry(env, 't_test')
      if (kept) await putEntry(env, { ...kept, dueAt: Date.now() - 1000 })
    }
    assert.equal(await getEntry(env, 't_test'), null)
  })
})

/* ------------------------------------------------------------------ */
/* fireSchedule                                                        */
/* ------------------------------------------------------------------ */

describe('fireSchedule', () => {
  test('delivers and advances dueAt from cron, re-arming the next fire', async () => {
    const env = makeEnv()
    const dueAt = Date.now() - 1000
    await putEntry(env, makeEntry({ id: 't_schedule', type: 'schedule', cron: '*/15 * * * *', dueAt }))
    mock.method(globalThis, 'fetch', async () => new Response('ok', { status: 200 }))
    const armed: number[] = []
    const result = await fireSchedule(env, 't_schedule', async (due) => {
      armed.push(due)
    })
    assert.equal(result.delivered, 1)
    assert.equal(result.errors, 0)
    const kept = await getEntry(env, 't_schedule')
    assert.ok(kept)
    assert.equal(armed.length, 1)
    assert.equal(kept.dueAt, armed[0]) // KV advanced to the same time the DO was armed
    assert.ok(kept.dueAt !== undefined && kept.dueAt > dueAt)
  })

  test('delivery failure does not advance the cron; re-arms a retry window', async () => {
    const env = makeEnv()
    const dueAt = Date.now() - 1000
    await putEntry(env, makeEntry({ id: 't_schedule', type: 'schedule', cron: '*/15 * * * *', dueAt }))
    mock.method(globalThis, 'fetch', async () => new Response('boom', { status: 500 }))
    let armed: number | undefined
    const result = await fireSchedule(env, 't_schedule', async (due) => {
      armed = due
    })
    assert.equal(result.delivered, 0)
    assert.equal(result.errors, 1)
    const kept = await getEntry(env, 't_schedule')
    assert.ok(kept)
    assert.ok(kept.dueAt !== undefined && kept.dueAt > Date.now()) // retry window
    assert.equal(kept.dueAt, armed)
  })

  test('P1-2: rearm failure recovers via retry window and re-arm', async () => {
    const env = makeEnv()
    const dueAt = Date.now() - 1000
    await putEntry(env, makeEntry({ id: 't_schedule', type: 'schedule', cron: '*/15 * * * *', dueAt }))
    mock.method(globalThis, 'fetch', async () => new Response('ok', { status: 200 }))
    const armed: number[] = []
    let failFirst = true
    const rearm = async (due: number) => {
      if (failFirst) {
        failFirst = false
        throw new Error('DO setAlarm failed')
      }
      armed.push(due)
    }

    const result = await fireSchedule(env, 't_schedule', rearm)
    assert.equal(result.delivered, 1) // the /chat POST succeeded
    assert.equal(result.errors, 1) // the first rearm failure was counted
    const kept = await getEntry(env, 't_schedule')
    assert.ok(kept)
    assert.equal(armed.length, 1)
    assert.equal(kept.dueAt, armed[0]) // KV moved to the retry window the DO accepted
  })

  test('P1-2: rearm failure that also fails on retry deletes the entry', async () => {
    const env = makeEnv()
    const dueAt = Date.now() - 1000
    await putEntry(env, makeEntry({ id: 't_schedule', type: 'schedule', cron: '*/15 * * * *', dueAt }))
    mock.method(globalThis, 'fetch', async () => new Response('ok', { status: 200 }))
    const result = await fireSchedule(env, 't_schedule', async () => {
      throw new Error('DO always fails')
    })
    assert.equal(result.delivered, 1)
    assert.equal(result.errors, 1)
    assert.equal(await getEntry(env, 't_schedule'), null) // deleted — no stuck schedule
    assert.ok(deliveryErrorCount('t_schedule') >= 1) // surfaced via GET status
  })

  test('unresolvable cron deletes the entry after delivering', async () => {
    const env = makeEnv()
    await putEntry(env, makeEntry({ id: 't_schedule', type: 'schedule', cron: '0 0 31 2 *', dueAt: Date.now() - 1000 }))
    mock.method(globalThis, 'fetch', async () => new Response('ok', { status: 200 }))
    const result = await fireSchedule(env, 't_schedule', async () => {})
    assert.equal(result.delivered, 1)
    assert.equal(await getEntry(env, 't_schedule'), null)
  })
})

/* ------------------------------------------------------------------ */
/* advanceHeartbeat                                                    */
/* ------------------------------------------------------------------ */

describe('advanceHeartbeat', () => {
  test('delivers and advances from the scheduled nextAt baseline', async () => {
    const env = makeEnv()
    const nextAt = Date.now() + 60_000 // scheduled fire (minute boundary)
    await putHeartbeat(env, { cron: '*/15 * * * *', nextAt })
    mock.method(globalThis, 'fetch', async () => new Response('ok', { status: 200 }))
    const next = await advanceHeartbeat(env)
    assert.ok(next !== null && next > nextAt)
    const cfg = await getHeartbeat(env)
    assert.ok(cfg && cfg.nextAt === next)
  })

  test('delivery failure re-arms a retry window and keeps the cron', async () => {
    const env = makeEnv()
    await putHeartbeat(env, { cron: '*/15 * * * *', nextAt: Date.now() + 60_000 })
    mock.method(globalThis, 'fetch', async () => new Response('boom', { status: 500 }))
    const next = await advanceHeartbeat(env)
    assert.ok(next !== null && next > Date.now())
    const cfg = await getHeartbeat(env)
    assert.ok(cfg && cfg.nextAt === next)
  })

  test('no config returns null', async () => {
    const env = makeEnv()
    mock.method(globalThis, 'fetch', async () => new Response('ok', { status: 200 }))
    assert.equal(await advanceHeartbeat(env), null)
  })
})
