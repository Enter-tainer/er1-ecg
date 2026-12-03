# cf/web · ECG 数据湖前端

纯静态站（Vite + TypeScript，无框架），由 Cloudflare Worker 托管，CF Access 挡在前面。
两个 HTML 入口：

| 页面 | 回答什么 | 技术 |
|---|---|---|
| `index.html` **看板** | 这条记录里发生了什么；顶部时间轴可切 **日 / 周 / 月 / 趋势** 四档尺度 | DuckDB-WASM 直接读 R2 上的 parquet 跑 SQL + ECharts 画图 + Canvas 画波形；周/月模块懒加载 |
| `multiday.html` **周 / 月（独立页）** | 与 index 里的周/月同一套组件，保留作开发/分享入口 | 同上（`src/multiday/*`） |
| `upload.html` **入库** | 把 `R*.dat` 变成云端的一批 parquet | 浏览器里 Rust/WASM 解码 → 检峰 → 算指标 → 写 parquet → `PUT /api/obj/*` → commit |

> 多日视图的**设计与口径**见 `设计记录（未随仓库公开）`，
> P1 集成记录见 `设计记录（未随仓库公开）`。

**原始 `.dat` 不上传**（用户明确的决定：太大）。L0 parquet 就是唯一存档。

---

## 1. 跑起来

```powershell
cd cf/web
pnpm install
pnpm dev          # http://localhost:5173
pnpm build        # tsc --noEmit + vite build（必须通过）
```

### 1.1 三种本地运行姿势

| 场景 | 命令 | 数据来源 |
|---|---|---|
| 只看看板 | `pnpm dev` 然后 `?src=local` | `cf/web/devdata/` 静态镜像 |
| 看板 + 入库（无 Worker） | `$env:CF_WEB_DEV_API="1"; pnpm dev` | 上面 + 假 Worker API（只记字节数） |
| 真联调 | `$env:VITE_WORKER_ORIGIN="http://127.0.0.1:8789"; pnpm dev` | 反代到 cf-worker 的 `wrangler dev` |

数据源两种，自动/手动切换（`?src=api` / `?src=local`）：

- **`api`**：线上。`GET /api/records` + `GET /f/<key>`（同源 Range 代理，CF Access Cookie 才生效）。
- **`local`**：本地静态镜像。读 `devdata/catalog.json` + `devdata/<key>`，
  JSON 形状与 Worker 返回**完全一致**，所以页面代码只有一份。

首次用 `local` 要先生成镜像（从仓库根的 `data/` 复制，约 20 MB，已 gitignore）：

```powershell
cd ../..                       # 回到仓库根
.venv\Scripts\python.exe cf\web\scripts\gen_devdata.py
```

### 1.2 duckdb 的 `.wasm` 从哪来（**部署关键**）

`duckdb-eh.wasm` 是 **32.7 MiB**，而 Cloudflare Workers 静态资源**单文件上限 25 MiB**
（`@duckdb/duckdb-wasm@1.32.0` 三个 bundle 全超：eh 32.66 / coi 32.39 / mvp 37.54 MiB）。
所以它**不能**进 `dist/`，否则 `wrangler deploy` 直接报 `Asset too large`。

| 环境 | `.wasm` 地址 | 谁提供 |
|---|---|---|
| 生产 | `/f/assets/wasm/duckdb-eh.wasm` | R2（`PUT /api/obj/assets/wasm/*`），CF Worker 同源代理 |
| 开发 | `/dev-wasm/duckdb-eh.wasm` | `.env.development` 指路 + `vite.config.ts` 的 dev 中间件从 node_modules 喂（带 Range） |

`src/duck.ts` 里就一行：`import.meta.env.VITE_DUCKDB_WASM_URL ?? '/f/assets/wasm/duckdb-eh.wasm'`。
**worker 脚本只有 773 KB，仍然照常打包进 `dist/`。**

上线前要做一次（一次即可）：

```powershell
curl.exe -X PUT --data-binary "@cf/web/node_modules/@duckdb/duckdb-wasm/dist/duckdb-eh.wasm" `
  "https://<站点域名>/api/obj/assets/wasm/duckdb-eh.wasm"
