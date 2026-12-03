/**
 * 睡眠夜读写（#66）：D1 单表 + Worker 侧强校验
 *
 * 为什么睡眠单独一张表、而不是走 records/files + R2 parquet：
 * 见 设计记录（未公开） §1 与 schema.sql 里 sleep_nights 的注释。
 * 一句话：iOS 端只能 POST JSON、每夜要反复覆盖、数据量 3–8 KB，这正是 D1 的形状。
 * records / files 一个字节不改，看板的 DuckDB 路径不受影响 —— 睡眠是旁路 sidecar。
 *
 * 本模块的职责边界：
 *   * 校验（失败给**中文原因**，进 `rejected[].reason`，不抛异常、不整批失败）；
 *   * 单事务 upsert（`env.DB.batch()`；每夜一条语句，才能拿到逐行的 meta.changes 做计数）；
 *   * 区间查询（闭区间，默认最近 30 天）；
 *   * D1 行（snake_case）↔ API 形状（camelCase）只在这里映射一次。
 *
 * HTTP 层（鉴权、body 上限、状态码、响应头）在 index.ts，本模块不认识 Response。
 *
 * 口径（§3/§4，改这里就要同步改 iOS 与 cf/web）：
 *   * `night` = Asia/Shanghai 的「睡眠日」= 醒来那天（本地时间 +12 h 换日），'YYYY-MM-DD'；
 *   * `segments` = 紧凑三元组数组 `[[k,a,b],...]`，a/b 是 epoch 秒，k ∈ 0..5；
 *   * 时区固定 Asia/Shanghai（看板 SH_OFFSET_MS 是固定 +8，不能用 IANA 库算夏令时）；
 *   * 同 night 重复上传只有 `captured_at >=` 旧值才覆盖（单调 upsert，§2）。
 */

import { HttpError, type Env } from "./auth"

/** 固定时区（§4.5）：与 cf/web 的 SH_OFFSET_MS 必须一致 */
export const SLEEP_TZ = "Asia/Shanghai"
/** +08:00，硬编码偏移。中国自 1991 年后无夏令时，所以不需要 IANA 时区库 */
const SH_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

/** ingest 请求体上限（§3）。一夜 ~6 KB，31 夜不过 200 KB，512 KB 是宽松余量 */
export const MAX_SLEEP_BODY_BYTES = 512 * 1024
/** 一批最多几夜（§3）：一周 + 抖动足够，回填分批 */
export const MAX_NIGHTS_PER_BATCH = 31
/** 查询默认区间（§5）：缺省 from/to 时给最近 30 天 */
export const SLEEP_QUERY_DEFAULT_DAYS = 30
/** 查询跨度上限（§5）：超过就让前端分段拉，避免一次扫全表 */
export const SLEEP_QUERY_MAX_SPAN_DAYS = 400

/** night 形状 */
const RE_NIGHT = /^\d{4}-\d{2}-\d{2}$/
/** 早于此日期的夜一定是客户端算错了（§3） */
const NIGHT_EARLIEST = "2020-01-01"
/** 「今天」再给 2 天余量，容忍客户端与服务端的时钟差（§3） */
const NIGHT_FUTURE_DAYS = 2

/** 单段最长 12 h（§3） */
const MAX_SEG_SECONDS = 12 * 60 * 60
/** 一夜的首段起点到末段终点最多 26 h（§3）：超过说明客户端跨了两个睡眠日没归并 */
const MAX_SPAN_SECONDS = 26 * 60 * 60
/** 一夜最多 400 段（§3）。真实数据 100–300 段，400 够宽松又挡得住失控循环 */
const MAX_SEGMENTS = 400

/**
 * 合法的分段类型（§3）。Worker 只校验数字范围、不解释分期口径 ——
 * 配色与中文名在 cf/web，改枚举要两边一起改。
 *   0 inBed / 1 asleep(未分期) / 2 awake / 3 core / 4 deep / 5 rem
 */
