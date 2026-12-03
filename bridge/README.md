# ER1 RR 增强桥（bridge/）

ER1 心率带**原生广播**的 `0x180D / 0x2A37` 只有 1 Hz 心率、**不带 RR 间期**
（实测 `flags=0x06`，见 `设计记录（未随仓库公开）` §0）。而 HRV、跑步动态、
部分运动手表需要 `0x2A37` 的 RR-Interval 字段才能算 RMSSD/触地时间等。

本目录实现一个**外部桥**：

```
ER1 (私有 service 14839ac4-…)
   │  ① bleak 作为 central 连接，200 ms 轮询 GET_RT_DATA(0x03/0x7D)
   ▼
125 Hz 波形（每块 ~128 样本 ≈ 1 s） + hr/sysFlag/battery
   │  ② Pan–Tompkins 变体找 R 峰（5–25 Hz 带通 → 微分平方 → 120 ms 积分 → 自适应阈值 → 抛物线插值）
   ▼
逐拍 RR（ms，含信号质量门控与生理范围过滤）
   │  ③ bless 作为 GATT server（Linux/BlueZ）广播标准 0x180D
   ▼
0x2A37 通知：flags=0x16，HR(uint8) + RR(uint16, 1/1024 s)
   → HRV / 跑步动态客户端（手表、nRF Connect、GoldenCheetah…）
```

不改造固件、不写 ER1、不占用厂商 App 的鉴权通道；ER1 侧只做**只读**轮询。

## 1. 文件

| 文件 | 作用 |
| --- | --- |
| `er1_central.py` | bleak central：扫描/连接 ER1、`FrameParser` 拆帧、`GET_RT_DATA` 轮询、转 `RtChunk`；`IndexAligner` 处理块间重叠/重复/缺口；`MockCentral`/`ReplayCentral` 供离线自测 |
| `rpeak.py` | R 峰检测（离线 `detect_rpeaks` + 流式 `RPeakDetector`）、噪声门控、RR→HR、`hrv_metrics` |
| `hr_peripheral.py` | `0x2A37` 组包/解包、`BlessPeripheral`（bless/BlueZ GATT server）、`FakePeripheral`（单测用） |
| `main.py` | 桥主程序：会话管理、降级策略、重连、统计、CLI |
| `subscriber.py` | **验收工具**：当客户端订阅 `0x2A37`，打印 HR/RR/RMSSD（可在 Windows 上跑） |
| `synth_ecg.py` | 合成 125 Hz 心电（带真值 R 峰），单测/演示用 |
| `tests/` | 71 个 unittest（不发一帧 BLE，全部 mock/合成/仓库内抓包） |

## 2. 平台与依赖

| 角色 | 需要什么 | 能在哪跑 |
| --- | --- | --- |
| central（连 ER1、拿波形） | `bleak` | Linux / 树莓派 / Windows / macOS 都能 |
| peripheral（广播 0x180D） | `bless` + BlueZ（D-Bus） | **仅 Linux**（BlueZ ≥ 5.55，推荐 ≥ 5.65）。Windows/macOS 的 bless 后端本项目**未验证**，Windows 实测连 `import bless` 都失败（缺 `bleak_winrt`），所以桥整体只在 Linux/树莓派上真跑。 |
| 运行本仓库自测 | `numpy` + `scipy`（项目 venv 已有），无需 BLE | Windows 也可以 |

> 因此在 Windows 上能做的：`python -m bridge.main --peripheral fake`（**全链路逻辑**：mock/replay 波形 → R 峰 → RR → 0x2A37 字节）+ 全部单测。
> 不能做的：真广播。给 `--peripheral bless` 会以退出码 2 失败并给出原因（这是预期行为，不是 bug）。

### 安装（树莓派 / Linux）