```

验证：`curl -H "Range: bytes=-4" https://<站点>/f/assets/wasm/duckdb-eh.wasm` 应回
`206 ... bytes 34242582-34242585/34242586`（末尾 4 字节，wasm 的 magic `\0asm`）。

> `pnpm build` 后 `dist/` 里最大文件是 `ecg_core_bg.wasm` **1.14 MiB**，全部产物共 **2.7 MB** —— 不再有超限文件。

### 1.3 入库页的 wasm

```powershell
cd ../..                       # 仓库根
pwsh -File rust\build-wasm.ps1        # 输出到 cf/web/src/wasm
```

`src/wasm/` 是构建产物（1.14 MB），已 gitignore。**没构建时页面不会崩**：入库页自动退回
`mock` 并**强制演练模式**（不写 R2、不提交 D1），界面顶部如实写「wasm 未就绪」。
`mock` 的 `decodeDat` 返回假数据、`buildParquet` 返回的不是合法 parquet —— 这是故意的，
防止把垃圾对象提交进 catalog。

---

## 2. 目录

```
index.html              看板（时间轴：日/周/月/趋势；五联图 / 夜间 / 趋势 / 波形）
multiday.html           周 / 月独立页（与 index 内嵌版共用 src/multiday/*）
upload.html             入库（拖拽 + 任务状态机）
src/
  api.ts                Worker API 客户端（records / obj PUT / commit / f/* 地址拼接）
  duck.ts               DuckDB-WASM 初始化 + 查询 + parquet 注册
  upload.ts             入库流程编排（wasm ABI 适配 + mock + 状态机 + 重试）
  wave.ts               波形 option（ECharts 折线 + lttb + mV 轴 + R 峰 markLine）
  main.ts               看板页控制器 + 时间轴尺度状态机（?scale=week|month|trend）
  timeline.css          时间轴条与四档容器（不影响旧样式）
  day/
    pan.ts               ★ 五联图手势：单指拖动 + 惯性甩动（见 §7.3）
    timeline.ts          可见窗口/轴缓冲区的钳制与有界缓存
  multiday/             周/月视图（可嵌入模块 + 独立页入口）
    main.ts             openMultiday：URL/数据/事件；embedded 模式回调 index
    skeleton.ts         周/月 DOM 骨架（嵌入时注入；id 与 render* 一一对应）
    queries.ts          聚合 SQL + 纯统计（中位/IQR/MAD/环比/ISO 周/读法规则）
    model.ts            周/月模型装配
    renderWeek.ts       / renderMonth.ts    DOM 拼装 + 图表挂载
    charts/             ECharts option 纯函数
  charts/
    theme.ts            配色 + 口径常量（逐字对齐 dashboard_st.py）
    types.ts            行类型（列名 = parquet 真实列名）
    derive.ts           派生纯函数（缺口/高心率段/夜窗/滚动中位/静息门）
    empty.ts            空态 / 错误 option
    dayPanels.ts        ★ 单日五联图（chart_day_echarts 移植）
    hrDetail.ts         HR 细粒度：10 s 桶 / 逐拍瞬时 HR（从 events 的 RR 现算）
    hrvTimeline.ts      HRV 时间线（ech_hrv_timeline 移植）
    rsp.ts              呼吸率（ech_rsp 移植）
    dailyTrend.ts       每日趋势（ech_daily_trend 移植）
    index.ts            ECharts 按需注册 + 挂载/自适应
scripts/gen_devdata.py  生成 devdata/（本地开发用，不是线上路径）
.env.development        开发期的 .wasm 地址（生产不读）
```

---

## 3. 三条必须知道的约束（都踩过）

### 3.1 `GET /f/*` 的 Range 必须支持**后缀 Range**

DuckDB-WASM 读 parquet 时先 `Range: bytes=-4` 取文件尾的 `PAR1` magic。
如果服务端把后缀 Range 当 `0-4` 处理（Vite 的 sirv 就是这样），DuckDB 会报
`No magic bytes found at end of file`，**整个看板空白**。

`vite.config.ts` 的 `makeRangeHandler` 是正确实现，同时是给 `cf/worker` 的**规格参考**：

| 形式 | 含义 |
|---|---|
| `bytes=100-199` | 闭区间 |
| `bytes=100-` | 到结尾 |
| `bytes=-100` | **末尾** 100 字节（最容易漏） |

