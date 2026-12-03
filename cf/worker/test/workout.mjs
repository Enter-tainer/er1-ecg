// #93: production TS + real schema/SQLite, adapted to D1 transaction semantics.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { DatabaseSync } from "node:sqlite"
registerHooks({ resolve(s, c, next) {
  if (s.startsWith(".") && !/\.[cm]?[jt]s$/.test(s)) { try { return next(`${s}.ts`, c) } catch {} }
  return next(s, c)
} })
const { ingestWorkouts, listWorkouts, MAX_WORKOUT_BODY_BYTES } = await import("../src/workout.ts")
const worker = (await import("../src/index.ts")).default
const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8")
class Statement {
  constructor(db, sql, params = []) { Object.assign(this, { db, sql, params }) }
  bind(...params) { return new Statement(this.db, this.sql, params) }
  async all() { return { success: true, results: this.db.prepare(this.sql).all(...this.params).map(r => ({ ...r })), meta: { changes: 0 } } }
  async run() { const r = this.db.prepare(this.sql).run(...this.params); return { success: true, results: [], meta: { changes: Number(r.changes) } } }
}
class MockD1 {
  constructor(db) { this.db = db; this.queue = Promise.resolve() }
  prepare(sql) { return new Statement(this.db, sql) }
  batch(statements) {
    // Serialize transactions as SQLite/D1 do, while allowing concurrent callers.
    const job = this.queue.then(async () => {
      this.db.exec("BEGIN")
      try { const out = []; for (const s of statements) out.push(await s.run()); this.db.exec("COMMIT"); return out }
      catch (e) { this.db.exec("ROLLBACK"); throw e }
    })
    this.queue = job.catch(() => {})
    return job
  }
}
function setup() { const db = new DatabaseSync(":memory:"); db.exec(schema); return { db, env: { DB: new MockD1(db), DEV_NO_AUTH: "1" } } }
const now = Date.now(), start = Math.floor(now / 1000) - 86400
const id = n => `aaaaaaaa-bbbb-cccc-dddd-${String(n).padStart(12, "0")}`
const up = (n = 1, over = {}, capturedAt = now - 1000) => ({ op: "upsert", uuid: id(n), capturedAt, workout: { startTs: start + .25, endTs: start + 3600.25, activityType: 37, durationS: 3500, source: "com.apple.health", sourceName: "健身", ...over } })
const del = n => ({ op: "delete", uuid: id(n), capturedAt: now - 2000 })
const ingest = (env, operations) => ingestWorkouts(env, { version: 1, operations }, now)
const query = (env, a = start, b = start + 7200) => listWorkouts(env, new URL(`http://localhost/api/workouts?from=${a}&to=${b}`))
const row = (db, n = 1) => db.prepare("SELECT * FROM workouts WHERE uuid=?").get(id(n))
let passed = 0
async function test(name, fn) { await fn(); passed++; console.log(`ok ${name}`) }
const error = (fn, status, code) => assert.rejects(fn, e => e.status === status && e.code === code)

