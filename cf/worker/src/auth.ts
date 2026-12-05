/**
 * Cloudflare Access JWT 校验 —— 零依赖实现（WebCrypto RS256）
 *
 * CF Access 在边缘校验完 cookie 后，会给回源请求注入 `Cf-Access-Jwt-Assertion`（JWT，RS256）。
 * Worker 再自校验一遍：即使有人拿到 Worker 的直连地址（workers.dev 子域、内部路由、
 * 或者 Access 应用配错域名），没有合法 Access JWT 也进不来。
 *
 * 校验项：RS256 签名（JWKS 按 kid 缓存，1h 过期；未知 kid 做限速重取以支持密钥轮换）、
 * exp / nbf（60 s 时钟偏移容忍）、iss（= team domain）、aud（= POLICY_AUD）。
 *
 * 本地开发绕过：仅当 `DEV_NO_AUTH=1` **且** 请求 host 是回环地址（localhost/127.0.0.1/[::1]）时跳过。
 * 这两个条件是「与」关系：把 DEV_NO_AUTH=1 误配到线上也不会出现公网后门。
 */

/** Worker 绑定与变量（wrangler.toml 是唯一真相） */
export interface Env {
  /** R2：唯一事实来源 */
  BUCKET: R2Bucket
  /** D1：纯 catalog 索引 */
  DB: D1Database
  /** 静态站绑定（仅当 [assets] 配置存在时） */
  ASSETS?: Fetcher
  /** "1" 时允许 localhost 免鉴权（仅本地 dev） */
  DEV_NO_AUTH?: string
  /** 形如 https://<team>.cloudflareaccess.com，无尾斜杠 */
  ACCESS_TEAM_DOMAIN?: string
  /** Access 应用的 Application Audience (AUD) Tag */
  POLICY_AUD?: string
}

/** 统一的 HTTP 错误类型：index.ts 转成 JSON，objects.ts 转成纯文本 */
export class HttpError extends Error {
  readonly status: number
  readonly code: string

  // 注意：不用 TS 的构造函数参数属性（`constructor(readonly status: number, ...)`），
  // 那是不可擦除语法，会让 Node 的 type-stripping（test/smoke.mjs 直接 import 本文件）
  // 拒绝加载。手写赋值保持纯可擦除，测试与运行时共用同一份实现。
  constructor(status: number, message: string, code = "error") {
    super(message)
    this.name = "HttpError"
    this.status = status
    this.code = code
  }
}

/** 已校验的 Access 身份 */
export interface AccessIdentity {
  sub?: string
  email?: string
  aud: string | string[]
  iss: string
  exp: number
  /** 是否走了本地免鉴权（仅 localhost dev） */
  dev: boolean
}

interface Jwk {
  kid?: string
  kty?: string
  n?: string
  e?: string
  alg?: string
  use?: string
}

interface JwkSet {
  keys?: Jwk[]
}

interface JwtHeader {
  alg?: string
  kid?: string
  typ?: string
}

interface AccessClaims {
  aud?: string | string[]
  iss?: string
  exp?: number
  nbf?: number
  iat?: number
  sub?: string
  email?: string
  type?: string
}

const CLOCK_SKEW_S = 60
const JWKS_TTL_MS = 60 * 60 * 1000
const JWKS_MIN_REFETCH_MS = 30 * 1000
const MAX_JWT_LEN = 8192
/** JWKS 拉取超时：宁可 503，也不能让鉴权一直挂着把整站 API 拖死 */
const JWKS_FETCH_TIMEOUT_MS = 5000