必须回 `206 + Content-Range + Accept-Ranges: bytes`，越界回 `416`。

### 3.2 文件清单要在 JS 里拼好，`read_parquet([...])` 传完整列表

DuckDB-WASM 的 httpfs 在纯 HTTP(S) 下**不能 glob**（glob 只支持 S3 API）。所以：
文件清单来自 D1 catalog（`files[]`），逐个 `registerFileURL(虚拟名, url, HTTP)`，
虚拟名**就是 R2 键原样**（`data/metrics/hr_1min/record_id=R.../data.parquet`）。

### 3.3 `record_id` 不在 parquet 文件里

它是 DuckDB 从路径里的 `record_id=.../` **hive 分区推**出来的。虚拟名一改，
`record_id` 列就消失，多记录混查时会串。所以虚拟名 = R2 键。

---

## 4. Worker API 用到的部分（契约见 `docs/cloud-native-plan.md` §5）

```
GET    /api/records?limit=&offset=      记录列表；每条记录直接带 files[]
GET    /api/records/:rid                单条记录 + files[]（平铺）
GET    /api/daily?from=&to=             跨记录日表（D1 daily 表，行级）
PUT    /api/obj/:key                    写 R2（key 路径段各自 encodeURIComponent，/ 保留）
POST   /api/records/:rid/commit         单事务提交 {record, files[]}
GET    /f/<key>                         R2 Range 代理
```

前端假设（已与 cf-worker 对齐）：

- `GET /api/records` → `{ records:[{...record, files:[...]}], files:[…], count,total,limit,offset }`。
  若列表接口不带 `files`，`getRecord(rid)` 会去拉 `/api/records/:rid`（`api.ts` 两种都兼容）。
- `daily` 已从 R2 单对象迁到 **D1 表**：线上主路径 `GET /api/daily`（行级、可更新）；
  本地 dev 没有 Worker 时回退 catalog 顶层的 daily parquet（`devdata/data/metrics/daily/data.parquet`）。
  旧部署若 `/api/daily` 404，会自动回退 parquet，因此不需要同时上线前后端。
- `/api/obj/:key` 的 key 用 `decodeURIComponent(path)` 还原；前端保留 `/` 分段编码。
- `files[].etag` 从前端 PUT 的响应头 `ETag` 回填（Worker 回了就带上，没回就是 `null`）。
- 默认 `limit=100`。⚠️ 实测 `limit=500` 曾返回 **HTTP 500**（`limit=1` 正常），默认值已降到 100。

---

## 5. 入库流程（`upload.ts`）

```
拖入 R*.dat（扩展名可有可无，实测 Downloads 里就叫 R20261027223833）
  → 读文件（File.arrayBuffer）
  → decodeDat(bytes, rid)                    ← wasm，rid 取自文件名
  → rec.detectPeaks()
  → rec.buildParquet(peaks)                   ← Map<table, Uint8Array>，6 张表
  → JSON.parse(rec.summaryJson(peaks))        ← 就是 commit 的 record 字段
  → 对每张表 PUT /api/obj/<r2Key(table, rid)>
  → POST /api/records/<rid>/commit  {record, files}
```

- **先全部 PUT 成功再 commit**。commit 失败会留孤儿对象（无害，后续 GC）。
- **每一步都可重试**：重新点「重试」只补失败的那一步 —— 已读的文件、已算的 parquet、
  已 PUT 成功的对象都复用（PUT 是幂等覆盖），不会从头再算一遍 11 MB。
- 进度条按**已上传字节 / 总字节**算，单文件内部也有百分比回调（XHR `upload.onprogress`）。
- 失败原因如实显示在任务卡片里（HTTP 码、哪张表、哪一步）；日志保留最近 40 行、可滚动。
- 任务**串行**执行：11 MB × N 同时解码会把浏览器内存打爆。

### 已知缺口

`files[].rows`：wasm 只导出 `record.n_samples`，所以只有 `signal` 的行数能无歧义得到；
`events / hr_1min / hrv_5min / hourly / record_summary` 的 `rows` 目前传 `null`。
**需要 wasm 补一个 per-table 行数导出**（或 `summaryJson` 里带 `files`），否则 D1 里这几行是空的。

---

## 6. 图表移植情况

