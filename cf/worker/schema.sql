-- ECG 数据湖目录索引（Cloudflare D1）
--
-- 演进自 `scripts/catalog/schema.sql`（本地 SQLite 同构），**不是**重写：
-- 表名 / 列名 / 类型 / 索引与本地完全一致，差异只有注释与写入约定，见 cf/worker/README.md。
--
-- 职责只有一件事：索引 R2 上散落的 parquet，让前端知道「读哪些 key」。
-- 约定：
--   * 全部是生成物，没有人工编辑列；一次入库由 Worker 在单个事务里整批覆盖。
--   * records.published_at NOT NULL 是**原子发布开关**：只有 commit 成功写入了
--     published_at 的行才对前端可见（列表/详情查询都带 WHERE published_at IS NOT NULL）。
--   * files.key 是 R2 对象键，不含域名，形如
--     data/signal/record_id=R20261027223833/data.ecgl0（L0 波形走自研 ECGL0 容器）
--     data/events/record_id=R20261027223833/data.parquet（其余 5 张是 parquet）
--     云端文件名固定，不沿用本地 pyarrow 的 part-00000.parquet，见 docs/cloud-native-plan.md §3。
--   * files.layer ∈ signal | events | metrics（§4）。
--     跨记录的 daily 日表已从 R2 单对象迁到 D1（2026-11-09）：见 schema_daily.sql 的
--     daily / daily_extra 两张表（daily 109 列 > D1 单表 100 列上限）。files 里不再有 daily 行；
--     旧的 record_id='*' 行仅作历史兼容，前端已不再依赖。
--
-- 应用方式（本地 / 线上）：
--   pnpm dlx wrangler d1 execute DB --local  --file=schema.sql
--   pnpm dlx wrangler d1 execute DB --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS records (
  record_id        TEXT PRIMARY KEY,       -- R20261027223833（R + YYYYMMDDHHMMSS，Asia/Shanghai）
  t0               TEXT    NOT NULL,       -- ISO8601 +08:00，取文件名，不取头内 RTC
  t_end            TEXT    NOT NULL,
  n_samples        INTEGER NOT NULL,       -- count(*) of L0，必须等于 recordingTime × 125
  duration_h       REAL    NOT NULL,
  n_valid          INTEGER,                -- adc != 32767 的样本数
  valid_pct        REAL,
  n_rr             INTEGER,
  n_nn             INTEGER,
  mean_sqi         REAL,
  signal_version   TEXT    NOT NULL,       -- l0-1（云端 WASM） | l0-2026.10（本地 Python）
  events_version   TEXT,                   -- rus1.0 | events-2026.10c
  metrics_version  TEXT,                   -- rus1.0 | metrics-2026.10b
  source           TEXT    NOT NULL DEFAULT 'file',   -- file（本地导入） | web-wasm | stream
  published_at     INTEGER NOT NULL,       -- epoch ms；非空 = 该记录已发布、对前端可见
  compacted_at     INTEGER                 -- epoch ms；非空 = events/metrics 已压进 day=/month= 分区
);

CREATE TABLE IF NOT EXISTS files (
  record_id  TEXT    NOT NULL,             -- 指向 records.record_id；旧 daily 行可能为 '*'
  layer      TEXT    NOT NULL,             -- signal | events | metrics
  tbl        TEXT,                         -- metrics 表名；signal/events 为 NULL
  key        TEXT    NOT NULL,             -- R2 对象键，不含域名
  rows       INTEGER,
  bytes      INTEGER,
  t0         TEXT,
  t_end      TEXT,
  version    TEXT,                         -- 该对象所带 formula/编码版本
  etag       TEXT,
  PRIMARY KEY (record_id, key)
);

-- 与本地 schema 完全相同的三个索引：
--   * 详情页按 record_id 取全部产物，并可按 layer 分组
--   * 时间窗过滤（t0/t_end）走覆盖索引
--   * 列表页 ORDER BY t0 DESC + OFFSET 翻页
CREATE INDEX IF NOT EXISTS idx_files_record_layer ON files (record_id, layer);
CREATE INDEX IF NOT EXISTS idx_files_span         ON files (record_id, t0, t_end);
CREATE INDEX IF NOT EXISTS idx_records_t0         ON records (t0);

