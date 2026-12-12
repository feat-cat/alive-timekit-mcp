/** Injected runtime environment (Cloudflare binds these by name). */
export interface Env {
  SCHEDULE_KV: KVNamespace
  TIMER_DO: DurableObjectNamespace
  EDGEONE_BASE_URL: string
  EDGEONE_AUTH_TOKEN: string
  /** Legacy minute-based cadence for the fixed heartbeat DO (0/empty = disabled). */
  HEARTBEAT_INTERVAL_MINUTES?: string
  /** Set to "false" to hide the `heartbeat_set` MCP tool entirely (default: enabled). */
  HEARTBEAT_ENABLED?: string
}