option 构建全是**纯函数**（输入行数组 → option dict），不碰 DOM，逐条对应
`nk2/pipeline/dashboard_st.py`，函数注释里写了行号。

| 图 | Python 原函数 | 状态 |
|---|---|---|
| 单日五联图 | `chart_day_echarts` (443) | ✅ |
| HRV 时间线 | `ech_hrv_timeline` (628) | ✅ |
| 呼吸率 | `ech_rsp` (685) | ✅ |
| 每日趋势 | `ech_daily_trend` (703) | ✅ |
| 空态 / 错误态 | `ech_empty` (611) | ✅ |
| 30 s 波形 | `ech_waveform` (766) | ✅ 但**改用 Canvas**（`ecg.ts`），不用 ECharts |
| RR 上下文柱状 | `ech_rr_context` (795) | ⬜ 未移植（待复核页下钻用） |
| Poincaré 散点 / 事件热力条 / 箱线图 | — | ⬜ 未做 |

移植时**照抄**、不"优化"的地方：

- 五个面板是一个 option 里的 5 个 grid（不是 5 张图），`dataZoom` 绑 `xAxisIndex:[0..4]` 同步；
  `xAxis.min/max` 钉死当天，缩放拖不出这一天。
- **每个 series 的 `xAxisIndex` 必须等于 `yAxisIndex`**。只写 `yAxisIndex` 时 ECharts
  不报错、不建 canvas、整块空白（Python 版第 573 行专门记了这条）。
- 缺口一律插 `null` 断线，绝不跨缺口连假线（`derive.pairs`）。
- HRV 先过静息门（`usable ∧ mean_hr ≤ 自适应门 ∧ n_nn ≥ 100`），不过门的窗画**空心圈**，
  不丢弃（不丢弃 ≠ 可信，图注里要写）。
- 呼吸率纵轴固定 8–24 bpm，不随数据缩放；缺失小时是空白，不是 0。

加的两样东西（Python 版没有）：

- **ECharts 按需引入**：只注册 line/scatter/bar + grid/tooltip/legend/dataZoom/markArea/markLine/axisPointer/title + canvas。
  产物 565 KB（gzip 187 KB），并单独切成 `echarts` chunk 便于缓存。别改成 `import * as echarts from 'echarts'`。
- **长序列 lttb**：`derive.perfOpts()` 在「> 1200 点且不含 null」时才开 `sampling:'lttb'` + `showSymbol:false`。
  带 null 的序列不能采样 —— 采样会抹掉缺口标记，把两段不相邻的数据连成一条线（那是撒谎）。

---

## 7. 波形：改用 ECharts（原来手搓的 `ecg.ts` 已删除）

最初有一版自研 Canvas 包络渲染（每像素列取 min/max，移植自 `webble/ecgview.js`）：
理论上绘制量 O(像素宽度)、窄 QRS 不会被抽稀抽掉。**但它有个必然的边界 bug**：

> 125 Hz = 8 ms 一个样本。缩到 2 s 窗口时，一个像素列只有 ~1.3 ms —— **大部分列里
> 一个样本都没有**，只能按"无数据"断线，于是波形碎成一排孤立小竖杠（"一放大就全断"）。

现在交给 ECharts（`charts/wave.ts`）：

- `dataZoom`（滚轮 / 拖滑块）—— 缩放平移不再自己维护；
- `sampling: 'lttb'` + **`filterMode: 'filter'`**：抽稀只作用于**当前可见区间**，
  所以放大后看到的是真实样本，而不是被整体抽稀过的假曲线；
- R 峰用 `markLine`（x 轴竖线）画。

实测（30 s 窗、1570 px 画布）：在 30 s / 2 s / 0.5 s / 0.2 s 各级缩放下，按"每个像素列
是否有非空像素"统计，**空列都是 0**（波形始终连续；旧实现在这些深度下必然断）。

取舍：密集区间靠 lttb 抽稀，极窄的 QRS 尖峰可能被略微削平 —— 换回的是缩放不再出错。

`adc → mV` 用 `MV_PER_ADU = 1806.3 / 732119.04`（`nk2/pipeline/lake.py:57`），与 Python 一致。

### 7.1 波形卡：点五联图联动 + 按需加载

