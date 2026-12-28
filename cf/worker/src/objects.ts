/**
 * R2 对象层：流式写入 + RFC 7233 Range 代理
 *
 * 两个硬性约束（docs/cloud-native-plan.md §3/§5）：
 *   1. PUT 必须**流式**转发给 R2 binding（`env.BUCKET.put(key, request.body)`）。
 *      L0 单条 13 MB 左右，绝不能 readAll 进内存再写。
 *   2. GET /f/* 必须**完整**实现 RFC 7233 的三种 Range。这不是可选项：
 *      DuckDB-WASM 读 parquet 的第一步就是 `Range: bytes=-4` 取文件尾的 `PAR1` magic，
 *      把后缀形式当成 `0-4` 处理（sirv 就这么错）⇒ `No magic bytes found at end of file`
 *      ⇒ 任何 parquet 都读不了。
 *
 *         闭区间  bytes=100-199  → 206，Content-Range: bytes 100-199/<total>
 *         开区间  bytes=100-      → 206，Content-Range: bytes 100-<total-1>/<total>
 *         后缀    bytes=-4        → 206，Content-Range: bytes <total-4>-<total-1>/<total>
 *         不带 Range              → 200 全量
 *         越界/不可满足            → 416 + Content-Range: bytes [star]/<total>（[star] 是字面量星号）
 *
 * 对象键约定（§3 + lead 修正）：
 *   data/signal/record_id=<RID>/data.ecgl0    ← ECGL0 容器（不是 parquet）
 *   data/events/record_id=<RID>/data.parquet
 *   data/metrics/<tbl>/record_id=<RID>/data.parquet
 *   data/metrics/daily/data.parquet         ← 跨记录日表，唯一无 hive 分区的对象
 * 代理必须原样保留 key 的完整路径：`record_id` 列不在 parquet 里，是 DuckDB 从
 * `<...>/record_id=<RID>/` 目录名 hive 推出来的，路径一改这一列就丢了。
 *
 * 额外允许一个 `assets/` 前缀（**不属于数据湖 catalog**）：Workers 静态资源单文件上限
 * 25 MiB，而 duckdb-wasm 的 wasm bundle 有 32.66 MiB，放不进 [assets] 目录。
 * 这类大二进制改由 R2 存、Worker 经 /f/* 同源代发（前端把 duckdb 的 mainModule 指向
 * `/f/assets/wasm/duckdb-eh.wasm` 即可），享受与 parquet 相同的 Range / 缓存语义。
 */

import { HttpError, type Env } from "./auth"

/**
 * 缓存策略（§3）。
 *
 * **数据湖对象是可变的**：键里没有内容 hash，`PUT` 允许原地覆盖（重传 / 重算是正常操作）。
 * 如果无条件下发 `immutable`，浏览器会在最长一年里拒绝回源 —— 对象早就换了，看板还是旧数，
 * 而且没有任何报错。所以分两档：
 *
 *   `?v=<etag|version>` 有值 → URL 自己就是内容标识，可以放心一年 immutable；
 *   没有 `?v=`            → 只允许 revalidate（仍然带 ETag，条件请求回 304，几乎不花字节）。
 *
 * cf/web 的 `fileUrl()` 从一个版本串之后就一直带 `?v=`（见 `src/api.ts`）；
 * 不带 `?v=` 的只可能是老客户端 / 手敲 curl / 脚本，它们宁可多一次 304 也不能读旧字节。
 */
const IMMUTABLE_CACHE = "private, max-age=31536000, immutable"
const REVALIDATE_CACHE = "private, no-cache"

/** 只有带 `?v=` 的 URL 才配拿 immutable：见上面的注释。 */
function cacheControlFor(request: Request): string {
  try {
    return new URL(request.url).searchParams.has("v") ? IMMUTABLE_CACHE : REVALIDATE_CACHE
  } catch {
    return REVALIDATE_CACHE
  }
}

/** 单次 PUT 上限。Workers 请求体上限 100 MB（付费 500 MB），单条 24 h 记录约 14 MB */
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024

/** 对象键最大长度 */
const MAX_KEY_LEN = 1024

/**
 * 数据湖对象键。
 *
 * `signal` 是唯一不用 parquet 的层：L0 波形走自研 ECGL0 容器（`data.ecgl0`），
 * 所以两条记录路径分别建正则 —— 容器格式与层名绑定，不能互相串。
 */
