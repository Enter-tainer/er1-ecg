// 睡眠夜 API 测试（Node 里直接跑真实 src/sleep.ts 与 src/index.ts，不经过 workerd）。
//
// 为什么要这么测：睡眠这条路是 iOS 无人值守 POST 进来的，一旦校验漏了/写库写歪了，
// 看板会静默画错分期 —— 而线上没法断点。所以本地要把「真实 SQL」也验了。
//
// 做法：
//   * `node:sqlite`（Node 22.5+ 内置）开一个内存库，把 `../schema.sql` 原样 exec 进去，
//     再用下面 ~60 行的假 D1Database 适配 Cloudflare 的 prepare/bind/all/first/run/batch；
//   * 于是 ON CONFLICT(night) ... WHERE 这种单调 upsert 语义、列名拼错、?1 绑定错位
//     全都会被真的 SQLite 报出来，比手写 mock 可靠得多（也比 mock 少写很多）；
//   * 单元部分直接调 ingestNights / listNights；HTTP 部分把 src/index.ts 的 fetch
//     当普通函数调，验证路由/状态码/x-sleep-rejected 头/body 上限（DEV_NO_AUTH=1 +
//     回环 host 是 auth.ts 里唯一的本地绕过条件）。
//
// Node 24 默认类型擦除，可以直接 import .ts。但 src 里用的是无扩展名相对导入
// （TS bundler 风格），Node ESM 不做扩展名补全 —— 所以这里用 module.registerHooks
// 装一个只影响本进程的 resolve 钩子把 "./auth" 解析成 "./auth.ts"。
// 这样生产代码不用为了测试改后缀，也不用开 allowImportingTsExtensions。
//
// 跑法：cd cf/worker && node test/sleep.mjs（或 pnpm test:sleep）

import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { DatabaseSync } from "node:sqlite"

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier.startsWith(".") && !/\.[cm]?[jt]s$/.test(specifier)) {
            try {
                return nextResolve(`${specifier}.ts`, context)
            } catch {
                // 落回原样解析，让 Node 报它自己的错（更好排查）
            }
        }
        return nextResolve(specifier, context)
    },
})

const { HttpError } = await import("../src/auth.ts")
const { ingestNights, listNights, MAX_NIGHTS_PER_BATCH, SLEEP_QUERY_MAX_SPAN_DAYS } = await import(
    "../src/sleep.ts"
)
const worker = (await import("../src/index.ts")).default

const SCHEMA_SQL = readFileSync(new URL("../schema.sql", import.meta.url), "utf8")

// ---------------------------------------------------------------- 断言框架
// 风格照 test/auth.mjs：纯 Node、自带 ok/汇总、失败退出码 1。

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

/** 条件断言 */
function check(name, cond, detail) {
    if (cond) ok(name)
    else bad(name, detail)
}

/** JSON 级相等断言（对象/数组都能比） */
function equal(name, actual, expected) {
    const a = JSON.stringify(actual)
    const e = JSON.stringify(expected)
    if (a === e) ok(name)
    else bad(name, `期望 ${e}，实际 ${a}`)
}

/** 断言异步调用抛出指定 status/code 的 HttpError */
async function expectHttp(name, fn, status, code) {
    try {
        await fn()
        bad(name, `期望抛 ${status} ${code}，实际成功了`)
    } catch (e) {
        if (e instanceof HttpError && e.status === status && e.code === code) {
            ok(`${name} → ${e.status} ${e.code}`)
        } else if (e instanceof HttpError) {
            bad(name, `期望 ${status} ${code}，实际 ${e.status} ${e.code}`)
        } else {
            bad(name, `期望 ${status} ${code}，实际非 HttpError: ${e}`)
        }
    }
}

// ---------------------------------------------------------------- 假 D1Database
// D1 是 SQLite 方言：把 node:sqlite 包成 Cloudflare 的形状即可。
// 只实现 sleep.ts / catalog.ts 用到的四个方法 + batch。

class FakeStatement {
    constructor(sqlite, sql, params) {
        this.sqlite = sqlite
        this.sql = sql
        this.params = params
    }

    bind(...params) {
        return new FakeStatement(this.sqlite, this.sql, params)
    }

    async all() {
        const rows = this.sqlite.prepare(this.sql).all(...this.params)
        return { success: true, results: rows.map((r) => ({ ...r })), meta: { changes: 0 } }
    }

    async first(column) {
        const row = this.sqlite.prepare(this.sql).get(...this.params)
        if (!row) return null
        return column === undefined ? { ...row } : (row[column] ?? null)
    }

