/** #93: HealthKit workout 标签旁路。时间范围为 epoch 秒，采集/服务端时间为毫秒。
 * 每条操作一条条件 SQL；计数只用 batch 的 changes，绝不预读后无条件写。
 */
import { HttpError, type Env } from "./auth"

export const MAX_WORKOUT_BODY_BYTES = 256 * 1024
export const MAX_WORKOUT_OPERATIONS = 100
export const MAX_WORKOUT_QUERY_ROWS = 1000
const MAX_RANGE_SECONDS = 31 * 86400
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface Workout {
  uuid: string
  startTs: number
  endTs: number
  activityType: number
  durationS: number
  source: string
  sourceName: string | null
  capturedAt: number
  syncedAt: number
}
interface WorkoutRow {
  uuid: string
  start_ts: number
  end_ts: number
  activity_type: number
  duration_s: number
  source: string
  source_name: string | null
  captured_at: number
  synced_at: number
}
interface Operation {
  op: "upsert" | "delete"
  uuid: string
  capturedAt: number
  workout?: Omit<Workout, "uuid" | "capturedAt" | "syncedAt">
}
export interface WorkoutIngestResult {
  accepted: number
  upserted: number
  deleted: number
  unchanged: number
  rejected: { uuid: string; reason: string }[]
}
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
class BadOperation extends Error {}
function bad(message: string): never { throw new BadOperation(message) }

function validate(raw: unknown, now: number): Operation {
  if (!object(raw)) bad("操作必须是对象")
  if (typeof raw.uuid !== "string" || !UUID.test(raw.uuid)) bad("uuid 必须是合法 UUID")
  if (raw.op !== "upsert" && raw.op !== "delete") bad("op 只接受 upsert 或 delete")
  if (!Number.isSafeInteger(raw.capturedAt) || (raw.capturedAt as number) < 0 || (raw.capturedAt as number) > now + 2 * 86400000) {
    bad("capturedAt 必须是非负 epoch 毫秒整数，且不能超过当前时间两天")
  }
  const base: Operation = { op: raw.op, uuid: raw.uuid.toLowerCase(), capturedAt: raw.capturedAt as number }
  if (raw.op === "delete") return base
  const w = raw.workout
  if (!object(w)) bad("workout 必须是对象")
  const max = now / 1000 + 2 * 86400
  if (!finite(w.startTs) || w.startTs < 0 || w.startTs > max) bad("startTs 必须是合法 epoch 秒")
  if (!finite(w.endTs) || w.endTs <= w.startTs || w.endTs > max) bad("endTs 必须晚于 startTs 且不能超过当前时间两天")
  if (!Number.isSafeInteger(w.activityType) || (w.activityType as number) < 0) bad("activityType 必须是非负整数")
  if (!finite(w.durationS) || w.durationS < 0 || w.durationS > w.endTs - w.startTs + 2) bad("durationS 必须非负且不超过起止跨度加两秒")
  if (typeof w.source !== "string" || !w.source.trim() || w.source.length > 255) bad("source 必须为非空字符串且不超过 255 字符")
  if (w.sourceName != null && (typeof w.sourceName !== "string" || w.sourceName.length > 255)) bad("sourceName 必须为空或不超过 255 字符的字符串")
  return { ...base, workout: { startTs: w.startTs, endTs: w.endTs, activityType: w.activityType as number,
    durationS: w.durationS, source: w.source, sourceName: (w.sourceName as string | null | undefined) ?? null } }
}

const UPSERT = `INSERT INTO workouts
 (uuid,start_ts,end_ts,activity_type,duration_s,source,source_name,captured_at,synced_at)
 VALUES (?,?,?,?,?,?,?,?,?)
 ON CONFLICT(uuid) DO UPDATE SET
 start_ts=excluded.start_ts,end_ts=excluded.end_ts,activity_type=excluded.activity_type,
 duration_s=excluded.duration_s,source=excluded.source,source_name=excluded.source_name,
 captured_at=excluded.captured_at,synced_at=excluded.synced_at
 WHERE workouts.deleted_at IS NULL AND excluded.captured_at > workouts.captured_at`
const DELETE = `INSERT INTO workouts (uuid,captured_at,synced_at,deleted_at) VALUES (?,?,?,?)
 ON CONFLICT(uuid) DO UPDATE SET start_ts=NULL,end_ts=NULL,activity_type=NULL,duration_s=NULL,
 source=NULL,source_name=NULL,captured_at=excluded.captured_at,synced_at=excluded.synced_at,
 deleted_at=excluded.deleted_at WHERE workouts.deleted_at IS NULL`

