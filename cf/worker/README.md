# cf/worker —— ECG 数据湖 Cloudflare Worker

一个 Worker 同时干三件事：

| 角色 | 路由 | 说明 |
|---|---|---|
| **静态站** | `/`、`/upload.html` … | 托管 `cf/web` 的构建产物（`../web/dist`），同源所以不需要 CORS |
| **API** | `/api/*` | D1 catalog 读写 + R2 流式写入 |
| **字节出口** | `/f/*` | R2 Range 代理，浏览器里的 DuckDB-WASM 直接按 Range 读 parquet |

架构契约在 `docs/cloud-native-plan.md`（§3 R2 布局、§4 D1 schema、§5 API）。本目录是它的实现。

```
cf/worker/
├── wrangler.toml     # name / compatibility_date / main / assets / R2 binding BUCKET / D1 binding DB
├── schema.sql        # D1 DDL（scripts/catalog/schema.sql 的云端演进，差异见 §6）
├── schema_daily.sql  # daily + daily_extra DDL（109 列 > D1 单表 100 列，自动生成，见 gen_daily_d1.py）
├── src/index.ts      # 路由分发
├── src/auth.ts       # CF Access JWT 校验（WebCrypto RS256，零依赖）
├── src/catalog.ts    # D1 读写（列表/详情/单事务 commit/删除）
├── src/objects.ts    # R2 流式写入 + RFC 7233 Range 代理
├── src/sleep.ts      # 睡眠夜：校验 + 单调 upsert + 区间查询（#66，见 §8）
├── test/auth.mjs     # 离线 JWT 单测（38 项，纯 Node）
├── test/sleep.mjs    # 睡眠夜测试（node:sqlite 假 D1 + 真路由，见 §8）
└── test/smoke.mjs    # 本地冒烟：真起 wrangler dev，把每条路由打一遍
```

---

## 1. 本地开发（不需要 Cloudflare 账号）

`wrangler dev` 默认走 miniflare 本地模式，R2 与 D1 都是本地模拟，状态在 `.wrangler/state/`。

```powershell
cd <repo>\cf\worker
pnpm install
pnpm db:local                 # 应用 schema.sql + schema_daily.sql 到本地 D1（幂等）
pnpm dev                      # = wrangler dev --var DEV_NO_AUTH:1
```

打开 <http://127.0.0.1:8787/api/records> 应返回 `{"records":[],...}`（空库）。

### 为什么有 `pnpm dev` 和 `pnpm dev:api` 两个

`wrangler.toml` 里 `[assets] directory = "../web/dist"`，而 **wrangler 要求这个目录必须存在**，
否则直接报 `The directory specified by the "assets.directory" field ... does not exist`：

* `pnpm dev` —— 前端已构建（`cd ../web && pnpm build`）时用它，能同时调试静态站 + API；
* `pnpm dev:api` —— 只调后端时用它（`--assets test` 把静态根指向一个已存在的空目录，
  不依赖 `cf/web` 是否构建过）。

> ⚠️ **当前 `cf/web/dist` 会让 `pnpm dev` 报 `Asset too large.`**：Workers 静态资源单文件上限
> 25 MiB，而 `@duckdb/duckdb-wasm@1.32.0` 的 `duckdb-eh.wasm` 是 **32.66 MiB**（mvp 37.54，
> coi 32.39，全都超），所以它**不能**作为 `[assets]` 静态文件发布。
> 后端开发用 `pnpm dev:api` 不受影响；wasm 的托管方案见 §2 末尾的 `assets/` 说明与 §7。

### 冒烟测试（本地验证的主力）

```powershell
pnpm smoke                      # 全自动：起实例 → 跑 163 项断言 → 清理
node test/smoke.mjs --skip-auth-unit   # 跳过离线 JWT 单测
node test/smoke.mjs --base-url http://127.0.0.1:8787   # 打已在跑的实例
```

它会自己：

1. `wrangler d1 execute --local --file=schema.sql` 初始化库；
2. 起**两个** `wrangler dev`：一个注入 `DEV_NO_AUTH=1`（跑 CRUD/Range），
   一个**不注入**（跑鉴权反向用例，证明生产形态下没有后门）；
3. 用 Node 自带 `fetch` 逐条打：PUT 流式写 R2 → commit 前不可见 → commit 后列表/详情可见 →
   `/f/*` 全量/Range/416/HEAD/304 → 幂等 commit → 校验失败不落库 → DELETE；
4. 最后在**进程内** `import ../src/auth.ts`，用 Node 现生成的 RSA 密钥 + 打桩 JWKS 端点，
   验证 RS256 验签 / exp / iss / aud / kid 缓存 / 本地绕过闸门。

---

## 2. API 契约（就是 `docs/cloud-native-plan.md` §5，这里给 JSON 形状）

全部动态路由都在 Cloudflare Access 之后；同一套路由既是静态站的后端，也是字节出口。

### `GET /api/records?limit=&offset=`

