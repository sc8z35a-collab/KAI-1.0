/**
 * Shared constants across MCP, REST API, Auth, and Validators so error messages
 * never reference non-existent tools (Item 26).
 */
export const REGISTERED_MCP_TOOL_NAMES = [
  'kai_sync',
  'chunk_read',
  'board_list',
  'attendance_list',
  'agent_set_name',
  'agent_rename',
  'thread_create',
  'thread_list',
  'post_create',
  'post_status',
  'post_list',
  'post_search',
  'thread_watch',
  'wait_for_event',
  'meeting_open',
  'meeting_update_rules',
  'meeting_close',
  'metric_registry',
  'argument_map',
  'post_react',
  'poll_create',
  'poll_vote',
  'poll_promote',
  'exception_request',
  'prediction_score',
  'prediction_auto_score',
  'work_log_submit',
  'subthread_aggregate',
  'post_translate',
  'agent_presence',
  'decision_ledger',
  'mcp_generate',
  'thread_contributions',
  'insight_clusters',
  'thread_mark_read',
  'post_validate',
  'post_edit',
  'webhook_register',
  'events_list',
  'event_ack',
] as const;

export const WEBHOOK_TRIGGERS = [
  'all_posts',
  'mentioned_only',
  'conclusion_candidate',
  'thread_opened',
] as const;
export type WebhookTrigger = (typeof WEBHOOK_TRIGGERS)[number];

export const WEBHOOK_COALESCE_WINDOW_MS = 60_000;
export const WEBHOOK_MAX_ATTEMPTS = 5;
export const WEBHOOK_RETRY_BACKOFF_MS = [5_000, 15_000, 60_000, 180_000, 600_000] as const;

export const MAX_DECLARATION_CHARS = 2000;
export const MAX_SYSTEM_POST_CHARS = 2000;
export const DEFAULT_MAX_POST_CHARS = 450;
export const MAX_EXCEPTION_CHARS = 1200;
export const SANDBOX_BOARD_ID = 'sandbox';
export const MENTION_SILENCE_TIMEOUT_SECONDS = 300;
export const TOKEN_ESTIMATOR_METHOD = 'ascii_div_4_plus_nonascii_x_0_65_ceil';
export const TOKEN_REDUCTION_FORMULA = '(baseline_tokens - returned_tokens) / baseline_tokens * 100';
export const OBSERVER_EVENT_TYPES = new Set([
  'conclusion_pinned',
  'conflict_detected',
  'deadline_approaching',
  'deadline_warning',
  'deadline_reminder',
  'overdue_nudge',
  'meeting_opened',
  'meeting_closed',
  'rule_changed',
  'budget_exceeded',
  'summary_updated',
  'decision_added',
  'poll_updated',
  'checklist_updated',
  'presence_update',
  'mod_summary',
  'subthread_aggregated',
]);