/**
 * isolate 级 JWKS 缓存：只缓存**已经解析成功**的 key 集合。
 *
 * 这里刻意**不做跨请求的 in-flight 去重**（曾经有过一个 `jwksInflight`）。
 * promise 属于创建它的那次请求：那次请求结束后（客户端断开、页面跳转、提前返回），
 * 在别的请求里 await 它，Workers 的 `handle_cross_request_promise_resolution`
 * 会判定 "This promise was created by a request that has since ended" 并丢弃它 ——
 * 于是那次 fetch 永远不 settle，而挂在 module 作用域上的 promise 又不会被清理，
 * 这个 isolate 之后**每个要验 JWT 的请求**都 500（2026-11-18 线上就这么挂了）。
 *
 * 不共享 promise 之后，冷启动时并发多打一两次 certs 端点，代价可以忽略：
 * JWKS 只有几 KB，而且成功一次就有 1 h 缓存。
 */
let jwksCache: { url: string; at: number; keys: Map<string, CryptoKey> } | undefined

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]" ||
    hostname.endsWith(".localhost")
  )
}

function accessConfig(env: Env): { teamDomain: string; policyAud: string } {
  const teamDomain = (env.ACCESS_TEAM_DOMAIN ?? "").trim().replace(/\/+$/, "")
  const policyAud = (env.POLICY_AUD ?? "").trim()
  if (!teamDomain || /^https:\/\/REPLACE_WITH/i.test(teamDomain)) {
    throw new HttpError(500, "ACCESS_TEAM_DOMAIN 未配置（见 cf/worker/README.md §5）", "auth_not_configured")
  }
  if (!/^https:\/\/[^\s/]+$/.test(teamDomain)) {
    throw new HttpError(500, `ACCESS_TEAM_DOMAIN 形状不对: ${teamDomain}`, "auth_not_configured")
  }
  if (!policyAud || /^REPLACE_WITH/i.test(policyAud)) {
    throw new HttpError(500, "POLICY_AUD 未配置（见 cf/worker/README.md §5）", "auth_not_configured")
  }
  return { teamDomain, policyAud }
}

function b64urlToBytes(input: string): Uint8Array {
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/")
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4))
  const bin = atob(b64 + pad)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function decodeJsonSegment<T>(segment: string, what: string): T {
  try {
    const bytes = b64urlToBytes(segment)
    return JSON.parse(new TextDecoder().decode(bytes)) as T
  } catch {
    throw new HttpError(401, `Access JWT 的 ${what} 不是合法 base64url JSON`, "malformed_jwt")
  }
}

async function importRsaKey(jwk: Jwk): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  )
}

/**
 * 拉一份 JWKS 并把可用的 RSA 公钥导入成 CryptoKey。
 *
 * **每次调用都自己发一次 fetch**，不跨请求共享 promise（原因见 `jwksCache` 的注释）。
 * 超时用 `AbortSignal.timeout`：Access 端点抽风时快速失败成 503，而不是让请求无限挂着。
 */
async function loadJwks(certsUrl: string): Promise<Map<string, CryptoKey>> {
  let res: Response
  try {
    res = await fetch(certsUrl, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    })
  } catch (e) {
    throw new HttpError(
      503,
      `Access JWKS 拉取失败（网络）: ${e instanceof Error ? e.message : String(e)}`,
      "jwks_unavailable",
    )
  }
  if (!res.ok) {
    throw new HttpError(503, `Access JWKS 拉取失败: HTTP ${res.status}`, "jwks_unavailable")
  }
  let body: JwkSet
  try {
    body = (await res.json()) as JwkSet
  } catch {
    throw new HttpError(503, "Access JWKS 不是合法 JSON", "jwks_unavailable")
  }
  const keys = new Map<string, CryptoKey>()
  for (const jwk of body.keys ?? []) {
    if (jwk.kty !== "RSA" || !jwk.kid || !jwk.n || !jwk.e) continue
    try {
      keys.set(jwk.kid, await importRsaKey(jwk))
    } catch {
      // 单个坏 key 不拖垮整组
    }
  }
  if (keys.size === 0) {
    throw new HttpError(503, "Access JWKS 里没有可用的 RSA 公钥", "jwks_unavailable")
  }
  jwksCache = { url: certsUrl, at: Date.now(), keys }
  return keys
}