    async run() {
        // 真实 D1 的 batch 对 SELECT 也返回 results[]（catalog.listRecords 就靠这个），
        // 所以这里对只读语句转给 all()，别让假 D1 比真 D1 弱。
        if (/^\s*(select|with|pragma)/i.test(this.sql)) return this.all()
        const info = this.sqlite.prepare(this.sql).run(...this.params)
        return {
            success: true,
            results: [],
            meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
        }
    }
}

class FakeD1 {
    constructor(sqlite) {
        this.sqlite = sqlite
    }

    prepare(sql) {
        return new FakeStatement(this.sqlite, sql, [])
    }

    /** D1 的 batch 是事务语义：任一语句失败整批回滚 */
    async batch(statements) {
        this.sqlite.exec("BEGIN")
        try {
            const results = []
            for (const stmt of statements) results.push(await stmt.run())
            this.sqlite.exec("COMMIT")
            return results
        } catch (e) {
            this.sqlite.exec("ROLLBACK")
            throw e
        }
    }
}

/** 每个用例一个干净的内存库：直接拿 schema.sql 建表，测的就是真 DDL */
function newEnv() {
    const sqlite = new DatabaseSync(":memory:")
    sqlite.exec(SCHEMA_SQL)
    return { sqlite, env: { DB: new FakeD1(sqlite) } }
}

// ---------------------------------------------------------------- 时间与样例数据

const SH_OFFSET_MS = 8 * 3600 * 1000
const MIN = 60
const DAY_MS = 24 * 3600 * 1000

/** epoch ms → +08:00 的 YYYY-MM-DD */
function ymd(ms = Date.now()) {
    return new Date(ms + SH_OFFSET_MS).toISOString().slice(0, 10)
}

