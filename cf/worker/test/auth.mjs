// Cloudflare Access JWT 校验测试（Node 直接跑真实 src/auth.ts，不经过 workerd）。
//
// 为什么需要这个：之前所有本地验证都用 DEV_NO_AUTH=1 绕过了鉴权，
// 也就是说 **auth.ts 从来没有真正执行过**。它是整个系统唯一的安全边界，
// 一个 bug 的后果是「全站 401 打不开」或者更糟「谁都进得来」。
//
// 做法：
//   * 用 node:crypto 现生成一对 RSA 密钥，导出公钥 JWK 组成 JWKS
//   * 把全局 fetch 打桩，让它返回这份 JWKS（否则要去真的 cloudflareaccess.com）
//   * 用私钥签各种 JWT（合法的、篡改的、过期的、aud/iss 不对的、alg=none 的…）
//   * 直接调 requireAccess()，断言它抛的 HttpError.code 或成功返回
//
// 跑法：cd cf/worker && pnpm test:auth
//
// Node 24 默认支持类型擦除，所以可以直接 import .ts（auth.ts 刻意避开了
// 构造函数参数属性这类不可擦除语法，就是为了这个）。

import { createSign, generateKeyPairSync } from "node:crypto"
import { requireAccess, HttpError } from "../src/auth.ts"

const TEAM = "https://test-team.cloudflareaccess.com"
const AUD = "test-aud-tag-0123456789"

// ---------------------------------------------------------------- 密钥与签名

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const pubJwk = publicKey.export({ format: "jwk" })
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" })
const KID = "test-kid-1"

// 另一把密钥，用来签"签名不对"的 token
const other = generateKeyPairSync("rsa", { modulusLength: 2048 })
const otherPem = other.privateKey.export({ type: "pkcs8", format: "pem" })

const jwks = {
    keys: [{ kty: "RSA", kid: KID, n: pubJwk.n, e: pubJwk.e, alg: "RS256", use: "sig" }],
}

const b64url = (buf) =>
    Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

function signJwt(claims, { kid = KID, alg = "RS256", key = privatePem, header = {} } = {}) {
    const h = b64url(JSON.stringify({ alg, kid, typ: "JWT", ...header }))
    const p = b64url(JSON.stringify(claims))
    const input = `${h}.${p}`
    if (alg === "none") return `${input}.`
    const sig = createSign("RSA-SHA256").update(input).sign(key)
    return `${input}.${b64url(sig)}`
}

const now = () => Math.floor(Date.now() / 1000)

function validClaims(over = {}) {
    return {
        aud: [AUD],
        iss: TEAM,
        exp: now() + 3600,
        iat: now() - 10,
        nbf: now() - 10,
        sub: "user-123",
        email: "me@example.com",
        type: "app",
        ...over,
    }
}

function req(token, { host = "ecg.example.com" } = {}) {
    const headers = token === null || token === undefined ? {} : { "Cf-Access-Jwt-Assertion": token }
    return new Request(`https://${host}/api/records`, { headers })
}

// ---------------------------------------------------------------- fetch 打桩

let fetchCalls = 0
let fetchShouldFail = false
globalThis.fetch = async (url) => {
    fetchCalls++
    const u = String(url)
    if (fetchShouldFail && u.includes("fail-team")) throw new Error("模拟网络故障")
    if (u.endsWith("/cdn-cgi/access/certs")) {
        return new Response(JSON.stringify(jwks), {
            status: 200,
            headers: { "content-type": "application/json" },
        })
    }
    throw new Error(`测试里不该有别的 fetch: ${u}`)
}

// ---------------------------------------------------------------- 断言框架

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

/** 断言 requireAccess 抛出指定 code 的 HttpError */
async function expectError(name, token, code, envOver = {}, reqOver = {}) {
    const env = { ACCESS_TEAM_DOMAIN: TEAM, POLICY_AUD: AUD, ...envOver }
    try {
        await requireAccess(req(token, reqOver), env)
        bad(name, `期望抛 ${code}，实际通过了`)
    } catch (e) {
        if (e instanceof HttpError && e.code === code) ok(`${name} → ${e.status} ${code}`)
        else bad(name, `期望 ${code}，实际 ${e instanceof HttpError ? `${e.status} ${e.code}` : e}`)
    }
}

async function expectOk(name, token, envOver = {}, reqOver = {}) {
    const env = { ACCESS_TEAM_DOMAIN: TEAM, POLICY_AUD: AUD, ...envOver }
    try {
        const id = await requireAccess(req(token, reqOver), env)
        ok(name)
        return id
    } catch (e) {
        bad(name, `期望通过，实际抛了 ${e instanceof HttpError ? `${e.status} ${e.code}` : e}`)
        return null
    }
}

// ---------------------------------------------------------------- 用例