async function getSigningKey(certsUrl: string, kid: string): Promise<CryptoKey | undefined> {
  const hit = jwksCache?.url === certsUrl && Date.now() - jwksCache.at < JWKS_TTL_MS
  if (hit && jwksCache) {
    const cached = jwksCache.keys.get(kid)
    if (cached) return cached
    // 未知 kid 可能是密钥轮换：限速重取一次
    if (Date.now() - jwksCache.at < JWKS_MIN_REFETCH_MS) return undefined
    return (await loadJwks(certsUrl)).get(kid)
  }
  return (await loadJwks(certsUrl)).get(kid)
}

/**
 * 校验当前请求的 Access 身份；不通过直接抛 HttpError（401/500/503）。
 * 通过时返回已校验的 claims。
 */
export async function requireAccess(request: Request, env: Env): Promise<AccessIdentity> {
  const hostname = new URL(request.url).hostname

  // —— 本地 dev 专用绕过：两个条件同时满足才行 ——
  if (env.DEV_NO_AUTH === "1" && isLoopbackHost(hostname)) {
    return {
      sub: "dev",
      email: "dev@localhost",
      aud: "dev-no-auth",
      iss: "dev-no-auth",
      exp: Math.floor(Date.now() / 1000) + 3600,
      dev: true,
    }
  }

  const token = request.headers.get("Cf-Access-Jwt-Assertion")
  if (!token) {
    throw new HttpError(401, "缺少 Cf-Access-Jwt-Assertion（请求必须经过 Cloudflare Access）", "missing_access_jwt")
  }
  if (token.length > MAX_JWT_LEN) {
    throw new HttpError(401, "Access JWT 过长", "malformed_jwt")
  }

  const parts = token.split(".")
  if (parts.length !== 3) {
    throw new HttpError(401, "Access JWT 不是三段式 JWS", "malformed_jwt")
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string]

  const header = decodeJsonSegment<JwtHeader>(headerB64, "header")
  if (header.alg !== "RS256") {
    throw new HttpError(401, `不支持的 JWT alg: ${String(header.alg)}（只接受 RS256）`, "bad_jwt_alg")
  }
  if (!header.kid) {
    throw new HttpError(401, "Access JWT header 缺 kid", "malformed_jwt")
  }

  const { teamDomain, policyAud } = accessConfig(env)
  const key = await getSigningKey(`${teamDomain}/cdn-cgi/access/certs`, header.kid)
  if (!key) {
    throw new HttpError(401, `未知的 Access 签名密钥 kid=${header.kid}`, "unknown_signing_key")
  }

  let signatureOk = false
  try {
    signatureOk = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      key,
      b64urlToBytes(sigB64),
      new TextEncoder().encode(`${headerB64}.${payloadB64}`),
    )
  } catch {
    signatureOk = false
  }
  if (!signatureOk) {
    throw new HttpError(401, "Access JWT 签名校验失败", "bad_signature")
  }

  const claims = decodeJsonSegment<AccessClaims>(payloadB64, "payload")
  const now = Math.floor(Date.now() / 1000)

  if (typeof claims.exp !== "number") {
    throw new HttpError(401, "Access JWT 缺 exp", "malformed_jwt")
  }
  if (now - CLOCK_SKEW_S >= claims.exp) {
    throw new HttpError(401, "Access JWT 已过期", "jwt_expired")
  }
  if (typeof claims.nbf === "number" && now + CLOCK_SKEW_S < claims.nbf) {
    throw new HttpError(401, "Access JWT 尚未生效（nbf）", "jwt_not_yet_valid")
  }
  if (claims.iss !== teamDomain) {
    throw new HttpError(401, `Access JWT iss 不匹配: ${String(claims.iss)}`, "bad_issuer")
  }
  const audiences = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : []
  if (!audiences.includes(policyAud)) {
    throw new HttpError(401, "Access JWT aud 与 POLICY_AUD 不匹配", "bad_audience")
  }

  return {
    sub: claims.sub,
    email: claims.email,
    aud: claims.aud ?? [],
    iss: claims.iss,
    exp: claims.exp,
    dev: false,
  }
}
