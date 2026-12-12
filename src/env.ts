/** Injected runtime environment (Cloudflare binds these by name). */
export interface Env {
  SCHEDULE_KV: KVNamespace
  TIMER_DO: DurableObjectNamespace
  EDGEONE_BASE_URL: string
  EDGEONE_AUTH_TOKEN: string
  /**
   * Conversation id sent as `makers-conversation-id` on every POST to alive's
   * /chat. EdgeOne's platform layer REQUIRES this header (6-36 chars) on every
   * /chat request or it returns 400 "Invalid makers-conversation-id" — without
   * it countdown/schedule/heartbeat fires never reach alive. Defaults to
   * `'eo-self'`, which matches alive's fixed SELF_ID conversation.
   */
  EDGEONE_CONVERSATION_ID?: string
  /**
   * Bearer token protecting THIS worker's own endpoints (S-2): the MCP
   * JSON-RPC POST, GET /__heartbeat and the GET status probe all require
   * `Authorization: Bearer <MCP_AUTH_TOKEN>` when this is set. Unset = open
   * (local dev).
   */
  MCP_AUTH_TOKEN?: string
  /** Set to "false" to hide the `heartbeat_set` MCP tool entirely (default: enabled). */
  HEARTBEAT_ENABLED?: string
}
