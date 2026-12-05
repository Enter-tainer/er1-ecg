-- #93 additive production migration; existing records/files/sleep/daily tables are untouched.
CREATE TABLE IF NOT EXISTS workouts (
  uuid TEXT PRIMARY KEY NOT NULL,
  start_ts REAL,
  end_ts REAL,
  activity_type INTEGER,
  duration_s REAL,
  source TEXT,
  source_name TEXT,
  captured_at INTEGER NOT NULL,
  synced_at INTEGER NOT NULL,
  deleted_at INTEGER,
  CHECK (deleted_at IS NOT NULL OR (
    start_ts IS NOT NULL AND end_ts IS NOT NULL AND end_ts > start_ts
    AND activity_type IS NOT NULL AND activity_type >= 0
    AND duration_s IS NOT NULL AND duration_s >= 0
    AND duration_s <= end_ts - start_ts + 2
    AND source IS NOT NULL AND length(source) > 0
  ))
);
CREATE INDEX IF NOT EXISTS idx_workouts_active_start
  ON workouts(start_ts, end_ts, uuid) WHERE deleted_at IS NULL;
