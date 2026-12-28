-- Single-source-of-truth Parquet compaction support:
--   records.compacted_at: epoch ms when this record's events/metrics were merged into
--   day=YYYY-MM-DD (events) and month=YYYY-MM (metrics) Parquet files.
--   NULL means the record's events/metrics are still in per-record staging files.
ALTER TABLE records ADD COLUMN compacted_at INTEGER;