const SEG_KINDS = new Set([0, 1, 2, 3, 4, 5])
/** 出现这些 k 就说明这一夜有分期（用于 staged 兜底） */
const STAGED_KINDS = new Set([3, 4, 5])

/** 段数组元素（网络形状）：[k, 起始 epoch 秒, 结束 epoch 秒] */
export type SleepSeg = [number, number, number]

/**
 * D1 行：列名与 schema.sql 的 sleep_nights 一一对应（snake_case）。
 * 这个接口**只在本模块内部用**，对外一律是 camelCase 的 SleepNight。
 */
export interface SleepNightRow {
  night: string
  in_bed_start: string | null
  in_bed_end: string | null
  sleep_start: string | null
  sleep_end: string | null
  tst_min: number | null
  waso_min: number | null
  efficiency: number | null
  deep_min: number | null
  core_min: number | null
  rem_min: number | null
  unspecified_min: number | null
  awake_min: number | null
  staged: number
  source: string | null
  source_name: string | null
  segments: string
  tz: string | null
  device: string | null
  captured_at: number
  synced_at: number
}

/** GET /api/sleep/nights 返回的一夜（camelCase，§5）：前端 TypeScript 直接当类型用 */
export interface SleepNight {
  night: string
  inBedStart: string | null
  inBedEnd: string | null
  sleepStart: string | null
  sleepEnd: string | null
  tstMin: number | null
  wasoMin: number | null
  efficiency: number | null
  deepMin: number | null
  coreMin: number | null
  remMin: number | null
  unspecifiedMin: number | null
  awakeMin: number | null
  /** 是否带 Core/Deep/REM 分期（D1 里是 0/1，对外是布尔） */
  staged: boolean
  source: string | null
  sourceName: string | null
  segments: SleepSeg[]
  tz: string | null
  device: string | null
  capturedAt: number
  syncedAt: number
}

/** 一夜被拒的原因（§5）：`night` 尽量回显客户端给的值，给不出来就是 `nights[i]` */
export interface SleepRejection {
  night: string
  reason: string
}

/** POST /api/sleep/ingest 的计数。`ok` 由 index.ts 补，和现有 commit 响应风格一致 */
export interface SleepIngestResult {
  inserted: number
  updated: number
  unchanged: number
  rejected: SleepRejection[]
}

/** GET /api/sleep/nights 的响应（§5） */
export interface SleepNightsPage {
  nights: SleepNight[]
  count: number
}

/** INSERT 的列顺序：与 schema.sql 完全一致，?1..?21 就是这个顺序 */
const SLEEP_COLUMNS = [
  "night",
  "in_bed_start",
  "in_bed_end",
  "sleep_start",
  "sleep_end",
  "tst_min",
  "waso_min",
  "efficiency",
  "deep_min",
  "core_min",
  "rem_min",
  "unspecified_min",
  "awake_min",
  "staged",
  "source",
  "source_name",
  "segments",
  "tz",
  "device",
  "captured_at",
  "synced_at",
] as const

const SLEEP_SELECT = `SELECT ${SLEEP_COLUMNS.join(", ")} FROM sleep_nights`

/**
 * 单调 upsert（§2）：同 night 重复上传只有 `captured_at >= 旧值` 才覆盖。
 * WHERE 挂在 DO UPDATE 上，条件不成立时 SQLite 什么也不改、meta.changes = 0，
 * 于是「旧数据试图覆盖新数据」在库层就被挡住，不依赖调用方自觉。
 */
const UPSERT_SET = SLEEP_COLUMNS.filter((c) => c !== "night")
  .map((c) => `${c} = excluded.${c}`)
  .join(",\n       ")

const UPSERT_SQL = `INSERT INTO sleep_nights (${SLEEP_COLUMNS.join(", ")})
     VALUES (${SLEEP_COLUMNS.map((_, i) => `?${i + 1}`).join(", ")})
     ON CONFLICT(night) DO UPDATE SET
       ${UPSERT_SET}
     WHERE excluded.captured_at >= sleep_nights.captured_at`

