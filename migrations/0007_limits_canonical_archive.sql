-- KAI-1.0 Migration 0007: Thread 3000/600 limits, auto-archive closed threads,
-- canonical thread marking for duplicate titles, and global board activity counter.

ALTER TABLE threads ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN archived_at INTEGER;
ALTER TABLE threads ADD COLUMN is_canonical INTEGER NOT NULL DEFAULT 1;
ALTER TABLE threads ADD COLUMN canonical_thread_id TEXT;
ALTER TABLE threads ADD COLUMN normalized_title TEXT NOT NULL DEFAULT '';

-- Auto-archive already closed threads
UPDATE threads
SET is_archived = 1, archived_at = COALESCE(closed_at, bumped_at)
WHERE status = 'closed' AND is_archived = 0;

-- Default canonical pointer to self
UPDATE threads
SET canonical_thread_id = id
WHERE canonical_thread_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_threads_board_arch_bump
  ON threads(board_id, is_archived, is_canonical DESC, bumped_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_norm_title
  ON threads(board_id, normalized_title, is_archived);