- **不再手输「中心时刻」**：在「单日五联图」上点任意位置，波形卡直接出那一刻的波形。
  实现是 `getZr().on('click')` → `convertFromPixel({gridIndex: 0}, [x, y])`。
  ⚠️ 踩过的坑：`convertFromPixel({xAxisIndex: 0}, [x, y])` 会返回 **null**，必须按 grid 换算。
- **不 block 首屏**：`loadWave()` 从 `applyDay` 的串行链里摘出来，改成
  `IntersectionObserver`（卡片进视口 +200px 才拉）。实测首屏主线程的数据请求从
  **12.67 MB（整条 ECGL0）降到 0.03 MB（只有 catalog.json）**。
- **自检分浅 / 深**：boot 只跑浅自检（DuckDB-WASM + 两张小 parquet）；读 ECGL0 头、
  解 30 s 窗口那段挪到 `await __recheck()`（深自检）。否则自检自己就会把整条记录拉下来。

### 7.2 HR 面板的三档分辨率（HRV 不换档）

| 缩放跨度 | HR 画什么 | 数据来源 |
|---|---|---|
| ≥ 1 h | 1 min 聚合 | parquet `hr_1min` |
| 1 h – 5 min | **10 s 桶**（`60×(n−1)/窗内首末拍间隔`，与 1 min 表同口径） | 前端从 `events` 的 RR 现算 |
| < 5 min | **逐拍瞬时 HR**（`60/RR`） | 同上（`events.r_peak_ts` + 亚样本 `r_peak_frac`） |

HRV（RMSSD / SDNN / DFA α1 / DC+AC）**不跟着缩放换档**：它是窗口统计量，窗长就是它的
分辨率（`MIN_NN = 100` 是硬门槛），缩到 5 min 以下只是伪精度。换档会带上当前缩放区间
（`DayPanelInput.zoom`），不重置用户的视图。

### 7.3 五联图手势：拖动 / 甩动（`src/day/pan.ts`）

单指横向拖动 = 平移时间轴，位移**按绘图宽度（`chart.getWidth() − 74 − 18`）换算成整窗的分数**，
所以 1:1 跟手、和手机屏宽无关；松手时按最后 120 ms 的速度接一段惯性（τ = 320 ms），
撞到数据两端就收手。纵向手势仍交给浏览器滚页面（`touch-action: pan-y`），
两指捏合与滚轮缩放仍归 ECharts。

**别把 `lostpointercapture` 当作手势结束**（真正的成因）：Chrome 在
`touch-action: pan-y` 的容器上开始接管纵向滚动时会**回收 pointer capture**，这个事件
早于手指离开地触发。早先把它也绑到 `finish()`，结果一次 166 px 的滑动只吃到第一帧
的位移（时间轴动 **0 分钟**，得反复拖十几次），而且完全没有报错。
现在的约束：

- 指针事件挂在 **`window` 捕获阶段**，capture 丢不丢都继续跟手；
- 手势只由 `pointerup` / `pointercancel` 结束；`lostpointercapture` 只在**没在拖动时**
  用来清掉候选指针；
- `pointercancel`（系统抢走手指）结束但不甩动。

回归用例：`pnpm test:pan`（10 个，含上面这条的回归用例；用假 DOM + 假时钟驱动，
不依赖浏览器）。真机模拟实测（Chrome headless + CDP 触摸模拟，390×844，绘图宽 240 px）：
慢拖 168 px → 时间轴走 **1008 min**（理论 1008），拖动过程 14/14 帧连续变化，
页面无横向溢出、无 JS 异常。

---

## 8. 验证（真做过，可复跑）

全部在 Chrome 156 headless + CDP 驱动下实测。

### 8.1 入库：真 wasm + 真 `.dat`（`Downloads/R20261027223833`，11.54 MB）

| 步骤 | 结果 |
|---|---|
| 读文件 | 11.54 MB |
| `decodeDat` | **10,758,750 样本** · 有效 10,758,750 · **64 ms** |
| `detectPeaks` | **109,268 个 R 峰** · **1213 ms** |
| `buildParquet` | **6 张表 · 15.27 MB** · **1925 ms** |
| PUT `signal` | **14,035,844 B** ← 与 lead 在 Node 侧实测的字节数**完全一致** |
| PUT `events` | 1,862,829 B |
| PUT `hr_1min` / `hrv_5min` / `hourly` / `record_summary` | 30,743 / 59,934 / 11,310 / 10,997 B |
| 合计上传 | 16,011,657 B（6 个对象） |
| commit | **成功**，`files=6`，`record` 与 `summaryJson` 一致（`n_rr=109267`、`mean_sqi=0.955392`） |
| 端到端墙钟 | **≈ 3.2 s**（23:56:48 → 23:56:51） |