形状与 `cf/web/src/api.ts` 的 `Catalog` 对齐。**每条记录直接挂 `files[]`**——列表页就要按
layer/tbl 挑对象（`filesOf(rec,'metrics','hr_1min')`），所以不能只给详情接口。

```json
{
  "records": [
    { "record_id": "R20261028230636", "t0": "...", "t_end": "...", "n_samples": 10511250,
      "duration_h": 23.36, "n_valid": 10500000, "valid_pct": 99.9, "n_rr": 94989,
      "n_nn": 94000, "mean_sqi": 0.95, "signal_version": "l0-2026.10",
      "events_version": "events-2026.10c", "metrics_version": "metrics-2026.10b",
      "source": "file", "published_at": 1793000000000,
      "files": [ { "record_id": "...", "layer": "signal", "tbl": null,
                   "key": "data/signal/record_id=R20261028230636/data.ecgl0",
                   "rows": 10511250, "bytes": 13288624, "t0": "...", "t_end": "...",
                   "version": "l0-2026.10", "etag": null } ] }
  ],
  "files": [],
  "count": 14, "total": 14, "limit": 50, "offset": 0
}
```

`files`（顶层）历史上放跨记录共享对象（daily）；2026-11-09 起 daily 已迁到 D1 表
`daily` / `daily_extra`，这里**为空**（旧部署可能还有一行，前端已不再依赖）。

### `GET /api/daily?from=YYYY-MM-DD&to=YYYY-MM-DD`

跨记录日表，行级存 D1（`daily` 93 列 + `daily_extra` 18 列；D1 单表上限 100 列）。
`from`/`to` 是闭区间，均可省略；返回：

```json
{ "rows": [ { "day": "2026-10-29", "day_ts": "2026-10-29T00:00:00+08:00",
              "coverage_min": 1349, "rest_hr": 60.17, "rest_rmssd": 84.72, "...": "…" } ],
  "count": 11 }
```

写入口径：**运行时 source of truth 是浏览器里的 Rust/WASM**。入库后浏览器拉当天所有
记录的 events/hourly，算出完整 109 列，`POST /api/daily` 整行 upsert（见下）。
`scripts/catalog/publish_d1.py` 的 daily 写入只保留给离线迁移/对账，不再是线上主路径。

### `POST /api/daily`

```json
{ "days": [ { "day": "2026-11-09", "formula_version": "daily-rus1.0", "...": "109 列" } ] }
```

- 必须带齐 `daily` 92 + `daily_extra` 17 列 + `day`；缺列/多列/类型不对 400；
- `computed_at` 由 Worker 写；`day_ts` 由 `day` 统一推导；`formula_version` 必须是
  `daily-rus1.0`；
- 一次最多 31 天，`DB.batch()` 同时 upsert 两张表，**整行替换**（不保留旧列）。

### `GET /api/records/:rid`

**平铺**：记录字段 + `files[]`（不是 `{record,files}` 包一层）。未发布（`published_at IS NULL`）
或不存在 → `404 {ok:false, code:"record_not_found"}`。

### `PUT /api/obj/<key>`

body 直接流式转发 `env.BUCKET.put(key, request.body)`，**不读进内存**。成功：

```json
{ "ok": true, "key": "data/signal/record_id=R.../data.ecgl0", "size": 6873432,
  "etag": "…", "uploaded": "2026-10-29T…Z" }
```

键必须是数据湖形态（非法键 → `400 bad_key`）：

```
data/signal/record_id=<RID>/data.ecgl0
data/events/record_id=<RID>/data.parquet
data/metrics/<tbl>/record_id=<RID>/data.parquet
```

> 跨记录 `daily` 已不再走 R2（不再接受 `data/metrics/daily/*` 作为发布对象），
> 改由 D1 的 `daily` / `daily_extra` 表提供（`/api/daily`）。

> 关键：**代理必须原样保留 key 的完整路径**。`record_id` 这一列不在 parquet 里，是
> DuckDB 从 `<...>/record_id=<RID>/` 目录名 hive 推出来的；路径一旦被重写成扁平文件名，
> 多记录混查时数据就串了。cf/web 用 `key.split('/').map(encodeURIComponent).join('/')`
> 拼 URL，服务端按段 decode 还原。

### `POST /api/records/:rid/commit`

**单事务**（`env.DB.batch()`，D1 的 batch 就是 SQL 事务语义）：

```
DELETE FROM files WHERE record_id = ?          -- 覆盖式
INSERT INTO files (...) VALUES (...),(...)     -- 9 行/语句分块，避开 D1 单语句 100 绑定参数上限
INSERT INTO records (...) VALUES (...)
  ON CONFLICT(record_id) DO UPDATE SET ...     -- published_at 写进去 = 原子发布
```

body：