// ---------------------------------------------------------------------------
// 时间 / 日期工具（固定 +08:00）
// ---------------------------------------------------------------------------

/** epoch ms → +08:00 的 'YYYY-MM-DD'（“今天”的口径必须与看板一致） */
export function ymdShanghai(ms: number): string {
  return new Date(ms + SH_OFFSET_MS).toISOString().slice(0, 10)
}

/** 'YYYY-MM-DD' → 以 UTC 零点算的「第几天」，只用来算两个日期差几天 */
function ymdToDayNumber(ymd: string): number {
  return Math.round(Date.parse(`${ymd}T00:00:00Z`) / DAY_MS)
}

/** 在 'YYYY-MM-DD' 上加减天数（查询默认区间、未来上限用） */
function addDaysYmd(ymd: string, days: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

/**
 * 'YYYY-MM-DD' 必须是真实存在的日期：'2026-02-31'、'2026-13-01' 这种正则能过，
 * 但日历上没有 —— 直接放过会让看板按一个不存在的日子去查，静默空一页。
 */
function isRealDate(ymd: string): boolean {
  const y = Number(ymd.slice(0, 4))
  const m = Number(ymd.slice(5, 7))
  const d = Number(ymd.slice(8, 10))
  if (m < 1 || m > 12 || d < 1 || d > 31) return false
  const back = new Date(Date.UTC(y, m - 1, d))
  return back.getUTCFullYear() === y && back.getUTCMonth() === m - 1 && back.getUTCDate() === d
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v)
}

// ---------------------------------------------------------------------------
// 单夜校验（失败只 reject 这一夜，不影响同批其他夜）
// ---------------------------------------------------------------------------

/**
 * 校验失败用的内部信号。**不对外抛**：ingestNights 会把它收集进 `rejected[]`。
 * 用异常而不是 `{ok:reason}` 是因为校验链条长（十几处 return），异常让每一处
 * 都能直接写一句人话原因，不用层层 if。
 */
class BadNight extends Error {}

function rejectNight(reason: string): never {
  throw new BadNight(reason)
}

/** 展示用的值：字符串原样，其它 JSON 化，避免 `[object Object]` 出现在 iOS 日志里 */
function show(v: unknown): string {
  if (typeof v === "string") return v
  try {
    return JSON.stringify(v) ?? String(v)
  } catch {
    return String(v)
  }
}

/** 可选 ISO8601 字段（inBedStart / sleepStart …）：缺省或空串 → null */
function optIso(obj: Record<string, unknown>, field: string, where: string): string | null {
  const v = obj[field]
  if (v === undefined || v === null) return null
  if (typeof v !== "string") rejectNight(`${where}.${field} 必须是 ISO8601 字符串或 null`)
  if (v.length === 0) return null
  if (v.length > 64) rejectNight(`${where}.${field} 超长（> 64 字符）`)
  if (Number.isNaN(Date.parse(v))) rejectNight(`${where}.${field} 不是可解析的 ISO8601 时间: ${v}`)
  return v
}

/** 可选非负整数字段（tstMin / deepMin …） */
function optInt(obj: Record<string, unknown>, field: string, where: string): number | null {
  const v = obj[field]
  if (v === undefined || v === null) return null
  if (!isInt(v)) rejectNight(`${where}.${field} 必须是整数或 null（收到 ${show(v)}）`)
  if (v < 0) rejectNight(`${where}.${field} 不能为负（收到 ${v}）`)
  return v
}

/** 可选实数（efficiency）：只要求有限、非负；不钳制，静默改数比报错更坏 */
function optReal(obj: Record<string, unknown>, field: string, where: string): number | null {
  const v = obj[field]
  if (v === undefined || v === null) return null
  if (typeof v !== "number" || !Number.isFinite(v)) {
    rejectNight(`${where}.${field} 必须是有限数字或 null（收到 ${show(v)}）`)
  }
  if (v < 0) rejectNight(`${where}.${field} 不能为负（收到 ${v}）`)
  return v
}