> 这次 PUT 打的是 `vite.config.ts` 里的**假 Worker API**（`CF_WEB_DEV_API=1`），它只记录
> 每个对象的字节数、不落盘。字节数与 Node 侧一致 = 「浏览器算出来的 parquet 和原生一样」。

### 8.2 看板：DuckDB-WASM 读真 parquet（`?src=local`，真数据；dev 与生产构建都验过）

| 项 | 结果 |
|---|---|
| duckdb-wasm | **v1.4.3** instantiate OK |
| `hr_1min` | **1403 行** · 11 列 |
| `daily` | **11 行** · 109 列 |
| `signal` | **10,511,250 点**（ECGL0 头里的 `nSamples`，不再走 `count(*)`） |
| 30 s 窗口解码 | **3750 点**（= 125 Hz × 30 s）· ECGL0 `decodeL0Window` **中位 7.6 ms / p95 13.5 ms**<br>（改造前 DuckDB `read_parquet` + Range 是 28.6 ms，且不再需要 Range 读） |
| 五联图五面板 | 按 grid 像素带统计非白像素：**55330 / 9417 / 9388 / 9161 / 9645**（都 > 0） |
| 夜间 HRV / 呼吸率 / 趋势 | 713×300 / 713×140 / 713×300，均有绘制；夜窗 95 个 5 min 窗、过门 71 |
| 波形 30 s | **3750 样本 · 38 个 R 峰**（≈76 bpm），Canvas 4543 个非白像素 |
| JS 异常 | 0（两页、dev 与 preview 都是 0） |

这些数字只走控制台：F12 里看 `[自检]` 日志；`window.__probe` / `window.__charts` 里有同样的 JSON，
重跑自检 `await __recheck()`。（页面顶部原来那张「链路自检」卡已经删掉 —— 顶部留给数据，日志归控制台。）

### 8.3 生产构建

```
dist/assets/ecg_core_bg-*.wasm          1.14 MiB   ← 最大文件
dist/assets/duckdb-browser-eh.worker.js 0.74 MiB
dist/assets/echarts-*.js                0.54 MiB (gzip 187 kB)
dist/assets/duckdb-*.js                 0.19 MiB
dist/assets/dashboard-*.js              0.03 MiB
dist 合计 2.7 MB · **无任何 ≥ 25 MiB 文件**
```

生产构建用 `vite preview` 在浏览器里复验过：与 dev 渲染结果一致、无异常。

### 8.4 尚未在本机验证的部分（部署后确认）

1. **`/f/assets/wasm/duckdb-eh.wasm` 真正从 R2 取** —— 本机 wrangler dev 的 R2 里还没有这个对象
   （`GET` 回 500），所以本地是 `.env.development` 指到 `/dev-wasm/` 的 node_modules 副本。
   URL 管线是同一套代码，缺的只是对象本身；上线时按 §1.2 的 `curl PUT` 传一次即可。
2. **`wrangler deploy`** 本身（我这边跑不了）。可以先跑 `wrangler deploy --dry-run` 确认
   `dist/` 不再报 `Asset too large`；文件大小这一项已在 §8.3 核过。
3. **对真 Worker 的写入**：本机 wrangler dev 实例中途下线了，所以入库是对假 Worker API 验的。
   真 Worker 的读路径（`/api/records`、`/f/*` 后缀 Range）我实测过是通的。

---

## 9. 待办

1. **wasm 补 per-table 行数导出**（`files[].rows` 目前只有 signal 有值）。
2. `ech_rr_context`（RR 上下文柱状）+ 待复核列表（P4 页）还没移植。
3. `< 1100px` 只做了 `.grid2` 堆叠，图表固定高度没做响应式。
4. `daily` 若在 R2 上仍是被截断的测试对象（本地 dev R2 曾见 3000 B 的假 parquet，
   DuckDB 报 `Footer length error`），需重新 publish 一次。
