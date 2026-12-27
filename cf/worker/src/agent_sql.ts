/**
 * `POST /api/agent/sql` —— 面向 CLI / AI Agent 的只读 D1 SQL 查询接口。
 *
 * 鉴权仍由 `index.ts` 的 `requireAccess()` 统一拦截（CF Access Managed OAuth / JWT）。
 * 本模块负责严格限制为**单条只读查询**（SELECT / WITH / EXPLAIN / 白名单只读 PRAGMA），
 * 禁止任何写操作、DDL、多语句分号注入与超长结果集。
 */
import { HttpError, type Env } from "./auth"

export const MAX_SQL_BODY_BYTES = 64 * 1024
const MAX_SQL_LENGTH = 16 * 1024
const DEFAULT_MAX_ROWS = 1000
const HARD_MAX_ROWS = 5000

const ALLOWED_READONLY_PRAGMAS = new Set([
  "table_info",
  "table_xinfo",
  "table_list",
  "index_list",
  "index_info",
  "foreign_key_list",
])

const FORBIDDEN_KEYWORDS = new Set([
  "insert",
  "update",
  "delete",
  "replace",
  "drop",
  "alter",
  "create",
  "attach",
  "detach",
  "vacuum",
  "reindex",
  "begin",
  "commit",
  "rollback",
  "savepoint",
  "release",
  "upsert",
])

/**
 * 词法扫描（忽略单/双引号字面量与注释）：
 *   1. 检查非尾部分号（防多语句注入）；
 *   2. 抽取出引号外的小写单词序列供关键字白/黑名单校验。
 */
export function scanSql(raw: string): { cleaned: string; tokens: string[]; hasInteriorSemicolon: boolean } {
  const s = raw.trim()
  const tokens: string[] = []
  let hasInteriorSemicolon = false
  let seenSemicolon = false
  let i = 0
  const n = s.length

  while (i < n) {
    const ch = s[i]!
    const next = i + 1 < n ? s[i + 1] : ""

    // 空白
    if (/\s/.test(ch)) {
      i++
      continue
    }
    // 行注释 -- ...
    if (ch === "-" && next === "-") {
      i += 2
      while (i < n && s[i] !== "\n") i++
      continue
    }
    // 块注释 /* ... */
    if (ch === "/" && next === "*") {
      i += 2
      let closed = false
      while (i + 1 < n) {
        if (s[i] === "*" && s[i + 1] === "/") {
          i += 2
          closed = true
          break
        }
        i++
      }
      if (!closed) {
        throw new HttpError(400, "SQL 块注释未闭合", "bad_sql")
      }
      continue
    }

    // 已经见过分号后又出现有效内容 → 多语句
    if (seenSemicolon) {
      hasInteriorSemicolon = true
    }

    // 单引号 / 双引号字面量或标识符
    if (ch === "'" || ch === "\"") {
      const quote = ch
      i++
      let closed = false
      while (i < n) {
        if (s[i] === quote) {
          if (i + 1 < n && s[i + 1] === quote) {
            i += 2 // SQL 转义引号 '' / ""
            continue
          }
          i++
          closed = true
          break
        }
        i++
      }
      if (!closed) {
        throw new HttpError(400, "SQL 字符串或标识符引号未闭合", "bad_sql")
      }
      continue
    }

    if (ch === ";") {
      if (seenSemicolon) {
        hasInteriorSemicolon = true
      }
      seenSemicolon = true
      i++
      continue
    }

    if (/[A-Za-z_]/.test(ch)) {
      const start = i
      i++
      while (i < n && /[A-Za-z0-9_]/.test(s[i]!)) i++
      tokens.push(s.slice(start, i).toLowerCase())
      continue
    }

    i++
  }

  const cleaned = s.replace(/;\s*$/, "").trim()
  return { cleaned, tokens, hasInteriorSemicolon }
}

