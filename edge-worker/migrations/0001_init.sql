CREATE TABLE IF NOT EXISTS media_items (
  dedup_id TEXT PRIMARY KEY,
  uuid TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  capture_timestamp INTEGER NOT NULL,
  imported_at INTEGER NOT NULL,
  original_size_bytes INTEGER NOT NULL DEFAULT 0,
  encrypted_size_bytes INTEGER NOT NULL DEFAULT 0,
  thumb_size_bytes INTEGER NOT NULL DEFAULT 0,
  blob_sha256 TEXT NOT NULL DEFAULT '',
  is_video INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  pc_synced INTEGER NOT NULL DEFAULT 0,
  hf_synced INTEGER NOT NULL DEFAULT 0,
  latitude REAL,
  longitude REAL,
  place_name TEXT NOT NULL DEFAULT '',
  camera_model TEXT NOT NULL DEFAULT '',
  subsec_time_ms INTEGER NOT NULL DEFAULT 0,
  burst_group_id TEXT NOT NULL DEFAULT '',
  ai_tags_json TEXT NOT NULL DEFAULT '[]',
  ai_caption TEXT NOT NULL DEFAULT '',
  ai_category TEXT NOT NULL DEFAULT '',
  aesthetic_score REAL NOT NULL DEFAULT 0.5,
  highlight_start_ms INTEGER NOT NULL DEFAULT 0,
  highlight_end_ms INTEGER NOT NULL DEFAULT 0,
  is_3d_capable INTEGER NOT NULL DEFAULT 0,
  subject_box_json TEXT,
  ai_indexed_at INTEGER,
  trashed_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_media_capture_ts ON media_items(capture_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_media_imported_at ON media_items(imported_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_trashed_at ON media_items(trashed_at);
CREATE INDEX IF NOT EXISTS idx_media_updated_at ON media_items(updated_at DESC);

CREATE TABLE IF NOT EXISTS deleted_tombstones (
  dedup_id TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO vault_meta (key, value, updated_at) VALUES ('timeline_updated_at', '0', 0);