```bash
# 系统侧：BlueZ + Python 依赖（示例 Debian/Raspberry Pi OS）
sudo apt update && sudo apt install -y bluetooth bluez python3-venv libglib2.0-dev
sudo systemctl enable --now bluetooth

# 让运行用户能用 D-Bus 上的 BlueZ（推荐建组而不是跑 root）
sudo usermod -aG bluetooth "$USER"     # 重新登录生效

python3 -m venv ~/er1bridge-venv
~/er1bridge-venv/bin/pip install -U pip
~/er1bridge-venv/bin/pip install bleak numpy scipy 'bless==0.2.6'

# 仓库存放在同一台机器上时，直接用它（er1lib 需要能 import）
cd <repo>            # 本仓库根目录，含 er1lib/ 与 bridge/
~/er1bridge-venv/bin/python -m bridge.main --source mock --peripheral fake --duration-s 5   # 冒烟
```

* `bless` 0.2.6 的 BlueZ 后端是按 bleak 0.22 的私有 API 写的（`bleak.backends.bluezdbus.*`）。若 BlueZ 后端 import 报错，锁 `bleak==0.22.3`：
  `pip install 'bleak==0.22.3' 'bless==0.2.6'`。
* 本项目**不改**仓库根的 `pyproject.toml` 依赖；这些包只装在部署环境/venv 里。
* 开发机（Windows）跑测试用仓库自带的 uv 环境即可：`uv run python -m unittest discover -s bridge/tests -t .`

## 3. 运行

```bash
# 0) 无 BLE 的端到端演示（默认假外设，打印每条 0x2A37 负载）
python -m bridge.main --source mock --peripheral fake --mock-bpm 66 --duration-s 10 --dump-packets

# 1) 回放仓库里的抓包（只有 3 个样本，主要验证拆帧链路）
python -m bridge.main --source replay --replay er1lib/samples/demo_capture.bin --peripheral fake

# 2) 真机：连 ER1（按名字扫描），本机广播 0x180D
python -m bridge.main --source ble --name ER1 --peripheral bless --log-level INFO

# 3) 真机 + 指定地址 + 指定广播适配器 + 兼容模式（每条通知只放 1 个 RR）
python -m bridge.main --source ble --address AA:BB:CC:DD:EE:FF --peripheral bless --adapter hci0

# 4) 只发 HR 不发 RR（对照实验/客户端兼容排查）
python -m bridge.main --source ble --peripheral bless --disable-rr

# 5) 看所有参数
python -m bridge.main --help
```

### 关键参数

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--source` | `ble` | `ble` / `mock` / `replay` |
| `--peripheral` | `bless` | `bless`（真广播）/ `fake`（打印解码）/ `none` |
| `--poll-interval` | `0.2` | 轮询 `GET_RT_DATA` 的周期（App 实测 200 ms） |
| `--min-rr-ms/--max-rr-ms` | `300/2000` | 生理范围（300 ms≈200 bpm，2000 ms=30 bpm），范围外丢弃 |
| `--noise-gate-ratio` | `4.5` | 噪声门控：包络 `p99/median` 低于此值判"信号不可用"→ **宁可不发 RR**。真 ECG≈10、合成干净≈460、纯噪声≈4.0–4.2 |
| `--wave-timeout-s` | `3.0` | 多久没收到**有效波形**就降级成 HR-only |
| `--no-peak-timeout-s` | `5.0` | 多久没算出新 RR 就降级成 HR-only |
| `--hr-only-interval-s` | `1.0` | 降级模式下 HR-only 通知的最小间隔 |
| `--rr-per-packet` | `1` | 每条 `0x2A37` 放几个 RR（1 = 最兼容，见 §6） |
| `--server-name` | `ER1-RR-Bridge` | 广播名（**必须 ASCII**，见 §6） |
| `--duration-s` | 无 | 跑多少秒后自动退出（自测/定时任务用） |
| `--dump-packets` | off | 每条通知打印解码后的 flags/HR/RR（排查用） |
| `--log-level` | `INFO` | `DEBUG` 会打印每块的样本数与检测统计 |

### systemd 常驻（树莓派）

`/etc/systemd/system/er1-rr-bridge.service`：

```ini
[Unit]
Description=ER1 RR bridge (0x180D/0x2A37 re-broadcast)
After=bluetooth.service
Requires=bluetooth.service

[Service]
Type=simple
User=pi
WorkingDirectory=/home/pi/lepu
ExecStart=/home/pi/er1bridge-venv/bin/python -m bridge.main \
    --source ble --name ER1 --peripheral bless --log-level INFO