const SIGNAL_PATH_RE = /^data\/signal\/record_id=([A-Za-z0-9_.-]+)\/data\.ecgl0$/
const EVENTS_PATH_RE = /^data\/events\/record_id=([A-Za-z0-9_.-]+)\/data\.parquet$/
const METRIC_PATH_RE = /^data\/metrics\/([a-z0-9_]+)\/record_id=([A-Za-z0-9_.-]+)\/data\.parquet$/
const EVENTS_COMPACT_RE = /^data\/events\/day=(\d{4}-\d{2}-\d{2})\/gen=([A-Za-z0-9_-]{4,64})\.parquet$/
const METRIC_COMPACT_RE = /^data\/metrics\/(hr_1min|hrv_5min|hourly)\/month=(\d{4}-\d{2})\/gen=([A-Za-z0-9_-]{4,64})\.parquet$/
/** 跨记录日表：唯一没有 hive 分区的对象（lead 2026-10-29 修正，`record_id=*` 不是合法键段） */
const DAILY_PATH = "data/metrics/daily/data.parquet"

/** 非数据湖的静态大文件（wasm/js/css/字体等），不进 D1 catalog */
const ASSET_PREFIX = "assets/"
const ASSET_KEY_RE = /^assets\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/

const CONTENT_TYPES: Record<string, string> = {
  wasm: "application/wasm",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  html: "text/html; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  woff2: "font/woff2",
  woff: "font/woff",
  parquet: "application/vnd.apache.parquet",
  // 自研容器没有注册的 IANA 类型，用 application/octet-stream 最诚实
  // （别写成 application/parquet，那会让 DuckDB/浏览器误判）
  ecgl0: "application/octet-stream",
}

export interface KeyInfo {
  /** signal | events | metrics */
  layer: "signal" | "events" | "metrics"
  /** metrics 表名；signal/events 为 null */
  tbl: string | null
  /** 记录 id；跨记录共享对象（daily / compacted）为 null */
  rid: string | null
  /** compaction 分区键：events 为 YYYY-MM-DD，metrics 为 YYYY-MM；非 compaction 对象为 null */
  partition: string | null
  /** compaction 不可变代次；非 compaction 对象为 null */
  gen: string | null
}

