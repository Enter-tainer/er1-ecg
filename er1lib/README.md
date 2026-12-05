# er1lib —— 不依赖官方 AAR 的 ER1 心电协议 / `.dat` 解析库

纯 Python 3 实现，**标准库即可离线使用**（只有真机 BLE 才需要可选依赖 `bleak`）。
把乐普 ER1 心电设备的 BLE 协议、设备记录文件 `.dat` 和官方 AI 平台文本格式都实现了
一遍，目标是"不用 App、不用 Android、不依赖官方 SDK 也能拿到 ER1 的原始心电数据"。

协议与文件格式来自 **jadx 反编译源码**（`com.lepu.lepucare` v2.8.0）+ **官方 SDK/真实
样本**交叉验证，不是猜的：

| 依据 | 位置 |
|---|---|
| App 反编译源码（帧/命令/响应/.dat/差分压缩） | `extract/jadx/sources/com/lepu/blepro/**`、`com/viatom/lib/duoek/**` |
| 官方 Android SDK Demo（含 `lepu-blepro-1.4.3.aar`） | `extract/sdk/LepuDemo/` |
| 官方 iOS SDK 结构体头文件（`.dat` 头/尾布局） | `extract/sdk/VTProductLib/.../VTMBLEStruct.h` |
| 官方 AI 平台单导 ECG 文本协议 + 真实样本 | `extract/sdk/Lepu-AI/AI分析接口ECG文件协议.md`、`extract/sdk/Lepu-AI/ecg_demo_file/*.dat|*.txt` |

> **与官方 SDK 的关系**：官方 `lepu-blepro` AAR 是 Android 库，只能在 App 里用；
> er1lib 是**独立的桌面/脚本实现**（README 里称为"不依赖官方 AAR 的独立实现"）。
> 两者的 GATT UUID、帧格式、`.dat` 布局一致（已交叉核对），但 er1lib 额外提供：
> 离线 `.dat` 解析/导出、官方 AI `.txt` 导出、Python API、CLI，以及可在无蓝牙环境
> 跑的自测。

---

## 安装 / 环境

```powershell
# 离线解析/导出：只需要 Python 3.9+（本机 3.12），无第三方依赖
py -3 -c "import er1lib; print(er1lib.__version__)"

# 真机 BLE（可选，未真机验证）
py -3 -m pip install bleak
```

## 快速开始（离线，不需要设备）

```powershell
# 解析一条真实 .dat（官方 demo 样本）
py -3 -m er1lib replay extract/sdk/Lepu-AI/ecg_demo_file/R20210930114104.dat

# 画 10s..25s 波形为 SVG，同时导出 CSV 和官方 AI 文本
py -3 -m er1lib plot extract/sdk/Lepu-AI/ecg_demo_file/R20210930114104.dat `
    --start 10 --seconds 15 --svg out.svg --csv out.csv --txt out.txt

# 解析 App 内置演示 aECG / 官方 AI txt
py -3 -m er1lib replay extract/sdk/Lepu-AI/ecg_demo_file/R20211119104124.txt

# 回放一段 BLE notify 原始抓包（.bin），并查看每帧解析结果
py -3 -m er1lib replay er1lib/samples/demo_capture.bin --show-samples
```

Python API：

```python
import er1lib as E

# --- .dat 记录 ---
dat = E.parse_dat(open("R20210930114104.dat", "rb").read())
print(dat.recording_time, len(dat.samples))       # 2820 原始秒 / 有效秒数见 recording_time
dat.write_csv("wave.csv", mv=True)                # index,time_s,mv
dat.write_txt("wave.txt")                         # F-0-01,125,II,405,<int...>
dat.write_svg("wave.svg")                         # 纯 Python 生成 SVG

# --- 官方 AI 平台文本 ---
ecg = E.parse_ecg_text(open("demo.txt").read())
print(ecg.filter_config, ecg.sample_rate, ecg.lead, ecg.amplify, len(ecg.samples))

