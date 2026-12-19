# alive-timekit-mcp — CF-side scheduler center for alive

**English** | [简体中文](README.zh-CN.md)

*alive-timekit-mcp* is a **Cloudflare Workers** scheduler center that gives alive a sense of time. alive itself runs on EdgeOne; timers/alarms/do-not-disturb are scheduled with CF's **Durable Object Alarms**, bypassing the EdgeOne free plan's "cron minimum interval of 1 day" limitation.

## What it does

| Capability | Mechanism |
|---|---|
| **countdown** | MCP `timer_create(type=countdown)` writes to this service's KV; a dedicated DO instance fires via `setAlarm(dueAt)` at millisecond precision, then POSTs alive's `/chat` (`[system: timer]` message + `source: 'timer'`) and deletes the record |
| **schedule** | `timer_create(type=schedule)` stores a 5-field cron; on fire it POSTs `/chat` (`source: 'timer'`), computes the next trigger from the cron, and renews the DO alarm |
| **stopwatch** | Pure KV counting seconds forward (`startAt` + `accumulatedMs` + `state`); no DO, no `/chat` POST, only accepts a note |
| **heartbeat** | A fixed DO instance (`idFromName("heartbeat")`) POSTs alive's `/chat` (`[system: heartbeat]` message + `source: 'heartbeat'`) when due and renews according to the `heartbeat_set` cron |
| **Do Not Disturb / DND** | Moved to the alive side (this service no longer decides); countdown/schedule/heartbeat always POST `/chat` when they fire, carrying a `source` field (`'timer'` / `'heartbeat'`) in the body — whether it disturbs is decided by alive |

## Architecture

```
CF (alive-timekit-mcp, this repo)              EdgeOne (alive itself)
┌──────────────────────┐           ┌───────────────────────┐
│ fetch() MCP endpoint  │◄──MCP────  │ alive's _mcp client    │
│   unified timer tools │           │ (ALIVE_MCP_SERVERS →)  │
│   timer_create/start/ │           │                         │
│   pause/reset/status/ │──HTTP──→  │ /chat (timer/heartbeat) │
│   cancel + heartbeat  │           │ memory/context/DND      │
│ Durable Object alarms │           │                         │
│   setAlarm → alarm()  │           │                         │
└──────────────────────┘           └───────────────────────┘
```

- **KV is the single source of truth**: all unified timer entries (`timers/<id>`) and heartbeat config live in `SCHEDULE_KV`; `timer_status` / `status_list` read KV directly.
- **DOs only play the "fire on time" role**: countdown/schedule each map to a DO instance
  (`TIMER_DO.idFromName(entry.id)`); DO storage holds no business data, it only does
  `setAlarm(dueAt)` → `alarm()` is invoked when due. stopwatch does not use DO.
- **`alarm()` trigger flow**: read the entry from KV → dispatch by type → countdown POSTs `/chat` then deletes the KV entry and **never sets the next alarm**; schedule POSTs `/chat`, recomputes the next fire from the cron, and renews; the heartbeat DO renews the same way.
- **No Cron Trigger**: `[triggers] crons` has been removed from `wrangler.toml` — zero idle cycles.

## MCP tools (for alive)

Unified timer tool group (one id spans all three types; an id is unique and belongs to exactly one type):

- `timer_create` — creates an entry. `type` is required: `countdown` (give `dueAt` or `delaySeconds`; POSTs /chat when due, then deletes the record), `schedule` (give a 5-field cron; POSTs /chat when due and renews per the cron), `stopwatch` (pure-KV stopwatch counting forward; never POSTs /chat; passing time parameters errors out). Returns the generated id.
- `timer_start` — stopwatch only: paused/stopped → running.
- `timer_pause` — stopwatch only: running → paused (accumulated seconds).
- `timer_reset` — stopwatch (reset the stopped state to zero) / countdown (delete DO alarm + reset); errors for schedule.
- `timer_status` — query, filterable by `type` (omitted = all): id, type, state, remaining time / accumulated seconds.
- `timer_cancel` — generic cancel: any id (countdown/schedule delete KV + DO deleteAlarm; stopwatch deletes KV).

Standalone heartbeat:

- `heartbeat_set` — sets a periodic heartbeat (5-field cron, period must be >= 1 week); POSTs a fixed heartbeat message to /chat when due and renews. Hidden when `HEARTBEAT_ENABLED=false`.

- `status_list` — lists all timer entries (countdown/schedule/stopwatch); no DND entries (dnd moved to the alive side).

> Note: the old tools `timer_set` / `alarm_set` / `schedule_set` / `dnd_set` / `dnd_clear` / `dnd_get` have been removed/renamed and replaced by the unified tool group above. The old `ScheduledEntry` / `DndMask` / `FireKind` types and the accessors `putTimer` / `getTimer` / `putAlarm` / `putSchedule` / `putDnd` / `isBlocked` were also deleted from `types.ts` / `store.ts` (L-1) — DND decisions live entirely on the alive side, no legacy code is needed here.

## Deployment

