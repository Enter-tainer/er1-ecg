// Single-source-of-truth compaction & reset-derived tests (Node 24 + node:sqlite + in-memory R2)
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

const { parseObjectKey } = await import("../src/objects.ts")
const worker = (await import("../src/index.ts")).default

let pass = 0
const failures = []

function assert(cond, name, detail = "") {
  if (cond) {
    pass++
    console.log(`  ok   ${name}`)
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`)
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

console.log("\n=== 1. parseObjectKey 分区键校验 ===")
const evKey = parseObjectKey("data/events/day=2026-12-27/gen=abc12345.parquet")
assert(
  evKey && evKey.layer === "events" && evKey.tbl === null && evKey.rid === null && evKey.partition === "2026-12-27" && evKey.gen === "abc12345",
  "合法 events 按日键",
)
const hrKey = parseObjectKey("data/metrics/hr_1min/month=2026-12/gen=01ab_cd99.parquet")
assert(
  hrKey && hrKey.layer === "metrics" && hrKey.tbl === "hr_1min" && hrKey.rid === null && hrKey.partition === "2026-12" && hrKey.gen === "01ab_cd99",
  "合法 metrics 按月键 (hr_1min)",
)
assert(parseObjectKey("data/metrics/hrv_5min/month=2026-12/gen=abcd.parquet")?.tbl === "hrv_5min", "合法 hrv_5min 按月键")
assert(parseObjectKey("data/metrics/hourly/month=2026-12/gen=abcd.parquet")?.tbl === "hourly", "合法 hourly 按月键")
assert(parseObjectKey("data/events/day=2026-02-30/gen=abcd.parquet") === null, "非法日历日拒绝")
assert(parseObjectKey("data/metrics/hr_1min/month=2026-13/gen=abcd.parquet") === null, "非法月份拒绝")
assert(parseObjectKey("data/metrics/record_summary/month=2026-12/gen=abcd.parquet") === null, "非白名单 metrics 表拒绝")
assert(parseObjectKey("data/signal/day=2026-12-27/gen=abcd.parquet") === null, "signal 禁止 compaction 键")

console.log("\n=== 2. Worker HTTP + SQLite + R2 compaction / CAS / reset-derived ===")
const db = new DatabaseSync(":memory:")
db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"))
db.exec(readFileSync(new URL("../schema_daily.sql", import.meta.url), "utf8"))

class Stmt {
  constructor(sql, params = []) {
    this.sql = sql
    this.params = params
  }
  bind(...args) {
    return new Stmt(this.sql, args)
  }
  _exec() {
    const stmt = db.prepare(this.sql)
    if (/^\s*(SELECT|PRAGMA|EXPLAIN|WITH)/i.test(this.sql)) {
      return { success: true, results: stmt.all(...this.params) }
    }
    stmt.run(...this.params)
    return { success: true, results: [] }
  }
  async all() {
    return this._exec()
  }
  async first() {
    const r = this._exec()
    return r.results[0] ?? null
  }
  async run() {
    return this._exec()
  }
}

const d1 = {
  prepare: (sql) => new Stmt(sql),
  batch: async (stmts) => {
    db.exec("BEGIN")
    try {
      const out = []
      for (const s of stmts) out.push(s._exec())
      db.exec("COMMIT")
      return out
    } catch (e) {
      db.exec("ROLLBACK")
      throw e
    }
  },
}

const r2Map = new Map()
const r2 = {
  async put(key, body) {
    const buf = new Uint8Array(await new Response(body).arrayBuffer())
    const etag = `etag-${r2Map.size + 1}-${buf.byteLength}`
    const obj = { key, body: buf, size: buf.byteLength, etag, httpEtag: `"${etag}"`, uploaded: new Date() }
    r2Map.set(key, obj)
    return obj
  },
  async head(key) {
    return r2Map.get(key) ?? null
  },
  async get(key) {
    const o = r2Map.get(key)
    if (!o) return null
    return { ...o, body: new Response(o.body).body }
  },
  async delete(keys) {
    const list = Array.isArray(keys) ? keys : [keys]
    for (const k of list) r2Map.delete(k)
  },
}

const env = { DB: d1, BUCKET: r2, DEV_NO_AUTH: "1" }

async function req(method, path, body = null, contentType = "application/json") {
  const headers = {}
  let payload = undefined
  if (body !== null) {
    headers["content-type"] = contentType
    payload = contentType === "application/json" ? JSON.stringify(body) : body
  }
  const r = new Request(`http://127.0.0.1:8787${path}`, { method, headers, body: payload })
  return worker.fetch(r, env, {})
}

// Seed one record via normal PUT + commit
const rid = "R20261227100000"
const sigKey = `data/signal/record_id=${rid}/data.ecgl0`
const evKeyRaw = `data/events/record_id=${rid}/data.parquet`
const hrKeyRaw = `data/metrics/hr_1min/record_id=${rid}/data.parquet`

const pSig = await (await req("PUT", `/api/obj/${sigKey}`, new Uint8Array([1, 2, 3, 4]), "application/octet-stream")).json()
const pEv = await (await req("PUT", `/api/obj/${evKeyRaw}`, new Uint8Array([5, 6, 7, 8]), "application/octet-stream")).json()
const pHr = await (await req("PUT", `/api/obj/${hrKeyRaw}`, new Uint8Array([9, 10, 11, 12]), "application/octet-stream")).json()

const cRes = await req("POST", `/api/records/${rid}/commit`, {
  record: {
    rid,
    t0: "2026-12-27T02:00:00.000Z",
    t_end: "2026-12-27T10:00:00.000Z",
    n_samples: 3600000,
    duration_h: 8,
    signal_version: "l0-1",
    events_version: "rus2.1",
    metrics_version: "rus1.2",
  },
  files: [
    { key: sigKey, layer: "signal", tbl: null, rows: 3600000, bytes: pSig.size, t0: "2026-12-27T02:00:00.000Z", t_end: "2026-12-27T10:00:00.000Z", version: "l0-1", etag: pSig.etag },
    { key: evKeyRaw, layer: "events", tbl: null, rows: 30000, bytes: pEv.size, t0: "2026-12-27T02:00:00.000Z", t_end: "2026-12-27T10:00:00.000Z", version: "rus2.1", etag: pEv.etag },
    { key: hrKeyRaw, layer: "metrics", tbl: "hr_1min", rows: 480, bytes: pHr.size, t0: "2026-12-27T02:00:00.000Z", t_end: "2026-12-27T10:00:00.000Z", version: "rus1.2", etag: pHr.etag },
  ],
})
assert(cRes.status === 200, "初始记录入库 commit 成功")

// Seed daily + sleep to verify reset-derived scope
db.prepare("INSERT INTO daily(day, day_ts, n_records) VALUES (?, ?, ?)").run("2026-12-27", "2026-12-27T00:00:00+08:00", 1)
db.prepare("INSERT INTO daily_extra(day, lf_hf) VALUES (?, ?)").run("2026-12-27", 1.2)
db.prepare("INSERT INTO sleep_nights(night, segments, captured_at, synced_at) VALUES (?, ?, ?, ?)").run("2026-12-27", "[]", 1, 1)

// Reject deleting signal in compaction
const sigAttempt = await req("POST", "/api/compaction/commit", {
  inputs: [{ record_id: rid, key: sigKey, etag: pSig.etag }],
  outputs: [],
})
assert(sigAttempt.status === 400 && (await sigAttempt.json()).code === "signal_protected", "禁止 compaction 删除 signal")

// Reject missing output in R2
const evDayKey = "data/events/day=2026-12-27/gen=gen0001.parquet"
const hrMonKey = "data/metrics/hr_1min/month=2026-12/gen=gen0001.parquet"
const missingOut = await req("POST", "/api/compaction/commit", {
  inputs: [{ record_id: rid, key: evKeyRaw, etag: pEv.etag }],
  outputs: [{ layer: "events", tbl: null, key: evDayKey, rows: 30000, bytes: 16, t0: "2026-12-27T02:00:00.000Z", t_end: "2026-12-27T10:00:00.000Z", version: "rus2.1" }],
})
assert(missingOut.status === 400 && (await missingOut.json()).code === "output_missing_in_r2", "未写 R2 的 output 被拒绝")

// Upload compacted outputs to R2
const pEvDay = await (await req("PUT", `/api/obj/${evDayKey}`, new Uint8Array([1, 2, 3, 4, 5, 6]), "application/octet-stream")).json()
const pHrMon = await (await req("PUT", `/api/obj/${hrMonKey}`, new Uint8Array([7, 8, 9, 10, 11, 12]), "application/octet-stream")).json()

// CAS mismatch must fail with 409 and preserve inputs
const casFail = await req("POST", "/api/compaction/commit", {
  inputs: [{ record_id: rid, key: evKeyRaw, etag: "wrong-etag" }],
  outputs: [{ layer: "events", tbl: null, key: evDayKey, rows: 30000, bytes: pEvDay.size, t0: "2026-12-27T02:00:00.000Z", t_end: "2026-12-27T10:00:00.000Z", version: "rus2.1", etag: pEvDay.etag }],
})
assert(casFail.status === 409 && (await casFail.json()).code === "cas_conflict", "ETag 不一致触发 409 cas_conflict")
assert(r2Map.has(evKeyRaw), "CAS 冲突后原 R2 对象完好")

// Real compaction commit
const compOk = await req("POST", "/api/compaction/commit", {
  inputs: [
    { record_id: rid, key: evKeyRaw, etag: pEv.etag },
    { record_id: rid, key: hrKeyRaw, etag: pHr.etag },
  ],
  outputs: [
    { layer: "events", tbl: null, key: evDayKey, rows: 30000, bytes: pEvDay.size, t0: "2026-12-27T02:00:00.000Z", t_end: "2026-12-27T10:00:00.000Z", version: "rus2.1", etag: pEvDay.etag },
    { layer: "metrics", tbl: "hr_1min", key: hrMonKey, rows: 480, bytes: pHrMon.size, t0: "2026-12-27T02:00:00.000Z", t_end: "2026-12-27T10:00:00.000Z", version: "rus1.2", etag: pHrMon.etag },
  ],
  compacted_records: [rid],
})
const compBody = await compOk.json()
assert(compOk.status === 200 && compBody.deleted_files === 2 && compBody.inserted_files === 2 && compBody.deleted_r2_objects === 2, "compaction commit 成功并删除旧 R2 对象")
assert(!r2Map.has(evKeyRaw) && !r2Map.has(hrKeyRaw), "旧小文件已从 R2 删除")
assert(r2Map.has(sigKey) && r2Map.has(evDayKey) && r2Map.has(hrMonKey), "L0 signal 与新分区文件保留在 R2")

// GET /api/records returns compacted_at and shared files
const listBody = await (await req("GET", "/api/records?limit=10")).json()
assert(listBody.records[0].compacted_at != null, "GET /api/records 返回 compacted_at")
assert(listBody.records[0].files.length === 1 && listBody.records[0].files[0].layer === "signal", "已压缩记录的 rec.files 只剩 signal")
assert(listBody.files.length === 2, "GET /api/records.files 返回 2 个分区文件")

// Plain commitRecord on already-compacted record must reject with 409
const dupCommit = await req("POST", `/api/records/${rid}/commit`, {
  record: { rid, t0: "2026-12-27T02:00:00.000Z", t_end: "2026-12-27T10:00:00.000Z", n_samples: 3600000, duration_h: 8, signal_version: "l0-1" },
  files: [{ key: sigKey, layer: "signal", tbl: null, rows: 3600000, bytes: pSig.size }],
})
assert(dupCommit.status === 409 && (await dupCommit.json()).code === "already_compacted", "已压缩记录拒绝普通 commitRecord (409)")

// Reset derived requires confirm
const badReset = await req("POST", "/api/compaction/reset-derived", { confirm: "NO" })
assert(badReset.status === 400 && (await badReset.json()).code === "confirm_required", "reset-derived 缺确认串被拒绝")

// Reset derived wipes compacted files + daily, preserves L0 signal, records, sleep_nights
const okReset = await req("POST", "/api/compaction/reset-derived", { confirm: "RESET_DERIVED", include_daily: true })
const resetBody = await okReset.json()
assert(okReset.status === 200 && resetBody.deleted_files === 2 && resetBody.deleted_r2_objects === 2 && resetBody.cleared_daily === true, "reset-derived 清空全部派生文件与 daily")
assert(r2Map.has(sigKey) && !r2Map.has(evDayKey) && !r2Map.has(hrMonKey), "reset-derived 保留 signal 并删除 R2 派生对象")
const afterList = await (await req("GET", "/api/records?limit=10")).json()
assert(afterList.records.length === 1 && afterList.records[0].compacted_at === null && afterList.files.length === 0, "reset-derived 保留 records 并清空 compacted_at 与派生 files")
assert(db.prepare("SELECT COUNT(*) AS n FROM daily").get().n === 0, "daily 已清空")
assert(db.prepare("SELECT COUNT(*) AS n FROM sleep_nights").get().n === 1, "sleep_nights 未受影响")

console.log(`\n${"=".repeat(50)}`)
console.log(`通过 ${pass} 项`)
if (failures.length) {
  console.error(`失败 ${failures.length} 项:\n  - ${failures.join("\n  - ")}`)
  process.exit(1)
}
console.log("全部通过 ✓")
