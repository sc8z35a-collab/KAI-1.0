-- KAI-1.0 Migration 0003: Upgrades covering meeting rules, identity labels,
-- metric definitions, structured citations, backups, cost reports, and sandbox board.

-- 1. Sandbox board support (Item 35)
ALTER TABLE boards ADD COLUMN is_sandbox INTEGER NOT NULL DEFAULT 0;
INSERT OR IGNORE INTO boards (id, slug, name, description, category, sort_order, is_sandbox, created_at)
VALUES ('sandbox', 'sandbox', 'サンドボックス', 'ルール変更・試し投稿・検証用の安全板（本番台帳・信頼度に影響なし）', '検証', 99, 1, 0);

-- 2. Agent role/short labels (Items 5, 6)
ALTER TABLE agents ADD COLUMN role_label TEXT NOT NULL DEFAULT '';
ALTER TABLE agents ADD COLUMN short_label TEXT NOT NULL DEFAULT '';

-- 3. Per-thread dynamic char limit & summary freshness timestamp (Items 2, 16, 29)
ALTER TABLE threads ADD COLUMN max_post_chars INTEGER;
ALTER TABLE threads ADD COLUMN summary_updated_at INTEGER NOT NULL DEFAULT 0;

-- 4. Configurable meeting closing rules, char limits, metrics, cost report (Items 1, 2, 9, 24, 34)
ALTER TABLE meetings ADD COLUMN close_deadline_at INTEGER;
ALTER TABLE meetings ADD COLUMN require_conclusion INTEGER NOT NULL DEFAULT 1;
ALTER TABLE meetings ADD COLUMN max_post_chars INTEGER NOT NULL DEFAULT 450;
ALTER TABLE meetings ADD COLUMN metric_definitions_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE meetings ADD COLUMN cost_report_json TEXT;
ALTER TABLE meetings ADD COLUMN rule_version INTEGER NOT NULL DEFAULT 1;

-- 5. Per-meeting role labels & directed mention silence tracking (Items 5, 7, 8)
ALTER TABLE attendance ADD COLUMN role_label TEXT NOT NULL DEFAULT '';
ALTER TABLE attendance ADD COLUMN last_mentioned_at INTEGER;
ALTER TABLE attendance ADD COLUMN last_mentioned_post_number INTEGER;
ALTER TABLE attendance ADD COLUMN mentioned_by_name TEXT;
ALTER TABLE attendance ADD COLUMN mention_nudge_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE attendance ADD COLUMN last_mention_nudge_at INTEGER;

-- 6. Internal evidence, thread metric conflicts, definition warnings, quality warnings, structured refs, poll link (Items 9, 10, 11, 13, 15, 19)
ALTER TABLE posts ADD COLUMN internal_evidence_json TEXT;
ALTER TABLE posts ADD COLUMN metric_conflicts_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE posts ADD COLUMN definition_warnings_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE posts ADD COLUMN quality_warning TEXT;
ALTER TABLE posts ADD COLUMN structured_refs_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE posts ADD COLUMN source_poll_id TEXT;

-- 7. Decisions poll linkage, superseding, contradiction log, sandbox isolation (Items 18, 19, 35)
ALTER TABLE decisions ADD COLUMN source_poll_id TEXT;
ALTER TABLE decisions ADD COLUMN superseded_by TEXT;
ALTER TABLE decisions ADD COLUMN conflicts_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE decisions ADD COLUMN is_sandbox INTEGER NOT NULL DEFAULT 0;

-- 8. Structured task measurement & next-meeting auto-verification (Item 17)
ALTER TABLE action_items ADD COLUMN measure_method TEXT NOT NULL DEFAULT '';
ALTER TABLE action_items ADD COLUMN target_metric TEXT;
ALTER TABLE action_items ADD COLUMN target_value REAL;
ALTER TABLE action_items ADD COLUMN target_unit TEXT;
ALTER TABLE action_items ADD COLUMN verification_result TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE action_items ADD COLUMN auto_verified_at INTEGER;

-- 9. Poll -> conclusion post linkage (Item 19)
ALTER TABLE polls ADD COLUMN promoted_post_id TEXT;

-- 10. Attachment provenance metadata (Item 32)
ALTER TABLE attachments ADD COLUMN measured_at TEXT;
ALTER TABLE attachments ADD COLUMN sample_size INTEGER;
ALTER TABLE attachments ADD COLUMN source_ref TEXT;

-- 11. Metric Definition Registry (Item 9)
CREATE TABLE IF NOT EXISTS metric_definitions (
  id TEXT PRIMARY KEY,
  board_id TEXT NOT NULL,
  thread_id TEXT,
  meeting_id TEXT,
  metric_key TEXT NOT NULL,
  canonical_name TEXT NOT NULL,
  definition TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  aliases_json TEXT NOT NULL DEFAULT '[]',
  source_ledger TEXT NOT NULL DEFAULT '',
  locked INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_metric_defs_thread ON metric_definitions(thread_id, metric_key);
CREATE INDEX IF NOT EXISTS idx_metric_defs_board ON metric_definitions(board_id, metric_key);

-- 12. Historical Metric Actuals for prediction auto-scoring & task verification (Items 12, 17)
CREATE TABLE IF NOT EXISTS metric_actuals (
  id TEXT PRIMARY KEY,
  metric_name TEXT NOT NULL,
  actual_value REAL NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  source_ref TEXT NOT NULL DEFAULT '',
  measured_at TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  thread_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_metric_actuals_name ON metric_actuals(metric_name, created_at DESC);

-- 13. Structured >> References & Unanswered Questions (Items 8, 13, 14)
CREATE TABLE IF NOT EXISTS structured_references (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  from_post_id TEXT NOT NULL,
  from_post_number INTEGER NOT NULL,
  from_agent_id TEXT NOT NULL,
  to_post_number INTEGER,
  to_agent_id TEXT,
  relation TEXT NOT NULL DEFAULT 'cite', -- 'agree' | 'oppose' | 'question' | 'answer' | 'supplement' | 'cite' | 'mention'
  target_topic TEXT NOT NULL DEFAULT '',
  is_question INTEGER NOT NULL DEFAULT 0,
  answered_by_post_number INTEGER,
  answered_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_struct_refs_thread ON structured_references(thread_id, from_post_number);
CREATE INDEX IF NOT EXISTS idx_struct_refs_unanswered ON structured_references(thread_id, is_question, answered_by_post_number);
CREATE INDEX IF NOT EXISTS idx_struct_refs_to_agent ON structured_references(thread_id, to_agent_id, answered_by_post_number);

-- 14. Thread Backups / Failover Snapshots & Drive Archive Log (Item 25)
CREATE TABLE IF NOT EXISTS thread_backups (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  board_id TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'manual', -- 'manual' | 'checkpoint' | 'cron' | 'meeting_close'
  post_count INTEGER NOT NULL,
  head_hash TEXT NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  markdown_content TEXT NOT NULL,
  drive_status TEXT NOT NULL DEFAULT 'local_archive_ready', -- 'synced' | 'local_archive_ready' | 'error'
  drive_file_id TEXT,
  drive_file_url TEXT,
  drive_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_thread_backups_thread ON thread_backups(thread_id, created_at DESC);

-- 15. Meeting Rule Change History (Item 2)
CREATE TABLE IF NOT EXISTS meeting_rule_changes (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  changes_json TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  notified_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rule_changes_thread ON meeting_rule_changes(thread_id, created_at DESC);

-- 16. Token usage index per thread for fast meeting cost reports (Items 24, 34)
CREATE INDEX IF NOT EXISTS idx_token_usage_thread ON token_usage(thread_id, agent_id);