function isValidIsoDay(day: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (!m) return false
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false
  const dt = new Date(Date.UTC(y, mo - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
}

function isValidIsoMonth(month: string): boolean {
  const m = /^(\d{4})-(\d{2})$/.exec(month)
  if (!m) return false
  const mo = Number(m[2])
  return mo >= 1 && mo <= 12
}

/** 是否是 `assets/` 下的静态大文件（不进 catalog） */
export function isAssetKey(key: string): boolean {
  return ASSET_KEY_RE.test(key)
}

/** 按扩展名推断 Content-Type；未知扩展名给 application/octet-stream */
export function contentTypeFor(key: string): string {
  const dot = key.lastIndexOf(".")
  const ext = dot >= 0 ? key.slice(dot + 1).toLowerCase() : ""
  return CONTENT_TYPES[ext] ?? "application/octet-stream"
}

/** 解析数据湖对象键；不是本湖的键返回 null */
export function parseObjectKey(key: string): KeyInfo | null {
  if (key === DAILY_PATH) return { layer: "metrics", tbl: "daily", rid: null, partition: null, gen: null }
  const sig = SIGNAL_PATH_RE.exec(key)
  if (sig) return { layer: "signal", tbl: null, rid: sig[1] as string, partition: null, gen: null }
  const ev = EVENTS_PATH_RE.exec(key)
  if (ev) return { layer: "events", tbl: null, rid: ev[1] as string, partition: null, gen: null }
  const met = METRIC_PATH_RE.exec(key)
  if (met) return { layer: "metrics", tbl: met[1] as string, rid: met[2] as string, partition: null, gen: null }
  const evc = EVENTS_COMPACT_RE.exec(key)
  if (evc && isValidIsoDay(evc[1] as string)) {
    return { layer: "events", tbl: null, rid: null, partition: evc[1] as string, gen: evc[2] as string }
  }
  const metc = METRIC_COMPACT_RE.exec(key)
  if (metc && isValidIsoMonth(metc[2] as string)) {
    return {
      layer: "metrics",
      tbl: metc[1] as string,
      rid: null,
      partition: metc[2] as string,
      gen: metc[3] as string,
    }
  }
  return null
}

/**
 * 把 URL path 尾段还原成对象键：逐段 decode，拒绝空段 / `.` / `..` / 反斜杠，
 * 防止 `%2F` 之类的编码在 decode 后制造出额外路径层级。
 * 注意 cf/web 用 `key.split('/').map(encodeURIComponent)` 拼 URL，所以每段是独立编码的。
 */
export function decodeKeyFromPath(rawRest: string): string {
  const segments = rawRest.split("/")
  const decoded: string[] = []
  for (const seg of segments) {
    let d: string
    try {
      d = decodeURIComponent(seg)
    } catch {
      throw new HttpError(400, "对象键包含非法百分号编码", "bad_key")
    }
    if (d === "" || d === "." || d === ".." || d.includes("/") || d.includes("\\")) {
      throw new HttpError(400, `非法对象键片段: ${JSON.stringify(seg)}`, "bad_key")
    }
    if (d.length > 255) {
      throw new HttpError(400, "对象键片段过长", "bad_key")
    }
    decoded.push(d)
  }
  const key = decoded.join("/")
  if (key.length > MAX_KEY_LEN) {
    throw new HttpError(400, "对象键过长", "bad_key")
  }
  return key
}

// ---------------------------------------------------------------------------
// PUT
// ---------------------------------------------------------------------------

export interface PutResult {
  key: string
  size: number
  etag: string
  uploaded: string
  contentType: string
}

/** PUT /api/obj/<key>：流式写入 R2，返回对象元数据 */
export async function putObject(env: Env, rawRest: string, request: Request): Promise<PutResult> {
  const key = decodeKeyFromPath(rawRest)
  const asset = isAssetKey(key)
  if (!asset && !parseObjectKey(key)) {
    throw new HttpError(
      400,
      `不是合法的对象键: ${key}；数据湖键应为 ` +
        `data/signal/record_id=<RID>/data.ecgl0、data/events/record_id=<RID>/data.parquet、` +
        `data/metrics/<tbl>/record_id=<RID>/data.parquet（跨记录日表 ${DAILY_PATH}），` +
        `静态大文件用 assets/...`,
      "bad_key",
    )
  }

  const lenHeader = request.headers.get("content-length")
  if (lenHeader !== null) {
    const len = Number(lenHeader)
    if (!Number.isFinite(len) || len <= 0) {
      throw new HttpError(411, `Content-Length 非法: ${lenHeader}`, "bad_content_length")
    }
    if (len > MAX_UPLOAD_BYTES) {
      throw new HttpError(413, `对象 ${len} B 超过单次上传上限 ${MAX_UPLOAD_BYTES} B`, "object_too_large")
    }
  }
  if (!request.body) {
    throw new HttpError(400, "PUT 必须带请求体", "empty_body")
  }

  // 按扩展名决定 Content-Type：
  // * `assets/` 下的静态文件（wasm/js/css）靠扩展名纠正（前端 putObject 一律发 octet-stream）
  // * 数据湖对象也按扩展名走：signal 是 `.ecgl0`（application/octet-stream），
  //   其余 5 张是 `.parquet`（application/vnd.apache.parquet）。
  //   以前这里硬写 parquet，signal 换成 ecgl0 后会给出错误的 Content-Type。
  const contentType = contentTypeFor(key)

  let obj: R2Object
  try {
    // 关键：直接把 request.body 这个 ReadableStream 交给 R2，全程不落内存
    // 落库的 httpMetadata.cacheControl 只是兜底（我们自己的响应头上面覆写）：
    // 对象键可变，所以存 revalidate，别让任何绕过 Worker 的直读路径拿到 immutable。
    obj = await env.BUCKET.put(key, request.body, {
      httpMetadata: { contentType, cacheControl: REVALIDATE_CACHE },
    })
  } catch (e) {
    throw new HttpError(502, `R2 写入失败: ${e instanceof Error ? e.message : String(e)}`, "r2_put_failed")
  }

  return { key, size: obj.size, etag: obj.etag, uploaded: obj.uploaded.toISOString(), contentType }
}

// ---------------------------------------------------------------------------
// Range 解析
// ---------------------------------------------------------------------------

type RangeSpec =
  | { kind: "closed"; start: number; end: number }
  | { kind: "open"; start: number }
  | { kind: "suffix"; length: number }

const RANGE_RE = /^bytes=(\d*)-(\d*)$/i

/**
 * 解析单段 Range。返回 null 表示「忽略 Range 回 200」（多段/非 bytes 单位，RFC 允许忽略），
 * "invalid" 表示语法上不可满足（回 416）。
 */
function parseRange(raw: string | null): RangeSpec | null | "invalid" {
  if (raw === null) return null
  const m = RANGE_RE.exec(raw.trim())
  if (!m) return null
  const a = m[1] ?? ""
  const b = m[2] ?? ""
  if (a === "" && b === "") return "invalid"
  if (a === "") {
    const n = Number(b)
    if (!Number.isSafeInteger(n)) return "invalid"
    return { kind: "suffix", length: n } // n === 0 ⇒ 416
  }
  const start = Number(a)
  if (!Number.isSafeInteger(start)) return "invalid"
  if (b === "") return { kind: "open", start }
  const end = Number(b)
  if (!Number.isSafeInteger(end) || end < start) return "invalid"
  return { kind: "closed", start, end }
}

/** 把解析结果翻译成 R2 binding 的 range 参数（用 {offset,length} / {suffix}，不自己读全文件） */
function toR2Range(spec: RangeSpec): { offset: number; length?: number } | { suffix: number } {
  switch (spec.kind) {
    case "suffix":
      return { suffix: spec.length }
    case "open":
      return { offset: spec.start }
    case "closed":
      return { offset: spec.start, length: spec.end - spec.start + 1 }
  }
}

function isSatisfiable(spec: RangeSpec, total: number): boolean {
  switch (spec.kind) {
    case "suffix":
      return spec.length > 0 && total > 0
    case "open":
      return spec.start < total
    case "closed":
      return spec.start < total
  }
}

// ---------------------------------------------------------------------------
// 响应构造
// ---------------------------------------------------------------------------

function baseHeaders(obj: R2Object, contentType: string, cacheControl: string): Headers {
  const headers = new Headers()
  headers.set("accept-ranges", "bytes")
  headers.set("cache-control", cacheControl)
  headers.set("content-type", contentType)
  headers.set("etag", obj.httpEtag)
  headers.set("last-modified", obj.uploaded.toUTCString())
  headers.set("x-content-type-options", "nosniff")
  return headers
}

/** 416：Content-Range 为 `bytes [star]/<total>`，不带 body */
function rangeNotSatisfiable(total: number | null, contentType: string, cacheControl: string): Response {
  const headers = new Headers()
  headers.set("accept-ranges", "bytes")
  headers.set("cache-control", cacheControl)
  headers.set("content-type", contentType)
  headers.set("x-content-type-options", "nosniff")
  if (total !== null) headers.set("content-range", `bytes */${total}`)
  headers.set("content-length", "0")
  return new Response(null, { status: 416, headers })
}

function etagMatches(ifNoneMatch: string | null, ...etags: string[]): boolean {
  if (!ifNoneMatch) return false
  const wanted = ifNoneMatch
    .split(",")
    .map((s) => s.trim().replace(/^W\//, "").replace(/^"|"$/g, ""))
    .filter(Boolean)
  if (wanted.includes("*")) return true
  return etags.some((e) => {
    const bare = e.replace(/^W\//, "").replace(/^"|"$/g, "")
    return wanted.includes(bare)
  })
}

function bodyOf(
  obj: R2ObjectBody,
  offset: number,
  length: number,
  total: number,
  contentType: string,
  cacheControl: string,
): Response {
  const headers = baseHeaders(obj, contentType, cacheControl)
  headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${total}`)
  headers.set("content-length", String(length))
  return new Response(obj.body, { status: 206, headers })
}

// ---------------------------------------------------------------------------
// GET / HEAD
// ---------------------------------------------------------------------------

/** HEAD：用 head() 取元数据，不读 body（13 MB 的 parquet / 32 MB 的 wasm 不能因为 HEAD 被拉下来） */
async function headObject(
  env: Env,
  key: string,
  spec: RangeSpec | null | "invalid",
  contentType: string,
  cacheControl: string,
): Promise<Response> {
  const obj = await env.BUCKET.head(key)
  if (!obj) throw new HttpError(404, `对象不存在: ${key}`, "object_not_found")
  const headers = baseHeaders(obj, contentType, cacheControl)

  if (spec === null) {
    headers.set("content-length", String(obj.size))
    return new Response(null, { status: 200, headers })
  }
  if (spec === "invalid" || !isSatisfiable(spec, obj.size)) {
    headers.set("content-range", `bytes */${obj.size}`)
    headers.set("content-length", "0")
    return new Response(null, { status: 416, headers })
  }

  let offset: number
  let length: number
  switch (spec.kind) {
    case "suffix":
      length = Math.min(spec.length, obj.size)
      offset = obj.size - length
      break
    case "open":
      offset = spec.start
      length = obj.size - offset
      break
    case "closed":
      offset = spec.start
      length = Math.min(spec.end, obj.size - 1) - offset + 1
      break
  }
  headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`)
  headers.set("content-length", String(length))
  return new Response(null, { status: 206, headers })
}

type RangedGet = { obj: R2ObjectBody } | { unsatisfiable: number }

/**
 * 按 Range 取对象。R2 对「长度超出 EOF」「offset 越界」等边界组合的行为不完全统一，
 * 所以只在**抛错**时补一次 head 判定：要么确认 416，要么用 head 得到 total 重新钳制后重试。
 * 正常路径（DuckDB 的典型请求）永远是 1 次 R2 操作。
 */
async function getWithRange(env: Env, key: string, spec: RangeSpec): Promise<RangedGet> {
  try {
    const obj = await env.BUCKET.get(key, { range: toR2Range(spec) })
    if (!obj) throw new HttpError(404, `对象不存在: ${key}`, "object_not_found")
    return { obj }
  } catch (e) {
    if (e instanceof HttpError) throw e
    const head = await env.BUCKET.head(key)
    if (!head) throw new HttpError(404, `对象不存在: ${key}`, "object_not_found")
    const total = head.size
    if (!isSatisfiable(spec, total)) return { unsatisfiable: total }

    // end 超过 EOF 等情形：用真实 total 钳制后重试
    const retryRange =
      spec.kind === "closed"
        ? { offset: spec.start, length: Math.min(spec.end, total - 1) - spec.start + 1 }
        : spec.kind === "open"
          ? { offset: spec.start }
          : { suffix: Math.min(spec.length, total) }
    const retry = await env.BUCKET.get(key, { range: retryRange })
    if (!retry) throw new HttpError(502, `R2 读取失败: ${key}`, "r2_get_failed")
    return { obj: retry }
  }
}

/** GET/HEAD /f/<key>：R2 Range 代理（数据湖 parquet + assets/ 静态大文件共用） */
export async function serveObject(env: Env, rawRest: string, request: Request): Promise<Response> {
  const key = decodeKeyFromPath(rawRest)
  const asset = isAssetKey(key)
  if (!asset && !parseObjectKey(key)) {
    throw new HttpError(404, `对象不存在: ${key}`, "object_not_found")
  }
  // 按扩展名推断：signal 是 `.ecgl0`（octet-stream），其余 5 张是 `.parquet`。
  // 以前这里对数据湖对象硬写 parquet，signal 换容器后会给出错误的 Content-Type。
  const contentType = contentTypeFor(key)
  // immutable 只在 URL 自带版本串（`?v=`）时下发，见文件头的缓存策略注释。
  const cacheControl = cacheControlFor(request)

  const rangeHeader = request.headers.get("range")
  const ifNoneMatch = request.headers.get("if-none-match")
  const spec = parseRange(rangeHeader)

  // 条件请求先命中即可省掉 body 读取
  if (ifNoneMatch) {
    const probe = await env.BUCKET.head(key)
    if (!probe) throw new HttpError(404, `对象不存在: ${key}`, "object_not_found")
    if (etagMatches(ifNoneMatch, probe.httpEtag, probe.etag)) {
      return new Response(null, { status: 304, headers: baseHeaders(probe, contentType, cacheControl) })
    }
  }

  if (request.method === "HEAD") return headObject(env, key, spec, contentType, cacheControl)

  if (spec === null) {
    // 无 Range（或多段/非法单位）：200 全量
    const obj = await env.BUCKET.get(key)
    if (!obj) throw new HttpError(404, `对象不存在: ${key}`, "object_not_found")
    const headers = baseHeaders(obj, contentType, cacheControl)
    headers.set("content-length", String(obj.size))
    return new Response(obj.body, { status: 200, headers })
  }
  if (spec === "invalid") {
    const probe = await env.BUCKET.head(key)
    if (!probe) throw new HttpError(404, `对象不存在: ${key}`, "object_not_found")
    return rangeNotSatisfiable(probe.size, contentType, cacheControl)
  }

  const got = await getWithRange(env, key, spec)
  if ("unsatisfiable" in got) return rangeNotSatisfiable(got.unsatisfiable, contentType, cacheControl)

  const obj = got.obj
  const total = obj.size
  if (!obj.range) {
    // 理论上不会发生（我们显式传了 range）；保守起见按 200 全量返回
    const headers = baseHeaders(obj, contentType, cacheControl)
    headers.set("content-length", String(total))
    return new Response(obj.body, { status: 200, headers })
  }

  const range = obj.range as { offset?: number; length?: number }
  const offset = range.offset ?? 0
  const length = range.length ?? total - offset
  if (length <= 0 || offset >= total) return rangeNotSatisfiable(total, contentType, cacheControl)
  return bodyOf(obj, offset, length, total, contentType, cacheControl)
}
