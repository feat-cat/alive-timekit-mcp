/**
 * Tests for the Streamable HTTP MCP server (src/mcp.ts).
 *
 * Drives `handleMcpRequest` with JSON-RPC bodies, the same shape alive's MCP
 * client sends. The DO binding (`TIMER_DO`) is faked with an in-memory stub
 * whose `fetch` returns `{ ok: true }`, and KV is the same in-memory fake used
 * by the dispatch tests. No real network or Durable Object is touched.
 */
import { afterEach, describe, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { handleMcpRequest } from '../src/mcp.ts'
import type { Env } from '../src/env.ts'

/* ------------------------------------------------------------------ */
/* Fakes                                                              */
/* ------------------------------------------------------------------ */

function makeKv(): KVNamespace {
  const map = new Map<string, string>()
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
      const keys = [...map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }))
      return { keys, list_complete: true, cursor: '' }
    },
  } as unknown as KVNamespace
}

function makeDoStub(): DurableObjectNamespace {
  return {
    idFromName: (name: string) => ({ name } as DurableObjectId),
    get: (id: DurableObjectId) => ({
      fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    }),
  } as unknown as DurableObjectNamespace
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    SCHEDULE_KV: makeKv(),
    TIMER_DO: makeDoStub(),
    EDGEONE_BASE_URL: 'https://alive.test',
    EDGEONE_AUTH_TOKEN: '',
    ...overrides,
  }
}

/** Send a tools/call and parse the JSON-RPC result into a plain object. */
async function callTool(env: Env, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const res = await handleMcpRequest(
    env,
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  )
  const body = (await res.json()) as { result?: { content: Array<{ type: string; text: string }>; isError?: boolean }; error?: { code: number; message: string } }
  assert.ok(body.result, `expected result, got error: ${JSON.stringify(body.error)}`)
  const text = (body.result.content ?? []).map((c) => c.text).join('')
  return { text, isError: body.result.isError === true }
}

/** Pull the generated `t_<hex>` id out of a create response. */
function createdId(r: { text: string }): string {
  const m = r.text.match(/t_[a-f0-9]{16}/)
  assert.ok(m, `no id in response: ${r.text}`)
  return m[0]
}

afterEach(() => mock.restoreAll())

/* ------------------------------------------------------------------ */
/* timer_create — parameter validation                                */
/* ------------------------------------------------------------------ */

describe('timer_create countdown', () => {
  test('rejects countdown without a time', async () => {
    const env = makeEnv()
    const r = await callTool(env, 'timer_create', { type: 'countdown' })
    assert.equal(r.isError, true)
    assert.match(r.text, /dueAt|delaySeconds/)
  })

  test('rejects countdown with a past dueAt', async () => {
    const env = makeEnv()
    const r = await callTool(env, 'timer_create', { type: 'countdown', dueAt: Date.now() - 1000 })
    assert.equal(r.isError, true)
    assert.match(r.text, /未来/)
  })

  test('accepts delaySeconds and returns an id', async () => {
    const env = makeEnv()
    const r = await callTool(env, 'timer_create', { type: 'countdown', delaySeconds: 60 })
    assert.equal(r.isError, false)
    assert.match(r.text, /countdown 已创建/)
  })
})

describe('timer_create schedule', () => {
  test('rejects schedule without a cron', async () => {
    const env = makeEnv()
    const r = await callTool(env, 'timer_create', { type: 'schedule' })
    assert.equal(r.isError, true)
    assert.match(r.text, /cron/)
  })

  test('rejects an invalid cron', async () => {
    const env = makeEnv()
    const r = await callTool(env, 'timer_create', { type: 'schedule', cron: 'not a cron' })
    assert.equal(r.isError, true)
    assert.match(r.text, /cron/)
  })

  test('accepts a valid cron and returns the next fire time', async () => {
    const env = makeEnv()
    const r = await callTool(env, 'timer_create', { type: 'schedule', cron: '0 9 * * *' })
    assert.equal(r.isError, false)
    assert.match(r.text, /schedule 已创建/)
    assert.match(r.text, /下次触发/)
  })
})

