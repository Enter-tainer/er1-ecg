/**
 * Worker 入口：路由分发
 *
 *   静态站        -> assets 层直接返回（不进 Worker；只有 /api/* 与 /f/* 走 run_worker_first）
 *   GET    /api/records            -> D1 列表
 *   GET    /api/records/:rid       -> 记录 + files[]
 *   PUT    /api/obj/:key           -> 流式写 R2
 *   POST   /api/records/:rid/commit-> 单事务写 D1（DELETE files + INSERT files + upsert records）
 *   DELETE /api/records/:rid       -> 先删 R2 对象，再删 D1 行
 *   GET    /f/*                    -> R2 Range 代理（DuckDB-WASM 拉 parquet 字节）
 *   POST   /api/sleep/ingest       -> 睡眠夜批量单调 upsert（#66 旁路 sidecar，见 src/sleep.ts）
 *   GET    /api/sleep/nights       -> 按日期区间读睡眠夜（camelCase）
 *
 * 全部动态路由都先过 Access JWT 校验（src/auth.ts）。同一套代码既是「同源同站」的
 * 静态站后端，也是只读的 parquet 字节出口，所以浏览器里不需要 CORS。
 */

import { MAX_SQL_BODY_BYTES, runAgentSql } from "./agent_sql"
import { HttpError, requireAccess, type AccessIdentity, type Env } from "./auth"
import { commitRecord, deleteRecord, getRecord, listRecords } from "./catalog"
import { commitCompaction, MAX_COMPACTION_BODY_BYTES, resetDerived } from "./compaction"
import { listDaily, upsertDaily } from "./daily"
import { putObject, serveObject } from "./objects"
import { ingestNights, listNights, MAX_SLEEP_BODY_BYTES } from "./sleep"
import { ingestWorkouts, listWorkouts, MAX_WORKOUT_BODY_BYTES } from "./workout"

const JSON_CT = "application/json; charset=utf-8"
const MAX_COMMIT_BODY_BYTES = 1024 * 1024 // commit body 只有元数据，1 MB 上限很宽松

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": JSON_CT,
      // catalog 会变，且响应里有 Access 保护的数据：禁止任何中间层缓存
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  })
}

function text(message: string, status: number, extra: Record<string, string> = {}): Response {
  return new Response(`${message}\n`, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...extra },
  })
}

function methodNotAllowed(allow: string): Response {
  const res = json({ ok: false, error: "方法不允许", code: "method_not_allowed", allow }, 405)
  res.headers.set("allow", allow)
  return res
}

function errorToResponse(err: unknown, isFileRoute: boolean): Response {
  const httpErr = err instanceof HttpError ? err : null
  const status = httpErr?.status ?? 500
  const code = httpErr?.code ?? "internal_error"
  const message =
    httpErr?.message ?? (err instanceof Error ? err.message : typeof err === "string" ? err : "未知错误")
  if (isFileRoute) {
    // 字节端点按纯文本报错：前端 fetch 到 /f/* 时期望的是二进制流，不是 JSON
    return text(`${status} ${code}: ${message}`, status)
  }
  return json({ ok: false, error: message, code }, status)
}

function decodeSegment(segment: string, what: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    throw new HttpError(400, `${what} 不是合法的 URL 编码`, "bad_path")
  }
}

/**
 * 读 JSON body，`maxBytes` 是这一条路由自己的上限。
 * commit 只有元数据（1 MB 很宽松），sleep/ingest 一夜 ~6 KB、31 夜也就 200 KB
 * （512 KB 上限让客户端早点知道「你发多了」，而不是等 D1 报错）。
 * 两条都先看 content-length，再在真读完的文本上复核一次：content-length 可以缺、也可以撒谎。
 */