async function main() {
    console.log("\n=== 1. 配置缺失 / JWKS 不可用 ===")

    // 用独立 team domain，避免命中别的用例填好的缓存
    fetchShouldFail = true
    await expectError(
        "JWKS 网络故障",
        signJwt(validClaims()),
        "jwks_unavailable",
        { ACCESS_TEAM_DOMAIN: "https://fail-team.cloudflareaccess.com" },
    )
    fetchShouldFail = false

    await expectError("ACCESS_TEAM_DOMAIN 是占位值", signJwt(validClaims()), "auth_not_configured", {
        ACCESS_TEAM_DOMAIN: "https://REPLACE_WITH_TEAM.cloudflareaccess.com",
    })
    await expectError("ACCESS_TEAM_DOMAIN 为空", signJwt(validClaims()), "auth_not_configured", {
        ACCESS_TEAM_DOMAIN: "",
    })
    await expectError("POLICY_AUD 是占位值", signJwt(validClaims()), "auth_not_configured", {
        POLICY_AUD: "REPLACE_WITH_ACCESS_APPLICATION_AUD",
    })
    await expectError("ACCESS_TEAM_DOMAIN 不是 https", signJwt(validClaims()), "auth_not_configured", {
        ACCESS_TEAM_DOMAIN: "http://insecure.example.com",
    })

    console.log("\n=== 2. 正常路径 ===")
    const good = signJwt(validClaims())
    const id = await expectOk("合法 JWT 通过", good)
    if (id) {
        if (id.dev === false) ok("dev=false（没走绕过）")
        else bad("dev 应为 false")
        if (id.email === "me@example.com") ok("email 提取正确")
        else bad("email 提取", String(id.email))
        if (id.sub === "user-123") ok("sub 提取正确")
        else bad("sub 提取", String(id.sub))
    }
    // CF Access 有时把 aud 发成字符串而不是数组
    await expectOk("aud 为字符串也接受", signJwt(validClaims({ aud: AUD })))
    // exp 在 60 s 时钟偏移内仍应通过
    await expectOk("exp 过期但在 60 s 偏移内仍通过", signJwt(validClaims({ exp: now() - 30 })))

    console.log("\n=== 3. 结构问题 ===")
    await expectError("没有 Cf-Access-Jwt-Assertion 头", null, "missing_access_jwt")
    await expectError("只有两段", "aaa.bbb", "malformed_jwt")
    await expectError("四段", "a.b.c.d", "malformed_jwt")
    await expectError("header 不是 base64url JSON", "!!!.e30.sig", "malformed_jwt")
    await expectError("JWT 超长（>8192）", "a".repeat(9000) + ".b.c", "malformed_jwt")

    console.log("\n=== 4. 算法限制（防 alg 混淆攻击）===")
    await expectError("alg=none 必须拒绝", signJwt(validClaims(), { alg: "none" }), "bad_jwt_alg")
    await expectError("alg=HS256 必须拒绝", signJwt(validClaims(), { alg: "HS256" }), "bad_jwt_alg")
    await expectError(
        "alg=RS512 必须拒绝（只接受 RS256）",
        signJwt(validClaims(), { alg: "RS512" }),
        "bad_jwt_alg",
    )

    console.log("\n=== 5. kid 处理 ===")
    // 注意：必须传 null 而不是 undefined —— undefined 会触发 signJwt 的默认参数 kid=KID，
    // 签出来反而是合法 token（我第一版就是这么写错的）。
    await expectError("header 缺 kid", signJwt(validClaims(), { kid: null }), "malformed_jwt")
    // 缓存已热，未知 kid 在 30 s 限速窗口内不会再拉 JWKS
    await expectError(
        "未知 kid（缓存已热，限速不重取）",
        signJwt(validClaims(), { kid: "unknown-kid-9" }),
        "unknown_signing_key",
    )

    console.log("\n=== 6. 签名 ===")
    await expectError(
        "用另一把私钥签（签名不匹配）",
        signJwt(validClaims(), { key: otherPem }),
        "bad_signature",
    )
    // 篡改 payload：签名是对原 payload 算的，改一个字就挂
    const [h, , s] = good.split(".")
    const tamperedPayload = b64url(
        JSON.stringify(validClaims({ email: "attacker@evil.com" })),
    )
    await expectError("篡改 payload（签名失效）", `${h}.${tamperedPayload}.${s}`, "bad_signature")

    console.log("\n=== 7. 时间窗口 ===")
    await expectError(
        "exp 已过期（超过 60 s 偏移）",
        signJwt(validClaims({ exp: now() - 120 })),
        "jwt_expired",
    )
    await expectError("缺 exp", signJwt(validClaims({ exp: undefined })), "malformed_jwt")
    await expectError(
        "nbf 在未来（超过偏移）",
        signJwt(validClaims({ nbf: now() + 300 })),
        "jwt_not_yet_valid",
    )

    console.log("\n=== 8. iss / aud ===")
    await expectError(
        "iss 不是本 team",
        signJwt(validClaims({ iss: "https://evil.cloudflareaccess.com" })),
        "bad_issuer",
    )
    await expectError("aud 不匹配", signJwt(validClaims({ aud: ["other-aud"] })), "bad_audience")
    await expectError("aud 缺失", signJwt(validClaims({ aud: undefined })), "bad_audience")
    // 多 aud 里包含本应用的也应通过
    await expectOk("多 aud 中包含本应用", signJwt(validClaims({ aud: ["x", AUD, "y"] })))

    console.log("\n=== 9. 本地绕过开关（安全关键）===")
    const devEnv = { ACCESS_TEAM_DOMAIN: TEAM, POLICY_AUD: AUD, DEV_NO_AUTH: "1" }
    // 回环地址 + DEV_NO_AUTH=1 → 放行
    try {
        const id2 = await requireAccess(req(null, { host: "127.0.0.1" }), devEnv)
        if (id2.dev === true) ok("回环地址 + DEV_NO_AUTH=1 → 放行且 dev=true")
        else bad("绕过时 dev 应为 true")
    } catch (e) {
        bad("回环地址应放行", String(e))
    }
    for (const host of ["localhost", "[::1]"]) {
        try {
            await requireAccess(req(null, { host }), devEnv)
            ok(`${host} + DEV_NO_AUTH=1 → 放行`)
        } catch (e) {
            bad(`${host} 应放行`, String(e))
        }
    }
    // 回环但没开开关 → 仍然要鉴权
    await expectError(
        "回环地址但 DEV_NO_AUTH 未开 → 仍 401",
        null,
        "missing_access_jwt",
        { DEV_NO_AUTH: "0" },
        { host: "127.0.0.1" },
    )
    // ★ 最关键的：公网 host + DEV_NO_AUTH=1 绝不能放行（否则误配就是公网后门）
    await expectError(
        "公网 host + DEV_NO_AUTH=1 → 必须仍然 401（防误配后门）",
        null,
        "missing_access_jwt",
        { DEV_NO_AUTH: "1" },
        { host: "ecg.example.com" },
    )
    await expectError(
        "lookalike host（127.0.0.1.evil.com）+ DEV_NO_AUTH=1 → 必须 401",
        null,
        "missing_access_jwt",
        { DEV_NO_AUTH: "1" },
        { host: "127.0.0.1.evil.com" },
    )

    console.log("\n=== 10. 缓存行为 ===")
    const before = fetchCalls
    await expectOk("缓存命中后再验一个合法 token", signJwt(validClaims()))
    if (fetchCalls === before) ok(`JWKS 走了缓存（fetch 次数仍为 ${fetchCalls}）`)
    else bad(`JWKS 不该重复拉取，fetch 从 ${before} 变成 ${fetchCalls}`)

    console.log("\n=== 11. 冷缓存并发：不共享跨请求 promise（2026-11-18 线上事故）===")
    // Node 里没有 Workers 的请求上下文，复现不了「promise 被丢弃」那一步；
    // 这里锁的是**设计**：每个请求自己去拉 JWKS，不把 promise 挂到 module 作用域上
    // 让别的请求 await。真出事的那条路是：创建 promise 的请求结束时 fetch 还没回来，
    // Workers 把续体丢掉 → promise 永不 settle → 该 isolate 之后所有鉴权请求 500。
    {
        const freshTeam = "https://concurrent-team.cloudflareaccess.com"
        const env = { ACCESS_TEAM_DOMAIN: freshTeam, POLICY_AUD: AUD }
        const token = signJwt(validClaims())
        const beforeConcurrent = fetchCalls
        const settled = await Promise.allSettled([
            requireAccess(req(token), env),
            requireAccess(req(token), env),
        ])
        const codes = settled
            .filter((r) => r.status === "rejected")
            .map((r) => (r.reason instanceof HttpError ? r.reason.code : String(r.reason)))
        if (codes.length === 2 && codes.every((c) => c === "bad_issuer")) {
            ok(`两个并发请求都正常结算（${codes.join(" / ")}）`)
        } else {
            bad("两个并发请求都应失败于 bad_issuer（iss 与 team domain 不符）", JSON.stringify(codes))
        }
        const fetched = fetchCalls - beforeConcurrent
        if (fetched === 2) ok(`冷缓存下两个请求各自拉了一次 JWKS（fetch +${fetched}）`)
        else bad("并发请求不应共享 in-flight promise", `fetch 增加 ${fetched}（期望 2）`)
    }

    console.log("\n" + "=" * 60)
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