describe('timer_create stopwatch', () => {
  test('rejects time parameters (dueAt/delaySeconds/cron)', async () => {
    const env = makeEnv()
    for (const args of [
      { type: 'stopwatch', dueAt: Date.now() + 1000 },
      { type: 'stopwatch', delaySeconds: 10 },
      { type: 'stopwatch', cron: '0 9 * * *' },
    ]) {
      const r = await callTool(env, 'timer_create', args)
      assert.equal(r.isError, true, JSON.stringify(args))
      assert.match(r.text, /不接受时间参数/)
    }
  })

  test('accepts a plain stopwatch', async () => {
    const env = makeEnv()
    const r = await callTool(env, 'timer_create', { type: 'stopwatch' })
    assert.equal(r.isError, false)
    assert.match(r.text, /stopwatch 已创建/)
  })
})

/* ------------------------------------------------------------------ */
/* stopwatch lifecycle: start / pause / reset / status / cancel        */
/* ------------------------------------------------------------------ */

describe('stopwatch lifecycle', () => {
  test('start -> pause -> status shows accumulated seconds -> reset -> status zero', async () => {
    const env = makeEnv()
    const created = await callTool(env, 'timer_create', { type: 'stopwatch' })
    const id = createdId(created)

    const started = await callTool(env, 'timer_start', { id })
    assert.equal(started.isError, false)
    const paused = await callTool(env, 'timer_pause', { id })
    assert.equal(paused.isError, false)
    assert.match(paused.text, /累计/)
    const status = await callTool(env, 'timer_status', { type: 'stopwatch' })
    assert.equal(status.isError, false)
    assert.match(status.text, new RegExp(id))
    assert.match(status.text, /累计=\d+s/)
    const reset = await callTool(env, 'timer_reset', { id })
    assert.equal(reset.isError, false)
    const resetStatus = await callTool(env, 'timer_status', { type: 'stopwatch' })
    assert.match(resetStatus.text, /累计=0s/)
  })

  test('pause on a non-running stopwatch is a no-op (not an error)', async () => {
    const env = makeEnv()
    const created = await callTool(env, 'timer_create', { type: 'stopwatch' })
    const id = createdId(created)
    const r = await callTool(env, 'timer_pause', { id })
    assert.equal(r.isError, false)
    assert.match(r.text, /未在运行/)
  })

  test('start/pause/reset reject a missing id', async () => {
    const env = makeEnv()
    for (const name of ['timer_start', 'timer_pause', 'timer_reset']) {
      const r = await callTool(env, name, {})
      assert.equal(r.isError, true, name)
    }
  })
})

/* ------------------------------------------------------------------ */
/* timer_reset / timer_cancel                                         */
/* ------------------------------------------------------------------ */

describe('timer_reset', () => {
  test('schedule reset errors (use timer_cancel instead)', async () => {
    const env = makeEnv()
    const created = await callTool(env, 'timer_create', { type: 'schedule', cron: '0 9 * * *' })
    const id = createdId(created)
    const r = await callTool(env, 'timer_reset', { id })
    assert.equal(r.isError, true)
    assert.match(r.text, /timer_cancel/)
  })

  test('countdown reset with delaySeconds re-arms a new due time', async () => {
    const env = makeEnv()
    const created = await callTool(env, 'timer_create', { type: 'countdown', delaySeconds: 3600 })
    const id = createdId(created)
    const r = await callTool(env, 'timer_reset', { id })
    assert.equal(r.isError, false)
    assert.match(r.text, /已重置/)
  })

  test('countdown reset without delaySeconds deletes the entry', async () => {
    const env = makeEnv()
    const created = await callTool(env, 'timer_create', { type: 'countdown', dueAt: Date.now() + 3600_000 })
    const id = createdId(created)
    const r = await callTool(env, 'timer_reset', { id })
    assert.equal(r.isError, false)
    assert.match(r.text, /已重置并清除/)
    const status = await callTool(env, 'timer_status', { type: 'countdown' })
    assert.equal(status.text, '(空)')
  })
})