```json
{
  "record": { "rid": "R...", "t0": "...", "t_end": "...", "n_samples": 10511250,
              "duration_h": 23.36, "n_valid": 10500000, "valid_pct": 99.9,
              "n_rr": 94989, "n_nn": 94000, "mean_sqi": 0.95,
              "signal_version": "l0-1", "events_version": "rus1.0",
              "metrics_version": "rus1.0", "source": "web-wasm" },
  "files": [ { "key": "data/signal/record_id=R.../data.ecgl0", "layer": "signal",
               "tbl": null, "rows": 10511250, "bytes": 13288624,
               "t0": "...", "t_end": "...", "version": "l0-1", "etag": "..." } ]
}
```

校验（全部在写库前完成，失败即 `400`，不会留下半截数据）：

* `record.rid` 与 URL 的 `:rid` 一致（也接受 `record.record_id`）；
* `files` 非空、≤32 个、键唯一、`key` 里的 `record_id=` 必须等于本记录；
* `layer` 必须与 `key` 前缀推导出的一致；`tbl` 必须与 key 里的表名一致；
* `daily`（无 hive 分区）**不能**放进单条记录的 commit——它是跨记录共享对象；
* `n_samples`/`rows` 等非负整数，`t0`/`t_end` 必须可被 `Date.parse` 解析。

`published_at` 由服务端写 `Date.now()`，客户端不能指定（否则可以伪造发布时间）。

上传顺序：先 `PUT /api/obj/*` 全部成功，再 `commit`。commit 失败留孤儿对象（无害，后续 GC）。

### `DELETE /api/records/:rid`

先按 catalog 里的 `files.key` 批量 `env.BUCKET.delete([...])`，**再**单事务删 D1 行
（`files` + `records`）。R2 删除失败 → `502`，D1 保持原样可重试（代价是可能残留孤儿对象，
而孤儿对象按 §5 约定无害）。删除单条记录**不会**动 `record_id='*'` 的 daily 共享对象。

### `GET /f/<key>`（还有 `HEAD`）

**RFC 7233 三种 Range 都要对**（这不是锦上添花：DuckDB-WASM 读 parquet 第一发就是
`Range: bytes=-4` 取文件尾 `PAR1` magic；后缀形式一旦被当成 `0-4`，DuckDB 直接报
`No magic bytes found at end of file`，整条看板链路死）：

| 请求 | 响应 |
|---|---|
| `Range: bytes=100-199` | `206` + `Content-Range: bytes 100-199/<total>` + `Content-Length: 100` |
| `Range: bytes=100-` | `206` + `Content-Range: bytes 100-<total-1>/<total>` |
| `Range: bytes=-4` | `206` + `Content-Range: bytes <total-4>-<total-1>/<total>`，**body 是文件尾 4 字节** |
| 不带 Range | `200` 全量 + `Content-Length: <total>` |
| `bytes=<size>-`、`bytes=-0`、越界区间 | `416` + `Content-Range: bytes */<total>` |
| `end` 超过 EOF | 钳制到 `<total-1>`，`206` |
| 多段 Range / 非 bytes 单位 | 忽略 Range，`200` 全量（RFC 允许） |

所有响应都带 `Accept-Ranges: bytes`；`ETag` 命中时 `If-None-Match` → `304`。
`HEAD` 走 `env.BUCKET.head()`，不会为了元数据把 13 MB body 拉下来；`HEAD` 也支持 Range。

**缓存头分两档（2026-11-17 修）**：键里没有内容 hash、`PUT` 又允许原地覆盖，所以
`immutable` 不能无条件发。现在只有 **URL 带 `?v=<etag|version>`** 才回
`private, max-age=31536000, immutable`；不带 `?v=` 的一律 `private, no-cache`（带 ETag，
条件请求照样 304）。cf/web 的 `fileUrl()` 一直带 `?v=`：`/f/<每段编码的 key>?v=<etag>`，
版本串来自 catalog 的 `files[].etag`（`PUT` 响应头也会回，见 `src/index.ts`），
所以「同名重传 → etag 变 → URL 变」能自然绕开浏览器里那份一年缓存。


实现上直接让 R2 binding 做区间读取（`{offset,length}` / `{suffix}`），正常路径只花 1 次 R2 操作；
只有 R2 对越界组合抛错时才补一次 `head()` 判定 416 或用真实 size 钳制后重试。

### `assets/` 前缀：duckdb-wasm 的正式托管方式（非数据湖）

**这是已拍板的正式方案**（2026-10-29 定案 A），不是可选优化：

* Workers `[assets]` 单文件上限 **25 MiB**，而 `@duckdb/duckdb-wasm@1.32.0` 的三个 bundle 是
  `eh 32.66` / `coi 32.39` / `mvp 37.54` MiB —— **全部超标**，谁也不能作为静态资源发布
  （`wrangler deploy --dry-run` 会直接报 `Asset too large.`，`pnpm dev` 同样报错）；
* 备选「降版本」压不到 25 MiB 以下还要重验 SQL 兼容性；「外部 CDN」破坏「所有资源同源」这个
  鉴权前提。所以 wasm 放 R2，经**同一套** `/f/*` Range 代理同源代发：

