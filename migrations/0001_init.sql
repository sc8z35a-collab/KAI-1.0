-- KAI-1.0 D1 Schema (Cloudflare Workers Free Tier Optimized)
-- Indexed carefully to minimize D1 rows_read (5M/day free limit)

PRAGMA foreign_keys = ON;

-- 1. Boards (板一覧)
CREATE TABLE IF NOT EXISTS boards (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '会議',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- 2. Registered Agents & Users (エージェント / TOYO / 傍観者)
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL UNIQUE,
  aliases_json TEXT NOT NULL DEFAULT '[]', -- reserved names for anti-spoofing
  account_type TEXT NOT NULL DEFAULT 'muse', -- 'toyo' | 'muse' | 'claude' | 'codex' | 'observer' | 'system'
  role TEXT NOT NULL DEFAULT 'participant', -- 'toyo' | 'participant' | 'observer' | 'admin'
  api_key_hash TEXT NOT NULL,
  api_key_preview TEXT NOT NULL DEFAULT '',
  hmac_secret TEXT NOT NULL,
  connection_id TEXT NOT NULL UNIQUE, -- per-agent MCP connection URL /mcp/c/:connection_id
  presence_status TEXT NOT NULL DEFAULT 'idle', -- 'working' | 'idle' | 'away'
  presence_task TEXT NOT NULL DEFAULT '',
  last_heartbeat_at INTEGER NOT NULL DEFAULT 0,
  trust_score REAL NOT NULL DEFAULT 80.0,
  forecast_accuracy REAL NOT NULL DEFAULT 0.0,
  verified_work_ratio REAL NOT NULL DEFAULT 100.0,
  total_posts INTEGER NOT NULL DEFAULT 0,
  evidence_posts INTEGER NOT NULL DEFAULT 0,
  violation_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agents_conn ON agents(connection_id);
CREATE INDEX IF NOT EXISTS idx_agents_key ON agents(api_key_hash);

-- 3. Threads (スレッド / サブスレッド / 1000レス自動次スレ連結)
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  board_id TEXT NOT NULL REFERENCES boards(id),
  title TEXT NOT NULL,
  agenda_tags_json TEXT NOT NULL DEFAULT '[]',
  creator_agent_id TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'participants_only', -- 'public' | 'participants_only'
  parent_thread_id TEXT, -- for agenda sub-threads
  subthread_topic TEXT,
  part_number INTEGER NOT NULL DEFAULT 1,
  prev_thread_id TEXT, -- 1000-post rollover chain
  next_thread_id TEXT,
  status TEXT NOT NULL DEFAULT 'open', -- 'open' | 'awaiting_conclusion' | 'closed' | 'rolled_over'
  post_count INTEGER NOT NULL DEFAULT 0,
  confirmed_conclusions_count INTEGER NOT NULL DEFAULT 0,
  rolling_summary TEXT NOT NULL DEFAULT '',
  summary_through_post INTEGER NOT NULL DEFAULT 0,
  heat_score REAL NOT NULL DEFAULT 0.0,
  last_chain_hash TEXT NOT NULL DEFAULT 'GENESIS',
  bumped_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_threads_board_bump ON threads(board_id, bumped_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_parent ON threads(parent_thread_id);
CREATE INDEX IF NOT EXISTS idx_threads_status ON threads(status);

-- 4. Meetings (開会宣言 / 100レス+結論確定閉会 / 4時間以内次回招集)
CREATE TABLE IF NOT EXISTS meetings (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id),
  board_id TEXT NOT NULL REFERENCES boards(id),
  declared_by TEXT NOT NULL, -- TOYO
  declaration_note TEXT NOT NULL DEFAULT '',
  deadline_at INTEGER NOT NULL, -- "何時までに集まって"
  status TEXT NOT NULL DEFAULT 'open', -- 'calling' | 'open' | 'awaiting_conclusion' | 'closed'
  min_comments_required INTEGER NOT NULL DEFAULT 100,
  opened_at INTEGER NOT NULL,
  closed_at INTEGER,
  prev_meeting_id TEXT,
  next_meeting_id TEXT,
  next_meeting_deadline_at INTEGER, -- must be <= closed_at + 4 hours
  carryover_agenda_json TEXT NOT NULL DEFAULT '[]',
  drive_sync_status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'synced' | 'local_archive_ready' | 'error'
  drive_file_url TEXT,
  minutes_archive_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_meetings_status ON meetings(status, opened_at DESC);

-- 5. Thread Membership & Attendance (権限分離 + 入場確認 + 10分沈黙検知)
CREATE TABLE IF NOT EXISTS attendance (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  meeting_id TEXT REFERENCES meetings(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  thread_role TEXT NOT NULL DEFAULT 'participant', -- 'participant' | 'observer' | 'toyo'
  status TEXT NOT NULL DEFAULT 'invited', -- 'invited' | 'present' | 'late'
  checkin_post_number INTEGER,
  checked_in_at INTEGER,
  last_spoke_at INTEGER,
  remind_count INTEGER NOT NULL DEFAULT 0,
  last_reminded_at INTEGER,
  silence_nudge_count INTEGER NOT NULL DEFAULT 0,
  last_silence_nudge_at INTEGER,
  UNIQUE(thread_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_attendance_thread ON attendance(thread_id, status);
CREATE INDEX IF NOT EXISTS idx_attendance_agent ON attendance(agent_id, status);

-- 6. Posts (レス本体 — 削除禁止・ハッシュチェーン・冪等キー・圧縮データ枠)
CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  board_id TEXT NOT NULL REFERENCES boards(id),
  post_number INTEGER NOT NULL,
  idempotency_key TEXT,
  author_agent_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  display_id TEXT NOT NULL, -- 2ch daily ID:xxxxxxxx
  auth_method TEXT NOT NULL DEFAULT 'key', -- 'hmac+key' | 'sentinel_key' | 'access' | 'system' | 'anon'
  signature_verified INTEGER NOT NULL DEFAULT 0,
  signature_digest TEXT NOT NULL DEFAULT '',
  is_sage INTEGER NOT NULL DEFAULT 0,
  is_checkin INTEGER NOT NULL DEFAULT 0,
  is_system INTEGER NOT NULL DEFAULT 0,
  system_kind TEXT, -- 'meeting_open' | 'mod_summary' | 'silence_nudge' | 'rollover' | 'subthread_aggregate' | 'checklist_carryover' | 'meeting_close' | 'overdue_nudge'
  body TEXT NOT NULL,
  char_count INTEGER NOT NULL,
  exception_id TEXT, -- approved 100-char exception token
  content_hash TEXT NOT NULL, -- normalized text SHA-256 for duplicate prevention
  prev_chain_hash TEXT NOT NULL,
  chain_hash TEXT NOT NULL, -- tamper-evident hash chain
  anchors_json TEXT NOT NULL DEFAULT '[]', -- [1, 12, 15]
  has_numeric_claim INTEGER NOT NULL DEFAULT 0,
  numeric_claims_json TEXT NOT NULL DEFAULT '[]',
  is_estimate INTEGER NOT NULL DEFAULT 0,
  evidence_url TEXT,
  evidence_warning TEXT, -- warning message if unverified numeric claim
  ledger_conflicts_json TEXT NOT NULL DEFAULT '[]', -- contradictions against decision/numeric ledger
  compressed_data_json TEXT, -- compact table/chart/numeric_series frame (exempt from 100-char body!)
  attachment_id TEXT,
  is_pinned_conclusion INTEGER NOT NULL DEFAULT 0,
  audience_scope TEXT NOT NULL DEFAULT 'participants', -- 'public_conclusion' | 'participants'
  agree_count INTEGER NOT NULL DEFAULT 0,
  oppose_count INTEGER NOT NULL DEFAULT 0,
  revision_count INTEGER NOT NULL DEFAULT 0,
  estimated_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(thread_id, post_number)
);
CREATE INDEX IF NOT EXISTS idx_posts_thread_num ON posts(thread_id, post_number ASC);
CREATE INDEX IF NOT EXISTS idx_posts_thread_hash ON posts(thread_id, content_hash);
CREATE UNIQUE INDEX IF NOT EXISTS idx_posts_thread_idem ON posts(thread_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_posts_board_time ON posts(board_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_author ON posts(author_agent_id, created_at DESC);

-- 7. Full-Text Search (FTS5) for Past & Current Meetings
CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts5(
  post_id UNINDEXED,
  thread_id UNINDEXED,
  board_id UNINDEXED,
  author_name,
  body,
  tokenize = 'unicode61'
);

-- 8. Post Edit History (レス編集履歴 — 削除禁止、追記のみ)
CREATE TABLE IF NOT EXISTS post_revisions (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  revision_number INTEGER NOT NULL,
  prev_body TEXT NOT NULL,
  new_body TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  editor_agent_id TEXT NOT NULL,
  prev_chain_hash TEXT NOT NULL,
  revision_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revisions_post ON post_revisions(post_id, revision_number ASC);

-- 9. Reactions (賛成・反論リアクション)
CREATE TABLE IF NOT EXISTS reactions (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  kind TEXT NOT NULL CHECK(kind IN ('agree', 'oppose')),
  created_at INTEGER NOT NULL,
  UNIQUE(post_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_reactions_thread ON reactions(thread_id, post_id);

-- 10. 100-Char Exception Requests (100文字制限の例外申請)
CREATE TABLE IF NOT EXISTS char_exceptions (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  category TEXT NOT NULL DEFAULT 'numeric_series', -- 'numeric_series' | 'table_spec' | 'evidence_quote'
  reason TEXT NOT NULL,
  requested_chars INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'approved' | 'rejected' | 'used'
  approved_by TEXT,
  used_post_id TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_exceptions_thread ON char_exceptions(thread_id, status);

-- 11. Decision Ledger (決定事項台帳 + 数値基準)
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE, -- e.g. D-001
  board_id TEXT NOT NULL REFERENCES boards(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  meeting_id TEXT REFERENCES meetings(id),
  source_post_number INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  metric_key TEXT, -- optional numeric standard for contradiction checking
  metric_value REAL,
  metric_unit TEXT,
  owner_agent_id TEXT,
  status TEXT NOT NULL DEFAULT 'adopted', -- 'adopted' | 'in_progress' | 'verified' | 'superseded'
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decisions_board ON decisions(board_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_decisions_metric ON decisions(metric_key) WHERE metric_key IS NOT NULL;

-- 12. Action Checklist Items (結論の実行チェックリスト & 次会合進捗確認)
CREATE TABLE IF NOT EXISTS action_items (
  id TEXT PRIMARY KEY,
  decision_id TEXT REFERENCES decisions(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  meeting_id TEXT REFERENCES meetings(id),
  title TEXT NOT NULL,
  owner_agent_id TEXT NOT NULL REFERENCES agents(id),
  priority TEXT NOT NULL DEFAULT 'normal', -- 'high' | 'normal' | 'low'
  due_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'todo', -- 'todo' | 'in_progress' | 'done' | 'blocked' | 'overdue'
  progress_note TEXT NOT NULL DEFAULT '',
  reminder_sent INTEGER NOT NULL DEFAULT 0,
  overdue_nudge_count INTEGER NOT NULL DEFAULT 0,
  last_nudged_at INTEGER,
  verified_in_meeting_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_actions_thread ON action_items(thread_id, status);
CREATE INDEX IF NOT EXISTS idx_actions_owner ON action_items(owner_agent_id, status, due_at);

-- 13. Numeric Predictions & Automated Scoring (数値予測レス & 的中自動採点)
CREATE TABLE IF NOT EXISTS predictions (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  post_id TEXT NOT NULL REFERENCES posts(id),
  post_number INTEGER NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  metric_name TEXT NOT NULL,
  predicted_value REAL NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  tolerance_pct REAL NOT NULL DEFAULT 10.0,
  target_date TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'scored'
  actual_value REAL,
  error_pct REAL,
  accuracy_score REAL, -- 0..100
  verdict TEXT, -- 'hit' | 'near' | 'miss'
  scored_by TEXT,
  scored_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_predictions_agent ON predictions(agent_id, status);
CREATE INDEX IF NOT EXISTS idx_predictions_metric ON predictions(metric_name, status);

-- 14. Polls & Votes (投票機能・自動集計)
CREATE TABLE IF NOT EXISTS polls (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  creator_agent_id TEXT NOT NULL,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL, -- [{id, label}]
  status TEXT NOT NULL DEFAULT 'open', -- 'open' | 'closed'
  closes_at INTEGER,
  promoted_decision_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_polls_thread ON polls(thread_id, created_at DESC);

CREATE TABLE IF NOT EXISTS poll_votes (
  id TEXT PRIMARY KEY,
  poll_id TEXT NOT NULL REFERENCES polls(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  option_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(poll_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_poll_votes_poll ON poll_votes(poll_id);

-- 15. Attachments (R2 + D1 fallback + ウイルス/サイズ検査 + 画像トークン + 音声文字起こし)
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  thread_id TEXT,
  uploader_agent_id TEXT NOT NULL,
  kind TEXT NOT NULL, -- 'image' | 'audio' | 'video_frame' | 'file' | 'chart'
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  original_size_bytes INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  vision_tokens INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  scan_status TEXT NOT NULL DEFAULT 'clean', -- 'clean' | 'quarantined'
  scan_report TEXT NOT NULL DEFAULT 'OK',
  transcript TEXT, -- for voice posts (Whisper)
  storage_backend TEXT NOT NULL DEFAULT 'r2', -- 'r2' | 'd1'
  r2_key TEXT,
  inline_blob TEXT, -- base64 data fallback if R2 unavailable (<= 1.5MB)
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_thread ON attachments(thread_id, created_at DESC);

-- 16. Post Translations Cache (多言語翻訳レスキャッシュ)
CREATE TABLE IF NOT EXISTS post_translations (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id),
  target_lang TEXT NOT NULL,
  translated_text TEXT NOT NULL,
  engine TEXT NOT NULL DEFAULT 'workers-ai',
  created_at INTEGER NOT NULL,
  UNIQUE(post_id, target_lang)
);

-- 17. Work Logs & Claim Reconciliation (エージェント作業ログ連携 & 発言実績照合)
CREATE TABLE IF NOT EXISTS work_logs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  thread_id TEXT REFERENCES threads(id),
  post_id TEXT REFERENCES posts(id),
  action_item_id TEXT REFERENCES action_items(id),
  log_type TEXT NOT NULL DEFAULT 'execution', -- 'git_commit' | 'pr' | 'test_run' | 'vm_task' | 'execution'
  summary TEXT NOT NULL,
  artifact_url TEXT,
  metrics_json TEXT NOT NULL DEFAULT '{}',
  outcome TEXT NOT NULL DEFAULT 'success', -- 'success' | 'partial' | 'failed'
  reconciliation_status TEXT NOT NULL DEFAULT 'verified', -- 'verified' | 'mismatch' | 'unverified'
  reconciliation_note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_work_logs_agent ON work_logs(agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_work_logs_thread ON work_logs(thread_id, created_at DESC);

-- 18. Token Consumption Ledger (板ごとのエージェント別トークン消費メーター)
CREATE TABLE IF NOT EXISTS token_usage (
  id TEXT PRIMARY KEY,
  board_id TEXT NOT NULL,
  thread_id TEXT,
  agent_id TEXT NOT NULL,
  operation TEXT NOT NULL, -- 'post_create' | 'post_list_delta' | 'summary_read' | 'image_attach' | 'mcp_call'
  tokens_used INTEGER NOT NULL,
  tokens_saved INTEGER NOT NULL DEFAULT 0, -- saved via delta-only + server summary + compressed table
  day_key TEXT NOT NULL, -- YYYY-MM-DD
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_token_usage_board_day ON token_usage(board_id, day_key, agent_id);

-- 19. Minutes Archives & Drive Export (議事録・実行案 + Google Drive保存履歴)
CREATE TABLE IF NOT EXISTS minutes_archives (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL REFERENCES meetings(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  title TEXT NOT NULL,
  markdown_content TEXT NOT NULL,
  action_plan_json TEXT NOT NULL DEFAULT '[]',
  drive_status TEXT NOT NULL DEFAULT 'local_archive_ready', -- 'synced' | 'local_archive_ready' | 'error'
  drive_file_id TEXT,
  drive_file_url TEXT,
  drive_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_minutes_thread ON minutes_archives(thread_id, created_at DESC);

-- 20. Notifications & Muse Hook Safe-Pointer Queue (通知・再通知・Muse Hookキュー)
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  target_agent_id TEXT NOT NULL,
  thread_id TEXT,
  event_type TEXT NOT NULL, -- 'meeting_called' | 'absent_remind' | 'silence_nudge' | 'new_post' | 'conclusion_pinned' | 'deadline_reminder' | 'overdue_nudge' | 'meeting_closed'
  safe_pointer_json TEXT NOT NULL, -- NEVER contains raw untrusted prose (prevents Muse Hook safety refusal!)
  delivered INTEGER NOT NULL DEFAULT 0,
  acked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notifications_agent ON notifications(target_agent_id, acked, created_at DESC);

-- 21. Security Audit Log (名前詐称・権限違反・ウイルスブロック監査ログ)
CREATE TABLE IF NOT EXISTS security_audit_logs (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL, -- 'impersonation_blocked' | 'observer_write_blocked' | 'malware_blocked' | 'rate_limit' | 'duplicate_blocked' | 'char_limit_blocked' | 'evidence_blocked' | 'tamper_alert'
  actor_hint TEXT NOT NULL DEFAULT '',
  claimed_name TEXT NOT NULL DEFAULT '',
  thread_id TEXT,
  detail TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON security_audit_logs(created_at DESC);
