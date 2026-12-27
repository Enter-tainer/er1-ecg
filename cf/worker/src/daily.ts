/**
 * `daily` —— 跨记录日表，D1 行级缓存。
 *
 * 运行时 source of truth 是浏览器里的 Rust/WASM：入库后浏览器拉当天所有记录的
 * events/hourly，算出完整 109 列，POST 到这里。Worker 只做校验 + 整行 upsert，
 * 不参与指标计算。
 *
 * 为什么两张表：Cloudflare D1 单表最多 100 列，daily 有 109 列。
 * `daily` 存常用 92 列，`daily_extra` 存频域/HRT/分形 17 列；两表都以 `day` 为主键。
 */
import type { Env } from "./auth"
import { HttpError } from "./auth"
import { ALL_COLUMNS, DAILY_COLUMNS, EXTRA_COLUMNS, STRING_COLUMNS } from "./daily_columns"

export interface DailyRow extends Record<string, unknown> {
  day: string
}

const DEFAULT_MAX_DAYS = 4000
const MAX_UPSERT_DAYS = 31
const WEB_FORMULA_VERSION = "daily-rus1.0"

const COLUMN_SET = new Set<string>(ALL_COLUMNS.filter((c) => c !== "computed_at"))
const REQUIRED_COLUMNS = ALL_COLUMNS.filter((c) => c !== "computed_at")

function badRequest(message: string): never {
  throw new HttpError(400, message, "bad_daily_payload")
}

function validDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false
  return Number.isFinite(new Date(`${day}T00:00:00+08:00`).getTime())
}

function normalize(rec: Record<string, unknown>, day: string): Record<string, string | number | null> {
  for (const k of Object.keys(rec)) {
    if (k === "day") continue
    if (!COLUMN_SET.has(k)) badRequest(`不支持的列: ${k}`)
  }
  const out: Record<string, string | number | null> = {}
  for (const col of REQUIRED_COLUMNS) {
    if (!(col in rec)) badRequest(`缺少列: ${col}`)
    const v = rec[col]
    if (v === null) {
      out[col] = null
      continue
    }
    if (STRING_COLUMNS.has(col)) {
      if (typeof v !== "string") badRequest(`列 ${col} 必须是字符串`)
      out[col] = v
      continue
    }
    if (typeof v === "boolean") {
      out[col] = v ? 1 : 0
      continue
    }
    if (typeof v !== "number" || !Number.isFinite(v)) {
      badRequest(`列 ${col} 必须是有限数字或 null`)
    }
    out[col] = v
  }
  if (out["formula_version"] !== WEB_FORMULA_VERSION) {
    badRequest(`formula_version 必须是 ${WEB_FORMULA_VERSION}`)
  }
  // day_ts 不接受客户端自由发挥，统一由 day 推导。
  out["day_ts"] = `${day}T00:00:00+08:00`
  return out
}

function upsertStatement(
  env: Env,
  table: "daily" | "daily_extra",
  columns: readonly string[],
  day: string,
  vals: Record<string, string | number | null>,
): D1PreparedStatement {
  const cols = ["day", ...columns]
  const values = [day, ...columns.map((c) => vals[c] ?? null)]
  const placeholders = cols.map(() => "?").join(", ")
  const updates = columns.map((c) => `${c} = excluded.${c}`).join(", ")
  const sql =
    `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders}) ` +
    `ON CONFLICT(day) DO UPDATE SET ${updates}`
  return env.DB.prepare(sql).bind(...values)
}

/**
 * `POST /api/daily` —— 浏览器回写完整 109 列。
 *
 * 语义：**整行替换**。请求必须带齐所有列（可为 null），缺列/多列都 400；
 * `computed_at` 由服务端写，客户端不能传。一次最多 31 天，`DB.batch()` 原子提交。
 */