```bash
# 1. Install dependencies, create the KV namespace
npm install
npx wrangler kv namespace create SCHEDULE_KV   # paste the returned id into wrangler.toml

# 2. Set environment variables (EdgeOne URL, token, and the auth secret)
npx wrangler secret put EDGEONE_BASE_URL        # e.g. https://alive.example.com
npx wrangler secret put EDGEONE_AUTH_TOKEN      # bearer token required by alive /chat
npx wrangler secret put MCP_AUTH_TOKEN          # bearer token for this worker's own endpoints (MCP POST + GET /__heartbeat + GET status, S-2)
# optional: EDGEONE_CONVERSATION_ID (default 'eo-self', see table below)

# 3. Local development
npm run dev

# 4. Deploy (creates DO class migration + KV)
npm run deploy

# 5. Arm the heartbeat after deploying (once is enough; the DO keeps looping itself)
curl https://<alive-timekit-mcp>.workers.dev/__heartbeat -H 'authorization: Bearer <MCP_AUTH_TOKEN>'
```

After deploying, put the returned worker URL into alive's environment variables:
`ALIVE_MCP_SERVERS=https://<alive-timekit-mcp>.workers.dev#<MCP_AUTH_TOKEN>` (the token is required to pass this worker's auth).

## Environment variables

| Variable | Description |
|---|---|
| `SCHEDULE_KV` | KV namespace binding (configured in wrangler.toml) |
| `TIMER_DO` | Durable Object binding (configured in wrangler.toml, class `TimerDurableObject`) |
| `EDGEONE_BASE_URL` | alive's EdgeOne domain (scheme + host) |
| `EDGEONE_AUTH_TOKEN` | bearer token for alive `/chat` (optional) |
| `EDGEONE_CONVERSATION_ID` | Value of the `makers-conversation-id` header sent with every `/chat` POST. **Required by the EdgeOne platform layer** (missing it returns 400); default `eo-self` (alive's SELF_ID). Override only when alive routes to a different conversation |
| `MCP_AUTH_TOKEN` | **S-2** bearer token for this worker: when set, all endpoints (MCP POST, GET `/__heartbeat`, GET status) require `Authorization: Bearer <token>`; alive carries it via the `url#token` syntax of `ALIVE_MCP_SERVERS`. Unset = open (local development) |
| `HEARTBEAT_ENABLED` | Set to `false` to hide the `heartbeat_set` tool (alive won't see it). Default empty = enabled |

## Known limitations

- **schedule/heartbeat use a 5-field basic cron**: supports `*`, numbers, `*/n`, commas, and `-` (no seconds field, no `@daily`-style aliases). `timer_create` / `heartbeat_set` error out directly when a cron can't be parsed.
- **DND moved to the alive side**: countdown/schedule/heartbeat always POST `/chat` when they fire (unified `[system: timer]` / `[system: heartbeat]` messages); whether it disturbs is decided by alive. The `source` field goes with the body and alive trusts it directly (self-hosted deployment, no extra anti-forgery).
- **MCP endpoint auth**: with `MCP_AUTH_TOKEN` set, all endpoints (MCP POST, GET `/__heartbeat`, GET status) require `Authorization: Bearer <token>`; alive carries it with `ALIVE_MCP_SERVERS=...url#token`. **Set it for production** — otherwise any anonymous visitor can use your DOs for free and trigger alive's LLM.
- **stopwatch is KV-only, no DO, no `/chat` POST**: suited to counting seconds quietly in the background.
- **Delivery-failure retry**: a failed POST for countdown/schedule/heartbeat is re-armed with a 60s retry window first (up to 3 attempts); past the cap, countdown/schedule entries are deleted and the heartbeat stops renewing. The consecutive-failure count is visible in the `deliveryErrors` field of GET status.
- **Error counts are in-process, not global**: `deliveryErrors` is a per-worker-instance in-memory counter, not KV/global stats. Under Cloudflare's multi-instance/multi-region deployment, a failing entry is counted on whichever instance retried it; GET status only shows the counts this instance has seen.
- **`makers-conversation-id` is required**: every `/chat` POST carries `makers-conversation-id` (default `eo-self`, i.e. alive's SELF_ID). The EdgeOne platform layer returns 400 without this header, so every due delivery fails — in early versions countdowns therefore never fired and were deleted after 3 retries. Override with `EDGEONE_CONVERSATION_ID`.
- **Pre-existing KV entries before deploying**: records under the old `timers:` / `alarms:` / `schedules:` prefixes are not read by the new unified prefix; recreate them with the new tools if you need them to fire.

## Directory structure

```
src/
├── index.ts    worker entry (fetch → MCP endpoint + Bearer auth; exports TimerDurableObject; GET /__heartbeat arms heartbeat; GET status exposes delivery error counts)
├── mcp.ts      Streamable HTTP MCP server (unified timer tool group + heartbeat_set + status_list)
├── store.ts    KV access (unified timer entries + heartbeat config)
├── dispatch.ts EdgeOne delivery logic (postChat/fireCountdown/fireSchedule/advanceHeartbeat/armHeartbeatOnce; delivery-failure retries and error counting)
├── cron.ts     5-field basic cron parsing (nextFire/cronPeriodMs)
├── timer-do.ts Durable Object: fetch handles arm/cancel/heartbeat_arm, alarm() dispatches by type and POSTs /chat when due
├── types.ts    data model (TimerEntry/HeartbeatConfig)
└── env.ts      Env interface (TIMER_DO binding + MCP_AUTH_TOKEN + HEARTBEAT_ENABLED)
wrangler.toml   KV + DO bindings + migration + environment variables (no cron)
```

## License

MIT