/** 可选短字符串（source / sourceName / tz / device） */
function optText(obj: Record<string, unknown>, field: string, where: string, max = 128): string | null {
  const v = obj[field]
  if (v === undefined || v === null) return null
  if (typeof v !== "string") rejectNight(`${where}.${field} 必须是字符串或 null`)
  if (v.length === 0) return null
  if (v.length > max) rejectNight(`${where}.${field} 超长（> ${max} 字符）`)
  return v
}

/**
 * 校验并**归一化** segments（§3 的硬约束）：
 *   1. 非空数组，每项 3 个整数，k ∈ 0..5，`0 < b - a <= 12h`；
 *   2. 按 `a` 升序（非递减）—— 不升序直接拒（客户端有义务排序）；
 *   3. 总段数 <= 400；
 *   4. 首段起点到末段终点 <= 26h。
 *
 * **重叠：裁，不拒**（2026-11-09 线上事故后的口径）：
 *   * `k≠0`（asleepUnspecified / core / deep / rem / awake）落在同一时间线上；
 *   * `k=0`（inBed）是「床区间」，允许包住 `k≠0`（HealthKit 就是这个形状）；
 *   * 上面两轨**各自内部**如果重叠：后一段起点推到前一段终点，被完全盖住的段丢掉。
 *
 * 为什么不再整夜拒：实测 HealthKit 会给出 1 分钟级的 `asleepCore`/`asleepDeep` 重叠，
 * 按「整夜拒」处理等于把**整整一夜的睡眠**从看板上抹掉（App 只显示「1 夜被拒」）。
 * 落库的分段因此仍然保证互斥，看板绘制逻辑一行不用改。
 * 看板把 k=0 画成最底层的淡色背景带、分期画在它上面（见 cf/web/src/charts/sleep.ts）。
 */
