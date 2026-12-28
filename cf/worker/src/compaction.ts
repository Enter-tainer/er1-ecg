/**
 * Single-Source-of-Truth Parquet compaction & derived reset endpoints.
 *
 *   POST /api/compaction/commit
 *     Atomically swaps input Parquet files (per-record staging or prior compacted gen)
 *     for newly uploaded immutable compacted files (`day=YYYY-MM-DD` for events,
 *     `month=YYYY-MM` for hr_1min / hrv_5min / hourly), with ETag CAS verification
 *     against D1 `files`, R2 head check on outputs, single D1 batch transaction,
 *     and post-commit R2 deletion of replaced input objects.
 *
 *   POST /api/compaction/reset-derived
 *     Wipes all non-signal (derived) Parquet files from R2 & D1 `files`, clears
 *     `records.compacted_at`, and optionally clears D1 `daily`/`daily_extra` so
 *     L1/L2 materialized views can be cleanly rebuilt from L0 (`signal/*.ecgl0`).
 *     NEVER touches `signal` objects, `records`, `sleep_nights`, or `workouts`.
 */

import { HttpError, type Env } from "./auth"
import { RID_RE } from "./catalog"
import { parseObjectKey } from "./objects"

export const MAX_COMPACTION_BODY_BYTES = 4 * 1024 * 1024

const SHARED_RECORD_ID = "*"
const MAX_INPUTS = 2000
const MAX_OUTPUTS = 500
const MAX_COMPACTED_RECORDS = 1000
const FILE_INSERT_ROWS_PER_STMT = 9
const R2_DELETE_CHUNK = 500
const R2_HEAD_CONCURRENCY = 16

const FILE_COLUMNS = ["record_id", "layer", "tbl", "key", "rows", "bytes", "t0", "t_end", "version", "etag"] as const

interface CompactionInput {
  record_id: string
  key: string
  etag: string | null
}

interface CompactionOutput {
  layer: "events" | "metrics"
  tbl: string | null
  key: string
  rows: number | null
  bytes: number | null
  t0: string
  t_end: string
  version: string | null
  etag: string | null
}

interface RecordUpdate {
  record_id: string
  events_version: string | null
  metrics_version: string | null
  n_rr: number | null
  n_nn: number | null
  mean_sqi: number | null
}

export interface CompactionCommitResult {
  deleted_files: number
  inserted_files: number
  compacted_records: number
  updated_records: number
  deleted_r2_objects: number
  r2_delete_errors: number
}

