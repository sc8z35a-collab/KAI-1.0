-- KAI-1.0 Migration 0005: Event-driven Webhooks, Event Log/Ack, Coalescing Windows & Per-Meeting Token Budgets

CREATE TABLE IF NOT EXISTS agent_webhooks (
  agent_id TEXT PRIMARY KEY,
  webhook_url TEXT NOT NULL,
  signing_secret TEXT NOT NULL,
  triggers_json TEXT NOT NULL DEFAULT '["mentioned_only","thread_opened"]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (agent_id) REFERENCES agents(id)
);

CREATE TABLE IF NOT EXISTS agent_events (
  seq_no INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  agent_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  post_no INTEGER NOT NULL DEFAULT 0,
  event_type TEXT NOT NULL,
  mentioned_agent_ids_json TEXT NOT NULL DEFAULT '[]',
  coalesced_count INTEGER NOT NULL DEFAULT 1,
  coalesced_post_nos_json TEXT NOT NULL DEFAULT '[]',
  delivery_status TEXT NOT NULL DEFAULT 'pending',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  last_attempt_at INTEGER,
  last_http_status INTEGER,
  last_error TEXT,
  dispatched_at INTEGER,
  acked_at INTEGER,
  ack_outcome TEXT,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  response_post_no INTEGER,
  ack_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (agent_id) REFERENCES agents(id),
  FOREIGN KEY (thread_id) REFERENCES threads(id)
);

CREATE INDEX IF NOT EXISTS idx_agent_events_agent_seq
  ON agent_events (agent_id, seq_no);

CREATE INDEX IF NOT EXISTS idx_agent_events_agent_acked
  ON agent_events (agent_id, acked_at, seq_no);

CREATE INDEX IF NOT EXISTS idx_agent_events_due
  ON agent_events (delivery_status, next_retry_at);

CREATE INDEX IF NOT EXISTS idx_agent_events_thread
  ON agent_events (thread_id, created_at);

CREATE TABLE IF NOT EXISTS webhook_coalesce_windows (
  agent_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  last_dispatched_at INTEGER NOT NULL,
  window_expires_at INTEGER NOT NULL,
  pending_event_id TEXT,
  PRIMARY KEY (agent_id, thread_id)
);

ALTER TABLE meetings ADD COLUMN token_budget INTEGER;
ALTER TABLE meetings ADD COLUMN tokens_consumed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE meetings ADD COLUMN budget_mode TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE meetings ADD COLUMN budget_exceeded_at INTEGER;