function parseSegments(raw: unknown, where: string): SleepSeg[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    rejectNight(`${where}.segments 必须是非空数组（每项 [k, 起始秒, 结束秒]）`)
  }
  if (raw.length > MAX_SEGMENTS) {
    rejectNight(`${where}.segments 段数超限（${raw.length} > ${MAX_SEGMENTS}）`)
  }

  const segments: SleepSeg[] = []
  let prevStart = 0
  /** 前一段（同轨）的结束时刻：k≠0 与 k=0 各算一轨 */
  let prevEndNoInBed = 0
  let prevInBedEnd = 0
  /** 因为重叠被裁掉的秒数（只裁不拒，见下方注释） */
  let clipped = 0
  let dropped = 0

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!Array.isArray(item) || item.length !== 3) {
      rejectNight(`${where}.segments[${i}] 必须是 [k, 起始秒, 结束秒] 三元数组`)
    }
    const k = item[0]
    const a = item[1]
    const b = item[2]
    if (!isInt(k)) rejectNight(`${where}.segments[${i}].k 必须是整数（收到 ${show(k)}）`)
    if (!SEG_KINDS.has(k)) rejectNight(`${where}.segments[${i}].k 越界: ${k}（只允许 0..5，见计划 §3）`)
    if (!isInt(a) || !isInt(b)) {
      rejectNight(`${where}.segments[${i}] 的起止必须是整数 epoch 秒（收到 ${show(a)}, ${show(b)}）`)
    }
    if (b - a <= 0) {
      rejectNight(`${where}.segments[${i}] 时长必须为正（起 ${a} ≥ 止 ${b}，区间倒序）`)
    }
    if (i > 0 && a < prevStart) {
      rejectNight(`${where}.segments[${i}] 未按起始时刻升序（${a} < 前一段 ${prevStart}）`)
    }

    // 重叠只裁不拒（2026-11-09 的线上教训）：HealthKit 会给出 1 分钟级的
    // asleepCore/asleepDeep 重叠，按「整夜拒」处理等于把整整一夜的睡眠从看板上抹掉。
    // 裁法：后一段的起点推到前一段终点；被完全盖住的段丢掉。契约不变 ——
    // 落库的 k≠0 之间、k=0 之间仍然互不重叠（`k=0` 依然允许包住 `k≠0`）。
    let start = a
    if (i > 0) {
      if (k === 0) {
        if (start < prevInBedEnd) start = prevInBedEnd
      } else if (start < prevEndNoInBed) {
        start = prevEndNoInBed
      }
    }
    if (start !== a) {
      if (b <= start) {
        dropped++
        prevStart = a
        continue
      }
      clipped += start - a
    }
    if (b - start > MAX_SEG_SECONDS) {
      rejectNight(`${where}.segments[${i}] 单段超过 12 小时（${Math.round((b - start) / 3600)} h）`)
    }

    prevStart = a
    if (k === 0) prevInBedEnd = start + (b - start)
    else prevEndNoInBed = b
    segments.push([k, start, b])
  }

  if (segments.length === 0) {
    rejectNight(`${where}.segments 全部被前段覆盖（裁剪后为空）`)
  }

  // rejectNight 是 `never`，但 TS 不认识控制流到这里的收窄，显式取一次
  const firstSeg = segments[0]
  if (!firstSeg) rejectNight(`${where}.segments 裁剪后为空`)
  const firstStart = firstSeg[1]
  const lastEnd = segments.reduce((max, s) => Math.max(max, s[2]), 0)
  if (lastEnd - firstStart > MAX_SPAN_SECONDS) {
    rejectNight(
      `${where}.segments 总跨度 ${Math.round((lastEnd - firstStart) / 3600)} 小时超过 26 小时（疑似跨了两个睡眠日）`,
    )
  }
  if (clipped > 0 || dropped > 0) {
    console.warn(
      `${where}.segments 重叠已裁剪：裁掉 ${clipped}s、丢弃 ${dropped} 段（客户端未做互斥归一化）`,
    )
  }
  return segments
}

/**
 * 校验并规范化一夜，返回可直接绑定到 INSERT 的 D1 行。
 * 失败抛 BadNight（由 ingestNights 收集），成功返回的行里 `synced_at` 已由服务端填好。
 */
function validateNight(
  raw: unknown,
  where: string,
  todayYmd: string,
  syncedAt: number,
  defaultDevice: string | null,
): SleepNightRow {
  if (!isPlainObject(raw)) rejectNight(`${where} 必须是对象`)

  const night = raw.night
  if (typeof night !== "string" || !RE_NIGHT.test(night)) {
    rejectNight(`${where}.night 必须是 'YYYY-MM-DD'（收到 ${show(night)}）`)
  }
  if (!isRealDate(night)) rejectNight(`${where}.night 不是真实存在的日期: ${night}`)
  if (night < NIGHT_EARLIEST) {
    rejectNight(`${where}.night 早于 ${NIGHT_EARLIEST}: ${night}（客户端算错睡眠日？）`)
  }
  const latest = addDaysYmd(todayYmd, NIGHT_FUTURE_DAYS)
  if (night > latest) rejectNight(`${where}.night 在未来（上限 ${latest}）: ${night}`)

  const capturedAt = raw.capturedAt
  if (!isInt(capturedAt) || capturedAt <= 0) {
    rejectNight(`${where}.capturedAt 必须是正整数 epoch 秒（收到 ${show(capturedAt)}）`)
  }

  const segments = parseSegments(raw.segments, where)

  // staged：客户端给了就以客户端为准（契约里它是有意义的上报字段）；
  // 没给就从 segments 推导（§4.3），免得少了这个字段就看板认不出分期。
  let staged: number
  const stagedRaw = raw.staged
  if (stagedRaw === undefined || stagedRaw === null) {
    staged = segments.some((s) => STAGED_KINDS.has(s[0])) ? 1 : 0
  } else if (typeof stagedRaw === "boolean") {
    staged = stagedRaw ? 1 : 0
  } else if (stagedRaw === 0 || stagedRaw === 1) {
    staged = stagedRaw
  } else {
    rejectNight(`${where}.staged 必须是布尔值（收到 ${show(stagedRaw)}）`)
  }

  return {
    night,
    in_bed_start: optIso(raw, "inBedStart", where),
    in_bed_end: optIso(raw, "inBedEnd", where),
    sleep_start: optIso(raw, "sleepStart", where),
    sleep_end: optIso(raw, "sleepEnd", where),
    tst_min: optInt(raw, "tstMin", where),
    waso_min: optInt(raw, "wasoMin", where),
    efficiency: optReal(raw, "efficiency", where),
    deep_min: optInt(raw, "deepMin", where),
    core_min: optInt(raw, "coreMin", where),
    rem_min: optInt(raw, "remMin", where),
    unspecified_min: optInt(raw, "unspecifiedMin", where),
    awake_min: optInt(raw, "awakeMin", where),
    staged,
    source: optText(raw, "source", where),
    source_name: optText(raw, "sourceName", where, 64),
    segments: JSON.stringify(segments),
    tz: optText(raw, "tz", where, 32) ?? SLEEP_TZ,
    device: optText(raw, "device", where, 128) ?? defaultDevice,
    captured_at: capturedAt,
    synced_at: syncedAt,
  }
}