```
PUT  /api/obj/assets/wasm/duckdb-eh.wasm    # publish_d1.py --wasm 上传（流式，≤100 MB）
GET  /f/assets/wasm/duckdb-eh.wasm          # 前端把 duckdb BUNDLES.mainModule 指到这里
```

* 不进 D1 catalog（`parseObjectKey` 对它返回 null，`/api/records` 里不会出现）；
* `Content-Type` 按扩展名推断（`.wasm → application/wasm`、`.js`、`.css`、`.woff2`…），
  与 parquet 一样有 `Accept-Ranges`、Range/206/416/HEAD/304、`Cache-Control: immutable`；
* 目录穿越（`..`、`%2F`、反斜杠）一律 400；只允许 `assets/` 下「字母数字 `._-`」的分段；
* 复用了已被 163 项断言验证过的 Range 实现，新增风险最小。

> `duckdb-browser-eh.worker.js` 只有 0.74 MB，仍在 25 MiB 以内，继续作为静态资源随
> `cf/web/dist` 发布，只有 `.wasm` 走 R2。

---

## 3. 鉴权（Cloudflare Access）

CF Access 在边缘校验完登录态后，会给回源请求注入 `Cf-Access-Jwt-Assertion`（RS256 JWT）。
Worker 用 **WebCrypto 自己再验一遍**（`src/auth.ts`，零第三方依赖）：即使有人拿到 Worker 的
直连地址（workers.dev 子域、内部路由、Access 应用配错域名），没有合法 JWT 也进不来。

校验项：

| 项 | 做法 |
|---|---|
| 签名 | `crypto.subtle.verify(RSASSA-PKCS1-v1_5, SHA-256)`，公钥从 `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` 按 `kid` 取 |
| JWKS 缓存 | isolate 级缓存 1 h；遇未知 `kid`（密钥轮换）限速 30 s 重取一次；拉取超时 5 s → 503。**刻意不跨请求复用 in-flight promise**：promise 属于创建它的那次请求，请求结束后在别的请求里 await 会被 `handle_cross_request_promise_resolution` 丢弃，且永远不会 settle —— 2026-11-18 线上就是这么整站 500 的（见 `src/auth.ts` 里 `jwksCache` 的注释） |
| `alg` | 只接受 `RS256`（`none`/`HS*` 一律 401） |
| `exp`/`nbf` | 60 s 时钟偏移容忍 |
| `iss` | 必须等于 `ACCESS_TEAM_DOMAIN` |
| `aud` | 必须包含 `POLICY_AUD`（Access 应用的 Application Audience Tag） |
| 配置缺失 | `ACCESS_TEAM_DOMAIN`/`POLICY_AUD` 还是占位符 → **`500 auth_not_configured`（fail-closed，绝不放行）** |

### 本地绕过开关：`DEV_NO_AUTH=1`

* 默认 `wrangler.toml` 里 `DEV_NO_AUTH = "0"`（生产默认关闭）；
* `pnpm dev` / `pnpm smoke` 用 `--var DEV_NO_AUTH:1` 打开；
* **闸门是「与」条件**：`env.DEV_NO_AUTH === "1"` **并且** 请求 host 是回环地址
  （`localhost` / `127.0.0.1` / `[::1]` / `*.localhost`）才跳过鉴权。
  所以哪怕把 `DEV_NO_AUTH=1` 误配上线，公网请求照样 401（冒烟测试里有一条断言专门测这个）。

---

## 4. D1 schema（与 `scripts/catalog/schema.sql` 的差异）

`cf/worker/schema.sql` 是 `scripts/catalog/schema.sql` 的**演进**，表名/列名/类型/索引完全一致：

```
records(record_id PK, t0, t_end, n_samples, duration_h, n_valid, valid_pct,
        n_rr, n_nn, mean_sqi, signal_version, events_version, metrics_version,
        source, published_at)
files(record_id, layer, tbl, key, rows, bytes, t0, t_end, version, etag,
      PRIMARY KEY (record_id, key))
idx_files_record_layer(record_id, layer)
idx_files_span(record_id, t0, t_end)
idx_records_t0(t0)
```

差异只有**注释中固化的云端写入约定**，没有列/索引变化：

| 项 | 本地 `scripts/catalog/schema.sql` | 云端 `cf/worker/schema.sql` |
|---|---|---|
| `files.key` | `signal/record_id=R.../part-00000.parquet`（相对 `data/`） | `data/signal/record_id=R.../data.ecgl0`（ECGL0 容器，含 `data/` 前缀） |
| daily 表 | daily 不入 D1 | **D1 `daily` (93 列) + `daily_extra` (18 列)**，主键 `day`；由 `publish_d1.py` 从本地 parquet 生成（D1 单表 100 列上限，故拆两张） |
| `records.published_at` | 生成 SQL 时取 now | **Worker 在 commit 事务里写**，非空 = 已发布（原子发布） |
| `records.source` | 固定 `'file'` | `web-wasm`（浏览器 WASM 产出）/ `file`（`publish_d1.py` 播种）/ `stream` |
| 版本字符串 | `l0-2026.10` / `events-2026.10c` / `metrics-2026.10b` | WASM 产出用 `l0-1` / `rus1.0` / `rus1.0`（§7），播种的本地 Python 记录保持原值，便于区分口径 |
| `layer` 取值 | `signal\|events\|metrics\|shared` | `signal\|events\|metrics`（daily 归 `metrics`，见上） |