export function validateReadOnlySql(raw: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new HttpError(400, "sql 不能为空", "bad_sql")
  }
  if (raw.length > MAX_SQL_LENGTH) {
    throw new HttpError(400, `sql 长度超过上限 ${MAX_SQL_LENGTH}`, "bad_sql")
  }
  const { cleaned, tokens, hasInteriorSemicolon } = scanSql(raw)
  if (!cleaned || tokens.length === 0) {
    throw new HttpError(400, "sql 不能为空", "bad_sql")
  }
  if (hasInteriorSemicolon) {
    throw new HttpError(400, "只允许执行单条只读 SQL 语句（禁止分号拼接多语句）", "sql_not_readonly")
  }

  const first = tokens[0]!
  if (first === "pragma") {
    const pragmaName = tokens[1]
    if (!pragmaName || !ALLOWED_READONLY_PRAGMAS.has(pragmaName)) {
      throw new HttpError(
        400,
        `不允许的 PRAGMA（仅允许 ${[...ALLOWED_READONLY_PRAGMAS].join(", ")}）`,
        "sql_not_readonly",
      )
    }
    if (cleaned.includes("=")) {
      throw new HttpError(400, "PRAGMA 赋值语句不允许", "sql_not_readonly")
    }
    return cleaned
  }

  if (first !== "select" && first !== "with" && first !== "explain") {
    throw new HttpError(
      400,
      `仅允许只读查询（SELECT / WITH / EXPLAIN / 只读 PRAGMA），收到: ${first.toUpperCase()}`,
      "sql_not_readonly",
    )
  }

  for (const tok of tokens) {
    if (FORBIDDEN_KEYWORDS.has(tok)) {
      throw new HttpError(
        400,
        `只读 SQL 接口禁止使用关键字: ${tok.toUpperCase()}`,
        "sql_not_readonly",
      )
    }
    if (tok === "pragma") {
      throw new HttpError(400, "不允许在查询中嵌套 PRAGMA", "sql_not_readonly")
    }
  }

  return cleaned
}

export interface AgentSqlResult {
  ok: true
  rows: Record<string, unknown>[]
  columns: string[]
  count: number
  truncated: boolean
  meta: {
    duration_ms?: number
    rows_read?: number
  }
}

export async function runAgentSql(env: Env, body: unknown): Promise<AgentSqlResult> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "请求体必须是 JSON 对象 { sql, params?, limit? }", "invalid_body")
  }
  const obj = body as { sql?: unknown; params?: unknown; limit?: unknown }
  const sql = validateReadOnlySql(typeof obj.sql === "string" ? obj.sql : "")

  let params: (string | number | null)[] = []
  if (obj.params !== undefined) {
    if (!Array.isArray(obj.params)) {
      throw new HttpError(400, "params 必须是数组", "invalid_body")
    }
    if (obj.params.length > 100) {
      throw new HttpError(400, "params 最多 100 个绑定参数", "invalid_body")
    }
    params = obj.params.map((p, idx) => {
      if (p === null) return null
      if (typeof p === "string") return p
      if (typeof p === "number" && Number.isFinite(p)) return p
      if (typeof p === "boolean") return p ? 1 : 0
      throw new HttpError(400, `params[${idx}] 类型不支持（仅接受 string/number/boolean/null）`, "invalid_body")
    })
  }

  let limit = DEFAULT_MAX_ROWS
  if (obj.limit !== undefined) {
    if (typeof obj.limit !== "number" || !Number.isInteger(obj.limit) || obj.limit < 1) {
      throw new HttpError(400, "limit 必须是正整数", "invalid_body")
    }
    limit = Math.min(obj.limit, HARD_MAX_ROWS)
  }

  let res: D1Result<Record<string, unknown>>
  try {
    const stmt = env.DB.prepare(sql)
    res = await (params.length ? stmt.bind(...params) : stmt).all<Record<string, unknown>>()
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    throw new HttpError(400, `D1 SQL 执行失败: ${msg}`, "sql_execution_error")
  }

  const allRows = (res.results ?? []) as Record<string, unknown>[]
  const truncated = allRows.length > limit
  const rows = truncated ? allRows.slice(0, limit) : allRows
  const columns = rows.length > 0 ? Object.keys(rows[0]!) : []

  return {
    ok: true,
    rows,
    columns,
    count: rows.length,
    truncated,
    meta: {
      duration_ms: typeof res.meta?.duration === "number" ? res.meta.duration : undefined,
      rows_read: typeof res.meta?.rows_read === "number" ? res.meta.rows_read : undefined,
    },
  }
}
