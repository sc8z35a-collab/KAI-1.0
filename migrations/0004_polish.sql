-- KAI-1.0 Migration 0004: Waiting-state notifications, invite delivery/read receipts,
-- deadline warning flags, insight clusters, ack-only tracking, and sequence gaps.

-- 1. Attendance invite delivery/read receipts & waiting state
ALTER TABLE attendance ADD COLUMN invited_at INTEGER;
ALTER TABLE attendance ADD COLUMN invite_channel TEXT NOT NULL DEFAULT 'ws_hook';
ALTER TABLE attendance ADD COLUMN delivered_at INTEGER;
ALTER TABLE attendance ADD COLUMN read_at INTEGER;
ALTER TABLE attendance ADD COLUMN read_through_post INTEGER NOT NULL DEFAULT 0;
ALTER TABLE attendance ADD COLUMN waiting_for_agent_id TEXT;
ALTER TABLE attendance ADD COLUMN waiting_reason TEXT;
ALTER TABLE attendance ADD COLUMN waiting_since INTEGER;

-- 2. Idempotent deadline warning flags
ALTER TABLE meetings ADD COLUMN warn_10m_sent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE meetings ADD COLUMN warn_3m_sent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE meetings ADD COLUMN warn_1m_sent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE meetings ADD COLUMN warn_overdue_sent INTEGER NOT NULL DEFAULT 0;

-- 3. Cached insight clusters on thread
ALTER TABLE threads ADD COLUMN insight_clusters_json TEXT NOT NULL DEFAULT '[]';

-- 4. Ack-only marker & sequence gap metadata on posts
ALTER TABLE posts ADD COLUMN is_ack_only INTEGER NOT NULL DEFAULT 0;
ALTER TABLE posts ADD COLUMN seq_gap_from_prev INTEGER NOT NULL DEFAULT 0;

-- 5. Directed Waiting Requests (tracks who is waiting on whose confirmation/reply)
CREATE TABLE IF NOT EXISTS waiting_requests (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  requester_agent_id TEXT NOT NULL,
  target_agent_id TEXT NOT NULL,
  post_id TEXT,
  post_number INTEGER,
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  last_notified_at INTEGER,
  resolved_at INTEGER,
  resolved_by_post_number INTEGER
);
CREATE INDEX IF NOT EXISTS idx_waiting_target ON waiting_requests(target_agent_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_waiting_thread ON waiting_requests(thread_id, status);
