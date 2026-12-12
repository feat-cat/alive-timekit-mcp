# cf-mcp — CF-side scheduler center for alive

给 alive 提供"时间观念"的 **Cloudflare Workers** 调度中心。alive 本体跑在 EdgeOne，
靠 CF 的 **Durable Object Alarms** 做定时/闹钟/免打扰的调度，绕开 EdgeOne 免费版
"cron 最小间隔 1 天"的限制。

## 它做什么

| 能力 | 机制 |
|---|---|
| **countdown 倒计时** | MCP `timer_create(type=countdown)` 写到本服务 KV；对应一个 DO 实例，`setAlarm(dueAt)` 精确到毫秒触发，到点 POST alive 的 `/chat`（`[system: timer]` 消息 + `source: 'timer'`）并删记录 |
| **schedule 周期定时** | `timer_create(type=schedule)` 存 5 段 cron；到点 POST `/chat`（`source: 'timer'`）并按 cron 算下次触发、DO 续期 |
| **stopwatch 秒表** | 纯 KV 正着计秒（startAt+accumulatedMs+state），不上 DO、不 POST `/chat`，只接受 note |
| **heartbeat 心跳** | 固定 DO 实例（`idFromName("heartbeat")`）到点 POST alive 的 `/chat`（`[system: heartbeat]` 消息 + `source: 'heartbeat'`），按 `heartbeat_set` 的 cron 续期 |
| **免打扰 / DND** | 已移到 alive 侧（本服务不再判断）；countdown/schedule/heartbeat 到点一律 POST `/chat`，请求体带 `source` 字段（`'timer'` / `'heartbeat'`），是否打扰由 alive 判断 |

## 架构

```
CF (cf-mcp, 本仓库)                  EdgeOne (alive 本体)
┌──────────────────────┐            ┌───────────────────────┐
│ fetch()  MCP 端点      │◄──MCP───   │ alive 的 _mcp 客户端    │
│   统一 timer 工具组     │            │ (ALIVE_MCP_SERVERS 指向) │
│   timer_create/start/ │            │                        │
│   pause/reset/status/ │──HTTP──→   │ /chat（timer/heartbeat）│
│   cancel + heartbeat  │            │ 记忆/对话/上下文/DND判断 │
│ Durable Object alarms  │            │                        │
│   setAlarm → alarm()   │            │                        │
└──────────────────────┘            └───────────────────────┘
```

- **KV 是单一事实来源**：所有统一 timer 条目（`timers/<id>`）和 heartbeat 配置存在 `SCHEDULE_KV`；`timer_status`/`status_list` 直接读 KV。
- **DO 只做"定时触发"角色**：countdown/schedule 各对应一个 DO 实例
  （`TIMER_DO.idFromName(entry.id)`），DO storage 不存业务数据，只负责
  `setAlarm(dueAt)` → 到点 `alarm()` 被调用。stopwatch 不上 DO。
- **`alarm()` 触发流程**：读 KV 里的条目 → 按 type 分发 → countdown POST `/chat` 后删 KV 并**绝不 setAlarm 下一个**；schedule POST `/chat` 后按 cron 重算下次并续期；heartbeat DO 同理续期。
- **无 Cron Trigger**：`wrangler.toml` 里已删除 `[triggers] crons`，彻底零空转。

## MCP 工具（给 alive 用）

统一 timer 工具组（一个 id 贯穿三种类型，id 唯一，只属于一种 type）：

- `timer_create` — 建条目。`type` 必填：`countdown`（给 dueAt 或 delaySeconds，到点 POST /chat 后删）、`schedule`（给 5 段 cron，到点 POST /chat 并按 cron 续期）、`stopwatch`（纯 KV 正着计秒表，不 POST /chat；传时间参数报错）。返回生成的 id。
- `timer_start` — 仅 stopwatch：暂停/停止 → 运行。
- `timer_pause` — 仅 stopwatch：运行 → 暂停（累计秒数）。
- `timer_reset` — stopwatch（清零停止态）/ countdown（删 DO alarm + 重置）；schedule 报错。
- `timer_status` — 查询，可按 `type` 筛选（不传=全部）：id、type、状态、剩余时间/累计秒数。
- `timer_cancel` — 通用取消：任意 id（countdown/schedule 删 KV + DO deleteAlarm；stopwatch 删 KV）。

独立 heartbeat：