// ---------------------------------------------------------------------------
// 写入
// ---------------------------------------------------------------------------

/** 逐行的 meta.changes；假 D1 或旧实现没给就乐观按 1（结果只影响计数，不影响库状态） */
function changesOf(result: D1Result<unknown> | undefined): number {
  const changes = result?.meta?.changes
  return typeof changes === "number" ? changes : 1
}

/**
 * POST /api/sleep/ingest 的业务部分。
 *
 * 关键约定（§5）：
 *   * **逐夜独立判定**：单夜坏数据只进 `rejected`，好夜照写，不整批失败；
 *   * 全部通过则单事务写（`env.DB.batch()`，D1 的 batch 就是事务语义）；
 *   * 每夜一条 INSERT 而不是多行 VALUES：21 列 × N 行会撞 D1 单语句 100 个绑定参数上限，
 *     而且拆开后才能逐行读 `meta.changes` 判断到底 inserted / updated / unchanged。
 *
 * `now` 可注入，测试里用来固定「今天」。
 */
export async function ingestNights(env: Env, body: unknown, now = Date.now()): Promise<SleepIngestResult> {
  if (!isPlainObject(body)) throw new HttpError(400, "请求体必须是 JSON 对象", "invalid_body")

  const version = body.version
  if (version !== undefined && version !== null && version !== 1) {
    throw new HttpError(400, `不支持的 version: ${show(version)}（只接受 1）`, "unsupported_version")
  }

  const rawDevice = body.device
  if (rawDevice !== undefined && rawDevice !== null && typeof rawDevice !== "string") {
    throw new HttpError(400, "device 必须是字符串或 null", "invalid_body")
  }
  const defaultDevice = typeof rawDevice === "string" && rawDevice.length > 0 ? rawDevice.slice(0, 128) : null

  const rawNights = body.nights
  if (!Array.isArray(rawNights)) throw new HttpError(400, "nights 必须是数组", "invalid_body")
  if (rawNights.length > MAX_NIGHTS_PER_BATCH) {
    throw new HttpError(
      400,
      `nights 一次最多 ${MAX_NIGHTS_PER_BATCH} 夜（收到 ${rawNights.length}），回填请分批`,
      "too_many_nights",
    )
  }
  if (rawNights.length === 0) return { inserted: 0, updated: 0, unchanged: 0, rejected: [] }

  const todayYmd = ymdShanghai(now)
  const rejected: SleepRejection[] = []
  const rows: SleepNightRow[] = []
  const seen = new Set<string>()

  for (let i = 0; i < rawNights.length; i++) {
    const raw = rawNights[i]
    // 回显客户端给的 night；给不出来就用下标当标签，iOS 日志里至少能定位到第几夜
    const label = isPlainObject(raw) && typeof raw.night === "string" ? raw.night : `nights[${i}]`
    try {
      const row = validateNight(raw, `nights[${i}]`, todayYmd, now, defaultDevice)
      if (seen.has(row.night)) {
        rejectNight(`同一批里 night=${row.night} 重复出现（第 ${i} 项），请合并后重传`)
      }
      seen.add(row.night)
      rows.push(row)
    } catch (e) {
      if (!(e instanceof BadNight)) throw e
      rejected.push({ night: label, reason: e.message })
    }
  }

  // 线上可观测性：被拒原因只回给客户端，`wrangler tail` 默认看不到。
  // 这里只记 night + 校验原因（不含分段/分期等健康数据），用于定位客户端与服务端的契约偏差。
  if (rejected.length > 0) {
    const head = rejected
      .slice(0, 5)
      .map((r) => `${r.night}: ${r.reason}`)
      .join(" | ")
    console.warn(`sleep ingest 被拒 ${rejected.length}/${rawNights.length} 夜 -> ${head}`)
  }

  if (rows.length === 0) return { inserted: 0, updated: 0, unchanged: 0, rejected }

  // 先读旧 captured_at：用来把 batch 结果翻译成 inserted / updated / unchanged。
  // 32 个绑定参数，远低于 D1 单语句 100 的上限。
  const placeholders = rows.map((_, i) => `?${i + 1}`).join(", ")
  const existingRes = await env.DB.prepare(
    `SELECT night, captured_at FROM sleep_nights WHERE night IN (${placeholders})`,
  )
    .bind(...rows.map((r) => r.night))
    .all<{ night: string; captured_at: number }>()
  const existing = new Map<string, number>()
  for (const r of existingRes?.results ?? []) existing.set(r.night, r.captured_at)

  const statements: D1PreparedStatement[] = rows.map((row) =>
    env.DB.prepare(UPSERT_SQL).bind(
      row.night,
      row.in_bed_start,
      row.in_bed_end,
      row.sleep_start,
      row.sleep_end,
      row.tst_min,
      row.waso_min,
      row.efficiency,
      row.deep_min,
      row.core_min,
      row.rem_min,
      row.unspecified_min,
      row.awake_min,
      row.staged,
      row.source,
      row.source_name,
      row.segments,
      row.tz,
      row.device,
      row.captured_at,
      row.synced_at,
    ),
  )

  let results: D1Result<unknown>[]
  try {
    results = await env.DB.batch(statements)
  } catch (e) {
    throw new HttpError(
      500,
      `睡眠数据写入失败，已整体回滚: ${e instanceof Error ? e.message : String(e)}`,
      "sleep_commit_failed",
    )
  }
  const failed = results.find((r) => (r as { success?: boolean }).success === false)
  if (failed) throw new HttpError(500, "睡眠数据写入失败，已整体回滚", "sleep_commit_failed")

  let inserted = 0
  let updated = 0
  let unchanged = 0
  for (const [i, row] of rows.entries()) {
    const prev = existing.get(row.night)
    // meta.changes = 0 说明单调 upsert 的 WHERE 没过（旧数据想覆盖新数据）或并发下被人抢先
    const changed = changesOf(results[i]) > 0
    if (prev === undefined) {
      if (changed) inserted++
      else unchanged++
    } else if (row.captured_at >= prev && changed) {
      updated++
    } else {
      unchanged++
    }
  }

  return { inserted, updated, unchanged, rejected }
}