索引名与列顺序都没变，所以两边可以同一份对账逻辑（`publish_d1.py --verify` 用本地 SQLite 跑）。

---

## 5. 播种本地数据到 D1（`scripts/catalog/publish_d1.py`）

把 `data/` 里已有的 14 条记录（Python 流水线产物）灌进 D1 catalog，可选同时把 parquet 传进 R2。
复用 `scripts/catalog/build_catalog.py` 的扫描，只做键名映射与 D1 适配：

```powershell
cd <repo>

# 只生成 SQL + 本地 SQLite 对账（不碰 Cloudflare）
.\.venv\Scripts\python.exe scripts\catalog\publish_d1.py --verify

# 灌本地 D1（wrangler dev 的本地模拟）+ 把 85 个对象传进本地 R2
.\.venv\Scripts\python.exe scripts\catalog\publish_d1.py --run-local --r2

# 只播种一条（约 7 个对象 / 16 MB）
.\.venv\Scripts\python.exe scripts\catalog\publish_d1.py --record R20261028230636 --run-local --r2

# 上线后灌远端 D1 + R2（85 个对象 / 133 MiB；不加 BEGIN/COMMIT）
.\.venv\Scripts\python.exe scripts\catalog\publish_d1.py --run-remote --r2

# 上传 duckdb-wasm 到 R2（部署必需；自动找 cf/web 依赖里的 bundle，eh 优先）
.\.venv\Scripts\python.exe scripts\catalog\publish_d1.py --wasm-only --run-remote

# 本地跑同一套并立刻自校验（需先 pnpm dev:api）
.\.venv\Scripts\python.exe scripts\catalog\publish_d1.py --wasm-only --run-local --wasm-verify-url http://127.0.0.1:8787

# 一条龙（catalog + parquet + wasm 全上）
.\.venv\Scripts\python.exe scripts\catalog\publish_d1.py --run-remote --r2 --wasm
```

生成的 SQL 是幂等的（每记录 `DELETE FROM files` + `INSERT` + `records` upsert），可以反复跑。
默认写到 `.tmp/d1_seed.sql`（已在根 `.gitignore` 里，不污染版本控制），`--print` 可直接看。
`--verify` 会检查：每条记录 6 个产物齐全、`signal` 行数 == `n_samples`、
所有键符合 `data/…/data.parquet`、daily 行唯一且无 hive 分区、`published_at` 非空。

> 脚本调用 wrangler 时会把子进程的 `TMP`/`TEMP` 指到 `cf/worker/.wrangler/tmp`：
> 某些受限环境（沙箱 / CI）里父进程写不了 `%TEMP%`，miniflare 会在建临时目录时报
> `permission error ... \email-store`。指到工作区目录既避开该问题，也不影响正常机器。

---

## 6. 部署到真实 Cloudflare（人工步骤清单）

前置：`pnpm install`、`pnpm dlx wrangler login`（或给 CI 设 `CLOUDFLARE_API_TOKEN` secret）。

1. **建 R2 bucket**（同一个 bucket 同时承载数据湖 `data/…` 与 wasm `assets/wasm/…`）

   ```powershell
   pnpm dlx wrangler r2 bucket create er1-ecg
   ```

2. **建 D1 库**，把返回的 `database_id` 填进 `wrangler.toml` 的 `[[d1_databases]]`（替换全 0 占位符）

   ```powershell
   pnpm dlx wrangler d1 create lepu-catalog
   ```

3. **应用 schema 到远端 D1**

   ```powershell
   pnpm db:remote        # wrangler d1 execute DB --remote --file=schema.sql
   ```

   > 这一条命令同时建 `records` / `files` / `sleep_nights`（全部 `CREATE TABLE IF NOT EXISTS`，
   > 可重复执行）。**睡眠上线前漏了这步**，`/api/sleep/nights` 会 500（`no such table`），
   > 症状是「看板能开但一直显示无睡眠数据」，见 §8。

4. **配 Cloudflare Access（Zero Trust）**
   * Zero Trust → Access → Applications → **Add an application → Self-hosted**；
   * 域名填你准备用的**自定义域名**（如 `ecg.example.com`），路径留 `/`，策略给
     你自己（邮箱 OTP 或 Google/GitHub）；
   * 从应用详情页拿 **Application Audience (AUD) Tag**；
   * `ACCESS_TEAM_DOMAIN` 填 `https://<你的团队名>.cloudflareaccess.com`（Zero Trust 首页可见）。