function addDays(ymdStr, days) {
    return new Date(Date.parse(`${ymdStr}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

/** 某夜 23:31（+08:00）的 epoch 秒 —— 入睡时刻 */
function bedtime(night) {
    return Date.parse(`${addDays(night, -1)}T23:31:00+08:00`) / 1000
}

function iso(sec) {
    return new Date(sec * 1000).toISOString()
}

/**
 * 造一个合法的一夜：core 200min + deep 62min + rem 118min + awake 20min，共 6h40m。
 * 刻意**不含 inBed 段**（Watch 直戴常见形状：没有 inBed，`inBed*=sleep*` 兜底）；
 * "inBed 包住分期段"的合法形状在 §4 的正向用例里单独测（2026-11-09 契约修正：
 * k=0 允许与 k≠0 重叠，k≠0 之间仍互斥）。
 */
function sampleNight(night, over = {}) {
    const b = bedtime(night)
    const segments = [
        [3, b, b + 200 * MIN],
        [4, b + 210 * MIN, b + 272 * MIN],
        [5, b + 280 * MIN, b + 398 * MIN],
        [2, b + 398 * MIN, b + 418 * MIN],
    ]
    return {
        night,
        inBedStart: iso(b - 5 * MIN),
        inBedEnd: iso(b + 423 * MIN),
        sleepStart: iso(b),
        sleepEnd: iso(b + 398 * MIN),
        tstMin: 380,
        wasoMin: 20,
        efficiency: 0.91,
        coreMin: 200,
        deepMin: 62,
        remMin: 118,
        unspecifiedMin: 0,
        awakeMin: 20,
        staged: true,
        source: "com.apple.health.7F4F3C2A-1111-2222-3333-444455556666",
        sourceName: "Apple Watch",
        segments,
        tz: "Asia/Shanghai",
        capturedAt: b + 8 * 3600,
        ...over,
    }
}

const TODAY = ymd()

// ---------------------------------------------------------------- 用例

async function main() {
    console.log("\n=== 1. schema.sql 建表（真 DDL）===")
    {
        const { sqlite } = newEnv()
        const tables = sqlite
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .all()
            .map((r) => r.name)
        equal("catalog 与健康标签表都在", tables, ["files", "records", "sleep_nights", "workouts"])

        const cols = sqlite.prepare("PRAGMA table_info(sleep_nights)").all()
        equal("sleep_nights 列数（§2 的 21 列）", cols.length, 21)
        const byName = new Map(cols.map((c) => [c.name, c]))
        equal("主键只有 night", cols.filter((c) => c.pk > 0).map((c) => c.name), ["night"])
        for (const col of ["staged", "segments", "captured_at", "synced_at"]) {
            check(`${col} 是 NOT NULL`, byName.get(col)?.notnull === 1)
        }
        equal("staged 默认 0", String(byName.get("staged")?.dflt_value), "0")
        equal(
            "可空列（in_bed_start / tst_min / efficiency …）",
            ["in_bed_start", "in_bed_end", "sleep_start", "sleep_end", "tst_min", "efficiency", "device"]
                .filter((c) => byName.get(c)?.notnull === 0)
                .length,
            7,
        )
        equal("records 仍是 16 列（含 compacted_at）", sqlite.prepare("PRAGMA table_info(records)").all().length, 16)
        equal("files 仍是 10 列", sqlite.prepare("PRAGMA table_info(files)").all().length, 10)
    }

    console.log("\n=== 2. 合法批次：写入 + 计数 ===")
    {
        const { sqlite, env } = newEnv()
        const nights = [sampleNight(addDays(TODAY, -1)), sampleNight(TODAY)]
        const res = await ingestNights(env, {
            version: 1,
            device: "iPhone16,2/ER1RRBridge 0.1.0",
            nights,
        })
        equal("两夜全部 inserted、无 rejected", [res.inserted, res.updated, res.unchanged, res.rejected.length], [
            2, 0, 0, 0,
        ])

        const rows = sqlite.prepare("SELECT * FROM sleep_nights ORDER BY night").all()
        equal("落库行数", rows.length, 2)
        equal("segments 以紧凑三元组 JSON 存", JSON.parse(rows[0].segments), nights[0].segments)
        check("segments 是数组的数组（不是对象）", rows[0].segments.startsWith("[[3,"))
        equal("body 级 device 下发到每夜", rows[0].device, "iPhone16,2/ER1RRBridge 0.1.0")
        check("synced_at 由服务端填（>= captured_at）", rows[0].synced_at >= rows[0].captured_at)
        equal("staged 存成 1", rows[0].staged, 1)
        equal("tz 缺省补 Asia/Shanghai", rows[0].tz, "Asia/Shanghai")
        equal("efficiency 存 REAL", rows[0].efficiency, 0.91)
        equal("tst_min 存整数", rows[0].tst_min, 380)
    }

    console.log("\n=== 3. 单夜坏数据只 reject，不整批失败 ===")
    {
        const { sqlite, env } = newEnv()
        const good = sampleNight(addDays(TODAY, -2))
        const badK = sampleNight(addDays(TODAY, -1), { segments: [[9, bedtime(TODAY), bedtime(TODAY) + 600]] })
        const badOrder = sampleNight(TODAY, {
            segments: [
                [3, bedtime(TODAY) + 600, bedtime(TODAY) + 900],
                [3, bedtime(TODAY), bedtime(TODAY) + 300],
            ],
        })
        const res = await ingestNights(env, { version: 1, nights: [good, badK, badOrder] })
        equal("1 好 2 坏：计数", [res.inserted, res.rejected.length], [1, 2])
        equal("拒绝项带 night 标签", res.rejected.map((r) => r.night), [badK.night, badOrder.night])
        check(
            "拒绝原因是中文（进 iOS 日志给用户看）",
            res.rejected.every((r) => /[\u4e00-\u9fa5]/.test(r.reason)),
            JSON.stringify(res.rejected.map((r) => r.reason)),
        )
        check("坏 k 的原因点出 k", res.rejected[0].reason.includes("k"), res.rejected[0].reason)
        check("乱序段的原因点出升序", res.rejected[1].reason.includes("升序"), res.rejected[1].reason)
        const rows = sqlite.prepare("SELECT night FROM sleep_nights").all()
        equal("好夜照样落库", rows.map((r) => r.night), [good.night])
    }

    console.log("\n=== 4. §3 校验逐条 ===")
    {
        const b = bedtime(TODAY)
        const many = []
        for (let i = 0; i < 401; i++) many.push([3, b + i * 60, b + i * 60 + 30])

        /** name / 覆盖字段 / 期望原因里出现的关键字 */
        const cases = [
            ["k 越界（6）", { segments: [[6, b, b + 600]] }, "k"],
            ["k 不是整数", { segments: [["3", b, b + 600]] }, "k"],
            ["段末端早于起端（倒序区间）", { segments: [[3, b + 600, b + 300]] }, "为正"],
            ["段首尾相同时长 0", { segments: [[3, b, b]] }, "为正"],
            ["按 a 未升序", { segments: [[3, b + 600, b + 900], [4, b, b + 300]] }, "升序"],
            ["段数 401 超限", { segments: many }, "400"],
            ["单段 13 小时", { segments: [[3, b, b + 13 * 3600]] }, "12 小时"],
            ["总跨度 27 小时", { segments: [[3, b, b + 11 * 3600], [4, b + 16 * 3600, b + 27 * 3600]] }, "26 小时"],
            ["segments 空数组", { segments: [] }, "非空"],
            ["segments 不是数组", { segments: "x" }, "非空"],
            ["segments 项不是 3 元组", { segments: [[3, b]] }, "三元"],
            ["night 格式 2026-11-8", { night: "2026-11-8" }, "YYYY-MM-DD"],
            ["night 不是日历日（02-31）", { night: "2026-02-31" }, "真实"],
            ["night 早于 2020", { night: "2019-12-31" }, "2020"],
            ["night 太靠未来", { night: addDays(TODAY, 5) }, "未来"],
            ["capturedAt 缺失", { capturedAt: undefined }, "capturedAt"],
            ["capturedAt 非整数", { capturedAt: 1.5 }, "capturedAt"],
            ["tstMin 类型坏（字符串）", { tstMin: "abc" }, "tstMin"],
            ["deepMin 为负", { deepMin: -1 }, "deepMin"],
            ["inBedStart 不是 ISO", { inBedStart: "昨晚" }, "inBedStart"],
            ["staged 类型坏", { staged: "yes" }, "staged"],
            ["夜不是对象", "一整夜", "对象"],
        ]

        for (const [name, over, keyword] of cases) {
            const { sqlite, env } = newEnv()
            // capturedAt: undefined 会被展开成"字段存在但值 undefined"，正好测缺失分支
            const night = over === "一整夜" ? "一整夜" : sampleNight(TODAY, over)
            const res = await ingestNights(env, { version: 1, nights: [night] })
            const reason = res.rejected[0]?.reason ?? ""
            const rowCount = sqlite.prepare("SELECT COUNT(*) AS n FROM sleep_nights").get().n
            check(
                `拒绝：${name}`,
                res.inserted === 0 && res.rejected.length === 1 && reason.includes(keyword) && rowCount === 0,
                `inserted=${res.inserted} rejected=${res.rejected.length} reason=${reason}`,
            )
        }

        // 反向：这些是合法的边界值，不能被误杀
        const { env } = newEnv()
        const okRes = await ingestNights(env, {
            version: 1,
            nights: [
                // 相邻段相切（§3 明确允许）
                sampleNight(TODAY, {
                    segments: [[3, b, b + 60], [4, b + 60, b + 120]],
                }),
                // ★ inBed 包住分期段：这是真实 HealthKit 的形状（inBed 是整夜一条，
                //   分期段嵌在里面）。不允许它被"不重叠"规则误杀。
                sampleNight(addDays(TODAY, -1), {
                    segments: [
                        [0, bedtime(addDays(TODAY, -1)) - 5 * MIN, bedtime(addDays(TODAY, -1)) + 430 * MIN],
                        [3, bedtime(addDays(TODAY, -1)), bedtime(addDays(TODAY, -1)) + 200 * MIN],
                        [4, bedtime(addDays(TODAY, -1)) + 210 * MIN, bedtime(addDays(TODAY, -1)) + 272 * MIN],
                        [5, bedtime(addDays(TODAY, -1)) + 280 * MIN, bedtime(addDays(TODAY, -1)) + 398 * MIN],
                        [2, bedtime(addDays(TODAY, -1)) + 398 * MIN, bedtime(addDays(TODAY, -1)) + 418 * MIN],
                    ],
                }),
            ],
        })
        equal("相邻段相切 + inBed 包住分期 都合法", [okRes.inserted, okRes.rejected.length], [2, 0])

        const noStaged = await ingestNights(env, {
            version: 1,
            nights: [
                sampleNight(addDays(TODAY, -3), {
                    staged: undefined,
                    segments: [[1, b, b + 3600]], // 只有未分期 asleep → staged 应为 0
                }),
            ],
        })
        equal("没给 staged 时从 segments 推导", noStaged.inserted, 1)
        const row = env.DB.sqlite.prepare("SELECT staged FROM sleep_nights WHERE night = ?1").get(addDays(TODAY, -3))
        equal("未分期夜的 staged = 0", row.staged, 0)
    }

    console.log("\n=== 4b. 分段重叠：只裁不拒（2026-11-09 线上事故）===")
    {
        // 线上真事：HealthKit 给出 1 分钟级的 asleepCore/asleepDeep 重叠，
        // 旧实现按「整夜拒」处理 —— 整整一夜的睡眠进不了看板，App 只报「1 夜被拒」。
        // 现在改成裁剪（后一段起点推到前一段终点），落库的分段仍保证互斥。
        const { sqlite, env } = newEnv()
        const bClip = bedtime(addDays(TODAY, -2))
        const clipNight = addDays(TODAY, -2)
        const clipRes = await ingestNights(env, {
            version: 1,
            nights: [
                sampleNight(clipNight, {
                    segments: [
                        [3, bClip, bClip + 600],
                        [4, bClip + 540, bClip + 900], // 与上一段重叠 60s
                    ],
                }),
            ],
        })
        equal("分期重叠只裁不拒", [clipRes.inserted, clipRes.rejected.length], [1, 0])
        const clipSegs = JSON.parse(
            sqlite.prepare("SELECT segments FROM sleep_nights WHERE night = ?1").get(clipNight).segments,
        )
        equal("重叠夜仍是 2 段", clipSegs.length, 2)
        equal("后一段起点被推到前一段终点", clipSegs[1][1], bClip + 600)
        equal("后一段终点不变", clipSegs[1][2], bClip + 900)

        // 完全被盖住的段丢掉；inBed 之间同样裁
        const { sqlite: dropSqlite, env: dropEnv } = newEnv()
        const bDrop = bedtime(addDays(TODAY, -4))
        const dropNight = addDays(TODAY, -4)
        const dropRes = await ingestNights(dropEnv, {
            version: 1,
            nights: [
                sampleNight(dropNight, {
                    segments: [
                        [0, bDrop - 300, bDrop + 1200],
                        [3, bDrop, bDrop + 900],
                        [4, bDrop + 300, bDrop + 600], // 完全落在上一段里 → 丢
                        [0, bDrop + 600, bDrop + 1800], // 与上一段 inBed 重叠 → 裁
                    ],
                }),
            ],
        })
        equal("被完全覆盖的段丢掉但仍收下这一夜", [dropRes.inserted, dropRes.rejected.length], [1, 0])
        const dropSegs = JSON.parse(
            dropSqlite.prepare("SELECT segments FROM sleep_nights WHERE night = ?1").get(dropNight).segments,
        )
        equal("裁剪后剩 3 段", dropSegs.length, 3)
        equal("inBed 起点被推到上一段 inBed 终点", dropSegs[2][1], bDrop + 1200)

        // 极短的重叠不会把整夜搞成空：只剩 1 段时仍然合法
        const { env: tinyEnv } = newEnv()
        const bTiny = bedtime(addDays(TODAY, -5))
        const tinyRes = await ingestNights(tinyEnv, {
            version: 1,
            nights: [
                sampleNight(addDays(TODAY, -5), {
                    segments: [
                        [3, bTiny, bTiny + 900],
                        [4, bTiny + 60, bTiny + 120], // 完全被盖住
                    ],
                }),
            ],
        })
        equal("只剩一段也不拒", [tinyRes.inserted, tinyRes.rejected.length], [1, 0])
    }

    console.log("\n=== 5. 批次级失败（HttpError → 4xx）===")
    {
        const { env } = newEnv()
        await expectHttp(
            "nights 超 31 夜",
            () =>
                ingestNights(env, {
                    version: 1,
                    nights: Array.from({ length: MAX_NIGHTS_PER_BATCH + 1 }, () => sampleNight(TODAY)),
                }),
            400,
            "too_many_nights",
        )
        await expectHttp("body 不是对象", () => ingestNights(env, []), 400, "invalid_body")
        await expectHttp("nights 不是数组", () => ingestNights(env, { version: 1, nights: {} }), 400, "invalid_body")
        await expectHttp(
            "version 不认识",
            () => ingestNights(env, { version: 2, nights: [sampleNight(TODAY)] }),
            400,
            "unsupported_version",
        )
        await expectHttp(
            "device 类型坏",
            () => ingestNights(env, { version: 1, device: 42, nights: [sampleNight(TODAY)] }),
            400,
            "invalid_body",
        )

        const empty = await ingestNights(env, { version: 1, nights: [] })
        equal("空 nights 数组不是错误，返回全 0", empty, { inserted: 0, updated: 0, unchanged: 0, rejected: [] })
    }

    console.log("\n=== 6. 单调 upsert：旧 captured_at 不能覆盖新数据 ===")
    {
        const { sqlite, env } = newEnv()
        const night = addDays(TODAY, -1)
        const base = bedtime(night)

        const first = await ingestNights(env, {
            version: 1,
            nights: [
                sampleNight(night, {
                    capturedAt: base + 9 * 3600,
                    deepMin: 62,
                    segments: [[3, base, base + 200 * MIN]],
                }),
            ],
        })
        equal("首传 = inserted", [first.inserted, first.updated, first.unchanged], [1, 0, 0])

        const older = await ingestNights(env, {
            version: 1,
            nights: [
                sampleNight(night, {
                    capturedAt: base + 3 * 3600, // 比库里旧
                    deepMin: 10,
                    segments: [[3, base, base + 30 * MIN]],
                }),
            ],
        })
        equal("旧 captured_at = unchanged", [older.inserted, older.updated, older.unchanged], [0, 0, 1])
        let row = sqlite.prepare("SELECT deep_min, captured_at, segments FROM sleep_nights WHERE night = ?1").get(night)
        equal("旧数据没覆盖新数据（deep_min 仍是 62）", row.deep_min, 62)
        equal("旧数据没覆盖新数据（segments 未变）", JSON.parse(row.segments), [[3, base, base + 200 * MIN]])

        const same = await ingestNights(env, {
            version: 1,
            nights: [sampleNight(night, { capturedAt: base + 9 * 3600, deepMin: 70, segments: [[4, base, base + 60 * MIN]] })],
        })
        equal("captured_at 相等 = updated（>= 语义）", [same.inserted, same.updated, same.unchanged], [0, 1, 0])
        row = sqlite.prepare("SELECT deep_min FROM sleep_nights WHERE night = ?1").get(night)
        equal("相等时确实覆盖了", row.deep_min, 70)

        const newer = await ingestNights(env, {
            version: 1,
            nights: [
                sampleNight(night, { capturedAt: base + 10 * 3600, deepMin: 80, segments: [[5, base, base + 60 * MIN]] }),
            ],
        })
        equal("更新的 captured_at = updated", [newer.inserted, newer.updated, newer.unchanged], [0, 1, 0])
        row = sqlite.prepare("SELECT deep_min FROM sleep_nights WHERE night = ?1").get(night)
        equal("新数据覆盖成功", row.deep_min, 80)
        equal("库里仍只有一行", sqlite.prepare("SELECT COUNT(*) AS n FROM sleep_nights").get().n, 1)
    }

    console.log("\n=== 7. 乱序夜 / 同批重复夜 ===")
    {
        const { sqlite, env } = newEnv()
        const unordered = [TODAY, addDays(TODAY, -2), addDays(TODAY, -1)].map((n) => sampleNight(n))
        const res = await ingestNights(env, { version: 1, nights: unordered })
        equal("nights 数组乱序也全部写入", [res.inserted, res.rejected.length], [3, 0])
        equal(
            "库内按 night 主键有序（与上传顺序无关）",
            sqlite
                .prepare("SELECT night FROM sleep_nights ORDER BY night")
                .all()
                .map((r) => r.night),
            [addDays(TODAY, -2), addDays(TODAY, -1), TODAY],
        )

        const dup = await ingestNights(env, {
            version: 1,
            nights: [sampleNight(addDays(TODAY, -5)), sampleNight(addDays(TODAY, -5))],
        })
        equal("同批重复 night：第一条写入、第二条被拒", [dup.inserted, dup.rejected.length], [1, 1])
        check("重复原因说得清", dup.rejected[0].reason.includes("重复"), dup.rejected[0].reason)
    }

    console.log("\n=== 8. 查询：闭区间 / 默认 30 天 / 跨度上限 ===")
    {
        const { env } = newEnv()
        // 相对真实「今天」插：0（当天）、-1、-29（仍在默认 30 天内）、-30（刚好出界）、-400（跨度边界）
        const days = [0, 1, 29, 30, 400]
        await ingestNights(env, {
            version: 1,
            nights: days.map((d) => sampleNight(addDays(TODAY, -d))),
        })

        const q = (qs, now) => listNights(env, new URL(`https://x/api/sleep/nights${qs}`), now)
        const ascending = (list) => list.map((n) => n.night)

        const closed = await q(`?from=${addDays(TODAY, -1)}&to=${addDays(TODAY, -1)}`)
        equal("闭区间：from = to 能取到当天那一夜", ascending(closed.nights), [addDays(TODAY, -1)])
        equal("count 与数组长度一致", closed.count, closed.nights.length)

        const both = await q(`?from=${addDays(TODAY, -30)}&to=${TODAY}`)
        equal("闭区间两端都包含", ascending(both.nights), [
            addDays(TODAY, -30),
            addDays(TODAY, -29),
            addDays(TODAY, -1),
            TODAY,
        ])

        const dflt = await q("")
        equal("缺省 from/to = 最近 30 天（-29 在内、-30 在外）", ascending(dflt.nights), [
            addDays(TODAY, -29),
            addDays(TODAY, -1),
            TODAY,
        ])

        const onlyFrom = await q(`?from=${addDays(TODAY, -1)}`)
        equal("只给 from：to 默认为今天", ascending(onlyFrom.nights), [addDays(TODAY, -1), TODAY])

        const onlyTo = await q(`?to=${addDays(TODAY, -2)}`)
        equal("只给 to：from = to - 29（最早到 -30）", ascending(onlyTo.nights)[0], addDays(TODAY, -30))

        const asc = await q(`?from=${addDays(TODAY, -30)}&to=${TODAY}`)
        check("按 night 升序（时间序列自然顺序）", ascending(asc.nights)[0] < ascending(asc.nights).at(-1))

        const wide = await q(`?from=${addDays(TODAY, -SLEEP_QUERY_MAX_SPAN_DAYS)}&to=${TODAY}`)
        equal(`跨度刚好 ${SLEEP_QUERY_MAX_SPAN_DAYS} 天可以查`, wide.count, 5)

        await expectHttp(
            `跨度超过 ${SLEEP_QUERY_MAX_SPAN_DAYS} 天`,
            () => q(`?from=${addDays(TODAY, -(SLEEP_QUERY_MAX_SPAN_DAYS + 1))}&to=${TODAY}`),
            400,
            "range_too_wide",
        )
        await expectHttp("from 格式坏", () => q("?from=2026-11-8&to=2026-11-09"), 400, "invalid_range")
        await expectHttp("from 晚于 to", () => q(`?from=${TODAY}&to=${addDays(TODAY, -1)}`), 400, "invalid_range")
        await expectHttp("to 不是日历日", () => q("?from=2026-02-01&to=2026-02-31"), 400, "invalid_range")

        const emptyPage = await q("?from=2025-01-01&to=2025-01-02")
        equal("区间内没有夜 → 空数组（不是 404）", [emptyPage.count, emptyPage.nights.length], [0, 0])
    }

    console.log("\n=== 9. camelCase 映射 ===")
    {
        const { env } = newEnv()
        const night = sampleNight(TODAY)
        await ingestNights(env, { version: 1, nights: [night] })
        const page = await listNights(env, new URL(`https://x/api/sleep/nights?from=${TODAY}&to=${TODAY}`))
        const n = page.nights[0]

        equal("字段名全是 camelCase（与 §5 一致）", Object.keys(n).sort(), [
            "awakeMin",
            "capturedAt",
            "coreMin",
            "deepMin",
            "device",
            "efficiency",
            "inBedEnd",
            "inBedStart",
            "night",
            "remMin",
            "segments",
            "sleepEnd",
            "sleepStart",
            "source",
            "sourceName",
            "staged",
            "syncedAt",
            "tstMin",
            "tz",
            "unspecifiedMin",
            "wasoMin",
        ])
        equal("staged 对外是布尔", n.staged, true)
        equal("segments 是数组的数组", n.segments, night.segments)
        equal("inBedStart 原样回显", n.inBedStart, night.inBedStart)
        equal("tstMin 数字", n.tstMin, 380)
        check("syncedAt 是写入时刻", typeof n.syncedAt === "number" && n.syncedAt > 0)
        check("没有残留 snake_case 键", !Object.keys(n).some((k) => k.includes("_")))
    }

    console.log("\n=== 10. HTTP 层（真实路由 + 真实鉴权绕过闸门）===")
    {
        const { sqlite, env } = newEnv()
        const httpEnv = { ...env, DEV_NO_AUTH: "1" }

        const call = async (method, path, { body, headers = {}, raw = false } = {}) => {
            const init = { method, headers: { ...headers } }
            if (body !== undefined) {
                init.body = raw ? body : JSON.stringify(body)
                init.headers["content-type"] ??= "application/json"
            }
            const res = await worker.fetch(new Request(`http://127.0.0.1${path}`, init), httpEnv, {})
            const text = await res.text()
            let data = null
            try {
                data = JSON.parse(text)
            } catch {
                // 非 JSON 响应留 null
            }
            return { res, text, data }
        }

        const good = await call("POST", "/api/sleep/ingest", {
            body: { version: 1, device: "iPhone16,2/test", nights: [sampleNight(TODAY), sampleNight(addDays(TODAY, -1))] },
        })
        equal("POST /api/sleep/ingest → 200", good.res.status, 200)
        equal("响应 { ok:true, inserted:2 }", [good.data?.ok, good.data?.inserted], [true, 2])
        equal("没有 rejected 时不带 x-sleep-rejected 头", good.res.headers.get("x-sleep-rejected"), null)

        const mixed = await call("POST", "/api/sleep/ingest", {
            body: {
                version: 1,
                nights: [sampleNight(addDays(TODAY, -2)), sampleNight(addDays(TODAY, -3), { segments: [[7, bedtime(TODAY), bedtime(TODAY) + 60]] })],
            },
        })
        equal("含坏夜仍是 200（好夜已落库）", mixed.res.status, 200)
        equal("x-sleep-rejected 头 = 1", mixed.res.headers.get("x-sleep-rejected"), "1")
        equal("响应里带 rejected[].reason", mixed.data?.rejected?.[0]?.reason.includes("k"), true)

        const huge = await call("POST", "/api/sleep/ingest", {
            body: { version: 1, nights: [], padding: "x".repeat(600 * 1024) },
        })
        equal("body 超 512 KB → 413", huge.res.status, 413)
        equal("错误码 body_too_large", huge.data?.code, "body_too_large")

        const tooMany = await call("POST", "/api/sleep/ingest", {
            body: { version: 1, nights: Array.from({ length: 32 }, () => sampleNight(TODAY)) },
        })
        equal("nights 超 31 → 400", [tooMany.res.status, tooMany.data?.code], [400, "too_many_nights"])

        const notJson = await call("POST", "/api/sleep/ingest", {
            body: '{"version":1,"nights":[]}',
            headers: { "content-type": "text/plain" },
            raw: true,
        })
        equal("Content-Type 不是 JSON → 415", notJson.res.status, 415)

        const wrongMethod = await call("GET", "/api/sleep/ingest")
        equal("GET /ingest → 405", [wrongMethod.res.status, wrongMethod.res.headers.get("allow")], [405, "POST"])
        const wrongMethod2 = await call("POST", "/api/sleep/nights", { body: {} })
        equal("POST /nights → 405", [wrongMethod2.res.status, wrongMethod2.res.headers.get("allow")], [405, "GET"])

        const page = await call("GET", `/api/sleep/nights?from=${addDays(TODAY, -2)}&to=${TODAY}`)
        equal("GET /api/sleep/nights → 200 + { nights, count }", [page.res.status, page.data?.count], [200, 3])
        check("列表元素是 camelCase 的夜", typeof page.data?.nights?.[0]?.inBedStart === "string")

        const badRange = await call("GET", "/api/sleep/nights?from=2026-11-09&to=2026-11-01")
        equal("非法区间 → 400 invalid_range", [badRange.res.status, badRange.data?.code], [400, "invalid_range"])

        const unknown = await call("GET", "/api/sleep/night")
        equal("拼错的路由 → 404 not_found", [unknown.res.status, unknown.data?.code], [404, "not_found"])

        // 回归：睡眠路由没有把 catalog 路由挤掉（records 表是空的，所以 count=0）
        const catalog = await call("GET", "/api/records")
        equal("GET /api/records 仍然正常", [catalog.res.status, catalog.data?.count], [200, 0])

        // 鉴权：没开 DEV_NO_AUTH 时这两条路由同样必须 401（不能变成旁路后门）
        const noAuthRes = await worker.fetch(
            new Request("http://127.0.0.1/api/sleep/nights?from=2026-11-01&to=2026-11-02"),
            env,
            {},
        )
        equal("无 Access JWT 且未开本地绕过 → 401", noAuthRes.status, 401)

        equal("HTTP 写库落地行数", sqlite.prepare("SELECT COUNT(*) AS n FROM sleep_nights").get().n, 3)
    }

    console.log("\n" + "=".repeat(60))
    console.log(`通过 ${pass} 项`)
    if (failures.length) {
        console.log(`失败 ${failures.length} 项：`)
        for (const f of failures) console.log(`  - ${f}`)
        process.exit(1)
    }
    console.log("全部通过 ✓")
}

main().catch((e) => {
    console.error("测试自身出错:", e)
    process.exit(1)
})

