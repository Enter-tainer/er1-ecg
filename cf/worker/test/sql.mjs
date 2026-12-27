// 只读 SQL 守卫 + /api/agent/me + /api/daily?extra=1 端到端测试（Node 24 + node:sqlite）
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { DatabaseSync } from "node:sqlite"

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\.[cm]?[jt]s$/.test(specifier)) {
      try {
        return nextResolve(`${specifier}.ts`, context)
      } catch {
        // fall through
      }
    }
    return nextResolve(specifier, context)
  },
})

const { validateReadOnlySql } = await import("../src/agent_sql.ts")
const { HttpError } = await import("../src/auth.ts")
const worker = (await import("../src/index.ts")).default

let pass = 0
const failures = []

function ok(name) {
  pass++
  console.log(`  ok   ${name}`)
}
function bad(name, detail) {
  failures.push(`${name}${detail ? ` — ${detail}` : ""}`)
  console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`)
}

function expectAllow(name, sql) {
  try {
    const out = validateReadOnlySql(sql)
    if (out.length > 0) ok(name)
    else bad(name, "empty cleaned sql")
  } catch (e) {
    bad(name, String(e))
  }
}

function expectReject(name, sql, expectedCode = null) {
  try {
    validateReadOnlySql(sql)
    bad(name, "expected rejection but passed")
  } catch (e) {
    if (e instanceof HttpError && (!expectedCode || e.code === expectedCode)) {
      ok(`${name} → ${e.status} ${e.code}`)
    } else {
      bad(name, `unexpected error: ${e}`)
    }
  }
}

console.log("\n=== 1. agent_sql 只读守卫 ===")
expectAllow("基本 SELECT", "SELECT day, resting_hr FROM daily ORDER BY day DESC LIMIT 7")
expectAllow("尾部分号允许", "SELECT COUNT(*) FROM sleep_nights;")
expectAllow("CTE WITH 查询", "WITH w AS (SELECT day, resting_hr FROM daily) SELECT * FROM w")
expectAllow("字符串里包含分号与关键字", "SELECT 'DELETE; DROP TABLE daily' AS txt FROM daily LIMIT 1")
expectAllow("注释前缀", "-- comment\n/* block */ SELECT name FROM sqlite_master WHERE type='table'")
expectAllow("PRAGMA table_info 允许", "PRAGMA table_info(daily)")
expectAllow("PRAGMA table_list 允许", "PRAGMA table_list")

expectReject("空 SQL", "   ", "bad_sql")
expectReject("多语句分号注入", "SELECT 1; DROP TABLE daily", "sql_not_readonly")
expectReject("DELETE 拒绝", "DELETE FROM daily WHERE day = '2026-12-27'", "sql_not_readonly")
expectReject("UPDATE 拒绝", "UPDATE daily SET resting_hr = 50", "sql_not_readonly")
expectReject("INSERT 拒绝", "INSERT INTO daily(day) VALUES('2026-01-01')", "sql_not_readonly")
expectReject("DROP 拒绝", "DROP TABLE sleep_nights", "sql_not_readonly")
expectReject("WITH 嵌套 DELETE 拒绝", "WITH x AS (SELECT 1) DELETE FROM daily", "sql_not_readonly")
expectReject("危险 PRAGMA 拒绝", "PRAGMA writable_schema = ON", "sql_not_readonly")
expectReject("未闭合注释拒绝", "/* unterminated SELECT 1", "bad_sql")
expectReject("未闭合引号拒绝", "SELECT 'unterminated", "bad_sql")

console.log("\n=== 2. Worker HTTP + 真实 SQLite (/api/agent/me, /api/agent/sql, /api/daily?extra=1) ===")
const db = new DatabaseSync(":memory:")
db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"))
db.exec(readFileSync(new URL("../schema_daily.sql", import.meta.url), "utf8"))
db.prepare("INSERT INTO daily(day, day_ts, n_records, resting_hr, rest_rmssd, coverage_pct) VALUES (?, ?, ?, ?, ?, ?)")
  .run("2026-12-27", "2026-12-27T00:00:00+08:00", 2, 48.2, 100.8, 82.3)
db.prepare("INSERT INTO daily_extra(day, lf_hf, hf_nu, sampen) VALUES (?, ?, ?, ?)")
  .run("2026-12-27", 0.85, 54.1, 1.64)

class Stmt {
  constructor(sql, params = []) {
    this.sql = sql
    this.params = params
  }
  bind(...params) {
    return new Stmt(this.sql, params)
  }
  async all() {
    const results = db.prepare(this.sql).all(...this.params).map((r) => ({ ...r }))
    return { success: true, results, meta: { duration: 0.2, rows_read: results.length } }
  }
}

const env = {
  DB: { prepare: (sql) => new Stmt(sql) },
  DEV_NO_AUTH: "1",
}

// /api/agent/me
{
  const res = await worker.fetch(new Request("http://127.0.0.1:8787/api/agent/me"), env, {})
  const body = await res.json()
  if (res.status === 200 && body.authenticated === true && body.local_dev === true) {
    ok("GET /api/agent/me → 200 local_dev=true")
  } else {
    bad("GET /api/agent/me", `${res.status} ${JSON.stringify(body)}`)
  }
}

// /api/agent/sql SELECT with bind params
{
  const res = await worker.fetch(
    new Request("http://127.0.0.1:8787/api/agent/sql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sql: "SELECT d.day, d.resting_hr, e.lf_hf FROM daily d JOIN daily_extra e ON d.day = e.day WHERE d.day = ?",
        params: ["2026-12-27"],
      }),
    }),
    env,
    {},
  )
  const body = await res.json()
  if (res.status === 200 && body.count === 1 && body.rows[0].lf_hf === 0.85 && body.columns.includes("resting_hr")) {
    ok("POST /api/agent/sql 参数化 JOIN 查询成功")
  } else {
    bad("POST /api/agent/sql SELECT", `${res.status} ${JSON.stringify(body)}`)
  }
}

// /api/agent/sql rejects write
{
  const res = await worker.fetch(
    new Request("http://127.0.0.1:8787/api/agent/sql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sql: "DELETE FROM daily" }),
    }),
    env,
    {},
  )
  const body = await res.json()
  if (res.status === 400 && body.code === "sql_not_readonly") {
    ok("POST /api/agent/sql 写语句返回 400 sql_not_readonly")
  } else {
    bad("POST /api/agent/sql write reject", `${res.status} ${JSON.stringify(body)}`)
  }
}

// /api/daily?extra=1
{
  const res = await worker.fetch(
    new Request("http://127.0.0.1:8787/api/daily?from=2026-12-27&to=2026-12-27&extra=1"),
    env,
    {},
  )
  const body = await res.json()
  if (res.status === 200 && body.count === 1 && body.rows[0].resting_hr === 48.2 && body.rows[0].lf_hf === 0.85) {
    ok("GET /api/daily?extra=1 合并 daily_extra 成功")
  } else {
    bad("GET /api/daily?extra=1", `${res.status} ${JSON.stringify(body)}`)
  }
}

console.log("\n" + "=".repeat(50))
console.log(`通过 ${pass} 项`)
if (failures.length) {
  console.log(`失败 ${failures.length} 项：`)
  for (const f of failures) console.log(`  - ${f}`)
  process.exit(1)
}
console.log("全部通过 ✓")
