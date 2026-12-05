#!/usr/bin/env node
/**
 * 本地冒烟测试：真实起 `wrangler dev`（miniflare 本地模式，无需 Cloudflare 账号），
 * 用 Node 自带 fetch 把 Worker 的每条契约路由打一遍，最后断言「鉴权关不掉」。
 *
 * 覆盖：
 *   1. 鉴权反向用例（无 JWT / 坏 JWT / alg=none / 未配置 Access 时必须 fail-closed）
 *   2. PUT /api/obj/* 流式写 R2（含 4 MiB 大对象）
 *   3. commit 前不可见（published_at 原子发布）→ POST commit → 列表/详情可见
 *   4. GET /f/* 全量字节、206 Range（前缀/后缀/单段）、HEAD、ETag 304
 *   5. commit 幂等（重复提交不产生重复 files 行）与校验失败不落库
 *   6. DELETE 先删 R2 再删 D1，删除后 /f/* 与 D1 都查不到
 *   7. 离线 JWT 单元校验：用 Node 生成的 RSA 密钥 + 打桩 JWKS 端点，
 *      直接 import src/auth.ts 验证 RS256 验签 / exp / iss / aud / 缓存 / 本地绕过闸门
 *
 * 用法：
 *   node test/smoke.mjs                     # 全套（自己起 2 个实例 + 离线单测）
 *   node test/smoke.mjs --skip-auth-unit    # 跳过离线单测
 *   node test/smoke.mjs --no-schema         # 不重放 schema.sql
 *   node test/smoke.mjs --base-url http://127.0.0.1:8787  # 打已在跑的实例（只跑 CRUD 部分）
 *
 * 退出码：0 全通过，1 有失败。
 */

import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, "..") // cf/worker
const WRANGLER_JS = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js")
const DAILY_SPEC = JSON.parse(
  readFileSync(join(ROOT, "..", "..", "scripts", "catalog", "daily_tables.json"), "utf8"),
)
const DAILY_COLUMNS = DAILY_SPEC.tables.daily.map((c) => c.name)
const EXTRA_COLUMNS = DAILY_SPEC.tables.daily_extra.map((c) => c.name)
const STRING_COLUMNS = new Set([
  "day_ts",
  "primary_record_id",
  "records",
  "t0_local",
  "t_end_local",
  "formula_version",
])

/** 造一行完整 109 列（只用于 POST /api/daily 契约测试）。 */
function fullDailyRow(day) {
  const row = { day, formula_version: "daily-rus1.0", day_ts: `${day}T00:00:00+08:00` }
  for (const col of [...DAILY_COLUMNS, ...EXTRA_COLUMNS]) {
    if (col === "day" || col === "computed_at" || col in row) continue
    row[col] = STRING_COLUMNS.has(col)
      ? col === "records" || col === "primary_record_id"
        ? "R20260101000000"
        : col === "t0_local"
          ? `${day}T00:00:00+08:00`
          : col === "t_end_local"
            ? `${day}T23:59:59+08:00`
            : `${day}T00:00:00+08:00`
      : 1
  }
  return row
}

const RID = "R20260101000000"
const RID_OTHER = "R20260101000001"
const PORT_BYPASS = 8791 // DEV_NO_AUTH=1（本地 CRUD 用）
const PORT_SECURE = 8792 // 不注入 DEV_NO_AUTH，模拟生产

const args = new Set(process.argv.slice(2))
const flagValue = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`${name}=`))
  return hit ? hit.slice(name.length + 1) : null
}
const BASE_URL = flagValue("--base-url")
const SKIP_AUTH_UNIT = args.has("--skip-auth-unit")
const SKIP_SCHEMA = args.has("--no-schema")

// ---------------------------------------------------------------------------
// 断言小工具
// ---------------------------------------------------------------------------
let passed = 0
let failed = 0
let skipped = 0
const failures = []

const useColor = process.stdout.isTTY !== false && !process.env.NO_COLOR
const c = (code, s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s)

function pass(name) {
  passed++
  console.log(`  ${c(32, "PASS")} ${name}`)
}

function fail(name, detail) {
  failed++
  failures.push({ name, detail })
  console.log(`  ${c(31, "FAIL")} ${name}${detail ? `  ->  ${detail}` : ""}`)
}

function skip(name, why) {
  skipped++
  console.log(`  ${c(33, "SKIP")} ${name}${why ? `  (${why})` : ""}`)
}

function check(name, cond, detail = "") {
  if (cond) pass(name)
  else fail(name, detail)
}

