-- 数据湖目录索引（Cloudflare D1）
-- 职责只有一件事：索引 R2 上散落的 parquet，让前端知道「读哪些 key」。
-- 约定：这里全部是生成物，没有任何人工编辑列；每次入库由 pipeline 整批覆盖。

CREATE TABLE IF NOT EXISTS records (
  record_id        TEXT PRIMARY KEY,       -- R20261027223833
  t0               TEXT    NOT NULL,       -- ISO8601 +08:00
  t_end            TEXT    NOT NULL,
  n_samples        INTEGER NOT NULL,
  duration_h       REAL    NOT NULL,
  n_valid          INTEGER,
  valid_pct        REAL,
  n_rr             INTEGER,
  n_nn             INTEGER,
  mean_sqi         REAL,
  signal_version   TEXT    NOT NULL,       -- l0-2026.10
  events_version   TEXT,                   -- events-2026.10c
  metrics_version  TEXT,                   -- metrics-2026.10b
  source           TEXT    NOT NULL DEFAULT 'file',   -- file | stream
  published_at     INTEGER NOT NULL        -- epoch ms；这一行所在批次提交成功即对前端可见
);

CREATE TABLE IF NOT EXISTS files (
  record_id  TEXT    NOT NULL,
  layer      TEXT    NOT NULL,             -- signal | events | metrics | shared
  tbl        TEXT,                         -- metrics 表名；其余为 NULL
  key        TEXT    NOT NULL,             -- R2 对象键，不含域名
  rows       INTEGER,
  bytes      INTEGER,
  t0         TEXT,
  t_end      TEXT,
  version    TEXT,
  etag       TEXT,
  PRIMARY KEY (record_id, key)
);

CREATE INDEX IF NOT EXISTS idx_files_record_layer ON files (record_id, layer);
CREATE INDEX IF NOT EXISTS idx_files_span         ON files (record_id, t0, t_end);
CREATE INDEX IF NOT EXISTS idx_records_t0         ON records (t0);