export interface ResetDerivedResult {
  deleted_files: number
  deleted_r2_objects: number
  cleared_daily: boolean
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function normalizeEtag(v: string | null | undefined): string | null {
  if (typeof v !== "string") return null
  const s = v.trim().replace(/^W\//, "").replace(/^"|"$/g, "")
  return s || null
}

function reqString(obj: Record<string, unknown>, field: string, where: string, max = 1024): string {
  const v = obj[field]
  if (typeof v !== "string" || v.length === 0) {
    throw new HttpError(400, `${where}.${field} 必须是非空字符串`, "invalid_body")
  }
  if (v.length > max) {
    throw new HttpError(400, `${where}.${field} 超长（> ${max}）`, "invalid_body")
  }
  return v
}

function optString(obj: Record<string, unknown>, field: string, where: string, max = 256): string | null {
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

function optNumber(obj: Record<string, unknown>, field: string, where: string, integer = false): number | null {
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
    throw new HttpError(400, `${where}.${field} 不是合法 ISO8601 时间: ${v}`, "invalid_body")
  }
  return v
}

function validateInputs(raw: unknown): CompactionInput[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new HttpError(400, "inputs 必须是数组", "invalid_body")
  }
  if (raw.length > MAX_INPUTS) {
    throw new HttpError(400, `inputs 超过上限 ${MAX_INPUTS}`, "invalid_body")
  }
  const seen = new Set<string>()
  const out: CompactionInput[] = []
  for (let i = 0; i < raw.length; i++) {
    const where = `inputs[${i}]`
    const item = raw[i]
    if (!isPlainObject(item)) {
      throw new HttpError(400, `${where} 必须是对象`, "invalid_body")
    }
    const record_id = reqString(item, "record_id", where, 64)
    if (record_id !== SHARED_RECORD_ID && !RID_RE.test(record_id)) {
      throw new HttpError(400, `${where}.record_id 非法: ${record_id}`, "invalid_body")
    }
    const key = reqString(item, "key", where, 1024)
    const info = parseObjectKey(key)
    if (!info) {
      throw new HttpError(400, `${where}.key 不是合法数据湖键: ${key}`, "invalid_body")
    }
    if (info.layer === "signal") {
      throw new HttpError(400, `${where}.key 属于 signal 层（L0 不可删除）: ${key}`, "signal_protected")
    }
    const dedup = `${record_id}\0${key}`
    if (seen.has(dedup)) {
      throw new HttpError(400, `${where} 重复: ${record_id} ${key}`, "invalid_body")
    }
    seen.add(dedup)
    out.push({
      record_id,
      key,
      etag: normalizeEtag(optString(item, "etag", where, 128)),
    })
  }
  return out
}

function validateOutputs(raw: unknown): CompactionOutput[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new HttpError(400, "outputs 必须是数组", "invalid_body")
  }
  if (raw.length > MAX_OUTPUTS) {
    throw new HttpError(400, `outputs 超过上限 ${MAX_OUTPUTS}`, "invalid_body")
  }
  const seen = new Set<string>()
  const out: CompactionOutput[] = []
  for (let i = 0; i < raw.length; i++) {
    const where = `outputs[${i}]`
    const item = raw[i]
    if (!isPlainObject(item)) {
      throw new HttpError(400, `${where} 必须是对象`, "invalid_body")
    }
    const key = reqString(item, "key", where, 1024)
    const info = parseObjectKey(key)
    if (!info || info.partition === null || info.gen === null) {
      throw new HttpError(
        400,
        `${where}.key 必须是合法的 compaction 分区键（data/events/day=YYYY-MM-DD/gen=<id>.parquet 或 data/metrics/<tbl>/month=YYYY-MM/gen=<id>.parquet）: ${key}`,
        "invalid_body",
      )
    }
    if (info.layer === "signal") {
      throw new HttpError(400, `${where}.key 不能是 signal 层`, "invalid_body")
    }
    if (seen.has(key)) {
      throw new HttpError(400, `${where}.key 重复: ${key}`, "invalid_body")
    }
    seen.add(key)

    const layer = reqString(item, "layer", where, 16)
    if (layer !== info.layer) {
      throw new HttpError(400, `${where}.layer=${layer} 与 key 推导的 ${info.layer} 不一致`, "invalid_body")
    }
    const rawTbl = optString(item, "tbl", where, 64)
    const tbl = rawTbl === "" ? null : rawTbl
    if (tbl !== info.tbl) {
      throw new HttpError(400, `${where}.tbl=${String(tbl)} 与 key 推导的 ${String(info.tbl)} 不一致`, "invalid_body")
    }

    out.push({
      layer: info.layer,
      tbl: info.tbl,
      key,
      rows: optNumber(item, "rows", where, true),
      bytes: optNumber(item, "bytes", where, true),
      t0: reqIso(item, "t0", where),
      t_end: reqIso(item, "t_end", where),
      version: optString(item, "version", where, 64),
      etag: normalizeEtag(optString(item, "etag", where, 128)),
    })
  }
  return out
}

function validateCompactedRecords(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new HttpError(400, "compacted_records 必须是数组", "invalid_body")
  }
  if (raw.length > MAX_COMPACTED_RECORDS) {
    throw new HttpError(400, `compacted_records 超过上限 ${MAX_COMPACTED_RECORDS}`, "invalid_body")
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const rid = raw[i]
    if (typeof rid !== "string" || !RID_RE.test(rid)) {
      throw new HttpError(400, `compacted_records[${i}] 非法: ${String(rid)}`, "invalid_body")
    }
    if (!seen.has(rid)) {
      seen.add(rid)
      out.push(rid)
    }
  }
  return out
}

function validateRecordUpdates(raw: unknown): RecordUpdate[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new HttpError(400, "record_updates 必须是数组", "invalid_body")
  }
  if (raw.length > MAX_COMPACTED_RECORDS) {
    throw new HttpError(400, `record_updates 超过上限 ${MAX_COMPACTED_RECORDS}`, "invalid_body")
  }
  const out: RecordUpdate[] = []
  for (let i = 0; i < raw.length; i++) {
    const where = `record_updates[${i}]`
    const item = raw[i]
    if (!isPlainObject(item)) {
      throw new HttpError(400, `${where} 必须是对象`, "invalid_body")
    }
    const record_id = reqString(item, "record_id", where, 64)
    if (!RID_RE.test(record_id)) {
      throw new HttpError(400, `${where}.record_id 非法: ${record_id}`, "invalid_body")
    }
    out.push({
      record_id,
      events_version: optString(item, "events_version", where, 64),
      metrics_version: optString(item, "metrics_version", where, 64),
      n_rr: optNumber(item, "n_rr", where, true),
      n_nn: optNumber(item, "n_nn", where, true),
      mean_sqi: optNumber(item, "mean_sqi", where, false),
    })
  }
  return out
}

