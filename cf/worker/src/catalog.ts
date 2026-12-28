/**
 * D1 catalog 读写：列表 / 详情 / 事务提交 / 删除
 *
 * 设计要点（docs/cloud-native-plan.md §4/§5）：
 *   * D1 只是 R2 的索引，几千行，不随数据增长。
 *   * 一次入库在**一个事务**里提交：`DELETE FROM files WHERE record_id=?`
 *     + 批量 INSERT files + records upsert。D1 的 `db.batch()` 是 SQL 事务语义，
 *     任一语句失败整批回滚，所以不会出现「files 删了但 records 没更新」的半截状态。
 *   * `records.published_at` 非空 = 已发布可见（原子发布开关）。
 */

import { HttpError, type Env } from "./auth"
import { parseObjectKey } from "./objects"

/** 记录 id 形状：R + YYYYMMDDHHMMSS */
export const RID_RE = /^R\d{14}$/

const ALLOWED_LAYERS = new Set(["signal", "events", "metrics"])
/** 一条记录的固定产物是 6 个；留出余量给未来拆分/多段 */
const MAX_FILES_PER_RECORD = 32
/** D1 单语句绑定参数上限 100；files 10 列 ⇒ 每批最多 9 行（90 个参数） */
const FILE_INSERT_ROWS_PER_STMT = 9

const FILE_COLUMNS = ["record_id", "layer", "tbl", "key", "rows", "bytes", "t0", "t_end", "version", "etag"] as const

export interface RecordRow {
  record_id: string
  t0: string
  t_end: string
  n_samples: number
  duration_h: number
  n_valid: number | null
  valid_pct: number | null
  n_rr: number | null
  n_nn: number | null
  mean_sqi: number | null
  signal_version: string
  events_version: string | null
  metrics_version: string | null
  source: string
  published_at: number
  compacted_at: number | null
}

export interface FileRow {
  record_id: string
  layer: string
  tbl: string | null
  key: string
  rows: number | null
  bytes: number | null
  t0: string | null
  t_end: string | null
  version: string | null
  etag: string | null
}

export type RecordWithFiles = RecordRow & { files: FileRow[] }

/**
 * GET /api/records 的响应形状（与 cf/web `src/api.ts` 的 `Catalog` 对齐）：
 *   * `records[].files` —— 列表页就要能按 layer/tbl 挑对象（cf/web 直接 `filesOf(rec,...)`），
 *     所以列表接口必须把 files 挂着，不能只给个详情接口。
 *   * `files` —— 跨记录共享对象（daily），不属于任何单条记录，前端 `dailyFiles()` 从这里取。
 */
export interface RecordsPage {
  records: RecordWithFiles[]
  files: FileRow[]
  count: number
  total: number
  limit: number
  offset: number
}

/** GET /api/records/:rid：记录字段 + files[] 平铺（cf/web 把它当 RecordRow 用） */
export type RecordDetail = RecordRow & { files: FileRow[] }

export interface CommitResult {
  record_id: string
  files: number
  published_at: number
}

export interface DeleteResult {
  record_id: string
  deleted_objects: number
}

// ---------------------------------------------------------------------------
// 参数校验
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function clampInt(raw: string | null, min: number, max: number, dflt: number): number {
  if (raw === null || raw.trim() === "") return dflt
  const n = Number(raw)
  if (!Number.isFinite(n)) return dflt
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function reqString(obj: Record<string, unknown>, field: string, where: string, max = 256): string {
  const v = obj[field]
  if (typeof v !== "string" || v.length === 0) {
    throw new HttpError(400, `${where}.${field} 必须是非空字符串`, "invalid_body")
  }
  if (v.length > max) {
    throw new HttpError(400, `${where}.${field} 超长（> ${max}）`, "invalid_body")
  }
  return v
}

function optString(
  obj: Record<string, unknown>,
  field: string,
  where: string,
  max = 256,
): string | null {
  const v = obj[field]
  if (v === undefined || v === null) return null
  if (typeof v !== "string") {
    throw new HttpError(400, `${where}.${field} 必须是字符串或 null`, "invalid_body")
  }
  if (v.length > max) {
    throw new HttpError(400, `${where}.${field} 超长（> ${max}）`, "invalid_body")
  }
  return v
}

function reqNumber(obj: Record<string, unknown>, field: string, where: string, integer = false): number {
  const v = obj[field]
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new HttpError(400, `${where}.${field} 必须是有限数字`, "invalid_body")
  }
  if (integer && !Number.isInteger(v)) {
    throw new HttpError(400, `${where}.${field} 必须是整数`, "invalid_body")
  }
  if (v < 0) {
    throw new HttpError(400, `${where}.${field} 不能为负`, "invalid_body")
  }
  return v
}

