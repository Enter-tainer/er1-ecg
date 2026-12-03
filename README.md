# er1-ecg

**[中文](#中文) | [English](#english)**

[![CI](https://github.com/Enter-tainer/er1-ecg/actions/workflows/verify.yml/badge.svg)](https://github.com/Enter-tainer/er1-ecg/actions/workflows/verify.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> 非官方项目，与乐普医疗（Lepu Medical）无隶属或授权关系。
> 协议文档仅用于**互操作性**（让自己的设备/软件与自己的记录仪互通），见[免责声明](#免责声明)。

---

## 中文

把一台消费级单导心电记录仪（乐普 ER1，125 Hz / 单导）的数据，从设备里取出来，
做成可长期累积、可查询、可看板化的个人数据湖。

分三块，**可以独立使用**：

| 目录 | 内容 | 形态 |
|---|---|---|
| `er1lib/`、`bridge/`、`webble/` | 设备侧：BLE 协议、`.dat` 解码、实时心率桥 | Python / 浏览器 JS |
| `nk2/`、`scripts/` | **离线 backfill / 数据契约**：daily 重算、Rust↔Python 对拍、catalog/D1 发布。**不参与运行时** | Python + DuckDB |
| `rust/`、`cf/` | **云原生形态**：浏览器里 Rust/WASM 算完（L0→ECGL0、其余 parquet）→ Worker 收上传 → R2 存数据 / D1 存索引 → 看板 | Rust→WASM + Cloudflare |

### 云原生形态（`rust/` + `cf/`）

```
线缆拷 .dat ─拖进网页─► 浏览器 Rust/WASM  ──PUT──►  Worker ──► R2（唯一事实来源）
                        解码 / 检峰 / 算指标              └──► D1（catalog 索引，几千行）
                        L0→ECGL0 + 5 张 parquet                            │
看板 ◄── ECGL0 窗口解码 + DuckDB-WASM 读 parquet ──► /f/* Range 代理 ◄──────┘
          ECharts 出图
```

* **原始 `.dat` 不上传**：浏览器里算完只传编码结果和索引。
* **R2 = 唯一事实来源**：对象自解释，不依赖外部状态；换方案或纯本地 DuckDB 都能直接读。
* **L0 波形用自研 ECGL0 容器**（`data/signal/.../data.ecgl0`）：ADC 列在 parquet 里已近乎
  不可压（1.27 B/点），ECGL0 用模型化算术编码做到 **0.63~0.69 B/点（≈1.9×）**，
  并且能直接解码任意窗口（30 s 中位 **7.6 ms**，比 DuckDB 查 parquet 的 28.6 ms 快 3.8×）。
  events 与 4 张 metrics 仍用 parquet（要 SQL 聚合、体积小）。
* **D1 = 纯 catalog**：只回答"哪里有数据、怎么解读"，不随数据量增长。
* **SQL 在浏览器里跑**：服务端零 CPU，只做字节转发与鉴权。
* **CF Access 鉴权**：Worker 用 WebCrypto 自校验 Access JWT（不是只依赖边缘）。

一条 24 小时记录（12.10 MB（11.54 MiB） `.dat` / 1075 万采样）在浏览器里：解码 87 ms + 检峰 1.9 s +
编码 0.7 s（L0 7.03 MB + 5 张 parquet），端到端入库 **约 3 秒**，产出与原生路径**字节级相同**。

契约、目录布局、编码参数、指标范围、已知缺口都在
**[`docs/cloud-native-plan.md`](docs/cloud-native-plan.md)**。

### 本地跑起来

```powershell
# 0. Python 依赖
uv sync

# 1. 构建 wasm（缺则构建；Windows 需能出 wasm 的 clang，见文末）
pwsh -File rust/build-wasm.ps1

# 2. 构建前端
pnpm --dir cf/web install
pnpm --dir cf/web build

# 3. 建本地 D1 表（幂等）
pnpm --dir cf/worker install
pnpm --dir cf/worker db:local

# 4. 灌本地 R2 + D1（离线 backfill，数据来自 data/；signal 层 ECGL0 由浏览器/Rust 直出）
uv run python scripts/catalog/publish_d1.py --run-local --r2 --wasm

# 5. 起 Worker（Ctrl+C 退出）
pnpm --dir cf/worker dev
```

`publish_d1.py` 的完整用法（`--verify` / `--run-local` / `--run-remote` / `--wasm`）见
[`cf/worker/README.md`](cf/worker/README.md) §5。

> 顺序有讲究：灌数据用 `wrangler r2 object put` 写 `.wrangler/state`，
> 不能和正在运行的 `wrangler dev` 并发，所以第 4 步必须在第 5 步之前。

第 4 步需要你**自己的** `data/` 目录（本仓库不提供，见[数据与隐私](#数据与隐私)）。
只想跑测试和看前端，跳过 4 即可。

### 验证

CI（[`.github/workflows/verify.yml`](.github/workflows/verify.yml)）跑的就是下面这些，本地可直接复跑：

```powershell
# Rust：解码 / adc 逐点 / 峰值 golden / RR / 指标 / parquet 契约（约 130 个测试）+ wasm32 交叉编译
cargo test --release --manifest-path rust/Cargo.toml

# 前端：typecheck + build（证明 wasm 产物被正确消费、dist 无 >25 MiB 单文件）
pnpm --dir cf/web typecheck
pnpm --dir cf/web build

# Worker：CF Access JWT 鉴权 38 个用例（安全边界）+ typecheck
pnpm --dir cf/worker test:auth
pnpm --dir cf/worker typecheck
```

依赖 `data/`、`Downloads/*.dat` 的离线对账（Rust 产出 vs Python 数据湖逐列/逐点、
wasm vs 原生全表数值一致）和 Worker/浏览器 e2e 探针是一次性脚本，未随仓库公开。

### 仓库结构

```
rust/          解码 / R 峰 / RR / 指标 / ECGL0 编解码 / parquet 契约（核心，约 130 个测试）
cf/worker/     Cloudflare Worker：D1 catalog + R2 Range 代理 + Access JWT 自校验
cf/web/        ECharts 看板 + DuckDB-WASM + 浏览器内上传流水线
ios/           原生 iOS 采集/上传/HealthKit（Objective-C + Swift，C 核心）
bridge/        实时心率桥：Python / Android / ESP32 / nRF52 / 浏览器
webble/        纯浏览器版设备客户端（Web Bluetooth）+ 模拟设备
er1lib/        纯 Python 的 BLE 协议与 .dat 解码库
nk2/           离线指标流水线（L0→L1→L2）与数据契约
scripts/       catalog 发布、D1 生成
docs/          架构契约 / BLE 协议 / 数据格式
```

### 文档

| 文档 | 内容 |
|---|---|
| [`docs/cloud-native-plan.md`](docs/cloud-native-plan.md) | 云原生改造的唯一共享契约：R2 目录、D1 schema、API、编码参数 |
| [`docs/ble-protocol.md`](docs/ble-protocol.md) | ER1 BLE 协议：帧格式、CRC、命令表、实时流、文件下载 |
| [`docs/er1lib.md`](docs/er1lib.md) | Python 实现说明、`.dat` 文件格式、真机联调 checklist |
| [`docs/ecgl0-format.md`](docs/ecgl0-format.md) | ECGL0 波形容器 v2 定版规格 |
| [`docs/daily-rust-contract.md`](docs/daily-rust-contract.md) | Rust↔Python 的 daily 指标对拍契约 |

### 数据与隐私

本仓库**不包含**任何个人心电记录。`data/`、`inbox/`、`out/`、`extract/`、`lab/`
（`*.dat`、`*.ecgl0`）都在 `.gitignore` 里，只在你自己机器上。

唯一的例外是 [`webble/samples/`](webble/samples/) 下的一个**厂商 SDK 自带 demo 记录**，
用作解码器的字节级一致性测试基准，来源与许可见该目录的 README。

### 构建要点（Windows）

两个本机坑，脚本里已处理，手动跑时要自己设：

1. **`%TEMP%` 写不了** → MSVC 的 `cl.exe` 报 `C1083`。把 `TMP`/`TEMP` 指到仓库内目录。
2. **wasm 需要能出 wasm 的 clang** → `zstd` 的 C 后端交叉编译到 `wasm32` 用它。
   ```powershell
   $env:CC = "clang"; $env:AR = "llvm-ar"
   pwsh -File rust/build-wasm.ps1
   ```

细节见 [`rust/README.md`](rust/README.md)、[`cf/worker/README.md`](cf/worker/README.md)、
[`cf/web/README.md`](cf/web/README.md)。

### 免责声明

* **不是医疗器械，不做诊断。** 本项目的全部产出（心率、RR、HRV、睡眠、事件标记）
  都是**未经临床验证的软件计算结果**，不能用于任何医疗决策、诊断或治疗。
  身体不适请就医，以医院设备和医生判断为准。
* **非官方、无授权。** 与乐普医疗无任何隶属关系。`docs/ble-protocol.md` 中的协议事实来自
  对自己所购设备的互操作观察，目的是让自己能读自己的数据，不含对方任何源码或资源。
* **自担风险。** 使用本项目可能影响设备保修；对设备、数据或健康造成的后果由使用者自负。

### License

[MIT](LICENSE)

---

## English

Unofficial tooling for the **Lepu ER1** single-lead ECG patch (125 Hz, single lead):
pull the recordings off the device, build a queryable data lake, and render a dashboard.

Unofficial and unaffiliated with Lepu Medical. Protocol notes are for **interoperability only**.

Three independent layers:

* **Device side** — `er1lib/` (Python BLE + `.dat` decoder), `webble/` (Web Bluetooth client),
  `bridge/` (real-time heart-rate bridge for Python / Android / ESP32 / nRF52).
* **Offline pipeline** — `nk2/` and `scripts/`: metric backfill, Rust↔Python reconciliation,
  D1 catalog publishing.
* **Cloud-native** — `rust/` compiled to WASM runs decoding, R-peak detection, metrics and
  encoding **in the browser**; a Cloudflare Worker stores the result in R2 (source of truth)
  and a D1 catalog; the dashboard reads parquet with DuckDB-WASM.

A 24 h recording (12.1 MB, 10.75 M samples) is ingested end-to-end in ~3 s in the browser,
byte-identical to the native path. The self-designed **ECGL0** container stores the raw
waveform at **0.63–0.69 bytes/sample (≈1.9× denser than parquet)** and supports arbitrary
window decoding in **7.6 ms** (median, 30 s).

**Not a medical device.** Everything here is unvalidated software output and must not be
used for diagnosis or treatment.

See [`docs/cloud-native-plan.md`](docs/cloud-native-plan.md) for the architecture contract,
[`docs/ble-protocol.md`](docs/ble-protocol.md) for the protocol.

[MIT](LICENSE)