async function verifyInputsCas(env: Env, inputs: CompactionInput[]): Promise<void> {
  if (inputs.length === 0) return
  // Check in chunks of 40 pairs (80 bind params <= D1 100 limit)
  const chunkSize = 40
  for (let i = 0; i < inputs.length; i += chunkSize) {
    const chunk = inputs.slice(i, i + chunkSize)
    const clauses = chunk.map(() => "(record_id = ? AND key = ?)").join(" OR ")
    const binds: string[] = []
    for (const item of chunk) {
      binds.push(item.record_id, item.key)
    }
    const res = await env.DB.prepare(
      `SELECT record_id, layer, key, etag FROM files WHERE ${clauses}`,
    )
      .bind(...binds)
      .all<{ record_id: string; layer: string; key: string; etag: string | null }>()

    const found = new Map<string, { layer: string; etag: string | null }>()
    for (const row of res.results ?? []) {
      found.set(`${row.record_id}\0${row.key}`, {
        layer: row.layer,
        etag: normalizeEtag(row.etag),
      })
    }

    for (const item of chunk) {
      const hit = found.get(`${item.record_id}\0${item.key}`)
      if (!hit) {
        throw new HttpError(
          409,
          `CAS 冲突：输入文件已不存在或已被替换（${item.record_id} / ${item.key}）`,
          "cas_conflict",
        )
      }
      if (hit.layer === "signal") {
        throw new HttpError(400, `拒绝删除 signal 对象: ${item.key}`, "signal_protected")
      }
      if (item.etag !== null && hit.etag !== null && hit.etag !== item.etag) {
        throw new HttpError(
          409,
          `CAS 冲突：输入文件 ETag 已变更（${item.key} 期望 ${item.etag}，实际 ${hit.etag}）`,
          "cas_conflict",
        )
      }
    }
  }
}

async function verifyOutputsInR2(env: Env, outputs: CompactionOutput[]): Promise<void> {
  for (let i = 0; i < outputs.length; i += R2_HEAD_CONCURRENCY) {
    const chunk = outputs.slice(i, i + R2_HEAD_CONCURRENCY)
    await Promise.all(
      chunk.map(async (out) => {
        const head = await env.BUCKET.head(out.key)
        if (!head) {
          throw new HttpError(
            400,
            `输出对象尚未写入 R2，拒绝提交 catalog: ${out.key}`,
            "output_missing_in_r2",
          )
        }
        if (out.bytes === null) out.bytes = head.size
        if (out.etag === null) out.etag = normalizeEtag(head.etag)
      }),
    )
  }
}