await test("DDL idempotent + empty batch", async () => {
  const { db, env } = setup(); db.exec(schema)
  assert.deepEqual(await ingest(env, []), { accepted: 0, upserted: 0, deleted: 0, unchanged: 0, rejected: [] })
  assert.throws(() => db.exec("INSERT INTO workouts(uuid,captured_at,synced_at) VALUES ('bad',0,0)"), /CHECK/)
})
await test("new/retry/old/newer upserts and exact syncedAt semantics", async () => {
  const { db, env } = setup()
  assert.equal((await ingest(env, [up()])).upserted, 1)
  assert.equal(row(db).start_ts, start + .25)
  assert.equal((await ingestWorkouts(env, { version: 1, operations: [up(1, { activityType: 99 })] }, now + 100)).unchanged, 1)
  assert.equal(row(db).synced_at, now)
  assert.equal((await ingest(env, [up(1, {}, now - 2000)])).unchanged, 1)
  assert.equal((await ingest(env, [up(1, { activityType: 9999 }, now)])).upserted, 1)
  assert.equal(row(db).activity_type, 9999)
})
await test("delete clears data and cannot resurrect, regardless of timestamps", async () => {
  const { db, env } = setup(); await ingest(env, [up()])
  assert.equal((await ingest(env, [del(1)])).deleted, 1)
  assert.equal(row(db).source, null); assert.equal(row(db).start_ts, null)
  assert.equal((await ingest(env, [up(1, {}, now + 1000)])).unchanged, 1)
  assert.equal((await ingestWorkouts(env, { version: 1, operations: [del(1)] }, now + 2000)).unchanged, 1)
  assert.equal(row(db).deleted_at, now)
  assert.equal((await query(env)).count, 0)
  assert.equal((await ingest(env, [del(2)])).deleted, 1)
  assert.equal((await ingest(env, [up(2)])).unchanged, 1)
})
await test("duplicate UUID rejects ALL occurrences, case-insensitive, including malformed peer", async () => {
  const { db, env } = setup()
  const r = await ingest(env, [up(), { ...del(1), uuid: id(1).toUpperCase(), capturedAt: "bad" }, up(2)])
  assert.equal(r.rejected.length, 2); assert.equal(r.accepted, 1); assert.equal(row(db), undefined)
  assert.equal(r.accepted + r.rejected.length, 3)
})
await test("strict independent validation matrix; valid sibling persists", async () => {
  const { env } = setup()
  const invalid = [null, {}, { ...up(), uuid: "bad" }, { ...up(), op: "wat" },
    ...[null, "123", -1, Infinity, now + 3 * 86400000, 0.5].map(capturedAt => ({ ...up(), capturedAt })),
    ...[{ startTs: null }, { startTs: -1 }, { startTs: "1" }, { endTs: start }, { endTs: Infinity },
      { endTs: now / 1000 + 3 * 86400 }, { activityType: -1 }, { activityType: 1.5 }, { activityType: "37" },
      { durationS: -1 }, { durationS: 3603 }, { durationS: NaN }, { source: " " }, { source: null },
      { source: "a".repeat(256) }, { sourceName: 1 }, { sourceName: "a".repeat(256) }].map((w, i) => up(i + 100, w))]
  // Unique UUIDs to ensure these are field validation failures, not duplicate rejection.
  invalid.forEach((v, i) => { if (v && "uuid" in v && v.uuid !== "bad") v.uuid = id(i + 500) })
  const r = await ingest(env, [...invalid, up(999)])
  assert.equal(r.rejected.length, invalid.length); assert.equal(r.accepted, 1); assert.equal(r.upserted, 1)
  assert.ok(r.rejected.every(r => r.reason))
})
await test("nullable name, epoch zero, >24h workouts and unknown enums accepted", async () => {
  const { env } = setup()
  assert.equal((await ingest(env, [up(1, { startTs: 0, endTs: 100000, durationS: 99999, sourceName: null, activityType: 999999 })])).accepted, 1)
})
await test("invalid envelope/version/count", async () => {
  const { env } = setup()
  await error(() => ingestWorkouts(env, null), 400, "invalid_body")
  await error(() => ingestWorkouts(env, { operations: [] }), 400, "unsupported_version")
  await error(() => ingestWorkouts(env, { version: 1, operations: {} }), 400, "invalid_body")
  await error(() => ingest(env, Array.from({ length: 101 }, (_, n) => up(n))), 400, "too_many_operations")
})
await test("overlap query across midnight, half-open boundaries, no clipping, stable ordering", async () => {
  const { env } = setup()
  const midnight = Math.floor(start / 86400) * 86400
  await ingest(env, [up(2, { startTs: midnight - 1800, endTs: midnight + 2400, durationS: 4000 }), up(1, { startTs: midnight - 1800, endTs: midnight + 2400, durationS: 4000 })])
  const a = await query(env, midnight - 86400, midnight), b = await query(env, midnight, midnight + 86400)
  assert.equal(a.count, 2); assert.equal(b.count, 2); assert.equal(b.workouts[0].uuid, id(1))
  assert.equal(b.workouts[0].startTs, midnight - 1800)
  assert.equal((await query(env, midnight + 2400, midnight + 2500)).count, 0)
  assert.equal((await query(env, midnight - 2000, midnight - 1800)).count, 0)
})
await test("invalid query ranges and duplicates", async () => {
  const { env } = setup()
  for (const params of ["", "from=&to=1", "from=0&to=0", "from=-1&to=1", "from=0&to=NaN", "from=0&to=2678401", "from=1&from=2&to=3", "from=0x10&to=100"]) {
    await error(() => listWorkouts(env, new URL(`http://localhost/api/workouts?${params}`)), 400, "invalid_range")
  }
  assert.equal((await query(env, 0, 2678400)).count, 0)
})
await test("query overflow is explicit 422, never truncates", async () => {
  const { db, env } = setup()
  const stmt = db.prepare("INSERT INTO workouts(uuid,start_ts,end_ts,activity_type,duration_s,source,captured_at,synced_at) VALUES (?,1,2,37,1,'x',0,0)")
  for (let n = 0; n < 1001; n++) stmt.run(id(n))
  await error(() => query(env, 0, 3), 422, "workout_query_overflow")
})
await test("concurrent newer/older writes and deletion converge via conditional SQL", async () => {
  const { db, env } = setup()
  await Promise.all([ingest(env, [up(1, { activityType: 99 }, now)]), ingest(env, [up()])])
  assert.equal(row(db).activity_type, 99)
  const out = await Promise.all([ingest(env, [del(1)]), ingest(env, [up(1, {}, now + 100)])])
  assert.equal(out[0].deleted, 1); assert.equal(out[1].unchanged, 1)
  assert.equal(row(db).deleted_at, now)
  const second = setup()
  await Promise.all([ingest(second.env, [up()]), ingest(second.env, [del(1)])])
  assert.equal(row(second.db).deleted_at, now)
})
await test("real SQLite trigger failure rolls back entire valid batch", async () => {
  const { db, env } = setup()
  db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON workouts WHEN NEW.uuid='${id(2)}' BEGIN SELECT RAISE(ABORT,'injected'); END`)
  await error(() => ingest(env, [up(1), up(2)]), 500, "workout_commit_failed")
  assert.equal(db.prepare("SELECT count(*) AS n FROM workouts").get().n, 0)
})
async function http(env, path, method = "GET", body, headers = {}) {
  return worker.fetch(new Request(`http://localhost${path}`, { method, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }), headers: { "Content-Type": "application/json", ...headers } }), env, {})
}
await test("HTTP routing, rejection header, methods and no-store", async () => {
  const { env } = setup()
  const r = await http(env, "/api/workouts/ingest/", "POST", { version: 1, operations: [up(), null] })
  assert.equal(r.status, 200); assert.equal(r.headers.get("x-workout-rejected"), "1")
  assert.equal((await r.json()).accepted, 1)
  const q = await http(env, `/api/workouts/?from=${start}&to=${start + 7200}`)
  assert.equal(q.status, 200); assert.equal(q.headers.get("cache-control"), "no-store"); assert.equal((await q.json()).count, 1)
  assert.equal((await http(env, "/api/workouts", "POST", {})).status, 405)
  assert.equal((await http(env, "/api/workouts/ingest")).status, 405)
  assert.equal((await http(env, "/api/workouts/ingest", "POST", "{")).status, 400)
  assert.equal((await http(env, "/api/workouts/ingest", "POST", "{}", { "Content-Type": "text/plain" })).status, 415)
})
await test("HTTP byte limits include UTF8 and forged/missing content-length", async () => {
  const { env } = setup()
  const body = JSON.stringify({ version: 1, operations: [], padding: "锻".repeat(90000) })
  assert.ok(body.length < MAX_WORKOUT_BODY_BYTES); assert.ok(Buffer.byteLength(body) > MAX_WORKOUT_BODY_BYTES)
  assert.equal((await http(env, "/api/workouts/ingest", "POST", body)).status, 413)
  assert.equal((await http(env, "/api/workouts/ingest", "POST", body, { "Content-Length": "1" })).status, 413)
  assert.equal((await http(env, "/api/workouts/ingest", "POST", "{}", { "Content-Length": String(MAX_WORKOUT_BODY_BYTES + 1) })).status, 413)
  const exact = JSON.stringify({ version: 1, operations: [], padding: "" })
  const fill = JSON.stringify({ version: 1, operations: [], padding: "a".repeat(MAX_WORKOUT_BODY_BYTES - exact.length) })
  assert.equal(Buffer.byteLength(fill), MAX_WORKOUT_BODY_BYTES)
  assert.equal((await http(env, "/api/workouts/ingest", "POST", fill)).status, 200)
})
await test("API cannot bypass common authentication", async () => {
  const { env } = setup(); delete env.DEV_NO_AUTH
  assert.equal((await http(env, "/api/workouts?from=0&to=1")).status, 401)
})
console.log(`\n${passed} workout test groups passed`)