Restart=always
RestartSec=5
# 让子进程能访问系统 D-Bus（BlueZ）
Environment=DBUS_SYSTEM_BUS_ADDRESS=unix:path=/var/run/dbus/system_bus_socket

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now er1-rr-bridge
journalctl -u er1-rr-bridge -f        # 日志里每分钟一条统计
```

退出时会打印一行 JSON 摘要（`chunks/rr_notified/hrv/last_mode/...`），journal 里可直接 grep。

## 4. 验收（怎么证明"客户端真的拿到 RR 了"）

**A. 手机 nRF Connect**（最快，2 分钟）

1. 树莓派上跑桥：`python -m bridge.main --source ble --name ER1 --peripheral bless`
2. 手机 nRF Connect → SCANNER → 找到 **ER1-RR-Bridge**（服务里应有 `0x180D`）→ CONNECT
3. 展开 `Heart Rate Service` → `Heart Rate Measurement` → 点 **⋮ → Subscribe**（三个箭头图标）
4. 看 Value：形如 `16 3D 68 03`（flags=0x16、HR=61、RR=0x0368=872/1024 s≈851.6 ms）。
   nRF Connect 的字段解释里会显示 **RR-Interval**；数值应随心跳每 ~1 s 变一次。
5. 判定标准：连续 20 条里 RR 条数 ≥ 15，且 RR 均值 ≈ `60000/HR`（±5%）。

**B. 另一台电脑用 bleak 订阅**（可留证据/算 HRV）

```bash
# 在另一台电脑上（Windows 也行）：
uv run --with bleak python -m bridge.subscriber --scan                # 列出设备，★ 是有 0x180D 的
uv run --with bleak python -m bridge.subscriber --name ER1-RR-Bridge --seconds 30
```

输出每条通知的 `flags/HR/contact/RR`，末尾给 `RR 条数 / RR 均值 / RMSSD / SDNN / PNN50`。
**一条 RR 都没有**时脚本会提示：说明桥在 HR-only 降级，去看桥端日志的 `mode` 和 `detector` 统计。

**C. 手表/码表**（Garmin/Coros/ Polar 等）

设备以"心率传感器"方式配对 `ER1-RR-Bridge`（它广播 `0x180D` + `0x2A38=0x01 胸带`）。
若设备只认"广播包里的 0x180D"而忽略名字，也应在扫描列表出现。注意：**advertising 里只有
0x180D，没有 Appearance**（见 §6），个别客户端可能把它显示成"未命名传感器"。

## 5. 自测（不需要任何 BLE）

```bash
# 全部单测（Windows/Linux 均可，约 6 s）
uv run python -m unittest discover -s bridge/tests -t . -v

