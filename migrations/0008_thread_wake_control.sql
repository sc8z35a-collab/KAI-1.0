-- KAI-1.0 Migration 0008: 2-Post Batch Wake, Per-Thread Wake Caps, Selectable Targets & Latency Indexes

ALTER TABLE threads ADD COLUMN wake_batch_size INTEGER NOT NULL DEFAULT 2;
ALTER TABLE threads ADD COLUMN max_ai_wakes INTEGER;
ALTER TABLE threads ADD COLUMN ai_wakes_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN wake_target_agent_ids_json TEXT;

ALTER TABLE agent_events ADD COLUMN post_no_start INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_events ADD COLUMN post_no_end INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS webhook_new_post_buffers (
  agent_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  pending_count INTEGER NOT NULL DEFAULT 0,
  range_start INTEGER NOT NULL DEFAULT 0,
  range_end INTEGER NOT NULL DEFAULT 0,
  event_type TEXT NOT NULL DEFAULT 'all_posts',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, thread_id),
  FOREIGN KEY (agent_id) REFERENCES agents(id),
  FOREIGN KEY (thread_id) REFERENCES threads(id)
);

CREATE INDEX IF NOT EXISTS idx_webhook_buffers_thread
  ON webhook_new_post_buffers(thread_id, agent_id);

CREATE INDEX IF NOT EXISTS idx_posts_thread_author_num
  ON posts(thread_id, author_agent_id, post_number DESC);

CREATE INDEX IF NOT EXISTS idx_poll_votes_poll_opt
  ON poll_votes(poll_id, option_id);

CREATE INDEX IF NOT EXISTS idx_decisions_board_sandbox_time
  ON decisions(board_id, is_sandbox, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_waiting_thread_target_status
  ON waiting_requests(thread_id, target_agent_id, status);

CREATE INDEX IF NOT EXISTS idx_threads_board_arch_canon_bump
  ON threads(board_id, is_archived, is_canonical, bumped_at DESC);