async function readJsonBody(request: Request, maxBytes = MAX_COMMIT_BODY_BYTES): Promise<unknown> {
  const contentType = request.headers.get("content-type") ?? ""
  if (!/json/i.test(contentType)) {
    throw new HttpError(415, "该接口需要 Content-Type: application/json", "unsupported_media_type")
  }
  const len = Number(request.headers.get("content-length") ?? "0")
  if (Number.isFinite(len) && len > maxBytes) {
    throw new HttpError(413, `请求体超过 ${maxBytes} B`, "body_too_large")
  }
  const bytes = await request.arrayBuffer()
  if (bytes.byteLength > maxBytes) {
    throw new HttpError(413, `请求体超过 ${maxBytes} B`, "body_too_large")
  }
  const raw = new TextDecoder().decode(bytes)
  try {
    return JSON.parse(raw) as unknown
  } catch {
    throw new HttpError(400, "请求体不是合法 JSON", "invalid_json")
  }
}

const RE_COMMIT = /^\/api\/records\/([^/]+)\/commit\/?$/
const RE_RECORD = /^\/api\/records\/([^/]+)\/?$/
const PREFIX_OBJ = "/api/obj/"
const PREFIX_FILE = "/f/"
/** 睡眠 sidecar 的两条固定路径（没有 :id 段，直接用等值判断） */
const SLEEP_INGEST_PATH = "/api/sleep/ingest"
const SLEEP_NIGHTS_PATH = "/api/sleep/nights"