function optNumber(
  obj: Record<string, unknown>,
  field: string,
  where: string,
  integer = false,
): number | null {
  const v = obj[field]
  if (v === undefined || v === null) return null
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new HttpError(400, `${where}.${field} 必须是有限数字或 null`, "invalid_body")
  }
  if (integer && !Number.isInteger(v)) {
    throw new HttpError(400, `${where}.${field} 必须是整数`, "invalid_body")
  }
  if (v < 0) {
    throw new HttpError(400, `${where}.${field} 不能为负`, "invalid_body")
  }
  return v
}

function reqIso(obj: Record<string, unknown>, field: string, where: string): string {
  const v = reqString(obj, field, where, 64)
  if (Number.isNaN(Date.parse(v))) {
    throw new HttpError(400, `${where}.${field} 不是可解析的 ISO8601 时间: ${v}`, "invalid_body")
  }
  return v
}

function optIso(obj: Record<string, unknown>, field: string, where: string): string | null {
  const v = optString(obj, field, where, 64)
  if (v !== null && Number.isNaN(Date.parse(v))) {
    throw new HttpError(400, `${where}.${field} 不是可解析的 ISO8601 时间: ${v}`, "invalid_body")
  }
  return v
}

export function assertRid(rid: string): string {
  if (!RID_RE.test(rid)) {
    throw new HttpError(400, `record_id 形状不对: ${rid}（应为 R + YYYYMMDDHHMMSS）`, "bad_rid")
  }
  return rid
}

// ---------------------------------------------------------------------------
// 查询
// ---------------------------------------------------------------------------

const RECORD_SELECT = `SELECT record_id, t0, t_end, n_samples, duration_h, n_valid, valid_pct,
       n_rr, n_nn, mean_sqi, signal_version, events_version, metrics_version, source, published_at, compacted_at
  FROM records`

const FILE_SELECT = `SELECT record_id, layer, tbl, key, rows, bytes, t0, t_end, version, etag
  FROM files`

/** 跨记录共享对象在 files 表里的 record_id 约定（daily 表） */
const SHARED_RECORD_ID = "*"

