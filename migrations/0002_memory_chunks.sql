-- KAI-1.0 Migration 0002: Hierarchical Memory Chunks (O(1) ~2500 tok/turn even at 4,000+ posts)

CREATE TABLE IF NOT EXISTS thread_chunks (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  level INTEGER NOT NULL DEFAULT 1, -- 1 = 20-post chunk summary, 2 = 200-post section summary
  start_post INTEGER NOT NULL,
  end_post INTEGER NOT NULL,
  summary TEXT NOT NULL,
  key_post_numbers_json TEXT NOT NULL DEFAULT '[]',
  estimated_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_chunks_range
  ON thread_chunks(thread_id, level, start_post, end_post);
CREATE INDEX IF NOT EXISTS idx_thread_chunks_thread_level
  ON thread_chunks(thread_id, level, end_post DESC);