5. **配变量 / 密钥**（二选一，后者优先）
   * 直接写 `wrangler.toml` 的 `[vars]`：`POLICY_AUD`、`ACCESS_TEAM_DOMAIN`（都不是机密，但会进版本库）；
   * 或改用 secret（推荐，避免配置入库、便于按环境切换）：

     ```powershell
     pnpm dlx wrangler secret put POLICY_AUD            # 粘贴 Access 应用的 AUD Tag
     pnpm dlx wrangler secret put ACCESS_TEAM_DOMAIN    # https://<team>.cloudflareaccess.com
     ```
   * CI 部署另需 `CLOUDFLARE_API_TOKEN`（secret，不要写进文件）。
   * 注意：secret 会覆盖同名 `[vars]`，所以要么全用 var 要么全用 secret，别混着填两套值。

6. **绑自定义域名**（Access 只能保护它自己那个域名；`*.workers.dev` 不适合做生产入口）
   取消 `wrangler.toml` 里 `routes` 的注释并改成你的域名：

   ```toml
   routes = [{ pattern = "ecg.example.com", custom_domain = true }]
   ```

7. **构建前端并部署 Worker**

   ```powershell
   cd ..\web ; pnpm install ; pnpm build     # 产出 cf/web/dist（**不含** 32 MB 的 duckdb wasm）
   cd ..\worker ; pnpm typecheck ; pnpm deploy
   ```

8. **🔴 上传 duckdb-wasm 到 R2（部署必需步骤，不是优化项）**
   `[assets]` 单文件上限 25 MiB，duckdb-wasm 三个 bundle 都在 32–38 MiB，所以 wasm **不能**
   作为静态资源发布；跳过这步前端会加载不到 duckdb（看板打不开）。

   ```powershell
   # 自动从 cf/web/node_modules/@duckdb/duckdb-wasm/dist 找 bundle（eh 优先，coi/mvp 备选）
   .\.venv\Scripts\python.exe scripts\catalog\publish_d1.py --wasm-only --run-remote
   ```

   它会带 `--content-type application/wasm` 与 `--cache-control "private, max-age=31536000, immutable"`
   上传到 `er1-ecg/assets/wasm/duckdb-eh.wasm`，并打印前端应使用的同源地址。
   本地验证同一套流程：

   ```powershell
   .\.venv\Scripts\python.exe scripts\catalog\publish_d1.py --wasm-only --run-local --wasm-verify-url http://127.0.0.1:8787
   ```

   自校验会断言 `HEAD` 的 `Content-Length` 等于文件大小、`Range: bytes=0-3` 返回 wasm magic
   （`00 61 73 6d`）。上传后前端把 duckdb `BUNDLES` 的 `mainModule` 指向
   `/f/assets/wasm/duckdb-eh.wasm`（worker 脚本同理；`duckdb-browser-eh.worker.js` 只有
   0.74 MB，仍作为静态资源随 `dist` 发布）。

9. **灌数据**（可选，但看板要有数据就得做）

   ```powershell
   .\.venv\Scripts\python.exe scripts\catalog\publish_d1.py --run-remote --r2 --wasm
   ```

10. **验证**
    * 浏览器打开 `https://ecg.example.com/`（会先跳 CF Access 登录）；
    * `https://ecg.example.com/api/records` 应返回 JSON（未登录时是登录页/401，属正常）；
    * `https://ecg.example.com/f/<key>` 带 `Range: bytes=-4` 应回 `206` 且 body 为 `PAR1`（4 字节）；
    * `https://ecg.example.com/f/assets/wasm/duckdb-eh.wasm` `HEAD` 的 `Content-Length` 应为
      34242586（32.66 MiB）。

补充说明：

* **Workers 计划**：免费版请求体上限 100 MB，付费版 500 MB。单条 L0 约 13 MB，够用。
* **R2 计费**：写入 class A、读取 class B，egress 免费；本架构只读 parquet，读多写少。
  wasm 走 `immutable` 缓存后每个浏览器只拉一次。
* **D1**：几百行到几千行级，免费额度足够；`commit` 用 batch 事务，不用关 `PRAGMA`。
* **Access 免费额度**：50 用户以内免费。
* Worker 名 `er1-ecg`、bucket `er1-ecg`、D1 `lepu-catalog` 都可改，改 `wrangler.toml` 与
  `publish_d1.py --bucket` 保持一致即可。

---

## 7. 已知限制 / 后续

* **duckdb-wasm 托管已定案（方案 A）**：wasm 放 R2、经 `/f/assets/wasm/*` 同源代发，
  `publish_d1.py --wasm` 固化上传步骤，见 §2 末尾与 §6 第 8 步。
  **剩余待办在 cf/web 作用域**：把 `duckdb.BUNDLES` 的 `mainModule` 从 Vite 的 `?url` 产物改成
  `/f/assets/wasm/duckdb-eh.wasm`（worker 脚本同理），并把 32 MB wasm 从 `dist` 产物里排除。
  在它改完之前，带真实 `dist` 的 `pnpm dev` / `wrangler deploy` 仍会报 `Asset too large.`；
  后端日常开发用 `pnpm dev:api`（不受影响）。