// ---------------------------------------------------------------------------
// 读取
// ---------------------------------------------------------------------------

/**
 * 读回 segments。D1 里它是不透明 TEXT：坏一行只该毁这一夜的分期条，
 * 不该让整页 500（看板宁可少画分期也不能打不开），所以解析失败退化成空数组并打日志。
 */
function parseStoredSegments(raw: string, night: string): SleepSeg[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    parsed = null
  }
  if (!Array.isArray(parsed)) {
    console.error(JSON.stringify({ event: "sleep_segments_corrupt", night, raw: String(raw).slice(0, 64) }))
    return []
  }
  const out: SleepSeg[] = []
  for (const item of parsed) {
    if (!Array.isArray(item) || item.length !== 3) continue
    const k = item[0]
    const a = item[1]
    const b = item[2]
    if (isInt(k) && isInt(a) && isInt(b)) out.push([k, a, b])
  }
  return out
}

/** D1 行 → API 形状（camelCase）。全项目只在这里做一次映射，别在路由里散着写 */
export function rowToNight(row: SleepNightRow): SleepNight {
  return {
    night: row.night,
    inBedStart: row.in_bed_start,
    inBedEnd: row.in_bed_end,
    sleepStart: row.sleep_start,
    sleepEnd: row.sleep_end,
    tstMin: row.tst_min,
    wasoMin: row.waso_min,
    efficiency: row.efficiency,
    deepMin: row.deep_min,
    coreMin: row.core_min,
    remMin: row.rem_min,
    unspecifiedMin: row.unspecified_min,
    awakeMin: row.awake_min,
    staged: row.staged === 1,
    source: row.source,
    sourceName: row.source_name,
    segments: parseStoredSegments(row.segments, row.night),
    tz: row.tz,
    device: row.device,
    capturedAt: row.captured_at,
    syncedAt: row.synced_at,
  }
}