- `heartbeat_set` — 设周期性 heartbeat（5 段 cron，周期须 >= 1 周）；到点 POST /chat 固定 heartbeat 消息并续期。`HEARTBEAT_ENABLED=false`（或 `HEARTBEAT_INTERVAL_MINUTES=0`）时不显示此工具。

- `status_list` — 列出所有 timer 条目（countdown/schedule/stopwatch），不含免打扰（dnd 已移到 alive 侧）。

> 注：旧工具 `timer_set` / `alarm_set` / `schedule_set` / `dnd_set` / `dnd_clear` / `dnd_get` 已移除/改名，由上面统一工具组取代。dnd 与 alarm 数据模型/存取函数仍保留在 `types.ts`/`store.ts` 供 alive 侧参考，但不再被任何 MCP 工具暴露。

## 部署

```bash
# 1. 装依赖、起 KV
npm install
npx wrangler kv namespace create SCHEDULE_KV   # 把返回的 id 填进 wrangler.toml

# 2. 设环境变量（EdgeOne 的地址和 token）
npx wrangler secret put EDGEONE_BASE_URL        # 如 https://alive.example.com
npx wrangler secret put EDGEONE_AUTH_TOKEN      # alive /chat 需要的 bearer token

# 3. 本地调试
npm run dev

# 4. 部署（会创建 DO 类迁移 + KV）
npm run deploy

# 5. 部署后武装 heartbeat（一次即可，DO 之后自循环）
curl https://<cf-mcp>.workers.dev/__heartbeat
```

部署后，把返回的 worker URL 填到 alive 的环境变量：
`ALIVE_MCP_SERVERS=https://<cf-mcp>.workers.dev`

## 环境变量

| 变量 | 说明 |
|---|---|
| `SCHEDULE_KV` | KV namespace binding（wrangler.toml 配） |
| `TIMER_DO` | Durable Object binding（wrangler.toml 配，class `TimerDurableObject`） |
| `EDGEONE_BASE_URL` | alive 的 EdgeOne 域名（scheme+host） |
| `EDGEONE_AUTH_TOKEN` | alive `/chat` 的 bearer token（可选） |
| `HEARTBEAT_ENABLED` | 设为 `false` 则不显示 `heartbeat_set` 工具（alive 看不到）。默认空=启用 |
| `HEARTBEAT_INTERVAL_MINUTES` | 旧版分钟节奏（兼容保留）。`0` 也会隐藏 `heartbeat_set` 工具。新的 heartbeat 用 `heartbeat_set` 的 cron 配置 |

## 已知限制

- **schedule/heartbeat 用 5 段基本 cron**：支持 `*`、数字、`*/n`、逗号、`-`（不含秒字段、无 `@daily` 等别名）。无法解析时 `timer_create`/`heartbeat_set` 直接报错。
- **DND 已移到 alive 侧**：countdown/schedule/heartbeat 到点一律 POST `/chat`（统一 `[system: timer]` / `[system: heartbeat]` 消息），是否打扰由 alive 判断。
- **stopwatch 只存 KV、不上 DO、不 POST /chat**：适合后台无压力地计秒。
- **部署前存量 KV 条目**：旧版 `timers:`/`alarms:`/`schedules:` 前缀下的记录不会被新的统一前缀读取，如需触发请用新工具重新创建。

## 目录

```
src/
├── index.ts    worker 入口（fetch → MCP 端点；导出 TimerDurableObject；GET /__heartbeat 武装 heartbeat）
├── mcp.ts      Streamable HTTP MCP server（统一 timer 工具组 + heartbeat_set + status_list）
├── store.ts    KV 存取（统一 timers 条目 + heartbeat 配置；保留旧 dnd/alarm 供参考）
├── dispatch.ts EdgeOne 投递逻辑（postChat/fireCountdown/fireSchedule/advanceHeartbeat/armHeartbeatOnce）
├── cron.ts     5 段基本 cron 解析（nextFire/cronPeriodMs）
├── timer-do.ts Durable Object：fetch 处理 arm/cancel/heartbeat_arm，alarm() 到点按 type 分发 POST /chat
├── types.ts    数据模型（TimerEntry/HeartbeatConfig；保留 DndMask/FireKind 参考）
└── env.ts      Env 接口（含 TIMER_DO binding + HEARTBEAT_ENABLED）
wrangler.toml   KV + DO bindings + migration + 环境变量（无 cron）
```