# 合成心电自检（真值已知）
uv run python -m bridge.synth_ecg
```

覆盖：`0x2A37` 字节级 flags/RR 编码(u8/u16/能量/多条 RR/非法值)、`demo_capture.bin` 拆帧与
逐字节喂帧、`RtData→RtChunk`（含 `0x7FFF` 无效哨兵→NaN）、对齐器四种块关系、R 峰精度
（合成真值 + 真实心电样本 + 纯噪声零误检）、流式与离线一致性、降级/缺口/重连生命周期、
CLI 参数解析、bless 不可用时干净报错。

## 6. 已知偏差与限制（重要，别踩）

1. **`0x2A37` 多加了 `read` 属性**。HRS 规范里该 characteristic 的必选属性只有 `Notify`
   （"Properties not listed as Mandatory or Optional are Excluded"，见
   [HRS v1.0 §3](https://www.bluetooth.com/wp-content/uploads/Files/Specification/HTML/HRS_v1.0/out/en/index-en.html)）。
   加 `read` 是为了部分工具/客户端能直接读一次初值，属于**对规范的偏离**；严格合规的客户端
   不受影响，但如果要拿去认证，必须去掉（`hr_peripheral.py:429` 处 `props_notify_read` 去掉
   `GATTCharacteristicProperties.read` 即可）。
2. **advertising 只带 0x180D**。bless 0.2.6 只把"第一个 service 的 UUID"放进广播
   （`bless/backends/bluezdbus/dbus/application.py:169` 注释 *Only add the first UUID*），
   所以 `0x180D` 必须**先** `add_new_service`（代码里已保证）。 Appearance/厂商数据放不进去。
3. **广播名必须 ASCII**。bless 用服务名生成 D-Bus 路径并剥掉非 `[A-Za-z0-9_]` 字符
   （中文名会导致路径冲突/注册失败）。
4. **同一适配器同时 central+peripheral**：ER1 连接与广播都在 `hci0` 上时，个别适配器/驱动
   会互相干扰（连接事件挤占广播）。稳的做法是两个适配器（`--adapter hci1` 给广播），
   但 `bleak` 侧选适配器能力有限（默认走系统默认适配器）——**未在真机验证**，见报告风险表。
5. **RR 精度硬上限**：波形 125 Hz（8 ms/样本）。检测器做抛物线插值后，合成数据 MAE ≈0.2 ms
   （干净）/≈1 ms（0.1 mV 噪声），但真实运动噪声下的抖动会更大；`0x2A37` 本身还有
   1/1024 s ≈0.98 ms 的量化。**RMSSD 的绝对误差在真实场景下尚未验证**（没有真机 RR 参考）。
6. **延迟**：逐拍 RR 要等"该拍之后再收 200 ms 上下文"才输出，加上块到达间隔（真机 ~1 s/块、
   App 200 ms 轮询时块更碎），端到端 PPT（峰到通知）约 **0.3–1.2 s**（实测见报告表）。
7. **`0x2A37` 初值** 为 `04 00`（未接触、HR=0），客户端连上后最多 1 s 内会被真实值覆盖。
8. **不做"R 峰优先"的另一条路**：固件 `sysFlag.rFlag` 是 1 s 级标志位，无法给出逐拍 RR，
   只能做质量门控。论证见 `设计记录（未随仓库公开）`。

## 7. 排错

| 现象 | 原因 / 处理 |
| --- | --- |
| `peripheral 不可用：无法 import bless…`（退出码 2） | 不在 Linux，或没装 bless。Windows 上这是预期；真部署按 §2 装 |
| `central 不可用：未安装 bleak…`（退出码 2） | `pip install bleak`，或用 `--source mock/replay` 演练 |
| 日志 `central 连接失败` 反复重试 | ER1 没开机/被手机 App 占着/名字不对（`--name`）。只有 `CentralUnavailableError` 才会退出，其它错误会指数退避重连 |
| 客户端连上但**没有 RR** | 看桥日志 `mode`：`hr_only` = 没有可用波形（`--poll-interval` 太慢、ER1 的 waveSwitch 关了、信号差）。用 `--dump-packets` 确认桥自己有没有 RR |
| RR 抖动大/明显错拍 | 提高门控：`--noise-gate-ratio` 调高（默认 4.5）；确认 ER1 电极贴合；`--min-rr-ms/--max-rr-ms` 收紧 |
| 客户端看不到设备 | 广播名含非 ASCII；适配器不支持 LE advertising；BlueZ 5.63/5.64 的 `LEAdvertisingManager1` 有已知问题（bless 源码注释提到），换 5.65+ |
| `Failed to register advertisement` | 有另一个进程（另一份桥/bluetoothctl advertise）占着广播；`hciconfig hci0` 看状态；`sudo systemctl restart bluetooth` |
| 日志中文乱码（Windows） | 只是控制台代码页，文件是 UTF-8；`chcp 65001` 或看日志文件 |

## 8. 后续可做（不在本次交付内）

* 真机上量测 × 参考设备（Polar H10 等）的 RR 一致性，做 Bland–Altman。
* 可选：同时广播 `0x1814`（Running Speed and Cadence）需要额外传感器输入，ER1 没有。
* 可选：`0x2A37` 每条塞多个 RR（`--rr-per-packet 3`）以减少通知次数，但部分手表只认单 RR/包。
* 可选：把 `--peripheral` 换成 BlueZ 直写 D-Bus（去掉 bless 依赖），代码量约 +200 行。