/** 查询参数里的日期：形状 + 日历都要对，否则静默查不到会让人以为「那天没睡」 */
function assertYmd(raw: string, field: string): string {
  const v = raw.trim()
  if (!RE_NIGHT.test(v) || !isRealDate(v)) {
    throw new HttpError(400, `${field} 必须是 'YYYY-MM-DD'（收到 ${raw}）`, "invalid_range")
  }
  return v
}

/**
 * GET /api/sleep/nights?from=&to=
 *
 * 闭区间（`night BETWEEN from AND to`）；`from`/`to` 缺省时给最近 30 天
 * （只缺 `to` → 今天；只缺 `from` → `to` 往前 29 天，含首尾正好 30 天）。
 * 排序按 night 升序（时间序列的自然顺序，看板直接往时间轴上叠）。
 */
export async function listNights(env: Env, url: URL, now = Date.now()): Promise<SleepNightsPage> {
  const rawTo = url.searchParams.get("to")
  const rawFrom = url.searchParams.get("from")

  const to = rawTo === null || rawTo.trim() === "" ? ymdShanghai(now) : assertYmd(rawTo, "to")
  const from =
    rawFrom === null || rawFrom.trim() === ""
      ? addDaysYmd(to, -(SLEEP_QUERY_DEFAULT_DAYS - 1))
      : assertYmd(rawFrom, "from")

  if (from > to) {
    throw new HttpError(400, `from=${from} 晚于 to=${to}`, "invalid_range")
  }
  const spanDays = ymdToDayNumber(to) - ymdToDayNumber(from)
  if (spanDays > SLEEP_QUERY_MAX_SPAN_DAYS) {
    throw new HttpError(
      400,
      `查询跨度 ${spanDays} 天超过上限 ${SLEEP_QUERY_MAX_SPAN_DAYS} 天，请分段拉取`,
      "range_too_wide",
    )
  }

  const res = await env.DB.prepare(
    `${SLEEP_SELECT} WHERE night >= ?1 AND night <= ?2 ORDER BY night ASC`,
  )
    .bind(from, to)
    .all<SleepNightRow>()

  const nights = (res?.results ?? []).map(rowToNight)
  return { nights, count: nights.length }
}