* **`PUT` 不校验对象是否已存在**：同一 key 重复 PUT 是幂等的（覆盖），方便上传失败重试；
  「对象不可变」是语义约定（`Cache-Control: immutable`、公式版本变化换新键），不做服务层强制。
* **`commit` 不校验 R2 对象是否真的存在**：按 §5 约定，先 PUT 完全部对象再 commit；
  少传对象会导致**看板按 catalog 去取时 404**（错误可见但不会静默出错数）。若要更严可以加
  `?verify=1` 逐键 `head()`（6 次 R2 操作）。
* **daily 已迁到 D1**：`daily` / `daily_extra` 由 `scripts/catalog/publish_d1.py` 从本地
  daily parquet 生成（全表覆盖），不再由单条记录 commit 写入，也不再上传 R2 单对象。
  D1 单表上限 100 列，所以 109 列的 daily 拆成两张表；前端只读 `daily`。
* **`/f/*` 只允许 `data/` 前缀下的对象键**，不是通用 R2 浏览器（避免变成任意对象读接口）。
* **JWT 的 `aud` 只支持单值**（`POLICY_AUD` 一个 Access 应用）。多应用共用 Worker 时需扩展成列表。
* 本地 `wrangler dev --assets test` 会把 `test/` 目录当静态根（仅用于 API 调试，别在生产这么配）。

---

## 8. 睡眠夜（#66）

把 Apple Health 的 `sleepAnalysis` 当**标签源**（不做分期推导）上传到 D1，供看板把真实睡眠
叠到 ECG 时间轴上：`设计记录（未随仓库公开）`。这是「D1 只是 R2 catalog」的唯一破例，
理由写在 `schema.sql` 的 `sleep_nights` 头注释里（3–8 KB/夜、每夜反复覆盖、只按日期查）。

`records` / `files` 一个字节不改，看板的 DuckDB 路径完全不受影响 —— 睡眠是**旁路 sidecar**，
前端单独 fetch 这两条路由，再在 JS 里按时间戳合并。**拿不到就退化成原来的固定 23–07 夜窗，
绝不允许因为旁路数据缺失让主图报错。**

### 表结构（`sleep_nights`，一条对应一夜）

```sql
night         TEXT PRIMARY KEY,   -- 'YYYY-MM-DD'，Asia/Shanghai 的「睡眠日」= 醒来那天
in_bed_start  TEXT, in_bed_end TEXT,               -- ISO8601 +08:00
sleep_start   TEXT, sleep_end  TEXT,               -- 首/末段 asleep*
tst_min       INTEGER, waso_min INTEGER,           -- 总睡眠 / 睡眠窗口内清醒（分钟）
efficiency    REAL,                                -- tst / in_bed 时长
deep_min      INTEGER, core_min INTEGER, rem_min INTEGER, unspecified_min INTEGER,
awake_min     INTEGER,
staged        INTEGER NOT NULL DEFAULT 0,          -- 1 = 有 Core/Deep/REM 分期
source        TEXT, source_name TEXT,              -- 选中的单源（计划 §4.2 取 tst 最大的一组）
segments      TEXT NOT NULL,                       -- JSON [[k,a,b],...]，a/b = epoch 秒
tz            TEXT,                                -- 'Asia/Shanghai'
device        TEXT,                                -- 上报设备标识，仅排障
captured_at   INTEGER NOT NULL,                    -- 客户端采集时刻（epoch 秒）
synced_at     INTEGER NOT NULL                     -- 服务端写入时刻（客户端不能指定）
```

`segments` 用紧凑三元组而不是对象数组：一夜 100–300 段，光键名就要占掉一半体积。
`k`：`0` inBed / `1` asleep(未分期) / `2` awake / `3` core / `4` deep / `5` rem。

`night` 已是主键，不再建冗余索引。

> 🔴 **部署前必须先建表**：`pnpm db:remote`（`wrangler d1 execute DB --remote --file=schema.sql`）。
> 漏了这步 `/api/sleep/nights` 会直接 500（`no such table: sleep_nights`），而 `/api/records`
> 仍正常 —— 症状是「看板能开但一直显示无睡眠数据」。
> `schema.sql` 全是 `CREATE TABLE IF NOT EXISTS`，重复执行无害。

### `POST /api/sleep/ingest`（body ≤ 512 KB）