export async function ingestWorkouts(env: Env, body: unknown, now = Date.now()): Promise<WorkoutIngestResult> {
  if (!object(body)) throw new HttpError(400, "请求体必须是 JSON 对象", "invalid_body")
  if (body.version !== 1) throw new HttpError(400, "version 只接受 1", "unsupported_version")
  if (!Array.isArray(body.operations)) throw new HttpError(400, "operations 必须是数组", "invalid_body")
  if (body.operations.length > MAX_WORKOUT_OPERATIONS) throw new HttpError(400, "每批最多 100 个操作", "too_many_operations")
  const out: WorkoutIngestResult = { accepted: 0, upserted: 0, deleted: 0, unchanged: 0, rejected: [] }
  // 先统计规范化 UUID，包括该条有其他坏字段的情况；重复组整组拒绝。
  const counts = new Map<string, number>()
  for (const raw of body.operations) {
    if (object(raw) && typeof raw.uuid === "string" && UUID.test(raw.uuid)) {
      const id = raw.uuid.toLowerCase()
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
  }
  const valid: Operation[] = []
  for (const [i, raw] of body.operations.entries()) {
    const label = object(raw) && typeof raw.uuid === "string" ? raw.uuid : `operations[${i}]`
    try {
      if (object(raw) && typeof raw.uuid === "string" && (counts.get(raw.uuid.toLowerCase()) ?? 0) > 1) bad("同批 uuid 重复，请合并后重传")
      valid.push(validate(raw, now))
    } catch (e) {
      if (!(e instanceof BadOperation)) throw e
      out.rejected.push({ uuid: label, reason: e.message })
    }
  }
  if (!valid.length) return out
  const statements = valid.map((op) => {
    if (op.op === "delete") return env.DB.prepare(DELETE).bind(op.uuid, op.capturedAt, now, now)
    const w = op.workout!
    return env.DB.prepare(UPSERT).bind(op.uuid, w.startTs, w.endTs, w.activityType, w.durationS, w.source, w.sourceName, op.capturedAt, now)
  })
  let results: D1Result<unknown>[]
  try {
    results = await env.DB.batch(statements)
    if (results.length !== valid.length || results.some((r) => !r.success || !Number.isFinite(r.meta?.changes))) throw new Error("invalid batch result")
  } catch {
    throw new HttpError(500, "锻炼数据写入失败，请重试", "workout_commit_failed")
  }
  for (const [i, result] of results.entries()) {
    if (result.meta.changes === 0) out.unchanged++
    else if (valid[i]!.op === "delete") out.deleted++
    else out.upserted++
  }
  out.accepted = valid.length
  return out
}

export async function listWorkouts(env: Env, url: URL): Promise<{ workouts: Workout[]; count: number }> {
  const parse = (field: string): number => {
    const values = url.searchParams.getAll(field)
    const raw = values[0]
    if (values.length !== 1 || !raw || !/^\d+(?:\.\d+)?$/.test(raw)) throw new HttpError(400, `${field} 必须为 epoch 秒`, "invalid_range")
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0 || n > 8640000000000) throw new HttpError(400, `${field} 超出时间范围`, "invalid_range")
    return n
  }
  const from = parse("from"), to = parse("to")
  if (to <= from || to - from > MAX_RANGE_SECONDS) throw new HttpError(400, "查询区间必须大于零且不超过 31 天", "invalid_range")
  const result = await env.DB.prepare(`SELECT uuid,start_ts,end_ts,activity_type,duration_s,source,source_name,captured_at,synced_at
    FROM workouts WHERE deleted_at IS NULL AND start_ts < ? AND end_ts > ?
    ORDER BY start_ts,end_ts,uuid LIMIT ?`).bind(to, from, MAX_WORKOUT_QUERY_ROWS + 1).all<WorkoutRow>()
  if (!result.success) throw new HttpError(500, "锻炼数据查询失败", "workout_query_failed")
  const rows = result.results
  if (rows.length > MAX_WORKOUT_QUERY_ROWS) throw new HttpError(422, "锻炼记录超过 1000 条，请缩小查询窗口", "workout_query_overflow")
  const workouts = rows.map((r): Workout => ({ uuid: r.uuid, startTs: r.start_ts, endTs: r.end_ts,
    activityType: r.activity_type, durationS: r.duration_s, source: r.source, sourceName: r.source_name,
    capturedAt: r.captured_at, syncedAt: r.synced_at }))
  return { workouts, count: workouts.length }
}
