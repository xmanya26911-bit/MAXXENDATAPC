-- Partial composite indexes for fast active-timeline and incremental ?since= queries
CREATE INDEX IF NOT EXISTS idx_media_active_capture
  ON media_items(capture_timestamp DESC)
  WHERE trashed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_media_active_updated
  ON media_items(updated_at DESC)
  WHERE trashed_at IS NULL;

-- Fast incremental tombstone queries
CREATE INDEX IF NOT EXISTS idx_tombstones_deleted_at
  ON deleted_tombstones(deleted_at DESC);