-- 睡眠夜（#66 / 设计记录（未公开） §2）
--
-- 健康标签旁路（睡眠/锻炼）采用 D1，理由必须留在这里，否则下一个人会想把它搬进 parquet：
--   * 产生者是 iOS：HealthKit 读出来直接 POST JSON，iOS 端产不出 parquet，Worker 也没有写入器；
--     为了「统一」现造一条 JSON→parquet 转码流水线，是给 3–8 KB/夜的数据配一台搅拌机。
--   * 写入形态是「同一夜反复覆盖」：Watch 会回填/修正分期，所以每夜一行 + ON CONFLICT(night)
--     正是 D1 的强项；parquet 不可变，覆盖要重写整个对象。
--   * 读法只有「按日期取几十行」：D1 直接查，不需要 DuckDB 扫大文件。
--   * 体量：一年 365 行 × ~6 KB ≈ 2 MB，远低于 D1 免费额度。
-- records / files 一个字节都不改：睡眠是**旁路 sidecar**，看板的 DuckDB 路径完全不受影响，
-- 前端单独 fetch 这两个接口，再在 JS 里按时间戳把分期条合并到 ECG 时间轴上。
--
-- 口径（写入方 iOS 与读取方 cf/web 必须一致，改动要三处同步）：
--   * night = Asia/Shanghai 的「睡眠日」= 醒来那天（本地时间 +12 h 换日，见计划 §4.1），
--     不是入睡那天；23:31 入睡、次日 06:58 醒来 → night 是醒来那天的日期。
--   * segments 是紧凑三元组数组 JSON：[[k, a, b], ...]，a/b 是 epoch 秒。
--     k: 0=inBed 1=asleep(未分期) 2=awake 3=core 4=deep 5=rem（计划 §3）。
--     不用对象数组是因为一夜 100–300 段，光键名就要占掉一半体积。
--   * 时区固定 'Asia/Shanghai'（看板 SH_OFFSET_MS 是固定 +8），出国期间数据也按 +8 折算。
--
-- night 已是主键（WHERE night BETWEEN / ORDER BY night 都走主键），不再建冗余索引。
CREATE TABLE IF NOT EXISTS sleep_nights (
  night           TEXT PRIMARY KEY,   -- 'YYYY-MM-DD'，Asia/Shanghai 的「睡眠日」= 醒来那天
  in_bed_start    TEXT,               -- ISO8601 +08:00
  in_bed_end      TEXT,
  sleep_start     TEXT,               -- 第一段 asleep* 的起点
  sleep_end       TEXT,               -- 最后一段 asleep* 的终点
  tst_min         INTEGER,            -- 总睡眠 = asleep* 合计（分钟）
  waso_min        INTEGER,            -- 睡眠窗口内的 awake 合计
  efficiency      REAL,               -- tst / in_bed 时长（0..1）
  deep_min        INTEGER,            -- asleepDeep
  core_min        INTEGER,            -- asleepCore
  rem_min         INTEGER,            -- asleepREM
  unspecified_min INTEGER,            -- asleepUnspecified（无分期的 asleep）
  awake_min       INTEGER,
  staged          INTEGER NOT NULL DEFAULT 0,  -- 1 = 有 Core/Deep/REM 分期
  source          TEXT,               -- 采用的数据源 bundle id（计划 §4.2 单源规则）
  source_name     TEXT,               -- 人话名（'Apple Watch' / 'iPhone'）
  segments        TEXT NOT NULL,      -- JSON [[k,a,b],...]，见上；Worker 强校验后原样存
  tz              TEXT,               -- 'Asia/Shanghai'
  device          TEXT,               -- 上报设备标识（App 侧生成，仅排障用）
  captured_at     INTEGER NOT NULL,   -- 客户端采集时刻（epoch 秒）
  synced_at       INTEGER NOT NULL    -- 服务端写入时刻（epoch 秒，Worker 填，客户端不能指定）
);

-- 单调 upsert 的语义写在这里：同 night 重复上传时只有 captured_at >= 旧值才覆盖
-- （设备重装 / 乱序上传不能把新分期改回旧的）。SQL 见 src/sleep.ts 的 UPSERT_SET。

-- #93：训练标签旁路。start/end 是 epoch 秒，captured/synced/deleted 是毫秒。
-- 墓碑不返回查询，且永久阻止同 UUID 被迟到 upsert 复活；删除时清除训练字段。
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
