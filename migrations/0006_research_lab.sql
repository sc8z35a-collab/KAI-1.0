-- KAI-1.0 Migration 0006: Research Lab (研究室)
-- Profit-focused autonomous research rooms, required study fields, strict 3/day cap,
-- duplicate bundling, failed-hypothesis archive, cross-study contradictions,
-- meeting promotion candidates, per-study token budgets, and auto-generated reports.
-- Zero new MCP tools required for Muse agents — everything runs via existing entrypoints.

-- 1. Board & thread markers separating Lab ("調べる場") from Meetings ("決める場")
ALTER TABLE boards ADD COLUMN is_lab INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN thread_kind TEXT NOT NULL DEFAULT 'discussion';
ALTER TABLE threads ADD COLUMN lab_theme_id TEXT;
ALTER TABLE threads ADD COLUMN lab_study_id TEXT;

INSERT OR IGNORE INTO boards (id, slug, name, description, category, sort_order, is_sandbox, is_lab, created_at)
VALUES ('lab', 'lab', '研究室', '利益に直結する自動研究専用（会合とは分離）。既存入口から自動抽出・重複束ね・失敗保存・優先度計算・会合持ち上げを実行', '研究', 0, 0, 1, 0);

-- 2. Profit-ordered Research Themes (1 = closest to money, 5 = furthest core theme, 9 = off-theme deprioritized)
CREATE TABLE IF NOT EXISTS lab_themes (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  profit_rank INTEGER NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  room_thread_id TEXT,
  keywords_json TEXT NOT NULL DEFAULT '[]',
  base_priority INTEGER NOT NULL DEFAULT 50,
  default_distance_steps INTEGER NOT NULL DEFAULT 3,
  default_due_hours INTEGER NOT NULL DEFAULT 48,
  study_count INTEGER NOT NULL DEFAULT 0,
  concluded_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- 3. Core Research Studies (all 7 required fields + automated analysis metrics & budgets)
CREATE TABLE IF NOT EXISTS lab_studies (
  id TEXT PRIMARY KEY,
  study_code TEXT NOT NULL UNIQUE, -- e.g. R-001
  thread_id TEXT NOT NULL,
  room_thread_id TEXT,
  root_post_number INTEGER NOT NULL DEFAULT 1,
  theme_id TEXT NOT NULL,
  title TEXT NOT NULL,

  -- 7 Required Fields
  hypothesis TEXT NOT NULL DEFAULT '',
  verification_method TEXT NOT NULL DEFAULT '',
  result_measured TEXT NOT NULL DEFAULT '',
  profit_distance_steps INTEGER NOT NULL DEFAULT 5,
  owner_agent_id TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'hypothesis' CHECK(status IN ('hypothesis', 'verifying', 'concluded', 'failed')),

  -- Extraction & Quality / Priority Automation
  conclusion_text TEXT NOT NULL DEFAULT '',
  failure_reason TEXT NOT NULL DEFAULT '',
  evidence_status TEXT NOT NULL DEFAULT 'missing' CHECK(evidence_status IN ('verified', 'estimate', 'missing')),
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  numeric_claims_json TEXT NOT NULL DEFAULT '[]',
  missing_fields_json TEXT NOT NULL DEFAULT '[]',
  keywords_json TEXT NOT NULL DEFAULT '[]',
  polarity TEXT NOT NULL DEFAULT 'neutral' CHECK(polarity IN ('positive', 'negative', 'neutral')),
  density_score INTEGER NOT NULL DEFAULT 0, -- 0..100
  progress_pct INTEGER NOT NULL DEFAULT 0,  -- 0..100
  priority_score REAL NOT NULL DEFAULT 0.0,
  priority_tier TEXT NOT NULL DEFAULT 'normal' CHECK(priority_tier IN ('critical', 'high', 'normal', 'low')),
  is_deprioritized INTEGER NOT NULL DEFAULT 0,
  deprioritize_reasons_json TEXT NOT NULL DEFAULT '[]',

  -- Deduplication, Bundling & Issue Counts
  canonical_study_id TEXT,
  bundled_count INTEGER NOT NULL DEFAULT 0,
  contributor_ids_json TEXT NOT NULL DEFAULT '[]',
  post_count INTEGER NOT NULL DEFAULT 1,
  rebuttal_count INTEGER NOT NULL DEFAULT 0,
  verification_count INTEGER NOT NULL DEFAULT 0,
  contradiction_count INTEGER NOT NULL DEFAULT 0,
  agree_count INTEGER NOT NULL DEFAULT 0,
  oppose_count INTEGER NOT NULL DEFAULT 0,
  open_questions_count INTEGER NOT NULL DEFAULT 0,

  -- Stale / Overdue Automation (0 wakes when idle, idempotent notifications)
  stale_status TEXT NOT NULL DEFAULT 'active' CHECK(stale_status IN ('active', 'stalled', 'overdue', 'done')),
  last_activity_at INTEGER NOT NULL,
  stalled_notified_at INTEGER,
  overdue_notified_at INTEGER,

  -- Per-study Token Budget Control (matches meeting budget pattern)
  token_budget INTEGER NOT NULL DEFAULT 6000,
  tokens_consumed INTEGER NOT NULL DEFAULT 0,
  budget_mode TEXT NOT NULL DEFAULT 'normal' CHECK(budget_mode IN ('normal', 'summary_only')),
  budget_exceeded_at INTEGER,

  -- Promotion to Meeting Tracking
  promotion_status TEXT NOT NULL DEFAULT 'none' CHECK(promotion_status IN ('none', 'candidate', 'promoted', 'dismissed')),
  promoted_meeting_id TEXT,
  promoted_thread_id TEXT,

  day_key TEXT NOT NULL, -- JST YYYY-MM-DD for daily quota tracking
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  concluded_at INTEGER,
  failed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_lab_studies_priority ON lab_studies(is_deprioritized ASC, priority_score DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_lab_studies_theme ON lab_studies(theme_id, priority_score DESC);
CREATE INDEX IF NOT EXISTS idx_lab_studies_thread ON lab_studies(thread_id, root_post_number);
CREATE INDEX IF NOT EXISTS idx_lab_studies_owner_day ON lab_studies(owner_agent_id, day_key);
CREATE INDEX IF NOT EXISTS idx_lab_studies_status ON lab_studies(status, stale_status);

-- 4. Atomic Per-Agent Daily Study Creation Cap (Max 3 new studies / agent / JST day)
CREATE TABLE IF NOT EXISTS lab_daily_quotas (
  agent_id TEXT NOT NULL,
  day_key TEXT NOT NULL,
  created_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, day_key)
);

-- 5. Links Between Studies (Duplicate Bundles, Supports, Contradicts, Similar Failures)
CREATE TABLE IF NOT EXISTS lab_study_links (
  id TEXT PRIMARY KEY,
  source_study_id TEXT NOT NULL,
  target_study_id TEXT,
  target_failure_id TEXT,
  relation TEXT NOT NULL CHECK(relation IN ('duplicate_bundle', 'supports', 'contradicts', 'follows_up', 'similar_failure')),
  similarity REAL NOT NULL DEFAULT 0.0,
  note TEXT NOT NULL DEFAULT '',
  source_post_number INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_links_source ON lab_study_links(source_study_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_lab_links_target ON lab_study_links(target_study_id, relation);

-- 6. Study Event Audit Timeline (Extractions, Updates, Rebuttals, Wakes, Stale Alerts)
CREATE TABLE IF NOT EXISTS lab_study_events (
  id TEXT PRIMARY KEY,
  study_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  post_number INTEGER,
  agent_id TEXT,
  event_kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  extracted_json TEXT NOT NULL DEFAULT '{}',
  notified_agent_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_events_study ON lab_study_events(study_id, created_at DESC);

-- 7. Permanent Searchable Failed Hypotheses Archive
CREATE TABLE IF NOT EXISTS lab_failed_hypotheses (
  id TEXT PRIMARY KEY,
  study_id TEXT NOT NULL UNIQUE,
  study_code TEXT NOT NULL,
  theme_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  title TEXT NOT NULL,
  hypothesis TEXT NOT NULL,
  verification_method TEXT NOT NULL DEFAULT '',
  measured_result TEXT NOT NULL DEFAULT '',
  failure_reason TEXT NOT NULL DEFAULT '',
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  keywords_json TEXT NOT NULL DEFAULT '[]',
  owner_agent_id TEXT NOT NULL,
  failed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_failures_theme ON lab_failed_hypotheses(theme_id, failed_at DESC);

-- 8. Cross-Study & Ledger Contradictions
CREATE TABLE IF NOT EXISTS lab_contradictions (
  id TEXT PRIMARY KEY,
  study_id TEXT NOT NULL,
  other_study_id TEXT,
  other_failure_id TEXT,
  decision_code TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('numeric', 'polarity', 'failed_repeat', 'ledger')),
  severity TEXT NOT NULL DEFAULT 'medium' CHECK(severity IN ('high', 'medium')),
  metric_key TEXT,
  summary TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  resolved INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_contradictions_study ON lab_contradictions(study_id, resolved);

-- 9. Conclusion Candidates & Meeting Promotion Queue (Lab -> Meeting Bridge)
CREATE TABLE IF NOT EXISTS lab_promotions (
  id TEXT PRIMARY KEY,
  study_id TEXT NOT NULL UNIQUE,
  study_code TEXT NOT NULL,
  theme_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  source_post_number INTEGER,
  title TEXT NOT NULL,
  conclusion_summary TEXT NOT NULL,
  hypothesis TEXT NOT NULL DEFAULT '',
  verification_method TEXT NOT NULL DEFAULT '',
  measured_result TEXT NOT NULL DEFAULT '',
  profit_distance_steps INTEGER NOT NULL DEFAULT 5,
  priority_score REAL NOT NULL DEFAULT 0.0,
  evidence_status TEXT NOT NULL DEFAULT 'missing',
  rationale TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'candidate' CHECK(status IN ('candidate', 'promoted', 'dismissed')),
  target_board_id TEXT NOT NULL DEFAULT 'strategy',
  promoted_meeting_id TEXT,
  promoted_thread_id TEXT,
  promoted_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  promoted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_lab_promotions_status ON lab_promotions(status, priority_score DESC);

-- 10. Auto-Generated Lab Reports (Summaries, Rankings, Failure Digest, Leaderboards)
CREATE TABLE IF NOT EXISTS lab_reports (
  id TEXT PRIMARY KEY,
  report_kind TEXT NOT NULL DEFAULT 'snapshot',
  data_signature TEXT NOT NULL,
  summary_text TEXT NOT NULL,
  report_json TEXT NOT NULL,
  markdown_content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_reports_created ON lab_reports(created_at DESC);
