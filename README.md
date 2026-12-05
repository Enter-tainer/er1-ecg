# er1-ecg

**让乐普 ER1 心电贴真正属于你**——浏览器打开即可直连查看实时波形、把设备变成带逐拍 RR 间期的标准蓝牙心率带、还能在自己的 Cloudflare 账号里搭一套免费、私密的长期心电与 HRV 个人看板。

**[中文](#中文) | [English](#english)**

[![CI](https://github.com/Enter-tainer/er1-ecg/actions/workflows/verify.yml/badge.svg)](https://github.com/Enter-tainer/er1-ecg/actions/workflows/verify.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> 非官方开源项目，与乐普医疗（Lepu Medical）无任何隶属或授权关系。所有计算结果仅供个人健康记录与工程研究参考，不能用于医疗诊断，详见[免责声明](#免责声明)。

---

## 中文

<p align="center">
  <img src="docs/assets/dashboard-day.png" alt="心电数据湖单日五联图与健康快照（合成演示数据）" width="100%">
</p>
<p align="center"><sub>个人心电看板 · 单日视图：心率 / HRV / 睡眠分期 / 锻炼区间同轴联动（以上及下文截图均基于 100% 合成演示数据生成）</sub></p>

### 你能用它做什么

买了一块乐普单导心电贴（ER1，125 Hz），通常只能用厂商 App 看有限的报告，也没法给 Garmin/Apple Watch/HRV 软件提供逐拍间期。**`er1-ecg`** 把整套能力拆成几块按需取用的工具：

1. **搭建自己的私人心电与 HRV 看板（数据全在自己手里）**
   * 把设备里导出的记录文件拖进网页，**大约 3 秒就在浏览器本地算完**，原始记录文件不离开你的电脑，只把压缩后的波形与统计指标存进你自己的 Cloudflare 账号（个人用量通常在免费额度内）。
   * 按 **日 / 周 / 月 / 长期趋势** 查看心率、静息 HRV（RMSSD / SDNN / DFA α1）、呼吸率变化，支持叠加 Apple Health 的夜间睡眠分期和锻炼时段。
   * 在日视图曲线上点一下任意时刻，就能立刻展开那一刻前后 30 秒的 125 Hz 原始心电波形与 R 峰位置，支持滚轮缩放。

2. **把 ER1 变成一条「带真实 RR 间期」的标准蓝牙心率带**
   * ER1 原生对外广播的标准心率服务（`0x180D`）只给每秒 1 次心率，不带 RR 间期，很多运动手表和 HRV 应用没法做深度分析。
   * 本项目实时读取 ER1 的 125 Hz 心电波形并检出每一跳 R 峰，再重新广播为标准带 RR 间期的蓝牙心率带，提供四种运行形态：
     * **iPhone App**：连接 ER1 对外广播标准心率、写入 Apple Health，并自动把睡眠分期和锻炼记录同步到你的个人看板；
     * **树莓派 / Linux（Python）**、**Android（Kotlin）**；
     * **ESP32 / nRF52 开发板（嵌入式固件）**。

3. **打开 Chrome / Edge 就能连设备，零安装**
   * 不想装任何 App 或跑命令行？用浏览器直接连上 ER1 看实时心电纸波形、调心率提醒阈值、设备对时、下载机内记录，或把本地 `.dat` 文件转成 CSV / PNG / 文本导出。
   * 手头还没有设备也可以直接用模拟模式体验完整操作流程。

4. **纯 Python 离线解码与出图**
   * 不搭网站、不连蓝牙时，用自带命令行就能把 `.dat` 记录快速解码成 CSV、SVG 波形图或标准文本。

---

### 界面预览

#### 1. 原始波形下钻与长期趋势
在单日五联图上点击任意时间点，看板按需解码该时间窗的 125 Hz 原始心电波形与 R 峰位置；配合 7 / 30 / 90 / 365 天长期趋势，观察静息 HRV 与心率变化。

<p align="center">
  <img src="docs/assets/dashboard-wave.png" alt="长期趋势与 30 秒原始心电波形解码（合成演示数据）" width="100%">
</p>

#### 2. 周 / 月多日对比
自动按有效佩戴日（每日覆盖 ≥ 12 h）汇总每周的静息心率、静息 RMSSD、夜间心率、日内波动区间（IQR）与佩戴覆盖情况，避免活动量差异干扰 HRV 对比。

<p align="center">
  <img src="docs/assets/dashboard-week.png" alt="周概览与 7 日逐日走势（合成演示数据）" width="100%">
</p>

#### 3. 浏览器直连控制台（Web Bluetooth）
Chrome / Edge 零安装直连 ER1（图中为开启 `?mock=1` 模拟设备后的实时心电效果），支持切换滤波（平滑 / 50 Hz 陷波）、心电纸网格、设备对时、读取/写入心率提醒与下载设备内记录。

<p align="center">
  <img src="docs/assets/webble-live.png" alt="WebBLE 浏览器控制台实时心电波形（模拟设备）" width="100%">
</p>

---

### 快速上手

#### 场景 A：手头没有设备，10 秒先体验一下

仓库自带一份厂商公开 SDK 提供的 47 分钟示例记录 [`webble/samples/R20210930114104.dat`](webble/samples/R20210930114104.dat)，无需任何设备就能运行：

```powershell
# 1. 启动浏览器控制台（用 Chrome / Edge 打开，地址后加 ?mock=1 可体验完整模拟设备流程，或在「记录回放」页加载内置样本）
py -3 webble/serve.py --open

# 2. 用纯 Python 离线解码示例记录并生成 SVG 波形图与 CSV（零第三方依赖）
py -3 -m er1lib replay webble/samples/R20210930114104.dat
py -3 -m er1lib plot webble/samples/R20210930114104.dat --start 10 --seconds 15 --svg out.svg --csv out.csv
```

#### 场景 B：在本地跑起个人心电看板

```powershell
# 0. 安装 Python 依赖（可选，仅第 4 步离线导入历史数据时需要）
uv sync

# 1. 编译浏览器内使用的 Rust/WASM 引擎（Windows 环境注意见下方「构建要点」）
pwsh -File rust/build-wasm.ps1

# 2. 构建前端页面
pnpm --dir cf/web install
pnpm --dir cf/web build

# 3. 初始化本地 Worker 与 D1 数据库
pnpm --dir cf/worker install
pnpm --dir cf/worker db:local

# 4. （可选）如果你本地已有 data/ 数据湖目录，可将其与 duckdb-wasm 灌入本地 R2 / D1
uv run python scripts/catalog/publish_d1.py --run-local --r2 --wasm

# 5. 启动本地看板与 Worker（默认 http://127.0.0.1:8787，Ctrl+C 退出）
pnpm --dir cf/worker dev
```

> **提示**：
> * 如果你想先用合成数据在本地看界面效果，可以跳过第 4–5 步，直接运行 `uv run python cf/web/scripts/gen_sleep_demo.py`，再执行 `pnpm --dir cf/web dev` 打开 `http://localhost:5173/?src=local`。
> * 如果需要执行第 4 步 `publish_d1.py --run-local`，请务必放在第 5 步 `pnpm --dir cf/worker dev` 之前运行（两者都会操作 `.wrangler/state`）。
> * 部署到自己的线上 Cloudflare（R2 + D1 + Workers + Cloudflare Access 登录保护）的完整 10 步说明见 [`cf/worker/README.md`](cf/worker/README.md)。

#### 场景 C：把 ER1 桥接成标准蓝牙心率带（带 RR 间期）

| 使用方式 | 适用设备 | 上手入口 |
|---|---|---|
| **iPhone App** | iPhone（iOS 16+） | 使用 [`ios/project.yml`](ios/project.yml) 生成 Xcode 工程并安装（见 [`ios/docs/INSTALL.md`](ios/docs/INSTALL.md)），支持标准 `0x180D` 广播、写入 Apple Health、同步睡眠与锻炼到看板 |
| **Python 桥** | Linux / 树莓派（或任意主机跑离线模拟） | 离线模拟：`python -m bridge.main --source mock --peripheral fake --mock-bpm 66 --duration-s 10 --dump-packets`<br>树莓派真机：`python -m bridge.main --source ble --name ER1 --peripheral bless`（详见 [`bridge/README.md`](bridge/README.md)） |
| **Android App** | Android 手机 | Kotlin 工程位于 [`bridge/android/`](bridge/android/) |
| **嵌入式硬件** | nRF52 (Zephyr) / ESP32 (ESP-IDF) | 统一 C11 核心（静态内存约 30.1 KB），构建与仿真说明见 [`bridge/firmware/README.md`](bridge/firmware/README.md) |

---

### 数据与隐私

* **零个人数据入库**：本仓库**不包含**任何个人心电、睡眠或健康记录。`data/`、`inbox/`、`out/`、`extract/`、`lab/` 以及所有 `*.dat`、`*.ecgl0`、`*.raw` 均已加入 `.gitignore`，数据只保存在你自己的本地机器或你个人名下的 Cloudflare R2 / D1 中。
* **唯一随库样本**：[`webble/samples/R20210930114104.dat`](webble/samples/R20210930114104.dat) 为设备厂商公开 SDK 随包提供的 47 分钟演示文件，仅作解码器的字节级一致性测试基准。其来源、授权与本地删除方法见 [`webble/samples/README.md`](webble/samples/README.md)。
* **安全边界与访问控制**：线上部署默认在 Cloudflare Access 之后，由 Worker 使用 WebCrypto `RS256` 二次校验 JWT（避免通过 `*.workers.dev` 绕过边缘）。安全细节与漏洞报告方式见 [`SECURITY.md`](SECURITY.md)，贡献规范与版权红线见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

---

### 技术架构与开发者指南

如果你打算修改算法、部署自己的分支或深入协议细节，下面是项目的内部组织方式：

* **为什么选这套架构**：
  * **浏览器内算完再传**：24 小时记录（约 12.10 MB / 1075 万点）在浏览器内通过 Rust/WASM 完成 `.dat` 解码、R 峰检出、L1/L2 指标与容器编码共需 **约 3 秒**，产出与原生 Rust 路径**字节级一致**。
  * **自研无损容器 [`ECGL0` v2](docs/ecgl0-format.md)**：针对单导心电的 2 阶差分残差 + R 峰旁信息上下文算术编码，14 条实测记录加权 **0.647 B/点（5.18 bit/点，比 ZSTD Parquet 省 1.93×）**；支持按任意时间窗随机解码（30 s 窗口中位 **7.6 ms**，比 DuckDB 读 Parquet 快 3.8×）。
  * **零服务端计算**：Cloudflare **R2** 作为唯一事实来源（对象自解释）；**D1** 仅保存 catalog 索引、WASM 计算的 109 列 `daily` 日表与 Apple Health 睡眠/锻炼旁路标签；**DuckDB-WASM** 在浏览器内通过支持 RFC 7233 后缀 Range 的 `/f/*` 代理直接查询 Parquet（含托管 32.66 MiB `duckdb-eh.wasm` 到 `/f/assets/wasm/`，以避开 Workers 25 MiB 单文件静态资源限制）。

```mermaid
flowchart LR
    ER1["Lepu ER1 心电贴\n125 Hz 单导 / BLE 私有服务"]

    subgraph Device["设备侧与多端实时 RR 桥"]
        WEBBLE["webble/\nWeb Bluetooth 控制台"]
        ER1LIB["er1lib/\n纯 Python 协议与 .dat 库"]
        BRIDGE["bridge/ + ios/\nPython · Android · nRF52/ESP32 · iOS"]
        HRS["标准 BLE 0x180D + RR\n手表 / 运动 App / HealthKit"]
        ER1 --> WEBBLE
        ER1 --> ER1LIB
        ER1 --> BRIDGE --> HRS
    end

    subgraph Cloud["云原生数据湖与看板 (rust/ + cf/)"]
        DAT["R*.dat 记录"]
        WASM["浏览器 Rust/WASM\n解码 · 检峰 · 指标 · daily · ECGL0/Parquet"]
        WORKER["cf/worker/\nCF Access JWT + R2 Range 代理 + D1 API"]
        R2["Cloudflare R2 (唯一事实来源)\ndata.ecgl0 · Parquet · duckdb-eh.wasm"]
        D1["Cloudflare D1\ncatalog · daily · sleep_nights · workouts"]
        WEB["cf/web/\nDuckDB-WASM + ECharts 多尺度看板"]

        DAT --> WASM -- "PUT /api/obj/*\nPOST /api/records/:rid/commit\nPOST /api/daily" --> WORKER
        BRIDGE -. "iOS HealthKit 睡眠/锻炼\nPOST /api/sleep/ingest · /api/workouts/ingest" .-> WORKER
        WORKER --> R2
        WORKER --> D1
        R2 -- "GET /f/* (RFC 7233 Range)" --> WEB
        D1 -- "GET /api/records · /api/daily · /api/sleep · /api/workouts" --> WEB
    end

    subgraph Offline["离线对拍与回刷 (不参与线上运行时)"]
        NK2["nk2/ + scripts/\n指标真值 · 离线回刷 · publish_d1.py"]
        NK2 -. "本地数据湖回灌 / 对账" .-> WORKER
    end
```

<details>
<summary>点击展开：仓库目录结构与详细技术文档索引</summary>

```text
rust/          Rust 核心库 (ecg-core)、原生 CLI (ecg-cli) 与 iOS C ABI (ecg-ffi / ecg-ingest-ffi)
cf/worker/     Cloudflare Worker：D1 catalog/daily/sleep/workouts + R2 Range 代理 + Access JWT 自校验
cf/web/        Vite + TypeScript 看板（日/周/月/趋势 + DuckDB-WASM + ECharts）与 WASM 拖拽入库页
ios/           iPhone 原生采集/RR 广播/HealthKit 同步 App（SwiftUI + ObjC + C/Rust 核心）
bridge/        跨平台实时心率 RR 桥：Python (Linux/树莓派)、Android (Kotlin)、nRF52/ESP32 (C11 固件)
webble/        零构建 Web Bluetooth 设备控制台 + 模拟设备 + 官方 demo 样本
er1lib/        纯 Python BLE 协议解析与 .dat 编解码库
nk2/           离线指标口径契约（SPEC.md / metrics.py）与 daily 对拍参考实现（不参与线上运行时）
scripts/       本地数据湖向 D1 / R2 的发布与验证脚本（publish_d1.py）
docs/          架构契约、BLE 协议、ECGL0 容器规格、daily 对拍契约与预览图资产
```

| 文档 | 内容 |
|---|---|
| [`docs/cloud-native-plan.md`](docs/cloud-native-plan.md) | 云原生架构共享契约：R2 目录布局、D1 schema、Worker API 与编码参数 |
| [`docs/ecgl0-format.md`](docs/ecgl0-format.md) | `ECGL0` v2 无损波形容器定版规格（随码文档见 [`rust/ecg-core/src/l0/README.md`](rust/ecg-core/src/l0/README.md)） |
| [`docs/ble-protocol.md`](docs/ble-protocol.md) | ER1 BLE 空中协议完整逆向：帧结构、CRC-8、17 条命令、实时流与文件下载 |
| [`docs/er1lib.md`](docs/er1lib.md) | Python 协议库说明、`.dat` 差分格式与传输层细节 |
| [`docs/daily-rust-contract.md`](docs/daily-rust-contract.md) | 浏览器 WASM 109 列 `daily` 表与 Rust↔Python 对拍契约 |
| [`nk2/SPEC.md`](nk2/SPEC.md) | L0/L1/L2 数据湖表结构与 [`nk2/pipeline/metrics.py`](nk2/pipeline/metrics.py) 指标口径 |
| [`ios/SPEC.md`](ios/SPEC.md) | iOS RR 桥协议/状态机/C 核心 API 契约（验收流程见 [`ios/docs/ACCEPTANCE.md`](ios/docs/ACCEPTANCE.md)） |
| 各模块 README | [`rust/`](rust/README.md) · [`cf/worker/`](cf/worker/README.md) · [`cf/web/`](cf/web/README.md) · [`bridge/`](bridge/README.md) · [`bridge/firmware/`](bridge/firmware/README.md) · [`webble/`](webble/README.md) · [`er1lib/`](er1lib/README.md) · [`nk2/`](nk2/README.md) |

</details>

### 验证

CI（[`.github/workflows/verify.yml`](.github/workflows/verify.yml)）在每次推送与 PR 上运行以下检查，本地可直接复跑：

```powershell
# 1. Rust：解码 / 逐点 ADC / 峰值 golden / RR / 指标 / ECGL0 / Parquet 契约 + wasm32 交叉编译
cargo test --release --manifest-path rust/Cargo.toml
cargo build --release --manifest-path rust/Cargo.toml -p ecg-core --target wasm32-unknown-unknown

# 2. Worker：CF Access JWT (38 用例) + 睡眠夜 (111 用例) + 锻炼接口单测 + typecheck
pnpm --dir cf/worker test
pnpm --dir cf/worker typecheck

# 3. 前端：手势平移 + 锻炼标注测试 + typecheck + 构建（CI 同时校验禁用原生 <select> 及 dist 单文件 < 25 MiB）
pnpm --dir cf/web test
pnpm --dir cf/web typecheck
pnpm --dir cf/web build
```

macOS 与设备侧专项测试：

```bash
# iOS 锻炼同步状态机（macOS，与 CI ios_workout_state 任务一致）
swiftc ios/app/WorkoutSyncState.swift ios/tests/workout-sync/main.swift -o /tmp/workout-state-test && /tmp/workout-state-test

# WebBLE 协议核心与模拟设备端到端测试 / Python 桥单测 (71 用例) / 嵌入式 C11 主机单测 (44 项检查)
node webble/test_core.mjs
node webble/test_integration.mjs
uv run python -m unittest discover -s bridge/tests -t .
clang -std=c11 -O2 -I bridge/firmware/core bridge/firmware/core/er1_proto.c bridge/firmware/core/er1_dsp.c bridge/firmware/core/er1_bridge.c bridge/firmware/host_test/test_core.c -o test_core && ./test_core
```

> 依赖私有 `data/` 的离线全量对账与真实 Cloudflare 环境冒烟（`pnpm --dir cf/worker smoke`）需在本地自备数据或配置环境中运行。

### 构建要点（Windows）

[`rust/build-wasm.ps1`](rust/build-wasm.ps1) 已内置处理以下两个本机常见问题；手动执行 `cargo` 时请留意：

1. **`%TEMP%` 不可写导致 `cl.exe` 报 `C1083`**：将 `TMP` / `TEMP` 指向仓库内临时目录（如 `$env:TMP = "$PWD\.tmp\rusttmp"; $env:TEMP = $env:TMP`）。
2. **交叉编译 `wasm32` 需要支持 wasm 目标的 `clang`**：`zstd-sys` 的 C 后端交叉编译需设置 `$env:CC = "clang"; $env:AR = "llvm-ar"`。

---

### 免责声明

* **不是医疗器械，不做医疗诊断。** 本项目的全部输出（心率、RR 间期、HRV、呼吸率、睡眠叠加、事件与异位标记）均属于**未经临床验证的软件计算结果**，绝不能用于任何医疗诊断、治疗或临床决策。身体不适请及时就医，以医院专业设备与医生诊断为准。
* **非官方、无授权。** 与乐普医疗无任何隶属、合作或授权关系。[`docs/ble-protocol.md`](docs/ble-protocol.md) 中的协议说明源于对个人所购设备的互操作性观察与公开 SDK 对照，不包含厂商任何源码或版权资源。
* **风险自担。** 使用本项目可能影响设备保修；对设备、数据或健康造成的后果均由使用者自行承担。

### License

[MIT](LICENSE)

---

## English

**Take full ownership of your Lepu ER1 single-lead ECG patch (125 Hz)**: stream live ECG straight in your browser, turn the patch into a standard BLE Heart Rate strap with beat-to-beat RR intervals, or host your own private, zero-server-compute ECG & HRV dashboard on Cloudflare.

> Unofficial and unaffiliated with Lepu Medical. Protocol documentation is strictly for **interoperability**. Everything here is unvalidated software output and must not be used for medical diagnosis or treatment. See [Disclaimer](#免责声明).

<p align="center">
  <img src="docs/assets/dashboard-day.png" alt="Personal ECG Dashboard Day View (100% synthetic demo data)" width="100%">
</p>
<p align="center"><sub>Personal ECG Dashboard (Day view): synchronized HR, HRV, respiration, sleep stages, and workout overlays — generated from 100% synthetic demo data.</sub></p>

### What You Can Do

* **Host a private, zero-cost-tier ECG & HRV data lake**: Drop `.dat` recordings into the browser upload page. A Rust/WASM pipeline decodes, detects R-peaks, derives metrics, and compresses the raw waveform locally in **~3 s** for a 24 h recording (12.10 MB / 10.75M samples) — **raw `.dat` files are never uploaded**. View **Day / Week / Month / Trend** scales backed by your own Cloudflare R2 + D1 + DuckDB-WASM, with optional Apple Health sleep & workout overlays and click-to-inspect 30 s raw 125 Hz ECG waveforms.
* **Broadcast standard BLE Heart Rate + RR intervals (`0x180D / 0x2A37`)**: ER1's stock `0x180D` profile emits 1 Hz HR without RR intervals (`flags=0x06`). Our bridges poll the proprietary 125 Hz stream at 200 ms and re-broadcast standard RR-enabled HR packets (`flags=0x16`) on **iPhone (`ios/`, with Apple Health write & sleep/workout sync)**, **Linux/Raspberry Pi (`bridge/`)**, **Android (`bridge/android/`)**, and **nRF52 / ESP32 (`bridge/firmware/`, ~30.1 KB static RAM in C11)**.
* **Connect straight from Chrome or Edge (zero install)**: Use [`webble/`](webble/README.md) to view live ECG traces, configure HR vibration alerts, sync device time, download stored `.dat` files, and export CSV / PNG / vendor-compatible `.txt` — or append `?mock=1` to try the full workflow without hardware.
* **Decode `.dat` files offline in pure Python**: [`er1lib/`](er1lib/README.md) parses and exports ER1 recordings to CSV, SVG, and text with zero third-party dependencies.

<p align="center">
  <img src="docs/assets/dashboard-wave.png" alt="30s raw 125 Hz ECG waveform decoded on demand from ECGL0" width="49%">
  <img src="docs/assets/webble-live.png" alt="WebBLE browser console live ECG trace (mock mode)" width="49%">
</p>

### Quick Start

**Try without hardware (10 seconds):**

```powershell
# Launch WebBLE console in Chrome/Edge (use ?mock=1 for live device simulation or load the bundled 47-min sample)
py -3 webble/serve.py --open

# Pure-Python offline decoding & SVG/CSV export
py -3 -m er1lib replay webble/samples/R20210930114104.dat
py -3 -m er1lib plot webble/samples/R20210930114104.dat --start 10 --seconds 15 --svg out.svg --csv out.csv
```

**Run the dashboard locally (`rust/` + `cf/`):**

```powershell
pwsh -File rust/build-wasm.ps1            # Build ecg-core WASM (Windows: CC=clang, AR=llvm-ar)
pnpm --dir cf/web install; pnpm --dir cf/web build
pnpm --dir cf/worker install; pnpm --dir cf/worker db:local
# Optional (synthetic demo data for UI preview without Worker): uv run python cf/web/scripts/gen_sleep_demo.py
pnpm --dir cf/worker dev                  # Local Worker at http://127.0.0.1:8787
```

**Run the BLE RR bridge (mock / Linux BlueZ):**

```bash
python -m bridge.main --source mock --peripheral fake --mock-bpm 66 --duration-s 10 --dump-packets
python -m bridge.main --source ble --name ER1 --peripheral bless --log-level INFO
```

### Architecture & Verification

* **Cloud-Native Lake (`rust/` + `cf/`)**: Custom lossless [`ECGL0` v2](docs/ecgl0-format.md) waveform container (**0.647 B/sample**, 1.93× smaller than ZSTD Parquet, **7.6 ms** median 30 s window decode), Parquet L1/L2 layers on **R2** (single source of truth), **D1** catalog + 109-column `daily` aggregates + HealthKit sleep/workout sidecars, `/f/*` RFC 7233 suffix Range proxy (also serving the 32.66 MiB `duckdb-eh.wasm` under `/f/assets/wasm/` to stay within Workers' 25 MiB static asset limit), and WebCrypto `RS256` Cloudflare Access JWT verification.
* **Offline Oracle (`nk2/` + `scripts/`)**: Reference metric formulas ([`nk2/SPEC.md`](nk2/SPEC.md), [`nk2/pipeline/metrics.py`](nk2/pipeline/metrics.py)) and local D1/R2 seeding ([`scripts/catalog/publish_d1.py`](scripts/catalog/publish_d1.py)); not part of runtime.
* **Run CI checks locally** ([`.github/workflows/verify.yml`](.github/workflows/verify.yml)):
  ```powershell
  cargo test --release --manifest-path rust/Cargo.toml
  cargo build --release --manifest-path rust/Cargo.toml -p ecg-core --target wasm32-unknown-unknown
  pnpm --dir cf/worker test; pnpm --dir cf/worker typecheck
  pnpm --dir cf/web test; pnpm --dir cf/web typecheck; pnpm --dir cf/web build
  ```

### Privacy, Security & License

No personal ECG or health data is committed (`data/`, `inbox/`, `out/`, `extract/`, `lab/`, `*.dat`, `*.ecgl0`, `*.raw` are gitignored). The only `.dat` file in the repository is the public vendor SDK demo [`webble/samples/R20210930114104.dat`](webble/samples/R20210930114104.dat) used as a byte-level conformance fixture (see [`webble/samples/README.md`](webble/samples/README.md)). See [`SECURITY.md`](SECURITY.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md).

[MIT](LICENSE)