```json
{ "version": 1,
  "device": "iPhone16,2/ER1RRBridge 0.1.0",
  "nights": [ { "night": "2026-11-08", "inBedStart": "2026-11-07T23:26:00+08:00",
                "inBedEnd": "2026-11-08T07:04:00+08:00", "sleepStart": "…", "sleepEnd": "…",
                "tstMin": 380, "wasoMin": 20, "efficiency": 0.91,
                "deepMin": 62, "coreMin": 200, "remMin": 118, "unspecifiedMin": 0, "awakeMin": 20,
                "staged": true, "source": "com.apple.health.…", "sourceName": "Apple Watch",
                "segments": [[3, 1762529460, 1762530660], [4, 1762530660, 1762532460]],
                "tz": "Asia/Shanghai", "capturedAt": 1762600000 } ] }
```

响应 `{ "ok": true, "inserted": 6, "updated": 1, "unchanged": 0, "rejected": [] }`。

* **逐夜独立判定**：单夜坏数据只进 `rejected[{night, reason}]`（原因是中文），
  好夜照写；此时 HTTP 仍是 **200**，另带 `x-sleep-rejected: <n>` 头，方便 iOS 侧记日志。iOS 侧
  按「每次上传最近 7 夜全量覆盖」设计，被拒的夜下次会重传，不需要游标。
* **单事务**写：全部好夜在 `env.DB.batch()` 里一次提交，任一语句失败整批回滚。
  每夜一条 `INSERT`（21 个绑定参数），不是多行 `VALUES` —— 否则会撞 D1 单语句 100 参数上限，
  而且拆开才能逐行读 `meta.changes` 分清算 inserted / updated / unchanged。
* **单调 upsert**：`ON CONFLICT(night) DO UPDATE … WHERE excluded.captured_at >= sleep_nights.captured_at`。
  同 night 重传时只有 `capturedAt` 不旧于库里的才覆盖 —— 设备重装 / 乱序上传不能把新分期改回旧的
  （条件不成立时 SQLite 什么也不改，该夜计入 `unchanged`）。
* 批次级错误才是 4xx：`nights` > 31 → `400 too_many_nights`；body > 512 KB → `413 body_too_large`；
  `version` 不是 1 → `400 unsupported_version`；请求体不是 JSON 对象 → `400 invalid_body`。
* 校验（`src/sleep.ts`，§3）：`night` 匹配 `YYYY-MM-DD` 且是真实日历日、在 `[2020-01-01, 今天+2天]`；
  `segments` 每项 3 个整数、`k ∈ 0..5`、`0 < b-a ≤ 12h`、按 `a` 升序、**段间完全不重叠**（相邻可相切）、
  总段数 ≤ 400、首末跨度 ≤ 26 h。

### `GET /api/sleep/nights?from=YYYY-MM-DD&to=YYYY-MM-DD`

闭区间；`from`/`to` 缺省 → 最近 30 天（只缺 `to` → 今天；只缺 `from` → `to` 往前 29 天）；
跨度 > 400 天 → `400 range_too_wide`；`from > to` 或日期非法 → `400 invalid_range`。
按 `night` **升序**返回（时间序列自然顺序，看板直接往时间轴上叠）。

```json
{ "nights": [ { "night": "2026-11-08", "inBedStart": "…", "sleepStart": "…", "sleepEnd": "…",
                "tstMin": 380, "wasoMin": 20, "efficiency": 0.91,
                "deepMin": 62, "coreMin": 200, "remMin": 118, "unspecifiedMin": 0, "awakeMin": 20,
                "staged": true, "source": "…", "sourceName": "Apple Watch",
                "segments": [[3, 1762529460, 1762530660]], "tz": "Asia/Shanghai",
                "device": "iPhone16,2/…", "capturedAt": 1762600000, "syncedAt": 1762600123 } ],
  "count": 7 }
```

字段名 **camelCase**（前端 TypeScript 直接当类型用），D1 列是 snake_case，映射只在
`src/sleep.ts` 的 `rowToNight()` 里做一次。`staged` 对外是布尔。

### 测试

```powershell
pnpm test:sleep        # node test/sleep.mjs —— 111 项
pnpm test:auth         # node test/auth.mjs  —— 38 项（回归）
pnpm typecheck         # tsc --noEmit
```

`test/sleep.mjs` 用 `node:sqlite` 的 `DatabaseSync` 起一个内存库，把 `schema.sql` **原样**
`exec` 进去，再用一个几十行的假 `D1Database`（`prepare/bind/all/first/run/batch`）适配
Cloudflare 的形状；所以 `ON CONFLICT … WHERE` 的单调语义、列名、`?1` 绑定错位都是真 SQLite
在验，不是 mock。测试还会把 `src/index.ts` 的 `fetch` 当普通函数调，验证路由、状态码、
`x-sleep-rejected` 头、512 KB 上限，以及「没开 `DEV_NO_AUTH` 时这两条路由同样 401」。

> Node 24 能直接 import `.ts`，但 `src/` 用的是无扩展名相对导入（TS bundler 风格），
> Node ESM 不补扩展名 —— 测试里用 `module.registerHooks` 装一个只影响本进程的 resolve 钩子
> 把 `./auth` 解析成 `./auth.ts`，这样生产代码不用为了测试改导入后缀。