export async function upsertDaily(env: Env, body: unknown): Promise<{ days: number }> {
  const obj = body as { days?: unknown } | null
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.days)) {
    badRequest("body 必须是 {days:[...]}")
  }
  if (!obj.days.length) badRequest("days 不能为空")
  if (obj.days.length > MAX_UPSERT_DAYS) {
    badRequest(`一次最多回写 ${MAX_UPSERT_DAYS} 天`)
  }

  const seen = new Set<string>()
  const now = new Date().toISOString()
  const stmts: D1PreparedStatement[] = []
  for (const raw of obj.days) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) badRequest("days 里每一项必须是对象")
    const rec = raw as Record<string, unknown>
    const day = rec["day"]
    if (typeof day !== "string" || !validDay(day)) badRequest("day 必须是合法的 YYYY-MM-DD")
    if (seen.has(day)) badRequest(`day 重复: ${day}`)
    seen.add(day)

    const vals = normalize(rec, day)
    const dailyCols = [...DAILY_COLUMNS.filter((c) => c !== "computed_at"), "computed_at"]
    const cols = ["day", ...dailyCols]
    const values = [day, ...dailyCols.map((c) => (c === "computed_at" ? now : vals[c] ?? null))]
    const placeholders = cols.map(() => "?").join(", ")
    const updates = dailyCols.map((c) => `${c} = excluded.${c}`).join(", ")
    stmts.push(
      env.DB.prepare(
        `INSERT INTO daily (${cols.join(", ")}) VALUES (${placeholders}) ` +
          `ON CONFLICT(day) DO UPDATE SET ${updates}`,
      ).bind(...values),
    )
    stmts.push(upsertStatement(env, "daily_extra", EXTRA_COLUMNS, day, vals))
  }
  await env.DB.batch(stmts)
  return { days: seen.size }
}

function isoDay(raw: string | null, what: string): string | null {
  if (raw == null || raw === "") return null
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new HttpError(400, `${what} 必须是 YYYY-MM-DD`, "bad_date")
  }
  return raw
}

/**
 * `GET /api/daily?from=YYYY-MM-DD&to=YYYY-MM-DD[&extra=1]`
 *
 * 默认返回全部（个人数据一年 365 行，很小）；`from`/`to` 都是闭区间。
 * 传 `extra=1` 时并行拉取 `daily_extra` 的 17 列频域/非线性指标并在 JS 侧按 `day` 合并
 * （避免 SQL JOIN 触发 D1 单次查询 100 列上限）。
 */
export async function listDaily(
  env: Env,
  url: URL,
): Promise<{ rows: DailyRow[]; count: number }> {
  const from = isoDay(url.searchParams.get("from"), "from")
  const to = isoDay(url.searchParams.get("to"), "to")
  const includeExtra = url.searchParams.get("extra") === "1" || url.searchParams.get("include_extra") === "1"
  const params: string[] = []
  const where: string[] = []
  if (from) {
    where.push("day >= ?")
    params.push(from)
  }
  if (to) {
    where.push("day <= ?")
    params.push(to)
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : ""
  const stmt = env.DB.prepare(
    `SELECT * FROM daily ${clause} ORDER BY day ASC LIMIT ${DEFAULT_MAX_DAYS}`,
  )
  const mainQuery = (params.length ? stmt.bind(...params) : stmt).all<DailyRow>()
  if (!includeExtra) {
    const res = await mainQuery
    const rows = (res.results ?? []) as DailyRow[]
    return { rows, count: rows.length }
  }
  const extraStmt = env.DB.prepare(
    `SELECT * FROM daily_extra ${clause} ORDER BY day ASC LIMIT ${DEFAULT_MAX_DAYS}`,
  )
  const extraQuery = (params.length ? extraStmt.bind(...params) : extraStmt).all<DailyRow>()
  const [res, extraRes] = await Promise.all([mainQuery, extraQuery])
  const extraByDay = new Map<string, DailyRow>()
  for (const row of (extraRes.results ?? []) as DailyRow[]) {
    extraByDay.set(row.day, row)
  }
  const rows = ((res.results ?? []) as DailyRow[]).map((row) => {
    const extra = extraByDay.get(row.day)
    return extra ? { ...row, ...extra } : row
  })
  return { rows, count: rows.length }
}