function eq(name, actual, expected) {
  check(name, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
}

function section(title) {
  console.log(`\n${c(36, "▸")} ${c(1, title)}`)
}

const b64urlToBuf = (s) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64")
const bufEq = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0

// ---------------------------------------------------------------------------
// wrangler dev 生命周期
// ---------------------------------------------------------------------------
function ensureWrangler() {
  if (!existsSync(WRANGLER_JS)) {
    throw new Error(`找不到 ${WRANGLER_JS}，请先在 cf/worker 里执行 pnpm install`)
  }
}

function applySchema() {
  for (const file of ["schema.sql", "schema_daily.sql"]) {
    const r = spawnSync(
      process.execPath,
      [WRANGLER_JS, "d1", "execute", "DB", "--local", `--file=${file}`],
      { cwd: ROOT, encoding: "utf8", env: { ...process.env, CI: "1" } },
    )
    if (r.status !== 0) {
      throw new Error(`${file} 应用失败:\n${r.stdout ?? ""}\n${r.stderr ?? ""}`)
    }
  }
}

/** 种一行 D1 daily（线上由 scripts/catalog/publish_d1.py 从本地 parquet 生成） */
function seedDailyRow() {
  const sql =
    "DELETE FROM daily; DELETE FROM daily_extra; " +
    "INSERT OR REPLACE INTO daily (day, day_ts, coverage_min, rest_hr, rest_rmssd) " +
    "VALUES ('2026-01-02', '2026-01-02T00:00:00+08:00', 720, 55.5, 88.8)"
  const r = spawnSync(
    process.execPath,
    [WRANGLER_JS, "d1", "execute", "DB", "--local", "--command", sql],
    { cwd: ROOT, encoding: "utf8", env: { ...process.env, CI: "1" } },
  )
  if (r.status !== 0) {
    throw new Error(`种 D1 daily 行失败:\n${r.stdout ?? ""}\n${r.stderr ?? ""}`)
  }
}

/** 种一条跨记录 daily 行（线上由 scripts/catalog/publish_d1.py 负责；冒烟测试自己造数据） */
function seedSharedFile() {
  const sql =
    "INSERT OR REPLACE INTO files (record_id, layer, tbl, key, rows, bytes, t0, t_end, version, etag) " +
    `VALUES ('*', 'metrics', 'daily', '${DAILY_KEY}', 288, ${DAILY_PAYLOAD.length}, NULL, NULL, 'metrics-2026.10b', NULL)`
  const r = spawnSync(
    process.execPath,
    [WRANGLER_JS, "d1", "execute", "DB", "--local", "--command", sql],
    { cwd: ROOT, encoding: "utf8", env: { ...process.env, CI: "1" } },
  )
  if (r.status !== 0) {
    throw new Error(`种 daily 共享行失败:\n${r.stdout ?? ""}\n${r.stderr ?? ""}`)
  }
}

function startDev({ port, bypass, assetsDir }) {
  const argv = [
    WRANGLER_JS,
    "dev",
    "--port",
    String(port),
    "--ip",
    "127.0.0.1",
    "--local",
    "--log-level",
    "warn",
    "--assets",
    assetsDir,
  ]
  if (bypass) argv.push("--var", "DEV_NO_AUTH:1")

  const child = spawn(process.execPath, argv, {
    cwd: ROOT,
    env: { ...process.env, CI: "1", NO_COLOR: "1", WRANGLER_SEND_METRICS: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let log = ""
  const collect = (d) => {
    log += d.toString()
    if (log.length > 20000) log = log.slice(-20000)
  }
  child.stdout.on("data", collect)
  child.stderr.on("data", collect)
  child.on("exit", () => {})
  return { child, getLog: () => log, port }
}

function stopDev(inst) {
  if (!inst || inst.child.exitCode !== null) return
  if (process.platform === "win32") {
    // wrangler 会再起 workerd 子进程，必须整棵树杀掉，否则端口不释放
    spawnSync("taskkill", ["/pid", String(inst.child.pid), "/T", "/F"], { stdio: "ignore" })
  } else {
    inst.child.kill("SIGTERM")
  }
}

async function waitReady(port, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs
  let lastErr = ""
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/records`, {
        signal: AbortSignal.timeout(3000),
      })
      if (res.status > 0) return true // 401/200 都代表 workerd 已经在服务
    } catch (e) {
      lastErr = e?.message ?? String(e)
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`wrangler dev 在 ${timeoutMs} ms 内没就绪（最后一次错误：${lastErr}）`)
}

// ---------------------------------------------------------------------------
// 测试数据
// ---------------------------------------------------------------------------
const MB = 1024 * 1024

function makeBinary(seed, size) {
  const buf = Buffer.alloc(size)
  for (let i = 0; i < size; i++) buf[i] = (i * 31 + seed * 7 + 13) & 0xff
  buf.write("PAR1", 0, "ascii") // 头部 magic
  buf.write("PAR1", size - 4, "ascii") // 尾部 magic：DuckDB 的 `Range: bytes=-4` 探针读的就是这 4 字节
  return buf
}

const FILES = [
  { layer: "signal", tbl: null, suffix: "signal", rows: 900000, bytes: 4 * MB },
  { layer: "events", tbl: null, suffix: "events", rows: 2000, bytes: 8189 },
  { layer: "metrics", tbl: "hr_1min", suffix: "metrics/hr_1min", rows: 120, bytes: 4096 },
  { layer: "metrics", tbl: "hrv_5min", suffix: "metrics/hrv_5min", rows: 24, bytes: 2048 },
  { layer: "metrics", tbl: "hourly", suffix: "metrics/hourly", rows: 2, bytes: 1024 },
  { layer: "metrics", tbl: "record_summary", suffix: "metrics/record_summary", rows: 1, bytes: 512 },
].map((f, i) => ({
  ...f,
  // signal 是 ECGL0 容器，其余 5 张是 parquet（键的扩展名与层绑定）
  key:
    `data/${f.suffix}/record_id=${RID}/` + (f.layer === "signal" ? "data.ecgl0" : "data.parquet"),
  payload: makeBinary(i + 1, f.bytes),
}))

/** 跨记录 daily 日表：唯一没有 hive 分区的对象（键里没有 record_id=…） */
const DAILY_KEY = "data/metrics/daily/data.parquet"
const DAILY_PAYLOAD = makeBinary(99, 3000)

const RECORD_BODY = {
  rid: RID,
  t0: "2026-01-01T00:00:00+08:00",
  t_end: "2026-01-01T02:00:00+08:00",
  n_samples: 900000,
  duration_h: 2,
  n_valid: 899000,
  valid_pct: 99.89,
  n_rr: 2000,
  n_nn: 1900,
  mean_sqi: 0.95,
  signal_version: "l0-1",
  events_version: "rus1.0",
  metrics_version: "rus1.0",
  source: "web-wasm",
}

function commitBody(overrides = {}) {
  return {
    record: { ...RECORD_BODY, ...(overrides.record ?? {}) },
    files: (overrides.files ?? FILES).map((f) => ({
      key: f.key,
      layer: f.layer,
      // cf/web 的 CommitFile.tbl 类型是 string（非 metrics 层会给 ""），服务端把 "" 当 null
      tbl: f.tbl ?? "",
      rows: f.rows,
      bytes: f.bytes,
      t0: RECORD_BODY.t0,
      t_end: RECORD_BODY.t_end,
      version: f.layer === "signal" ? "l0-1" : "rus1.0",
      etag: "smoke-etag",
    })),
  }
}

// ---------------------------------------------------------------------------
// HTTP 小工具
// ---------------------------------------------------------------------------
async function callJson(base, method, path, body) {
  const init = { method, headers: {} }
  if (body !== undefined) {
    init.headers["content-type"] = "application/json"
    init.body = JSON.stringify(body)
  }
  const res = await fetch(base + path, init)
  let json = null
  try {
    json = await res.json()
  } catch {
    json = null
  }
  return { res, json }
}

// ---------------------------------------------------------------------------
// 主测试：CRUD + Range
// ---------------------------------------------------------------------------
async function runCrudSuite(base) {
  // 清理上一轮残留（幂等）
  await fetch(`${base}/api/records/${RID}`, { method: "DELETE" })

  section("1. commit 之前：记录不可见（published_at 原子发布）")
  {
    const { res, json } = await callJson(base, "GET", `/api/records/${RID}`)
    eq("GET /api/records/:rid 未提交 -> 404", res.status, 404)
    eq("错误体 code=record_not_found", json?.code, "record_not_found")
    const list = await callJson(base, "GET", "/api/records?limit=500")
    const hit = (list.json?.records ?? []).filter((r) => r.record_id === RID)
    eq("列表里还没有这条记录", hit.length, 0)
  }

  section("2. PUT /api/obj/* 流式写 R2")
  for (const f of FILES) {
    const res = await fetch(`${base}/api/obj/${f.key}`, {
      method: "PUT",
      body: f.payload,
      headers: { "content-type": "application/octet-stream" },
    })
    const body = await res.json().catch(() => null)
    const label = `${f.layer}${f.tbl ? "/" + f.tbl : ""}（${(f.bytes / 1024).toFixed(1)} KiB）`
    check(`PUT ${label} -> 200`, res.status === 200, `status=${res.status} body=${JSON.stringify(body)}`)
    eq(`  ${label} 回显 byte 数`, body?.size, f.bytes)
    check(`  ${label} 回显 etag/key`, typeof body?.etag === "string" && body?.key === f.key)
    // cf/web 的 `putObject()` 只读**响应头**（body 里那份是给 iOS 的），头缺失 →
    // catalog 的 files[].etag 全为 null → 前端没法拼 `/f/<key>?v=<etag>` 做缓存键。
    check(
      `  ${label} 回 ETag 头（cf/web 只读头）`,
      (res.headers.get("etag") ?? "") === (body?.etag ?? "?"),
      `header=${JSON.stringify(res.headers.get("etag"))} body=${JSON.stringify(body?.etag)}`,
    )
  }
  {
    // 跨记录 daily：正确键没有 record_id 分区
    const dailyPut = await fetch(`${base}/api/obj/${DAILY_KEY}`, {
      method: "PUT",
      body: DAILY_PAYLOAD,
      headers: { "content-type": "application/octet-stream" },
    })
    eq("PUT daily 共享对象（无 hive 分区）-> 200", dailyPut.status, 200)
    // 旧写法 record_id=* 已作废（'*' 不是合法键段）
    const oldForm = await fetch(`${base}/api/obj/data/metrics/daily/record_id=*/data.parquet`, {
      method: "PUT",
      body: Buffer.from("x"),
    })
    eq("PUT 旧 daily 键 record_id=* -> 400", oldForm.status, 400)
  }
  {
    const bad = await fetch(`${base}/api/obj/data/signal/record_id=${RID}/not-parquet.bin`, {
      method: "PUT",
      body: Buffer.from("x"),
    })
    const body = await bad.json().catch(() => null)
    eq("非法对象键 -> 400", bad.status, 400)
    eq("非法对象键 code=bad_key", body?.code, "bad_key")
  }

  section("3. POST /api/records/:rid/commit（单事务）")
  let publishedAt = null
  {
    const { res, json } = await callJson(base, "POST", `/api/records/${RID}/commit`, commitBody())
    check("commit -> 200 ok", res.status === 200 && json?.ok === true, `status=${res.status} body=${JSON.stringify(json)}`)
    eq("commit 回显 files=6", json?.files, 6)
    eq("commit 回显 record_id", json?.record_id, RID)
    publishedAt = json?.published_at
    check("commit 返回 published_at(epoch ms)", typeof publishedAt === "number" && publishedAt > 1_600_000_000_000)
  }

  section("4. 列表 / 详情")
  {
    const list = await callJson(base, "GET", "/api/records?limit=500")
    const mine = (list.json?.records ?? []).filter((r) => r.record_id === RID)
    eq("GET /api/records 返回 200", list.res.status, 200)
    eq("列表中恰好一条该记录", mine.length, 1)
    if (mine[0]) {
      eq("列表 record_id 正确", mine[0].record_id, RID)
      eq("列表 n_samples 正确", mine[0].n_samples, RECORD_BODY.n_samples)
      eq("列表 signal_version 正确", mine[0].signal_version, "l0-1")
      check("列表 published_at 已写入", typeof mine[0].published_at === "number")
      // cf/web 列表页直接 filesOf(rec,'metrics','hr_1min')，所以列表必须把 files[] 挂上
      eq("列表记录自带 files[] 且为 6 个", mine[0].files?.length, 6)
      const shapes = (mine[0].files ?? [])
        .map((f) => `${f.layer}/${f.tbl ?? ""}`)
        .sort()
        .join(",")
      eq(
        "列表 files[] 覆盖 signal/events/4 张 metrics",
        shapes,
        "events/,metrics/hourly,metrics/hr_1min,metrics/hrv_5min,metrics/record_summary,signal/",
      )
    }
    eq("列表 count 与 total 一致", list.json?.count, list.json?.total)
    check(
      "列表顶层带跨记录 daily 共享对象（cf/web dailyFiles() 从这取）",
      (list.json?.files ?? []).some((f) => f.tbl === "daily" && f.key === DAILY_KEY),
    )
    const page = await callJson(base, "GET", "/api/records?limit=1&offset=0")
    eq("limit=1 生效", page.json?.limit, 1)
    eq("offset=0 生效", page.json?.offset, 0)
    check("limit=1 返回 <= 1 条", (page.json?.records ?? []).length <= 1)

    const detail = await callJson(base, "GET", `/api/records/${RID}`)
    eq("GET /api/records/:rid -> 200", detail.res.status, 200)
    eq("详情是平铺形状（顶层 record_id，cf/web 当 RecordRow 用）", detail.json?.record_id, RID)
    check("详情没有再包一层 {record,files}", detail.json?.record === undefined)
    eq("详情 files 数 = 6", detail.json?.files?.length, 6)
    const detailKeys = new Set((detail.json?.files ?? []).map((f) => f.key))
    const allKeys = FILES.every((f) => detailKeys.has(f.key))
    check("详情 files[] 覆盖全部 6 个对象键", allKeys)
    const sig = (detail.json?.files ?? []).find((f) => f.layer === "signal")
    eq("signal 行 rows", sig?.rows, 900000)
    eq("signal 行 bytes", sig?.bytes, 4 * MB)
    const bad = await callJson(base, "GET", "/api/records/R19990101000000")
    eq("未知 record_id -> 404", bad.res.status, 404)
  }

  section("4b. GET /api/daily（D1 daily 表）")
  {
    const all = await callJson(base, "GET", "/api/daily")
    eq("GET /api/daily -> 200", all.res.status, 200)
    eq("daily count = 1", all.json?.count, 1)
    eq("daily 行字段来自 D1", all.json?.rows?.[0]?.day, "2026-01-02")
    eq("daily rest_rmssd 正确", all.json?.rows?.[0]?.rest_rmssd, 88.8)
    const ranged = await callJson(base, "GET", "/api/daily?from=2026-01-03&to=2026-02-01")
    eq("from/to 过滤生效", ranged.json?.count, 0)
    const oneDay = await callJson(base, "GET", "/api/daily?from=2026-01-02&to=2026-01-02")
    eq("单日区间返回 1 行", oneDay.json?.count, 1)
    const badDate = await callJson(base, "GET", "/api/daily?from=2026-1-2")
    eq("非法日期 -> 400", badDate.res.status, 400)
  }

  section("4c. POST /api/daily（整行 109 列 upsert）")
  {
    const row = fullDailyRow("2026-01-03")
    const ok = await callJson(base, "POST", "/api/daily", { days: [row] })
    eq("POST 完整 109 列 -> 200", ok.res.status, 200)
    eq("  返回 days=1", ok.json?.days, 1)
    const got = await callJson(base, "GET", "/api/daily?from=2026-01-03&to=2026-01-03")
    eq("  写入后 GET 到 1 行", got.json?.count, 1)
    eq("  day_ts 由服务端统一", got.json?.rows?.[0]?.day_ts, "2026-01-03T00:00:00+08:00")

    const missing = fullDailyRow("2026-01-04")
    delete missing.rmssd
    const missRes = await callJson(base, "POST", "/api/daily", { days: [missing] })
    eq("缺一列 -> 400", missRes.res.status, 400)

    const extra = fullDailyRow("2026-01-04")
    extra.bogus = 1
    const extraRes = await callJson(base, "POST", "/api/daily", { days: [extra] })
    eq("多一列 -> 400", extraRes.res.status, 400)

    const wrongFormula = fullDailyRow("2026-01-04")
    wrongFormula.formula_version = "daily-2026.10e"
    const formulaRes = await callJson(base, "POST", "/api/daily", { days: [wrongFormula] })
    eq("formula_version 不是 daily-rus1.0 -> 400", formulaRes.res.status, 400)

    const many = Array.from({ length: 32 }, (_, i) =>
      fullDailyRow(`2026-02-${String(i + 1).padStart(2, "0")}`),
    )
    const manyRes = await callJson(base, "POST", "/api/daily", { days: many })
    eq("一次 32 天 -> 400", manyRes.res.status, 400)
  }

  section("5. GET /f/* 全量字节 + Headers")
  const signalFile = FILES[0]
  {
    const res = await fetch(`${base}/f/${signalFile.key}`)
    const body = Buffer.from(await res.arrayBuffer())
    eq("GET /f/<key>（不带 Range）-> 200", res.status, 200)
    check("字节与上传内容逐位一致（4 MiB）", bufEq(body, signalFile.payload), `len=${body.length}`)
    eq("Accept-Ranges: bytes", res.headers.get("accept-ranges"), "bytes")
    eq("Content-Length = 对象大小", res.headers.get("content-length"), String(signalFile.bytes))
    // 数据湖对象是可变键：只有 URL 自带版本串（`?v=`）时才允许 immutable 长缓存。
    // 不带 `?v=` 的请求（老客户端 / 手敲 curl / 脚本）必须回源，宁可多一次 304。
    eq("不带 ?v= 只能 revalidate", res.headers.get("cache-control"), "private, no-cache")
    // signal 现在是 ECGL0 容器；自研格式没有注册的 IANA 类型，统一 octet-stream
    eq(
      "Content-Type 为 ECGL0（octet-stream）",
      res.headers.get("content-type"),
      "application/octet-stream",
    )
    check("带 ETag", (res.headers.get("etag") ?? "").length > 0)

    const ifNoneMatch = await fetch(`${base}/f/${signalFile.key}`, {
      headers: { "if-none-match": res.headers.get("etag") ?? "" },
    })
    eq("If-None-Match -> 304", ifNoneMatch.status, 304)

    // cf/web 拼的 URL 长这样：`/f/<每段编码的 key>?v=<etag>`；只有这种才配 immutable
    const versionedUrl = `${base}/f/${signalFile.key}?v=${encodeURIComponent((res.headers.get("etag") ?? "").replace(/"/g, ""))}`
    const versioned = await fetch(versionedUrl)
    eq("带 ?v= -> 200", versioned.status, 200)
    eq(
      "带 ?v= 才给 immutable",
      versioned.headers.get("cache-control"),
      "private, max-age=31536000, immutable",
    )
    check("带 ?v= 字节一致", bufEq(Buffer.from(await versioned.arrayBuffer()), signalFile.payload))

    // cf/web `fileUrl()` 是每段各自 encodeURIComponent（record_id=R... 里的 '=' 变成 %3D）
    const encodedUrl = `${base}/f/` + FILES[1].key.split("/").map(encodeURIComponent).join("/")
    const encRes = await fetch(encodedUrl)
    eq("cf/web 风格编码 URL（每段 encodeURIComponent）-> 200", encRes.status, 200)
    check("编码 URL 取回字节一致", bufEq(Buffer.from(await encRes.arrayBuffer()), FILES[1].payload))

    // 跨记录 daily：键里没有 record_id 分区
    const daily = await fetch(`${base}/f/${DAILY_KEY}`)
    eq("GET /f/data/metrics/daily/data.parquet -> 200", daily.status, 200)
    check("daily 对象字节一致", bufEq(Buffer.from(await daily.arrayBuffer()), DAILY_PAYLOAD))
  }

  section("5b. 重传覆盖：`?v=` 是缓存键，不是内容校验器")
  {
    const f = FILES[2] // hr_1min，后面只有 signal 参与 Range 断言，动它不影响
    const first = await fetch(`${base}/f/${f.key}`)
    const etag1 = (first.headers.get("etag") ?? "").replace(/^W\//, "").replace(/"/g, "")
    check("先拿到一个 etag", etag1.length > 0)
    await first.arrayBuffer()

    // 同 key 覆盖（重传 / 重算的正常路径）
    const next = Buffer.concat([Buffer.from("re-uploaded:"), Buffer.alloc(2048, 0x5a)])
    const put = await fetch(`${base}/api/obj/${f.key}`, {
      method: "PUT",
      body: next,
      headers: { "content-type": "application/octet-stream" },
    })
    const putBody = await put.json().catch(() => null)
    eq("同 key 重传 -> 200", put.status, 200)
    check("重传后 etag 变了", typeof putBody?.etag === "string" && putBody.etag !== etag1)

    // 新版本 URL：新字节 + immutable
    const fresh = await fetch(`${base}/f/${f.key}?v=${encodeURIComponent(putBody.etag)}`)
    eq("新 ?v= -> 200", fresh.status, 200)
    eq(
      "新 ?v= 仍是 immutable",
      fresh.headers.get("cache-control"),
      "private, max-age=31536000, immutable",
    )
    check("新 ?v= 拿到新字节", bufEq(Buffer.from(await fresh.arrayBuffer()), next))
    const cond = await fetch(`${base}/f/${f.key}?v=${encodeURIComponent(putBody.etag)}`, {
      headers: { "if-none-match": `"${putBody.etag}"` },
    })
    eq("新 ?v= + If-None-Match -> 304", cond.status, 304)

    // 旧 URL 不再是内容标识：Worker 只把 v 当缓存键，所以它回的是**当前**字节。
    // 正确性靠「catalog 是唯一版本来源」：前端每次都从 no-store 的 catalog 拿新 etag。
    const stale = await fetch(`${base}/f/${f.key}?v=${encodeURIComponent(etag1)}`)
    eq("旧 ?v= 仍返回 200（v 不参与内容校验）", stale.status, 200)
    check("旧 ?v= 返回的是当前字节（不是旧字节）", bufEq(Buffer.from(await stale.arrayBuffer()), next))

    // 还原，保持后续断言的数据形状
    await fetch(`${base}/api/obj/${f.key}`, {
      method: "PUT",
      body: f.payload,
      headers: { "content-type": "application/octet-stream" },
    })
  }

  section("6. GET /f/* Range：RFC 7233 三种形式 + 416（DuckDB-WASM 硬约束）")
  {
    const total = signalFile.bytes
    const payload = signalFile.payload

    // ① 闭区间 bytes=100-199
    const closed = await fetch(`${base}/f/${signalFile.key}`, { headers: { range: "bytes=100-199" } })
    const closedBody = Buffer.from(await closed.arrayBuffer())
    eq("① 闭区间 bytes=100-199 -> 206", closed.status, 206)
    eq("   闭区间 Content-Range", closed.headers.get("content-range"), `bytes 100-199/${total}`)
    eq("   闭区间 Content-Length=100", closed.headers.get("content-length"), "100")
    eq("   闭区间 Accept-Ranges", closed.headers.get("accept-ranges"), "bytes")
    check("   闭区间字节一致", bufEq(closedBody, payload.subarray(100, 200)))

    // ② 开区间 bytes=1048576-
    const open = await fetch(`${base}/f/${signalFile.key}`, { headers: { range: "bytes=1048576-" } })
    const openBody = Buffer.from(await open.arrayBuffer())
    eq("② 开区间 bytes=1048576- -> 206", open.status, 206)
    eq("   开区间 Content-Range", open.headers.get("content-range"), `bytes 1048576-${total - 1}/${total}`)
    eq("   开区间长度 = total-1048576", openBody.length, total - 1048576)
    check("   开区间字节一致", bufEq(openBody, payload.subarray(1048576)))

    // ③ 后缀 bytes=-4：DuckDB 读 parquet 尾 magic 的那一发，最容易漏
    const suffix4 = await fetch(`${base}/f/${signalFile.key}`, { headers: { range: "bytes=-4" } })
    const suffix4Body = Buffer.from(await suffix4.arrayBuffer())
    eq("③ 后缀 bytes=-4 -> 206", suffix4.status, 206)
    eq("   后缀 Content-Range", suffix4.headers.get("content-range"), `bytes ${total - 4}-${total - 1}/${total}`)
    eq("   后缀 Content-Length=4", suffix4.headers.get("content-length"), "4")
    eq("   后缀返回文件尾 4 字节（PAR1 magic）", suffix4Body.toString("ascii"), "PAR1")
    eq("   后缀 Accept-Ranges", suffix4.headers.get("accept-ranges"), "bytes")

    const suffix100 = await fetch(`${base}/f/${signalFile.key}`, { headers: { range: "bytes=-100" } })
    const suffix100Body = Buffer.from(await suffix100.arrayBuffer())
    eq("③b 后缀 bytes=-100 -> 206", suffix100.status, 206)
    eq("    后缀 -100 Content-Range", suffix100.headers.get("content-range"), `bytes ${total - 100}-${total - 1}/${total}`)
    check("    后缀 -100 字节一致", bufEq(suffix100Body, payload.subarray(total - 100)))

    // ③c 后缀比文件还大：按 RFC 返回整个实体（206）
    const suffixHuge = await fetch(`${base}/f/${signalFile.key}`, { headers: { range: `bytes=-${total + 500}` } })
    eq("③c 后缀超出文件大小 -> 206（整体）", suffixHuge.status, 206)
    eq("    整体 Content-Range", suffixHuge.headers.get("content-range"), `bytes 0-${total - 1}/${total}`)
    check("    整体字节一致", bufEq(Buffer.from(await suffixHuge.arrayBuffer()), payload))

    // ④ 越界 / 无法满足 -> 416 + Content-Range: bytes */total
    const unsatOpen = await fetch(`${base}/f/${signalFile.key}`, { headers: { range: `bytes=${total}-` } })
    eq("④ bytes=<size>- -> 416", unsatOpen.status, 416)
    eq("   416 Content-Range", unsatOpen.headers.get("content-range"), `bytes */${total}`)
    const unsatRange = await fetch(`${base}/f/${signalFile.key}`, {
      headers: { range: `bytes=${total + 100}-${total + 200}` },
    })
    eq("④b 越界区间 -> 416", unsatRange.status, 416)
    const unsatZero = await fetch(`${base}/f/${signalFile.key}`, { headers: { range: "bytes=-0" } })
    eq("④c bytes=-0 -> 416", unsatZero.status, 416)

    // ⑤ end 超过 EOF 要钳制到 size-1
    const clamped = await fetch(`${base}/f/${signalFile.key}`, {
      headers: { range: `bytes=${total - 10}-999999999` },
    })
    eq("⑤ end 超 EOF 被钳制 -> 206", clamped.status, 206)
    eq("   钳制后 Content-Range", clamped.headers.get("content-range"), `bytes ${total - 10}-${total - 1}/${total}`)
    eq("   钳制后 Content-Length=10", clamped.headers.get("content-length"), "10")
    check("   钳制后字节一致", bufEq(Buffer.from(await clamped.arrayBuffer()), payload.subarray(total - 10)))

    // ⑥ HEAD：不读 body，也要支持 Range
    const head = await fetch(`${base}/f/${signalFile.key}`, { method: "HEAD" })
    eq("⑥ HEAD /f/<key> -> 200", head.status, 200)
    eq("   HEAD Content-Length", head.headers.get("content-length"), String(total))
    eq("   HEAD Accept-Ranges", head.headers.get("accept-ranges"), "bytes")
    const headRange = await fetch(`${base}/f/${signalFile.key}`, {
      method: "HEAD",
      headers: { range: "bytes=-4" },
    })
    eq("⑥b HEAD + 后缀 Range -> 206", headRange.status, 206)
    eq("   HEAD 后缀 Content-Range", headRange.headers.get("content-range"), `bytes ${total - 4}-${total - 1}/${total}`)

    // ⑦ daily 对象同样支持后缀 Range
    const dailyTail = await fetch(`${base}/f/${DAILY_KEY}`, { headers: { range: "bytes=-4" } })
    eq("⑦ daily 对象的 bytes=-4 -> 206", dailyTail.status, 206)
    eq("   daily 尾部是 PAR1", Buffer.from(await dailyTail.arrayBuffer()).toString("ascii"), "PAR1")

    const missing = await fetch(`${base}/f/data/signal/record_id=R19990101000000/data.ecgl0`)
    eq("GET 不存在对象 -> 404", missing.status, 404)
  }

  section("6b. assets/ 静态大文件经 /f/* 代发（绕开 Workers 25 MiB 静态资源上限）")
  {
    const wasmKey = "assets/wasm/duckdb-eh.wasm"
    const wasmBytes = 200_000
    const wasmPayload = makeBinary(7, wasmBytes)
    const put = await fetch(`${base}/api/obj/${wasmKey}`, {
      method: "PUT",
      body: wasmPayload,
      headers: { "content-type": "application/octet-stream" },
    })
    const putBody = await put.json().catch(() => null)
    eq("PUT assets/*.wasm -> 200", put.status, 200)
    eq("服务端按扩展名推断 Content-Type", putBody?.contentType, "application/wasm")

    const got = await fetch(`${base}/f/${wasmKey}`)
    const gotBody = Buffer.from(await got.arrayBuffer())
    eq("GET /f/assets/*.wasm -> 200", got.status, 200)
    eq("Content-Type: application/wasm", got.headers.get("content-type"), "application/wasm")
    // workerd 对 application/wasm 这类可压缩类型会自动 gzip（content-encoding: gzip + chunked，
    // 此时没有 content-length）。按「解码后字节数」断言，两种传输形态都算对。
    const cl = got.headers.get("content-length")
    const enc = got.headers.get("content-encoding")
    check(
      "Content-Length 正确（或 gzip 传输时按解码后长度）",
      cl === String(wasmBytes) || (enc !== null && gotBody.length === wasmBytes),
      `content-length=${cl} content-encoding=${enc} decoded=${gotBody.length}`,
    )
    // assets/ 的键同样是固定的（`assets/wasm/duckdb-eh.wasm` 会被重传覆盖），
    // 所以跟数据湖对象一个规则：不带 `?v=` 只允许 revalidate，带了才 immutable。
    eq("assets 不带 ?v= 只能 revalidate", got.headers.get("cache-control"), "private, no-cache")
    const wasmVersioned = await fetch(`${base}/f/${wasmKey}?v=1`, { headers: { range: "bytes=-4" } })
    eq(
      "assets 带 ?v= 才 immutable",
      wasmVersioned.headers.get("cache-control"),
      "private, max-age=31536000, immutable",
    )
    check("字节一致", bufEq(gotBody, wasmPayload))

    const tail = await fetch(`${base}/f/${wasmKey}`, { headers: { range: "bytes=-4" } })
    const tailBody = Buffer.from(await tail.arrayBuffer())
    eq("assets 也支持后缀 Range -> 206", tail.status, 206)
    eq("assets 后缀 Content-Range", tail.headers.get("content-range"), `bytes ${wasmBytes - 4}-${wasmBytes - 1}/${wasmBytes}`)
    check("assets 后缀字节一致", bufEq(tailBody, wasmPayload.subarray(wasmBytes - 4)))

    const head = await fetch(`${base}/f/${wasmKey}`, { method: "HEAD" })
    eq("assets HEAD -> 200", head.status, 200)
    eq("assets HEAD Content-Length", head.headers.get("content-length"), String(wasmBytes))

    const traversal = await fetch(`${base}/api/obj/assets/../secret.txt`, {
      method: "PUT",
      body: Buffer.from("x"),
    })
    eq("assets 路径穿越 -> 400", traversal.status, 400)
    const missing = await fetch(`${base}/f/assets/wasm/nope.wasm`)
    eq("不存在的 assets 对象 -> 404", missing.status, 404)
  }

  section("7. commit 幂等 + 校验失败不落库")
  {
    const again = await callJson(base, "POST", `/api/records/${RID}/commit`, commitBody())
    eq("重复 commit -> 200", again.res.status, 200)
    const detail = await callJson(base, "GET", `/api/records/${RID}`)
    eq("重复 commit 后 files 仍是 6（DELETE+INSERT）", detail.json?.files?.length, 6)

    // 兼容两种客户端写法：tbl="" （cf/web CommitFile 类型）与 tbl=null（契约 §5 示例）
    const nullTblBody = commitBody()
    for (const f of nullTblBody.files) if (f.tbl === "") f.tbl = null // 只把 signal/events 改成 null
    const nullTblRes = await callJson(base, "POST", `/api/records/${RID}/commit`, nullTblBody)
    eq("signal/events 的 tbl=null 也接受 -> 200", nullTblRes.res.status, 200)
    const afterNullTbl = await callJson(base, "GET", `/api/records/${RID}`)
    eq("tbl=null 提交后文件行仍是 6", afterNullTbl.json?.files?.length, 6)
    eq(
      "tbl=null 落库后 signal/events 的 tbl 存 NULL",
      (afterNullTbl.json?.files ?? []).filter((f) => f.layer !== "metrics" && f.tbl !== null).length,
      0,
    )

    const wrongRid = commitBody({
      files: [{ ...FILES[0], key: `data/signal/record_id=${RID_OTHER}/data.ecgl0` }],
    })
    const badKey = await callJson(base, "POST", `/api/records/${RID}/commit`, wrongRid)
    eq("files.key 属于别的记录 -> 400", badKey.res.status, 400)

    const badLayer = commitBody({
      files: [{ ...FILES[0], layer: "events" }],
    })
    const badLayerRes = await callJson(base, "POST", `/api/records/${RID}/commit`, badLayer)
    eq("layer 与 key 前缀不一致 -> 400", badLayerRes.res.status, 400)

    const mismatch = commitBody({ record: { rid: RID_OTHER } })
    const mismatchRes = await callJson(base, "POST", `/api/records/${RID}/commit`, mismatch)
    eq("record.rid 与 URL 不一致 -> 400", mismatchRes.res.status, 400)

    const noFiles = commitBody()
    noFiles.files = []
    const noFilesRes = await callJson(base, "POST", `/api/records/${RID}/commit`, noFiles)
    eq("files 为空 -> 400", noFilesRes.res.status, 400)

    const detailAfter = await callJson(base, "GET", `/api/records/${RID}`)
    eq("校验失败后 catalog 未被破坏（仍 6 个 files）", detailAfter.json?.files?.length, 6)
    eq("校验失败后 record 字段未变", detailAfter.json?.n_samples, 900000)

    const wrongCt = await fetch(`${base}/api/records/${RID}/commit`, {
      method: "POST",
      body: JSON.stringify(commitBody()),
      headers: { "content-type": "text/plain" },
    })
    eq("commit Content-Type 不是 JSON -> 415", wrongCt.status, 415)

    const brokenJson = await fetch(`${base}/api/records/${RID}/commit`, {
      method: "POST",
      body: "{ not json",
      headers: { "content-type": "application/json" },
    })
    eq("commit 非法 JSON -> 400", brokenJson.status, 400)
  }

  section("8. 路由 / 方法")
  {
    const patch = await fetch(`${base}/api/records`, { method: "PATCH" })
    eq("PATCH /api/records -> 405", patch.status, 405)
    check("405 带 Allow 头", (patch.headers.get("allow") ?? "").includes("GET"))
    const unknown = await callJson(base, "GET", "/api/nope")
    eq("未知 API 路由 -> 404", unknown.res.status, 404)
    eq("未知路由 code=not_found", unknown.json?.code, "not_found")
  }

  section("9. DELETE /api/records/:rid（先删 R2 再删 D1）")
  {
    const del = await callJson(base, "DELETE", `/api/records/${RID}`)
    eq("DELETE -> 200", del.res.status, 200)
    eq("删掉的 R2 对象数 = 6", del.json?.deleted_objects, 6)

    const detail = await callJson(base, "GET", `/api/records/${RID}`)
    eq("删除后详情 -> 404", detail.res.status, 404)
    const list = await callJson(base, "GET", "/api/records?limit=500")
    const stillThere = (list.json?.records ?? []).filter((r) => r.record_id === RID)
    eq("删除后列表查不到", stillThere.length, 0)
    const fileRes = await fetch(`${base}/f/${signalFile.key}`)
    eq("删除后 /f/<key> -> 404", fileRes.status, 404)
    const dailyAfter = await fetch(`${base}/f/${DAILY_KEY}`)
    eq("删除单条记录不影响跨记录 daily 共享对象", dailyAfter.status, 200)
    const delAgain = await callJson(base, "DELETE", `/api/records/${RID}`)
    eq("重复 DELETE -> 404", delAgain.res.status, 404)
  }
}

// ---------------------------------------------------------------------------
// 鉴权反向用例（真实 Worker，不注入 DEV_NO_AUTH）
// ---------------------------------------------------------------------------
async function runAuthRejectionSuite(base) {
  section("10. 鉴权：生产形态（无 DEV_NO_AUTH）必须 401")
  {
    const list = await callJson(base, "GET", "/api/records")
    eq("GET /api/records -> 401", list.res.status, 401)
    eq("code=missing_access_jwt", list.json?.code, "missing_access_jwt")

    const detail = await callJson(base, "GET", `/api/records/${RID}`)
    eq("GET /api/records/:rid -> 401", detail.res.status, 401)

    const put = await fetch(`${base}/api/obj/${FILES[0].key}`, {
      method: "PUT",
      body: Buffer.from("x"),
    })
    eq("PUT /api/obj/* -> 401", put.status, 401)

    const file = await fetch(`${base}/f/${FILES[0].key}`)
    eq("GET /f/* -> 401（字节端点纯文本）", file.status, 401)

    const del = await callJson(base, "DELETE", `/api/records/${RID}`)
    eq("DELETE -> 401", del.res.status, 401)

    const garbageRes = await fetch(`${base}/api/records`, {
      headers: { "Cf-Access-Jwt-Assertion": "a.b.c" },
    })
    eq("畸形 JWT -> 401", garbageRes.status, 401)

    const noneHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")
    const nonePayload = Buffer.from(JSON.stringify({ aud: "x", iss: "y", exp: 9999999999 })).toString("base64url")
    const noneRes = await fetch(`${base}/api/records`, {
      headers: { "Cf-Access-Jwt-Assertion": `${noneHeader}.${nonePayload}.` },
    })
    const noneBody = await noneRes.json().catch(() => null)
    eq("alg=none -> 401", noneRes.status, 401)
    eq("alg=none code=bad_jwt_alg", noneBody?.code, "bad_jwt_alg")

    // 伪造一个"结构合法但签名/密钥对不上"的 RS256 token：**绝不能放行**。
    //
    // 期望值取决于部署配置，而 smoke 打的是真实 wrangler.toml：
    //   * 配置是占位符 → 拉不到 JWKS → 500 auth_not_configured
    //   * 配置是真实团队域名（PR#2 之后就是）→ 拉到了 JWKS 但没有 kid=k1 → 401 unknown_signing_key
    // 两种都是拒绝，所以断言"必须是拒绝"，而不是钉死某一个码。
    // （"未配置必须 500"这条纯配置校验由下面 §11 的离线单元用例覆盖，那里能精确构造 env。）
    const rsHeader = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" })).toString("base64url")
    const rsPayload = Buffer.from(
      JSON.stringify({ aud: "aud", iss: "https://x.cloudflareaccess.com", exp: 9999999999 }),
    ).toString("base64url")
    const rsRes = await fetch(`${base}/api/records`, {
      headers: { "Cf-Access-Jwt-Assertion": `${rsHeader}.${rsPayload}.c2ln` },
    })
    const rsBody = await rsRes.json().catch(() => null)
    check(
      "伪造 RS256 token -> 拒绝（500 未配置 或 401 密钥不匹配）",
      rsRes.status === 500 || rsRes.status === 401,
      `status=${rsRes.status} code=${rsBody?.code}`,
    )
    check(
      "  且错误码是 auth_not_configured 或 unknown_signing_key",
      rsBody?.code === "auth_not_configured" || rsBody?.code === "unknown_signing_key",
      `code=${rsBody?.code}`,
    )
  }
}

// ---------------------------------------------------------------------------
// 离线 JWT 单元校验（进程内直接 import src/auth.ts）
// ---------------------------------------------------------------------------
async function runAuthUnitSuite() {
  section("11. 离线 JWT 单元（WebCrypto RS256 验签 / exp / iss / aud / 绕过闸门）")
  let auth
  try {
    auth = await import(pathToFileURL(join(ROOT, "src", "auth.ts")).href)
  } catch (e) {
    skip("离线 JWT 单元", `当前 Node 无法直接 import .ts（${e?.message ?? e}）`)
    return
  }

  const { generateKeyPairSync, createSign } = await import("node:crypto")
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const jwk = publicKey.export({ format: "jwk" })
  const kid = "smoke-kid-1"
  const TEAM = "https://smoke-team.cloudflareaccess.com"
  const AUD = "smoke-aud-tag"

  const realFetch = globalThis.fetch
  let jwksHits = 0
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url
    if (url === `${TEAM}/cdn-cgi/access/certs`) {
      jwksHits++
      return new Response(JSON.stringify({ keys: [{ kid, kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256" }] }), {
        headers: { "content-type": "application/json" },
      })
    }
    return realFetch(input, init)
  }

  const env = { ACCESS_TEAM_DOMAIN: TEAM, POLICY_AUD: AUD, DEV_NO_AUTH: "0" }
  const now = Math.floor(Date.now() / 1000)

  const sign = (claims, opts = {}) => {
    const header = { alg: opts.alg ?? "RS256", typ: "JWT", kid: opts.kid ?? kid }
    const h = Buffer.from(JSON.stringify(header)).toString("base64url")
    const p = Buffer.from(JSON.stringify(claims)).toString("base64url")
    if ((opts.alg ?? "RS256") === "none") return `${h}.${p}.`
    const sig = createSign("RSA-SHA256").update(`${h}.${p}`).sign(privateKey)
    return `${h}.${p}.${sig.toString("base64url")}`
  }
  const req = (token, host = "ecg.example.com") =>
    new Request(`https://${host}/api/records`, {
      headers: token ? { "Cf-Access-Jwt-Assertion": token } : {},
    })
  const expectErr = async (name, promise, status, code) => {
    try {
      await promise
      fail(name, "本该抛错，却通过了")
    } catch (e) {
      check(
        name,
        e?.name === "HttpError" && e.status === status && (code ? e.code === code : true),
        `实际 status=${e?.status} code=${e?.code} msg=${e?.message}`,
      )
    }
  }

  const goodClaims = { aud: AUD, iss: TEAM, exp: now + 300, iat: now, sub: "u1", email: "a@b.c" }
  try {
    const identity = await auth.requireAccess(req(sign(goodClaims)), env)
    eq("合法 JWT 通过并解析出 email", identity.email, "a@b.c")
    eq("identity.dev=false（非本地绕过）", identity.dev, false)
    const hitsAfterFirst = jwksHits

    const again = await auth.requireAccess(req(sign(goodClaims)), env)
    check("第二次校验仍通过", again.sub === "u1")
    eq("JWKS 只拉一次（kid 缓存生效）", jwksHits, hitsAfterFirst)

    await expectErr("缺 JWT -> 401 missing_access_jwt", auth.requireAccess(req(null), env), 401, "missing_access_jwt")
    await expectErr(
      "过期 JWT -> 401 jwt_expired",
      auth.requireAccess(req(sign({ ...goodClaims, exp: now - 120 })), env),
      401,
      "jwt_expired",
    )
    await expectErr(
      "aud 不符 -> 401 bad_audience",
      auth.requireAccess(req(sign({ ...goodClaims, aud: "other" })), env),
      401,
      "bad_audience",
    )
    await expectErr(
      "iss 不符 -> 401 bad_issuer",
      auth.requireAccess(req(sign({ ...goodClaims, iss: "https://evil.example.com" })), env),
      401,
      "bad_issuer",
    )
    await expectErr(
      "alg=none -> 401 bad_jwt_alg",
      auth.requireAccess(req(sign(goodClaims, { alg: "none" })), env),
      401,
      "bad_jwt_alg",
    )
    await expectErr(
      "未知 kid -> 401 unknown_signing_key",
      auth.requireAccess(req(sign(goodClaims, { kid: "nope" })), env),
      401,
      "unknown_signing_key",
    )

    // 篡改 payload 但沿用原签名
    const token = sign(goodClaims)
    const [h, , s] = token.split(".")
    const tamperedPayload = Buffer.from(JSON.stringify({ ...goodClaims, sub: "attacker" })).toString("base64url")
    await expectErr(
      "篡改 payload -> 401 bad_signature",
      auth.requireAccess(req(`${h}.${tamperedPayload}.${s}`), env),
      401,
      "bad_signature",
    )

    // 本地绕过闸门：DEV_NO_AUTH=1 只在回环 host 生效
    const bypassEnv = { ...env, DEV_NO_AUTH: "1" }
    const bye = await auth.requireAccess(req(null, "localhost"), bypassEnv)
    eq("DEV_NO_AUTH=1 + localhost -> 放行并标记 dev", bye.dev, true)
    await expectErr(
      "DEV_NO_AUTH=1 + 公网域名 -> 仍 401（没有后门）",
      auth.requireAccess(req(null, "ecg.example.com"), bypassEnv),
      401,
      "missing_access_jwt",
    )
    await expectErr(
      "未配置 ACCESS_TEAM_DOMAIN -> 500 fail-closed",
      auth.requireAccess(req(sign(goodClaims)), { ...env, ACCESS_TEAM_DOMAIN: "" }),
      500,
      "auth_not_configured",
    )
  } finally {
    globalThis.fetch = realFetch
  }
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------
async function main() {
  console.log(c(1, "lepu Worker 本地冒烟测试"))
  console.log(`  cf/worker = ${ROOT}`)

  const assetsDir = mkdtempSync(join(tmpdir(), "lepu-smoke-assets-"))
  writeFileSync(join(assetsDir, "index.html"), "<!doctype html><title>smoke</title>\n")
  let bypassInst = null
  let secureInst = null

  try {
    if (!BASE_URL) {
      ensureWrangler()
      if (!SKIP_SCHEMA) {
        console.log("\n  [准备] 应用 D1 schema（wrangler d1 execute --local）…")
        applySchema()
      }
      // 共享 daily 行独立于任何记录（旧 R2 对象契约；新契约走 /api/daily）
      seedSharedFile()
      // D1 daily 表（新契约；publish_d1.py 从本地 parquet 生成）
      seedDailyRow()

      section("0. 启动生产形态实例（无 DEV_NO_AUTH）")
      secureInst = startDev({ port: PORT_SECURE, bypass: false, assetsDir })
      await waitReady(PORT_SECURE)
      pass(`wrangler dev 就绪 @ http://127.0.0.1:${PORT_SECURE}（鉴权开）`)
      await runAuthRejectionSuite(`http://127.0.0.1:${PORT_SECURE}`)
      stopDev(secureInst)
      secureInst = null
      await new Promise((r) => setTimeout(r, 700))

      section("0b. 启动本地实例（DEV_NO_AUTH=1）")
      bypassInst = startDev({ port: PORT_BYPASS, bypass: true, assetsDir })
      await waitReady(PORT_BYPASS)
      pass(`wrangler dev 就绪 @ http://127.0.0.1:${PORT_BYPASS}（DEV_NO_AUTH=1）`)
      await runCrudSuite(`http://127.0.0.1:${PORT_BYPASS}`)
    } else {
      console.log(`\n  打已有实例：${BASE_URL}（跳过鉴权反向用例）`)
      await runCrudSuite(BASE_URL)
    }

    if (!SKIP_AUTH_UNIT) await runAuthUnitSuite()
  } catch (e) {
    failed++
    failures.push({ name: "fatal", detail: e?.stack ?? String(e) })
    console.error(`\n${c(31, "FATAL")} ${e?.stack ?? e}`)
    if (secureInst) console.error(`\n--- secure instance log ---\n${secureInst.getLog()}`)
    if (bypassInst) console.error(`\n--- dev instance log ---\n${bypassInst.getLog()}`)
  } finally {
    stopDev(bypassInst)
    stopDev(secureInst)
    try {
      rmSync(assetsDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }

  const total = passed + failed
  console.log(`\n${c(1, "结果")}: ${c(32, `${passed} passed`)} / ${failed ? c(31, `${failed} failed`) : "0 failed"} / ${skipped} skipped（共 ${total} 项断言）`)
  if (failures.length) {
    console.log("\n失败明细：")
    for (const f of failures) console.log(`  - ${f.name}${f.detail ? `\n      ${String(f.detail).replace(/\n/g, "\n      ")}` : ""}`)
  }
  process.exit(failed === 0 ? 0 : 1)
}

main()