/** GET /api/records?limit=&offset= —— 记录列表，每条带 files[]，另附共享对象 */
export async function listRecords(env: Env, url: URL): Promise<RecordsPage> {
  const limit = clampInt(url.searchParams.get("limit"), 1, 500, 50)
  const offset = clampInt(url.searchParams.get("offset"), 0, 1_000_000, 0)

  const page = `SELECT record_id FROM records
                 WHERE published_at IS NOT NULL
                 ORDER BY t0 DESC LIMIT ?1 OFFSET ?2`

  const [recordsRes, filesRes, sharedRes, countRes] = await env.DB.batch([
    env.DB.prepare(`${RECORD_SELECT} WHERE published_at IS NOT NULL ORDER BY t0 DESC LIMIT ?1 OFFSET ?2`).bind(
      limit,
      offset,
    ),
    // 只取本页记录的 files（用同序子查询 JOIN，避开 D1 单语句 100 个绑定参数的限制）
    env.DB.prepare(
      `SELECT f.record_id, f.layer, f.tbl, f.key, f.rows, f.bytes, f.t0, f.t_end, f.version, f.etag
         FROM files f
         JOIN (${page}) p ON p.record_id = f.record_id
        ORDER BY f.record_id, f.layer, f.tbl, f.key`,
    ).bind(limit, offset),
    env.DB.prepare(
      `${FILE_SELECT} WHERE record_id = ?1 ORDER BY tbl, key`,
    ).bind(SHARED_RECORD_ID),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM records WHERE published_at IS NOT NULL`),
  ])

  const records = ((recordsRes?.results ?? []) as unknown as RecordRow[]).map((r) => ({ ...r }))
  const filesByRecord = new Map<string, FileRow[]>()
  for (const f of (filesRes?.results ?? []) as unknown as FileRow[]) {
    const list = filesByRecord.get(f.record_id)
    const row = { ...f }
    if (list) list.push(row)
    else filesByRecord.set(f.record_id, [row])
  }

  const total = Number((countRes?.results?.[0] as { n?: number } | undefined)?.n ?? 0)
  return {
    records: records.map((r) => ({ ...r, files: filesByRecord.get(r.record_id) ?? [] })),
    files: ((sharedRes?.results ?? []) as unknown as FileRow[]).map((f) => ({ ...f })),
    count: total,
    total,
    limit,
    offset,
  }
}

/** GET /api/records/:rid → 记录字段 + files[]（平铺） */
export async function getRecord(env: Env, rid: string): Promise<RecordDetail> {
  assertRid(rid)
  const [rec, files] = await env.DB.batch([
    env.DB.prepare(`${RECORD_SELECT} WHERE record_id = ?1 AND published_at IS NOT NULL`).bind(rid),
    env.DB.prepare(`${FILE_SELECT} WHERE record_id = ?1 ORDER BY layer, tbl, key`).bind(rid),
  ])

  const record = (rec?.results?.[0] ?? null) as RecordRow | null
  if (!record) {
    throw new HttpError(404, `记录不存在或未发布: ${rid}`, "record_not_found")
  }
  return {
    ...record,
    files: ((files?.results ?? []) as unknown as FileRow[]).map((f) => ({ ...f })),
  }
}

// ---------------------------------------------------------------------------
// 事务提交
// ---------------------------------------------------------------------------

function validateFiles(raw: unknown, rid: string): FileRow[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HttpError(400, "files 必须是非空数组", "invalid_body")
  }
  if (raw.length > MAX_FILES_PER_RECORD) {
    throw new HttpError(400, `files 最多 ${MAX_FILES_PER_RECORD} 个（收到 ${raw.length}）`, "invalid_body")
  }

  const seen = new Set<string>()
  const rows: FileRow[] = []
  for (let i = 0; i < raw.length; i++) {
    const where = `files[${i}]`
    const item = raw[i]
    if (!isPlainObject(item)) {
      throw new HttpError(400, `${where} 必须是对象`, "invalid_body")
    }
    const key = reqString(item, "key", where, 1024)
    const info = parseObjectKey(key)
    if (!info) {
      throw new HttpError(
        400,
        `${where}.key 不是数据湖对象键: ${key}（signal 应为 data/signal/record_id=<RID>/data.ecgl0，` +
          `其余层应为 data/{events|metrics/<tbl>}/record_id=<RID>/data.parquet）`,
        "invalid_body",
      )
    }
    if (info.rid === null) {
      throw new HttpError(
        400,
        `${where}.key 是跨记录共享对象（daily），不属于任何单条记录，不能放进 commit: ${key}`,
        "invalid_body",
      )
    }
    if (info.rid !== rid) {
      throw new HttpError(
        400,
        `${where}.key 属于记录 ${info.rid}，与提交的 ${rid} 不一致`,
        "invalid_body",
      )
    }
    if (seen.has(key)) {
      throw new HttpError(400, `${where}.key 重复: ${key}`, "invalid_body")
    }
    seen.add(key)

    const layer = reqString(item, "layer", where, 16)
    if (!ALLOWED_LAYERS.has(layer)) {
      throw new HttpError(400, `${where}.layer 非法: ${layer}（signal|events|metrics|shared）`, "invalid_body")
    }
    if (layer !== info.layer) {
      throw new HttpError(
        400,
        `${where}.layer=${layer} 与 key 前缀推导的 ${info.layer} 不一致`,
        "invalid_body",
      )
    }

    // 空字符串等价于 null：cf/web 的 CommitFile.tbl 类型是 string，signal/events 可能发 ""
    const rawTbl = optString(item, "tbl", where, 64)
    const tbl = rawTbl === "" ? null : rawTbl
    if (info.tbl !== null) {
      if (tbl !== info.tbl) {
        throw new HttpError(400, `${where}.tbl 应为 ${info.tbl}（与 key 一致），收到 ${String(tbl)}`, "invalid_body")
      }
    } else if (tbl !== null) {
      throw new HttpError(400, `${where}.tbl 对 ${layer} 层必须为 null`, "invalid_body")
    }

    rows.push({
      record_id: rid,
      layer,
      tbl,
      key,
      rows: optNumber(item, "rows", where, true),
      bytes: optNumber(item, "bytes", where, true),
      t0: optIso(item, "t0", where),
      t_end: optIso(item, "t_end", where),
      version: optString(item, "version", where, 64),
      etag: optString(item, "etag", where, 128),
    })
  }
  return rows
}

function validateRecord(raw: unknown, rid: string): Omit<RecordRow, "published_at" | "compacted_at"> {
  const where = "record"
  if (!isPlainObject(raw)) {
    throw new HttpError(400, "record 必须是对象", "invalid_body")
  }
  // 契约里叫 rid，schema 里叫 record_id；两者都给时必须一致
  const bodyRid = raw.rid ?? raw.record_id
  if (bodyRid !== undefined && bodyRid !== rid) {
    throw new HttpError(400, `record.rid=${String(bodyRid)} 与 URL 上的 ${rid} 不一致`, "invalid_body")
  }

  return {
    record_id: rid,
    t0: reqIso(raw, "t0", where),
    t_end: reqIso(raw, "t_end", where),
    n_samples: reqNumber(raw, "n_samples", where, true),
    duration_h: reqNumber(raw, "duration_h", where),
    n_valid: optNumber(raw, "n_valid", where, true),
    valid_pct: optNumber(raw, "valid_pct", where),
    n_rr: optNumber(raw, "n_rr", where, true),
    n_nn: optNumber(raw, "n_nn", where, true),
    mean_sqi: optNumber(raw, "mean_sqi", where),
    signal_version: reqString(raw, "signal_version", where, 64),
    events_version: optString(raw, "events_version", where, 64),
    metrics_version: optString(raw, "metrics_version", where, 64),
    source: optString(raw, "source", where, 32) ?? "web-wasm",
  }
}

/**
 * POST /api/records/:rid/commit
 *
 * 单个 D1 batch = 单个事务：
 *   1) DELETE FROM files WHERE record_id=?
 *   2) INSERT INTO files ...（按 9 行/语句分块，避开 D1 100 参数上限）
 *   3) INSERT INTO records ... ON CONFLICT(record_id) DO UPDATE SET ...（published_at 原子发布）
 */
export async function commitRecord(env: Env, rid: string, body: unknown): Promise<CommitResult> {
  assertRid(rid)
  if (!isPlainObject(body)) {
    throw new HttpError(400, "请求体必须是 JSON 对象", "invalid_body")
  }

  const existing = await env.DB.prepare(`SELECT compacted_at FROM records WHERE record_id = ?1`)
    .bind(rid)
    .first<{ compacted_at: number | null }>()
  if (existing && existing.compacted_at !== null && existing.compacted_at !== undefined) {
    throw new HttpError(
      409,
      `记录 ${rid} 的派生 Parquet 已压缩进分区文件，不能直接覆盖小文件（请通过 compaction/backfill 替换）`,
      "already_compacted",
    )
  }

  const record = validateRecord(body.record, rid)
  const files = validateFiles(body.files, rid)
  const publishedAt = Date.now()

  const statements: D1PreparedStatement[] = [
    env.DB.prepare(`DELETE FROM files WHERE record_id = ?1`).bind(rid),
  ]

  for (let i = 0; i < files.length; i += FILE_INSERT_ROWS_PER_STMT) {
    const chunk = files.slice(i, i + FILE_INSERT_ROWS_PER_STMT)
    const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ")
    const stmt = env.DB.prepare(
      `INSERT INTO files (${FILE_COLUMNS.join(", ")}) VALUES ${placeholders}`,
    )
    const values: (string | number | null)[] = []
    for (const f of chunk) {
      values.push(f.record_id, f.layer, f.tbl, f.key, f.rows, f.bytes, f.t0, f.t_end, f.version, f.etag)
    }
    statements.push(stmt.bind(...values))
  }

  const recordColumns = [
    "record_id",
    "t0",
    "t_end",
    "n_samples",
    "duration_h",
    "n_valid",
    "valid_pct",
    "n_rr",
    "n_nn",
    "mean_sqi",
    "signal_version",
    "events_version",
    "metrics_version",
    "source",
    "published_at",
  ]
  const updates = recordColumns
    .filter((c) => c !== "record_id")
    .map((c) => `${c} = excluded.${c}`)
    .join(", ")
  statements.push(
    env.DB.prepare(
      `INSERT INTO records (${recordColumns.join(", ")})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(record_id) DO UPDATE SET ${updates}`,
    ).bind(
      record.record_id,
      record.t0,
      record.t_end,
      record.n_samples,
      record.duration_h,
      record.n_valid,
      record.valid_pct,
      record.n_rr,
      record.n_nn,
      record.mean_sqi,
      record.signal_version,
      record.events_version,
      record.metrics_version,
      record.source,
      publishedAt,
    ),
  )

  let results: D1Result<unknown>[]
  try {
    results = await env.DB.batch(statements)
  } catch (e) {
    throw new HttpError(
      500,
      `catalog 事务提交失败，已整体回滚: ${e instanceof Error ? e.message : String(e)}`,
      "commit_failed",
    )
  }
  const failed = results.find((r) => (r as { success?: boolean }).success === false)
  if (failed) {
    throw new HttpError(500, "catalog 事务提交失败，已整体回滚", "commit_failed")
  }

  return { record_id: rid, files: files.length, published_at: publishedAt }
}

// ---------------------------------------------------------------------------
// 删除
// ---------------------------------------------------------------------------

/**
 * DELETE /api/records/:rid
 *
 * 顺序按契约：先删 R2 对象，再单事务删 D1 行（files + records）。
 * R2 删除失败则整条 502，D1 保持原样（可重试）；代价是可能残留孤儿对象，
 * 而孤儿对象按 §5 约定无害（后续 GC）。
 */
export async function deleteRecord(env: Env, rid: string): Promise<DeleteResult> {
  assertRid(rid)

  const record = await env.DB.prepare(`SELECT record_id FROM records WHERE record_id = ?1`)
    .bind(rid)
    .first<{ record_id: string }>()
  if (!record) {
    throw new HttpError(404, `记录不存在: ${rid}`, "record_not_found")
  }

  const listed = await env.DB.prepare(`SELECT key FROM files WHERE record_id = ?1`)
    .bind(rid)
    .all<{ key: string }>()
  const keys = (listed.results ?? []).map((f) => f.key).filter((k) => typeof k === "string" && k.length > 0)

  if (keys.length > 0) {
    try {
      await env.BUCKET.delete(keys)
    } catch (e) {
      throw new HttpError(
        502,
        `R2 对象删除失败（D1 未改动，可重试）: ${e instanceof Error ? e.message : String(e)}`,
        "r2_delete_failed",
      )
    }
  }

  try {
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM files WHERE record_id = ?1`).bind(rid),
      env.DB.prepare(`DELETE FROM records WHERE record_id = ?1`).bind(rid),
    ])
  } catch (e) {
    throw new HttpError(
      500,
      `D1 行删除失败（R2 对象已删除）: ${e instanceof Error ? e.message : String(e)}`,
      "delete_failed",
    )
  }

  return { record_id: rid, deleted_objects: keys.length }
}