describe('timer_cancel', () => {
  test('cancels any type', async () => {
    const env = makeEnv()
    const created = await callTool(env, 'timer_create', { type: 'stopwatch' })
    const id = createdId(created)
    const r = await callTool(env, 'timer_cancel', { id })
    assert.equal(r.isError, false)
    const status = await callTool(env, 'timer_status', {})
    assert.equal(status.text, '(空)')
  })

  test('rejects a missing id', async () => {
    const env = makeEnv()
    const r = await callTool(env, 'timer_cancel', {})
    assert.equal(r.isError, true)
  })
})

/* ------------------------------------------------------------------ */
/* timer_status — display                                              */
/* ------------------------------------------------------------------ */

describe('timer_status display', () => {
  test('countdown shows dueAt without a dangling empty cron=', async () => {
    const env = makeEnv()
    await callTool(env, 'timer_create', { type: 'countdown', delaySeconds: 60, id: 't_fixed1' })
    const r = await callTool(env, 'timer_status', { type: 'countdown' })
    assert.equal(r.isError, false)
    assert.match(r.text, /countdown:t_fixed1/)
    assert.match(r.text, /dueAt=20/)
    assert.doesNotMatch(r.text, /cron=/) // P3-2: no dangling `cron=` for countdown
  })

  test('schedule shows cron and next time', async () => {
    const env = makeEnv()
    await callTool(env, 'timer_create', { type: 'schedule', cron: '0 9 * * *', id: 't_fixed2' })
    const r = await callTool(env, 'timer_status', { type: 'schedule' })
    assert.equal(r.isError, false)
    assert.match(r.text, /schedule:t_fixed2/)
    assert.match(r.text, /cron=0 9 \* \* \*/)
    assert.match(r.text, /next=2026/)
  })
})

/* ------------------------------------------------------------------ */
/* heartbeat_set                                                      */
/* ------------------------------------------------------------------ */

describe('heartbeat_set', () => {
  test('requires a cron', async () => {
    const env = makeEnv()
    const r = await callTool(env, 'heartbeat_set', {})
    assert.equal(r.isError, true)
    assert.match(r.text, /cron/)
  })

  test('rejects a period under 1 week', async () => {
    const env = makeEnv()
    // every 6 days at 00:00 — under the 7-day minimum.
    const r = await callTool(env, 'heartbeat_set', { cron: '0 0 */6 * *' })
    assert.equal(r.isError, true)
    assert.match(r.text, /1 周/)
  })

  test('accepts a period of 1 week or more', async () => {
    const env = makeEnv()
    const r = await callTool(env, 'heartbeat_set', { cron: '0 0 * * 0' })
    assert.equal(r.isError, false)
    assert.match(r.text, /heartbeat 已设置/)
  })
})

/* ------------------------------------------------------------------ */
/* tools/list                                                         */
/* ------------------------------------------------------------------ */

describe('tools/list', () => {
  test('lists the unified timer tools', async () => {
    const env = makeEnv()
    const res = await handleMcpRequest(env, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    const body = (await res.json()) as { result: { tools: Array<{ name: string }> } }
    const names = body.result.tools.map((t) => t.name)
    for (const expected of [
      'timer_create',
      'timer_start',
      'timer_pause',
      'timer_reset',
      'timer_status',
      'timer_cancel',
      'status_list',
      'heartbeat_set',
    ]) {
      assert.ok(names.includes(expected), `missing ${expected}`)
    }
  })

  test('hides heartbeat_set when HEARTBEAT_ENABLED=false', async () => {
    const env = makeEnv({ HEARTBEAT_ENABLED: 'false' })
    const res = await handleMcpRequest(env, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    const body = (await res.json()) as { result: { tools: Array<{ name: string }> } }
    const names = body.result.tools.map((t) => t.name)
    assert.ok(!names.includes('heartbeat_set'))
  })
})