# --- 组帧 / 拆帧（BLE 侧） ---
proto = E.Er1Protocol()
raw = proto.get_info()                            # A5 E1 1E 00 00 00 00 69
parser = E.FrameParser()
frames = parser.feed(raw)                         # [Frame(cmd=0xE1, ...)]
dev = E.parse_response(frames[0])                 # -> LepuDevice
print(dev.fw_v, dev.protocol_max_len, dev.sn)
```

## 能力清单

| 模块 | 能力 |
|---|---|
| `er1lib.frame` | CRC8/ATM（poly 0x07, init 0, 查表与 `BleCRC.java` 全表一致）；0xA5 帧组包/拆包；粘包/半包/垃圾字节/坏 CRC 重同步；pkgNo 自增与 255 回绕 |
| `er1lib.protocol` | 17 个命令构造（GET_CONFIG / GET_RT_DATA / SET_CONFIG / SET_VIBRATE / STOP_ECG / GET_RT_AXIS / GET_INFO / RESET / FACTORY_RESET / FACTORY_RESET_ALL / BURN_LOCK_FLASH / SET_TIME / GET_FILE_LIST / READ_FILE_START / READ_FILE_DATA / READ_FILE_END，以及 0xE0 通用 echo）；响应解析：LepuDevice(≥38B)、RtParam(20B)、RtWave、RtData、RtAxis、Er1Config、Er1FileList、Er1EventFile、下载累加器 Er1File |
| `er1lib.ecg` | `.dat` 解析（10B 头 + 1B/点差分压缩 + 20B 尾）；`DataConvert.h` 差分状态机的**逆向编码器**（差分/±跳变/绝对重同步）；真实样本区 `[10, L-20)`（可选 `app_compat` 复刻 App 的 `[10, L-50)` 行为）；尾部 0x7FFF padding 剥离与 `recordingTime` 修正；int16→mV；官方 AI `.txt`/CSV/SVG 导出；HL7 aECG demo XML 解析 |
| `er1lib.transport` | BLE 传输（bleak 可选）：GATT UUID、连接、notify→拆帧、命令等待、实时流、文件下载状态机、扫描（**全部未真机验证**） |
| `er1lib.cli` | `python -m er1lib replay/info/files/plot/live/download/scan` |

## 已用真实样本验证

`extract/sdk/Lepu-AI/ecg_demo_file/` 里 3 个官方真实 ER1 `.dat`，全部通过：

| 文件 | 大小 | recordingTime | dataCrc | 解码样本 | = recordingTime×125 |
|---|---|---|---|---|---|
| R20210525181552.dat | 11,078,764 | 86400s | 0xD85A | 10,800,000 | ✓ |
| R20210930114104.dat | 421,090 | 2820s | 0xD2C8 | 352,500（含尾部 padding 6,579） | ✓ |
| R20211015090642.dat | 11,510,916 | 86400s | 0xAF54 | 10,800,000 | ✓ |

三个文件的 magic 均为 `0xA55A0438`（末尾字节 `38 04 5A A5`）。另用 3 个官方 AI
`.txt`（`F-0-01,125,II,405,...`）验证文本格式解析与往返导出逐点一致。

## `.dat` 格式（真实样本证实）

```
[0, 10)     10B 头: [0]=fileVersion(V1=0x01), [1]=fileType(实测 0xE4/0xE5),
             [2:8]=6B 未知（实测与录音时间相关但秒数不完全一致）,
             [8:10]=deviceModel(u16 LE, 真机样本=0)
[10, L-20)  样本区: 每字节 1 个差分编码点（DataConvert.h 状态机）
[L-20, L)   20B 尾: recordingTime(u32 LE) + dataCrc(u16 LE) + reserved[10] + magic(u32 LE=0xA55A0438)
```

> ⚠️ App 的 `Record.setFilterWaveData()` 循环上界是 `length-60`（即只解 `[10, L-50)`），
> 比真实样本区少 30 个点；`getWaveData()` 用的才是 `[10, L-20)`。真实文件按
> `[10, L-20)` 解码恰好等于 `recordingTime×125`，所以 er1lib 默认按完整区间解码；
> 需要与 App 导出结果逐点对齐时用 `parse_dat(data, app_compat=True)`。

## 自测

```powershell
py -3 scripts/er1_selftest.py    # 28 项全部 PASS，exit 0（约 8s）
```

自测覆盖 CRC8 黄金表、17 个命令逐字节对照、粘包/半包/坏 CRC、全部响应解析、
差分状态机手工向量、逆编码器往返、构造 `.dat` 往返、3 个**真实 `.dat`** 的
magic/时长/CRC/样本数/值域/大跳变、官方 `.txt` 往返、CSV/SVG、CLI 端到端、
APK 内 aECG demo 解析。演示产物写在 `er1lib/samples/`。

## 限制 / 未验证

* **BLE 部分没有在真实 ER1 上跑过**：连接/MTU/notify 时序、命令超时与重试、
  `READ_FILE_START` 断点续传、实时流轮询周期都按源码逻辑实现但未真机验证。
  真机联调步骤与 nRF Connect 手动 checklist 见 `docs/er1lib.md`。
* **未验证命令**：0xE0 ECHO / 0xEA BURN_FACTORY_INFO 在 `Er1BleCmd.java` 里只有
  响应分发、没有请求构造器；er1lib 提供 `proto.echo()` / `proto.raw()` 便利方法，
  但语义未在 App 路径中确认。
* `Er1Config` 的 bit3(axisSwitch)/bit4(eventSwitch) 在官方 `VTMER1NewConfig`
  结构体里没有对应注释；配置位语义属于"源码位域 + 官方结构体交叉推断"。
* `.dat` 的 `dataCrc` 算法未知（官方结构体只说"文件头+原始波形校验"），er1lib
  只保存、不校验。
* `.dat` 样本是 ADC 原始值（= 官方 AI 记录值，放大系数 405，即 mV×405）；
  `adc_to_mv` 沿用官方 README 的 `mV = n × 0.002467`，与 `.dat` 的 `×405`
  是同一套标度（405 ≈ 1/0.002467），但"`.dat` 与实时流用同一 ADC 标度"尚未
  用"同一段真实心电同时有 `.dat` 与实时流"验证。

## 文件

```
er1lib/
├── __init__.py      包入口（导出常用 API）
├── __main__.py      python -m er1lib
├── _binary.py       小端/有符号整数/定长字符串助手
├── frame.py         0xA5 帧 + CRC8 + 拆包缓冲 + pkgNo
├── protocol.py      命令构造 + 响应解析数据类
├── ecg.py           .dat / 差分编解码 / CSV / SVG / 官方 AI txt
├── transport.py     BLE 传输（bleak 可选，未真机验证）
├── cli.py           命令行
├── samples/         自测生成的演示产物（真实波形 SVG/TXT、构造 .dat、抓包 .bin）
└── README.md        本文件
scripts/er1_selftest.py   离线自测（28 项）
docs/er1lib.md           中文技术说明 / 源码依据 / 测试结果 / 真机联调 checklist
```