async function route(request: Request, env: Env, url: URL, identity: AccessIdentity): Promise<Response> {
  const path = url.pathname
  const method = request.method

  // ---- CLI / Agent 会话探测（CF Access Managed OAuth 入口，与 traceveil 对齐）----
  if (path === "/api/agent/me" || path === "/api/agent/me/") {
    if (method !== "GET") return methodNotAllowed("GET")
    return json({
      ok: true,
      authenticated: true,
      sub: identity.sub ?? null,
      email: identity.email ?? null,
      iss: identity.iss,
      exp: identity.exp,
      local_dev: identity.dev,
    })
  }

  // ---- CLI / Agent 只读 D1 SQL 查询 ----
  if (path === "/api/agent/sql" || path === "/api/agent/sql/") {
    if (method !== "POST") return methodNotAllowed("POST")
    const body = await readJsonBody(request, MAX_SQL_BODY_BYTES)
    return json(await runAgentSql(env, body))
  }

  // ---- 只读字节出口（R2 Range 代理）----
  if (path.startsWith(PREFIX_FILE)) {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD")
    return serveObject(env, path.slice(PREFIX_FILE.length), request)
  }

  // ---- 写 R2 ----
  if (path.startsWith(PREFIX_OBJ)) {
    if (method !== "PUT") return methodNotAllowed("PUT")
    const result = await putObject(env, path.slice(PREFIX_OBJ.length), request)
    const res = json({ ok: true, ...result })
    // 除了 body（iOS 读 body.etag），也回标准 `ETag` 头：cf/web 的 `putObject()` 只读头。
    // 前端把它塞进 commit 的 `files[].etag`，再拼成 `/f/<key>?v=<etag>`——数据湖对象是
    // 可变键（重传覆盖），没有这个版本串就没法既走 immutable 又拿到新字节。
    res.headers.set("etag", result.etag)
    return res
  }

  // ---- 列表 ----
  if (path === "/api/records" || path === "/api/records/") {
    if (method !== "GET") return methodNotAllowed("GET")
    // 形状对齐 cf/web `src/api.ts` 的 Catalog：{ records:[{...,files:[]}], count, ... }
    return json(await listRecords(env, url))
  }

  // ---- daily（跨记录日表；已从 R2 单对象迁到 D1）----
  if (path === "/api/daily" || path === "/api/daily/") {
    if (method === "GET") return json(await listDaily(env, url))
    if (method === "POST") {
      const body = await readJsonBody(request, 2 * 1024 * 1024)
      return json({ ok: true, ...(await upsertDaily(env, body)) })
    }
    return methodNotAllowed("GET, POST")
  }

  // ---- Single-source-of-truth Parquet compaction & derived reset ----
  if (path === "/api/compaction/commit" || path === "/api/compaction/commit/") {
    if (method !== "POST") return methodNotAllowed("POST")
    const body = await readJsonBody(request, MAX_COMPACTION_BODY_BYTES)
    return json({ ok: true, ...(await commitCompaction(env, body)) })
  }
  if (path === "/api/compaction/reset-derived" || path === "/api/compaction/reset-derived/") {
    if (method !== "POST") return methodNotAllowed("POST")
    const body = await readJsonBody(request, MAX_COMMIT_BODY_BYTES)
    return json({ ok: true, ...(await resetDerived(env, body)) })
  }

  // ---- 提交 catalog（单事务）----
  const commitMatch = RE_COMMIT.exec(path)
  if (commitMatch) {
    if (method !== "POST") return methodNotAllowed("POST")
    const rid = decodeSegment(commitMatch[1] as string, "record_id")
    const body = await readJsonBody(request)
    const result = await commitRecord(env, rid, body)
    return json({ ok: true, ...result })
  }

  // ---- 详情 / 删除 ----
  const recordMatch = RE_RECORD.exec(path)
  if (recordMatch) {
    const rid = decodeSegment(recordMatch[1] as string, "record_id")
    if (method === "GET") {
      // 平铺：记录字段 + files[]（cf/web 直接当 RecordRow 用）
      return json(await getRecord(env, rid))
    }
    if (method === "DELETE") {
      const result = await deleteRecord(env, rid)
      return json({ ok: true, ...result })
    }
    return methodNotAllowed("GET, DELETE")
  }

  // ---- 睡眠（#66 旁路 sidecar）----
  // 与 records/files 完全独立：这两条只碰 sleep_nights 一张表，走的是和上面一样的 Access 鉴权。
  // 失败口径：整批不合格（nights 超上限 / body 超限 / 区间非法）→ 4xx JSON；
  // 单夜不合格 → 200，好夜照写，坏夜进 rejected[]，另外带一个 x-sleep-rejected 头方便 iOS 记日志。
  if (path === SLEEP_INGEST_PATH || path === `${SLEEP_INGEST_PATH}/`) {
    if (method !== "POST") return methodNotAllowed("POST")
    const body = await readJsonBody(request, MAX_SLEEP_BODY_BYTES)
    const result = await ingestNights(env, body)
    const res = json({ ok: true, ...result })
    if (result.rejected.length > 0) res.headers.set("x-sleep-rejected", String(result.rejected.length))
    return res
  }

  if (path === SLEEP_NIGHTS_PATH || path === `${SLEEP_NIGHTS_PATH}/`) {
    if (method !== "GET") return methodNotAllowed("GET")
    return json(await listNights(env, url))
  }

  // ---- 锻炼标签（#93）；仍由 fetch 的统一 Access 校验保护 ----
  if (path === "/api/workouts/ingest" || path === "/api/workouts/ingest/") {
    if (method !== "POST") return methodNotAllowed("POST")
    const result = await ingestWorkouts(env, await readJsonBody(request, MAX_WORKOUT_BODY_BYTES))
    const res = json({ ok: true, ...result })
    if (result.rejected.length) res.headers.set("x-workout-rejected", String(result.rejected.length))
    return res
  }
  if (path === "/api/workouts" || path === "/api/workouts/") {
    if (method !== "GET") return methodNotAllowed("GET")
    return json(await listWorkouts(env, url))
  }

  return json({ ok: false, error: `未知路由: ${method} ${path}`, code: "not_found" }, 404)
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname
    const isFileRoute = path === "/f" || path.startsWith(PREFIX_FILE)
    const isApiRoute = path === "/api" || path.startsWith("/api/")

    try {
      if (isApiRoute || isFileRoute) {
        // 先鉴权再路由：未通过的请求连「路由是否存在」都不暴露
        const identity = await requireAccess(request, env)
        return await route(request, env, url, identity)
      }

      // 正常情况下静态资源由 assets 层直接返回，走不到这里。
      // 本地 dev 若 ../web/dist 尚未构建，这里给一个明确的 404 而不是崩掉。
      return text(`404 not_found: 未命中静态资源与 API 路由（${path}）`, 404)
    } catch (err) {
      // 非预期异常也打日志，便于 wrangler tail 排查
      if (!(err instanceof HttpError) || err.status >= 500) {
        console.error(
          JSON.stringify({
            event: "request_failed",
            method: request.method,
            path,
            error: err instanceof Error ? err.message : String(err),
          }),
        )
      }
      return errorToResponse(err, isFileRoute)
    }
  },
} satisfies ExportedHandler<Env>