export async function commitCompaction(env: Env, body: unknown): Promise<CompactionCommitResult> {
  if (!isPlainObject(body)) {
    throw new HttpError(400, "请求体必须是 JSON 对象", "invalid_body")
  }

  const inputs = validateInputs(body.inputs)
  const outputs = validateOutputs(body.outputs)
  const compactedRecords = validateCompactedRecords(body.compacted_records)
  const recordUpdates = validateRecordUpdates(body.record_updates)

  if (
    inputs.length === 0 &&
    outputs.length === 0 &&
    compactedRecords.length === 0 &&
    recordUpdates.length === 0
  ) {
    throw new HttpError(400, "compaction commit 不能全空", "invalid_body")
  }

  await verifyInputsCas(env, inputs)
  await verifyOutputsInR2(env, outputs)

  const now = Date.now()
  const statements: D1PreparedStatement[] = []

  // 1. Delete consumed input rows from files
  for (const inp of inputs) {
    statements.push(
      env.DB.prepare(`DELETE FROM files WHERE record_id = ?1 AND key = ?2`).bind(inp.record_id, inp.key),
    )
  }

  // 2. Insert new compacted output rows into files with record_id = '*'
  for (let i = 0; i < outputs.length; i += FILE_INSERT_ROWS_PER_STMT) {
    const chunk = outputs.slice(i, i + FILE_INSERT_ROWS_PER_STMT)
    const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ")
    const stmt = env.DB.prepare(
      `INSERT INTO files (${FILE_COLUMNS.join(", ")}) VALUES ${placeholders}
       ON CONFLICT(record_id, key) DO UPDATE SET
         layer = excluded.layer,
         tbl = excluded.tbl,
         rows = excluded.rows,
         bytes = excluded.bytes,
         t0 = excluded.t0,
         t_end = excluded.t_end,
         version = excluded.version,
         etag = excluded.etag`,
    )
    const values: (string | number | null)[] = []
    for (const o of chunk) {
      values.push(SHARED_RECORD_ID, o.layer, o.tbl, o.key, o.rows, o.bytes, o.t0, o.t_end, o.version, o.etag)
    }
    statements.push(stmt.bind(...values))
  }

  // 3. Mark compacted records
  for (const rid of compactedRecords) {
    statements.push(env.DB.prepare(`UPDATE records SET compacted_at = ?1 WHERE record_id = ?2`).bind(now, rid))
  }

  // 4. Optional record metadata updates (used by backfill)
  for (const u of recordUpdates) {
    statements.push(
      env.DB.prepare(
        `UPDATE records
            SET events_version = COALESCE(?1, events_version),
                metrics_version = COALESCE(?2, metrics_version),
                n_rr = COALESCE(?3, n_rr),
                n_nn = COALESCE(?4, n_nn),
                mean_sqi = COALESCE(?5, mean_sqi),
                compacted_at = ?6
          WHERE record_id = ?7`,
      ).bind(u.events_version, u.metrics_version, u.n_rr, u.n_nn, u.mean_sqi, now, u.record_id),
    )
  }

  let results: D1Result<unknown>[]
  try {
    results = await env.DB.batch(statements)
  } catch (e) {
    throw new HttpError(
      500,
      `compaction 事务提交失败，已整体回滚: ${e instanceof Error ? e.message : String(e)}`,
      "compaction_commit_failed",
    )
  }
  const failed = results.find((r) => (r as { success?: boolean }).success === false)
  if (failed) {
    throw new HttpError(500, "compaction 事务提交失败，已整体回滚", "compaction_commit_failed")
  }

  // 5. Post-commit R2 deletion of replaced input objects
  const outputKeySet = new Set(outputs.map((o) => o.key))
  const toDelete = Array.from(new Set(inputs.map((i) => i.key).filter((k) => !outputKeySet.has(k))))
  let deletedR2 = 0
  let r2Errors = 0
  for (let i = 0; i < toDelete.length; i += R2_DELETE_CHUNK) {
    const chunk = toDelete.slice(i, i + R2_DELETE_CHUNK)
    try {
      await env.BUCKET.delete(chunk)
      deletedR2 += chunk.length
    } catch {
      r2Errors += chunk.length
    }
  }

  return {
    deleted_files: inputs.length,
    inserted_files: outputs.length,
    compacted_records: compactedRecords.length,
    updated_records: recordUpdates.length,
    deleted_r2_objects: deletedR2,
    r2_delete_errors: r2Errors,
  }
}

export async function resetDerived(env: Env, body: unknown): Promise<ResetDerivedResult> {
  if (!isPlainObject(body) || body.confirm !== "RESET_DERIVED") {
    throw new HttpError(400, '重置派生数据必须显式传 { "confirm": "RESET_DERIVED" }', "confirm_required")
  }
  const includeDaily = body.include_daily !== false

  const listed = await env.DB.prepare(`SELECT key FROM files WHERE layer != 'signal'`).all<{ key: string }>()
  const keys = Array.from(
    new Set((listed.results ?? []).map((r) => r.key).filter((k) => typeof k === "string" && k.length > 0)),
  )

  let deletedR2 = 0
  for (let i = 0; i < keys.length; i += R2_DELETE_CHUNK) {
    const chunk = keys.slice(i, i + R2_DELETE_CHUNK)
    try {
      await env.BUCKET.delete(chunk)
      deletedR2 += chunk.length
    } catch (e) {
      throw new HttpError(
        502,
        `R2 派生对象删除失败（D1 未改动，可重试）: ${e instanceof Error ? e.message : String(e)}`,
        "r2_delete_failed",
      )
    }
  }

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(`DELETE FROM files WHERE layer != 'signal'`),
    env.DB.prepare(`UPDATE records SET compacted_at = NULL`),
  ]
  if (includeDaily) {
    stmts.push(env.DB.prepare(`DELETE FROM daily`))
    stmts.push(env.DB.prepare(`DELETE FROM daily_extra`))
  }

  try {
    await env.DB.batch(stmts)
  } catch (e) {
    throw new HttpError(
      500,
      `D1 派生清理失败: ${e instanceof Error ? e.message : String(e)}`,
      "reset_derived_failed",
    )
  }

  return {
    deleted_files: (listed.results ?? []).length,
    deleted_r2_objects: deletedR2,
    cleared_daily: includeDaily,
  }
}
