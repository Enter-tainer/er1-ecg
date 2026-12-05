# er1lib 交付说明：ER1 协议的独立 Python 实现 + 离线自测

> 任务：独立实现
> 产物：`er1lib/`（Python 包）、`scripts/er1_selftest.py`（28 项离线自测）、本文件。
> 定位：**不依赖官方 `lepu-blepro` AAR / Android / App** 的独立实现，桌面 Python 直接
> 解析 ER1 BLE 协议与 `.dat` 记录，导出官方 AI 平台文本、CSV、SVG。
> 验证状态：帧/命令/响应/`.dat` 全部用源码 + 3 个**官方真实 `.dat`** + 3 个官方 AI
> `.txt` 交叉验证；**BLE 连接部分未真机验证**（本机无 ER1 硬件，见 §7）。

官方资源曾 clone 到本地用于交叉核对，路径不随本仓库分发：

`extract/sdk/LepuDemo/`（Android SDK Demo，含 `app/libs/lepu-blepro-1.4.3.aar`）、
`extract/sdk/VTProductLib/`（iOS SDK 结构体头文件）、
`extract/sdk/Lepu-AI/`（AI 平台协议 + 真实 `.dat`/`.txt` 样本）。er1lib 与它们的关系：
协议/格式一致（已交叉核对），实现独立（纯 Python，可离线跑）。

> 文中出现的 `extract/...` 路径是**本机提取物**，仓库里没有；它们只是"这条结论来自哪里"的溯源标注。
> 仓库自带的那份官方 demo `.dat` 在 [`webble/samples/`](../webble/samples/README.md)。


---

## 1. 能力清单（每条对应源码依据）

### 1.1 帧层 `er1lib/frame.py`【已核实】

| 能力 | 源码依据 |
|---|---|
| 0xA5 帧布局：`A5 cmd ~cmd pkgType pkgNo len(u16 LE) content crc8` | `ble/cmd/Er1BleCmd.java` 全部构造方法；`ble/cmd/Er1BleResponse$Er1Response.java:58-68` |
| CRC8 查表（poly=0x07/init=0/xorout=0，即 CRC-8/ATM） | `ble/cmd/BleCRC.java:10-21`；自测把 256 项表与源码字面量逐项比对 |
| pkgNo 自增，`>=255` 回绕到 0（255 不使用） | `Er1BleCmd.java:15-21`（`f26507a`/`a()`） |
| 拆包：逐字节找 `0xA5 && b[i+1]==~b[i+2]`，len 不足等下一包，CRC 错报错 | `ble/Er1BleInterface.java:166-194`（`hasResponse`） |
| 粘包缓冲：一次喂多帧、半包保留、坏 CRC 记录后从下一字节重同步 | 同上（本实现比 App 更稳健，语义兼容） |

### 1.2 命令层 `er1lib/protocol.py`【已核实：17 个命令逐字节对照】

| 方法 | cmd | content | 用途 |
|---|---|---|---|
| `get_config()` | 0x00 | 空 | GET_CONFIG |
| `get_rt_data(125)` | 0x03 | `7D` | GET_RT_DATA（每包点数上限） |
| `set_config(cfg)` | 0x04 | Er1Config 12B | SET_CONFIG |
| `set_vibrate(sw,hi,lo)` | 0x04 | 3B | SET_VIBRATE（心率提醒；长度区分） |
| `stop_ecg()` | 0x05 | 空 | STOP_ECG |
| `get_rt_axis()` | 0x09 | 空 | GET_RT_AXIS |
| `get_info()` | 0xE1 | 空 | GET_INFO（响应 ≥38B） |
| `reset()` | 0xE2 | 空 | RESET |
| `factory_reset()` | 0xE3 | 空 | FACTORY_RESET |
| `burn_lock_flash()` | 0xEB | 空 | BURN_LOCK_FLASH |
| `sync_time(dt)` | 0xEC | 7B | SET_TIME（TimeData：u16 LE 年+月日时分秒） |
| `factory_reset_all()` | 0xEE | 空 | FACTORY_RESET_ALL |
| `get_file_list()` | 0xF1 | 空 | GET_FILE_LIST |
| `read_file_start(name, off)` | 0xF2 | 16B 文件名(UTF-8 补 0)+4B offset LE | READ_FILE_START |
| `read_file_data(off)` | 0xF3 | 4B offset LE | READ_FILE_DATA |
| `read_file_end()` | 0xF4 | 空 | READ_FILE_END |
| `echo(payload)` / `raw(cmd, content)` | 0xE0 / 任意 | — | 源码无构造器的命令（见 §5 差异） |

对应源码：`ble/cmd/Er1BleCmd.java` 的 `i/h/n/p/q/g/f/m/c/b/o/d/e/l/j/k`（方法名 → cmd
见 `设计记录（未随仓库公开）` §3；自测按每个构造方法逐字节比对，CRC 用 Java 表独立计算）。

### 1.3 响应解析 `er1lib/protocol.py`【已核实】

| 数据类 | 源码依据 | 关键点 |
|---|---|---|
| `LepuDevice`（GET_INFO） | `ble/data/LepuDevice.java:87-120` | 固件显示顺序 `b[4].b[3].b[2].b[1]`；branchCode 8B；protocolV=`b22.b23`；年份 u16 LE；protocolMaxLen=u16 LE；SN 长度 b37（>18 截断） |
| `RtParam`（20B） | `Er1BleResponse$RtParam.java:81-100` | hr u16 LE；sysFlag bit0/1/2 = rFlag/badSignal/poorSignal，bit6-7=batteryState；battery=b3；recordTime u32 LE **仅当 b8.bit1**；curStatus=b8&15，lastStatus=(b8&0xF0)>>4；firstIndex u32 LE |
| `RtWave` | `Er1BleResponse$RtWave.java:59-83` | `[0:2]=点数`（与实际字节不符时按实际修正）；样本 int16 LE；mV 换算见下 |
| `RtData` | `Er1BleResponse$RtData.java:50-57` | `content[0:20]`=RtParam，其余=RtWave |
| `RtAxis` | `Er1BleInterface.java:259-301` | `content[0]`=采样率，`content[17]`=点数，`content[18:]`=int16 LE |
| `Er1Config` | `ble/data/Er1Config.java:73-96,152-167` | 12B：b0 位域 bit0 hrHigh / bit1 bat / bit2 wave / bit3 axis / bit4 event / bit5 hrLow；b1 hrHigh1、b2 hrHigh2、b3 hrLow(默认30)、b4-11=0 |
| `Er1FileList` | `Er1BleResponse$Er1FileList.java:51-61` | `content[0]`=数量，之后 16B×N 文件名（UTF-8 补 0） |
| `Er1EventFile` | `ble/data/Er1EventFile.java` | b0 fileVersion、b1 fileType、b8-9 deviceModel u16 LE；之后每 16B 一个 Event（tagIndex u32、tagType u16） |
| `Er1File` | `Er1BleResponse$Er1File.java:41-68` | 下载累加器（溢出保护、完整性判断） |
| 响应分发 | `Er1BleInterface.java:196-476` | 数据类 / Ack（pkgType==1）/ Error（pkgType 即错误码）/ Raw |

mV 换算：`Er1DataController.a()`：`mV = int16 × 1806.3 / 732119.04 ≈ ×0.00246717`，
`0x7FFF` 特判 0.0（`ble/data/Er1DataController.java:17-22`）；官方 SDK README
`extract/sdk/LepuDemo/README.md:1093-1107` 写 `mV = n × 0.002467`，`ecgFloats = ecgShorts × 0.002467`，
两者一致（差 <2e-7）。

### 1.4 `.dat` 记录 `er1lib/ecg.py`【已核实，且被真实样本端到端证实】

```
[0, 10)      10B 头: [0]=fileVersion(V1=0x01), [1]=fileType(实测 0xE4/0xE5),
             [2:8]=6B 未知（实测与录音时间相关）, [8:10]=deviceModel(u16 LE, 真机=0)
[10, L-20)   样本区: 每字节 1 个点，DataConvert.h(byte) 差分状态机
[L-20, L)    20B 尾: recordingTime(u32 LE) + dataCrc(u16 LE) + reserved[10] + magic(u32 LE=0xA55A0438)
```

| 能力 | 依据 |
|---|---|
| magic 校验（末尾 4B 必须 `38 04 5A A5`） | `com/viatom/lib/duoek/model/Record.java:651-657`；官方 `VTMER1FileTail.magic` |
| recordingTime/dataCrc 位置 | `Record.java:659-660`；官方 `VTMER1FileTail{rec, reserved[12], magic}`（crc 落在 reserved 前 2B） |
| 差分解码（1B/点，跨字节状态机） | `com/viatom/lib/duoek/utils/DataConvert.java:108-144` |
| 差分**逆编码器**（自测关键） | 本库设计：差分(±126)/正跳变(127..382)/负跳变/绝对重同步(0x80+lo+hi)，见 §1.5 |
| 尾部 0x7FFF padding 剥离 + recordingTime 修正 | `Record.java:1184-1207`、`235-241` |
| 样本区 `[10, L-20)` | `Record.java:580-586`（`getWaveData`），真实文件验证 = `recordingTime×125` |
| `app_compat` 模式复刻 App `[10, L-50)` | `Record.java:1191-1193`（`for i<length-60`），会少最后 30 点 |
| int16→mV | `Er1DataController.java:17-22`；官方 README `mV=n×0.002467` |

### 1.5 `.dat` 逆差分编码器（自测可信的关键）

`encode_delta(samples)` 是 `DataConvert.h` 的逆运算。解码器内部状态 `value`（int，
每步后都是规范化 int16）与目标样本 `t` 的差 `d = t - value`：

| 条件 | 编码 |
|---|---|
| `-126 ≤ d ≤ 126` | 1 字节 `d & 0xFF` |
| `127 ≤ d ≤ 382` | 2 字节 `0x7F, d-127` |
| `-382 ≤ d ≤ -127` | 2 字节 `0x81, -d-127` |
| 其它 | 3 字节 `0x80, t&0xFF, (t>>8)&0xFF`（绝对重同步） |

由于每条路径都让解码器内部 `value` 精确落在 `t` 上，任意 int16 序列（除 `-32768`，
它会被状态机当占位 MIN 丢弃）都能 **encode→decode 逐点相等**。这使
`build_dat()` 能造出结构合法的 `.dat`，再 `parse_dat()` 解回逐点比对，从而在
没有真机/没有真实样本时也能验证解析器（现在真实样本也有了，两条证据链都在）。

### 1.6 导出

* 官方 AI 平台 `.txt`：`F-0-01,125,II,405,<int...>`（`extract/sdk/Lepu-AI/AI分析接口ECG文件协议.md`；
  记录值 = mV × 405）
* App 内部上传文本：`125,II,405,<int...>`（`RealmHelper.k0()`，`com/viatom/lib/db/RealmHelper.java:1089-1145`）
* CSV：`index,time_s,adc|mv`
* SVG：纯标准库 `<polyline>`（无 Pillow/matplotlib 依赖）

### 1.7 CLI

`python -m er1lib replay|info|files|plot|live|download|scan`；离线部分
（replay/info/files/plot）不需要 bleak，可解析 `.bin` 抓包 / `.dat` / 官方 `.txt`。

### 1.8 BLE 传输（`er1lib/transport.py`，未真机验证）

GATT 依据 `ble/Er1BleManager.java:87-98`：Service `14839ac4-7d7e-415c-9a42-167340cf2339`、
Write `8B00ACE7-EB0B-49B0-BBE9-9AEE0A26E1A3`、Notify `0734594A-A8E7-4B1A-A6B1-CD5243059A57`；
MTU 247 + connection priority 同 `dealReqQueue()`；下载状态机同 `Er1BleInterface.java:378-470`。
官方 SDK README（`extract/sdk/LepuDemo/README.md:1046-1126`）确认 UUID 一致。

---

## 2. 真实样本验证结果（维护者核对 + 本库复现）

官方真实文件：`extract/sdk/Lepu-AI/ecg_demo_file/`（测试直接读取，不复制）。

| 文件 | 大小 | magic | recordingTime | dataCrc | 解码样本数 | rt×125 | 有效样本（去尾部 padding） |
|---|---|---|---|---|---|---|---|
| R20210525181552.dat | 11,078,764 | 0xA55A0438 ✓ | 86400 | 0xD85A ✓ | 10,800,000 | 10,800,000 ✓ | 10,800,000（padding 0） |
| R20210930114104.dat | 421,090 | 0xA55A0438 ✓ | 2820 | 0xD2C8 ✓ | 352,500 | 352,500 ✓ | 345,921（尾部 padding 6,579） |
| R20211015090642.dat | 11,510,916 | 0xA55A0438 ✓ | 86400 | 0xAF54 ✓ | 10,800,000 | 10,800,000 ✓ | 10,800,000（padding 0） |

* 47min 文件：`recordingTime` 原始 2820s，App/按 `setRealRecordingTime` 的 padding 修正后
  = `2820 - 6579//125 - 1 = 2767s`（本库同时暴露 `recording_time_raw` 与修正后的
  `recording_time`）。
* 值域/信号合理性（自测断言）：三个文件 p1/p99 都在 ±2000 内（实际约 -568..613），
  p99-p1 > 200（有真实心电波动），相邻差 >16000 的点极少（0/2/5 个，24h 文件里是
  32767 起始段/伪迹造成）。
* **格式歧义已解决**：按 `[10, L-20)` 解码 = `recordingTime×125` 精确相等，证明真实
  样本区到 `L-20`；App 的 `setFilterWaveData()` 用 `length-60`（只到 `L-50`）会少最后
  30 点。本库默认完整解码，`app_compat=True` 可复刻 App 行为（47min 文件两者去 padding
  后有效样本完全相同，均为 345,921）。

官方 AI `.txt`（3 个）验证：前缀 `F-0-01,125,II,405,`、放大系数 405、II 导联、
125Hz；`parse_ecg_text` / `write_txt` 往返逐点一致。

---

## 3. 与 `设计记录（未随仓库公开）` 的差异（以源码/真实样本为准）

| # | 维护者文档说法 | 实际（依据） |
|---|---|---|
| 1 | §7 "样本区 = file[10 .. L-50)" | 该区间是 **App `setFilterWaveData()` 的循环区间**，但不是真实样本区。真实样本区 `[10, L-20)`（`Record.getWaveData()`；3 个真实文件解码数 = `rt×125` 精确相等）。App 因 `length-60` 少解最后 30 点 |
| 2 | §7 "尾部 20 字节" + 数组长度 L-30 | 尾部确为 20B：`rec(4)+crc(2)+reserved(10)+magic(4)`（官方 `VTMER1FileTail`：`rec(4)+reserved(12)+magic(4)`，crc 在 reserved 前 2B）。"30 字节额外区"不存在，是 App 分配 `short[L-30]` 与循环 `L-60` 造成的误读 |
| 3 | §5.1 "SN（snLen 字节，UTF-8，转 hex 显示）" | 源码 `LepuDevice.java:113-118` 是 `HexString.c(new String(bytes, UTF-8))`，而 `HexString.c()` 的实现只是 `str.trim()`（`utils/HexString.java`），不是 hex。SN 是 **UTF-8 字符串去尾部空白**。er1lib 同时给 `sn`（文本）与 `sn_hex`（原始字节 hex） |
| 4 | §3 表里有 0xE0 ECHO / 0xEA BURN_FACTORY_INFO 命令 | `Er1BleCmd.java` **没有**这两个请求构造器；它们只出现在响应分发（`Er1BleInterface.java:313-315,344-351`）。er1lib 用 `proto.echo()`/`proto.raw()` 保留能力，但标注未验证 |
| 5 | §5.2 "b[0] bit3=axisSwitch, bit4=eventSwitch" | jadx 源码确认位域如此（`Er1Config.java:156-161`）；但官方 `VTMER1NewConfig` 结构体注释里 bit3 为空缺、bit4=mark（事件标记），语义大体一致但未在真机配置回读上验证 |
| 6 | §7 magic 期望 `-1520827336` | 正确：`-1520827336 == 0xA55A0438`（u32 LE），文件末尾字节 `38 04 5A A5`；本库用无符号常量 `0xA55A0438` 比较 |

其他：`.dat` 头 `[2:8]` 6 字节未知。3 个真实样本里 `[2]` 恒为 0x07、`[3][4][5]` 分别与
文件名的月/日/时一致，但 `[6][7]` 与分/秒不完全一致（59/59/37 vs 52/04/42），
暂按"未知，不解码"处理。

---

## 4. 官方资源交叉验证

| 事实 | 官方依据 |
|---|---|
| GATT Service/Write/Notify UUID 与 App 一致 | `extract/sdk/LepuDemo/README.md:1055-1057` |
| 实时采样率 125Hz、`mV = n×0.002467`、`ecgFloats = ecgShorts×0.002467` | `extract/sdk/LepuDemo/README.md:1095-1107` |
| `curStatus`：0 idle / 1 preparing / 2 measuring / 3 saving / 4 save ok / 5 <30s not saved / 6 retest / 7 lead off | `extract/sdk/LepuDemo/README.md:1104` |
| 配置语义：vibration 开关；threshold1=高于阈值每 10s 振一次；threshold2=每 2s 振一次 | `extract/sdk/LepuDemo/README.md:1113-1115`；`VTMBLEStruct.h` 的 `VTMER1Config`/`VTMER1NewConfig` |
| `.dat` 头/尾结构体 | `extract/sdk/VTProductLib/VTMProductLib.xcframework/ios-arm64/.../VTMBLEStruct.h`（`VTMFileHead`、`VTMER1FileTail`） |
| `.dat` magic 固定 `0xA55A0438` | 同上 `VTMER1FileTail.magic` 注释 |
| AI 单导 ECG 文本：`F-0-01,125,II,405,<int...>`，记录值 = mV×放大系数 | `extract/sdk/Lepu-AI/AI分析接口ECG文件协议.md` |
| 官方 Android SDK 存在（`lepu-blepro-1.4.3.aar`） | `extract/sdk/LepuDemo/app/libs/lepu-blepro-1.4.3.aar` |

---

## 5. 测试结果（最终，2026-10-18）

命令：`py -3 scripts/er1_selftest.py`
结果：**28/28 PASS，0 FAIL，exit 0，总耗时 7.99s**（Python 3.12.10）

```
==============================================================================
er1lib 离线自测 | Python 3.12.10 | <repo>
真实样本目录: <repo>\extract\sdk\Lepu-AI\ecg_demo_file (存在)
==============================================================================
[PASS] CRC8 known vectors (CRC8 已知向量 123456789->0xF4) (0.00s)
[PASS] CRC8 table == BleCRC.java (256 项查表与源码一致) (0.00s)
[PASS] Frame building == Er1BleCmd.java (17 个命令逐字节对照) (0.00s)
[PASS] pkgNo increment/wrap (自增与 255 回绕) (0.00s)
[PASS] CommandEncoder pkgNo (组帧器自增) (0.00s)
[PASS] Frame split sticky/half/garbage (单帧/粘包/半包/垃圾前缀) (0.00s)
[PASS] Bad CRC resync (坏 CRC 记错误并重新同步) (0.00s)
[PASS] GET_INFO parse (>=38B 布局 / SN 截断) (0.00s)
[PASS] RtParam parse (位域 / recordTime 门控) (0.00s)
[PASS] RtWave parse (int16 LE / len 修正 / mV 换算) (0.00s)
[PASS] RtData + RtAxis parse (组合解析) (0.00s)
[PASS] Er1Config 12B bitfield roundtrip (位域编解码) (0.00s)
[PASS] File list parse + dispatch (文件列表 / 响应分发) (0.00s)
[PASS] Delta state machine handcrafted (手工字节流逐点对照) (0.00s)
[PASS] Inverse delta encoder roundtrip (差分/跳变/绝对重同步) (0.00s)
[PASS] .dat layout + build roundtrip (布局/尾部 magic+crc) (0.00s)
[PASS] .dat padding + recordingTime correction (padding 与时长修正) (0.00s)
[PASS] .dat magic/error handling (magic 校验与错误处理) (0.00s)
[PASS] .dat app_compat region (App [10,L-50) 行为复刻) (0.00s)
[PASS] .dat handcrafted payload (占位/重同步) (0.00s)
[PASS] Real .dat x3 (magic/rt/crc/count=rt*125/range/jumps) (7.60s)
[PASS] Official AI .txt x3 (格式解析与往返导出) (0.04s)
[PASS] CSV export (ADC / mV / 官方文本) (0.00s)
[PASS] SVG export (polyline / 点数 / 空序列) (0.01s)
[PASS] CLI end-to-end (replay/info/files/plot + python -m er1lib) (0.27s)
[PASS] BLE transport optional (未装 bleak 时清晰报错) (0.00s)
[PASS] APK aECG demo lead II (assets/demo_test_ecg_data.xml) (0.05s)
[PASS] Demo artifacts (写入 er1lib/samples/) (0.01s)
------------------------------------------------------------------------------
结果: 28/28 PASS, 0 FAIL, 总耗时 7.99s
全部 PASS ✅
```

### 自测生成产物（`er1lib/samples/`）

| 文件 | 说明 |
|---|---|
| `real_R20210930114104_t10s25s.svg` | **真实 ER1 记录**（47min 文件）第 10..25s 波形，mV |
| `real_R20210930114104_t10s25s.txt` | 同段数据的官方 AI 格式（`F-0-01,125,II,405,...`） |
| `cli_real_plot.svg` / `.csv` / `.txt` | 用 CLI `plot --start 10 --seconds 10` 从真实 `.dat` 生成 |
| `demo_er1.dat` | 用逆差分编码器构造的 24s `.dat`（可被 `replay` 解回） |
| `demo_er1.csv` / `demo_er1_mv.csv` | 合成波形的 ADC / mV CSV |
| `demo_er1.txt` / `demo_er1.svg` | 官方 AI 文本 / SVG |
| `demo_capture.bin` | 构造的 BLE 抓包（GET_INFO + RT_DATA + 文件列表帧），可 `replay` |

> 注：真实 `.dat` 测试直接读 [`webble/samples/R20210930114104.dat`](../webble/samples/)，
> 不复制；`er1lib/samples/` 只放派生产物。

---

## 6. 源码依据索引（便于复核）

| 内容 | 文件:行 |
|---|---|
| 帧构造（0xA5/~cmd/len/CRC） | `extract/jadx/sources/com/lepu/blepro/ble/cmd/Er1BleCmd.java`（全文 281 行） |
| pkgNo 自增/回绕 | 同文件 15-21 |
| CRC8 查表 | `ble/cmd/BleCRC.java:10-21` |
| 帧解析 | `ble/cmd/Er1BleResponse$Er1Response.java:58-68` |
| 拆包/粘包 | `ble/Er1BleInterface.java:166-194` |
| 响应分发 + 下载状态机 | `ble/Er1BleInterface.java:196-476` |
| GET_INFO 字段 | `ble/data/LepuDevice.java:87-120` |
| RtParam/RtWave/RtData | `ble/cmd/Er1BleResponse$RtParam.java:81-100`、`$RtWave.java:59-83`、`$RtData.java:50-57` |
| RtAxis | `ble/Er1BleInterface.java:259-301`（内联类） |
| Er1Config | `ble/data/Er1Config.java:73-96,152-167` |
| 文件列表 / Er1File | `Er1BleResponse$Er1FileList.java:51-61`、`$Er1File.java:41-68` |
| 事件文件 | `ble/data/Er1EventFile.java` |
| TimeData | `ble/data/TimeData.java:32-35` |
| `.dat` parse | `com/viatom/lib/duoek/model/Record.java:644-665` |
| `.dat` 波形解码/去 padding | `Record.java:1184-1207`（`setFilterWaveData`）、`235-241`（`setRealRecordingTime`）、`580-586`（`getWaveData`） |
| 差分状态机 | `com/viatom/lib/duoek/utils/DataConvert.java:108-144` |
| int16→mV | `com/lepu/blepro/ble/data/Er1DataController.java:17-22` |
| GATT/MTU | `ble/Er1BleManager.java:49-98` |
| AI 文本格式 | `extract/sdk/Lepu-AI/AI分析接口ECG文件协议.md` |
| `.dat` 头/尾官方结构体 | `extract/sdk/VTProductLib/VTMProductLib.xcframework/ios-arm64/VTMProductLib.framework/Headers/VTMBLEStruct.h`（`VTMFileHead`、`VTMER1FileTail`） |
| 官方实时/配置/状态说明 | `extract/sdk/LepuDemo/README.md:1046-1126` |
| 维护者的独立核对脚本 | `scripts/lead_verify_dat.py`（对同样 3 个真实文件解码，结果与本库一致） |

---

## 7. 真机联调步骤（下一步）

### 7.1 需要的硬件/环境

* 乐普 ER1 系列设备（ER1 / ER1S / VBeat / HHM1 等共用同一 BLE 协议）+ 电极/导联线；
* Windows 10/11 的 BLE 适配器（或 Android 手机）；
* 可选：USB OTG 线（ER1 可当 U 盘：VID 0x1915 / PID 0xF34E，直接拷 `.dat`，
  见 `设计记录（未随仓库公开）` §8，未真机确认）；
* Python 3.9+；真机 BLE 需 `py -3 -m pip install bleak`。

### 7.2 BLE 实机（未验证，按此顺序试）

```powershell
# 1) 扫描（广播识别规则未核实，先把所有设备打出来人工认 ER1 前缀）
py -3 -m er1lib scan --timeout 10

# 2) 实时 30s + 原始抓包（抓包可用于离线复盘）
py -3 -m er1lib live --address AA:BB:CC:DD:EE:FF --seconds 30 `
    --capture er1lib\samples\live.bin --csv er1lib\samples\live.csv

# 3) 离线回放抓包
py -3 -m er1lib replay er1lib\samples\live.bin --show-samples

# 4) 文件下载
py -3 -m er1lib download --address AA:BB:CC:DD:EE:FF --out er1lib\samples\real
py -3 -m er1lib plot er1lib\samples\real\R2026xxxx.dat --seconds 10 --svg x.svg
```

若 `live` 失败，先用 nRF Connect 手动确认协议（下节），再回来修 transport。

### 7.3 nRF Connect 手动验证 checklist（不需要写代码）

GATT：找 Service `14839ac4-7d7e-415c-9a42-167340cf2339`，其下 Write
`8B00ACE7-EB0B-49B0-BBE9-9AEE0A26E1A3`、Notify `0734594A-A8E7-4B1A-A6B1-CD5243059A57`；
打开 Notify。**pkgNo 从 0 开始逐条 +1（到 254 后回 0）**，以下序列可直接按字节写入：

| 步骤 | 写入 hex（含 CRC） | 期望 Notify |
|---|---|---|
| 1 GET_INFO | `A5 E1 1E 00 00 00 00 69` | `A5 E1 1E 01 00 <len lo hi> <content≥38B> <crc>`；content 含固件版本/协议版本/最大包长/SN |
| 2 GET_FILE_LIST | `A5 F1 0E 00 01 00 00 AE` | `A5 F1 0E 01 01 <len lo hi> <size><16B 文件名×size> <crc>`，文件名形如 `R2026mmddHHMMSS` |
| 3 GET_CONFIG | `A5 00 FF 00 02 00 00 6E` | `A5 00 FF 01 02 04 00 <12B config> <crc>` |
| 4 SET_CONFIG（开波形） | `A5 04 FB 00 04 0C 00 04 00 00 00 00 00 00 00 00 00 00 00 00 3A` | pkgType=1 的 ack（cmd=0x04）；b0=0x04 表示 waveSwitch |
| 5 GET_RT_DATA | `A5 03 FC 00 03 01 00 7D 19` | `A5 03 FC 01 03 <len lo hi> <20B RtParam + 波形> <crc>` |
| 6 READ_FILE_START | `A5 F2 0D 00 05 14 00 52 32 30 32 31 30 35 32 35 31 38 31 35 35 32 00 00 00 00 00 45`（文件 `R20210525181552`，offset 0） | `A5 F2 0D 01 05 04 00 <u32 文件大小 LE> <crc>` |
| 7 READ_FILE_DATA | `A5 F3 0C 00 06 04 00 00 00 00 00 AE`（offset 0） | `A5 F3 0C 01 06 <len> <本包数据> <crc>` |
| 8 READ_FILE_END | `A5 F4 0B 00 07 00 00 B3` | pkgType=1；App 侧以"已收字节数==文件大小"判完成 |
| 9 SYNC_TIME | `A5 EC 13 00 08 07 00 EA 07 0A 12 0A 11 05 E4`（2026-10-18 10:17:05） | pkgType=1 |
| 10 STOP_ECG | `A5 05 FA 00 09 00 00 E2` | pkgType=1 |
| 11 GET_RT_AXIS | `A5 09 F6 00 0A 00 00 22` | `A5 09 F6 01 0A <len> <rate><16B reserve><num><int16×num> <crc>` |

要确认的点：① 连接后是否需要先 SET_CONFIG 再 GET_RT_DATA（源码未见强制顺序，App
在测量流程里设置）；② 轮询周期（App 的 RtTask，推测 100–250ms，未核实）；
③ 单包上限是否受 GET_INFO 的 `protocolMaxLen` 限制；④ 2M PHY 是否影响吞吐。

把真机 GET_INFO 的 content hex、实际通知帧、下载文件大小记录回本文件，
再决定是否需要调整 `transport.py`。

### 7.4 真机 `.dat` 验证

1. 用 App 录一段心电（≥30s），或 USB OTG 把设备当 U 盘拷出 `R*.dat`；
2. `py -3 -m er1lib replay xxx.dat --json`：确认 magic=`0xA55A0438`、
   样本数=`recordingTime×125`、`recordingTime` 与录制时长相符；
3. `py -3 -m er1lib plot xxx.dat --seconds 10 --svg w.svg --csv w.csv --txt w.txt`，
   用浏览器打开 SVG 看波形是否符合预期；
4. 把导出的 `.txt` 传官方 AI 平台（`F-0-01,125,II,405,...`）验证格式被接受；
5. 与 App 内显示的波形/时长对比：App 会少最后 30 点（见 §3 #1），本库默认完整。

### 7.5 尚未验证 / 风险清单

* BLE 连接、notify 启用顺序、MTU 247 请求、2M PHY（bleak 路径全部未上真机）；
* 命令超时/重试策略、pkgNo 匹配策略（当前按 cmd 匹配响应，不校验 pkgNo）；
* `READ_FILE_START` 带 offset 的断点续传；
* 0xE0 ECHO / 0xEA BURN_FACTORY_INFO（源码只有响应侧）；
* `Er1Config` bit3 axis / bit4 event 的真实语义；SET_VIBRATE 与 Er1Config 的阈值对应；
* `RtParam.sysFlag` bit3（官方结构体注释提到"运动状态"，jadx 未解析）；
* `.dat` 头 `[2:8]` 6 字节含义、`dataCrc` 算法；
* 扫描/广播识别规则（设备名前缀 `ER1` 为推测）；
* `.dat` 与实时流是否同一 ADC 标度（官方 405 放大系数间接支持）。

---

## 8. 文件清单

```
er1lib/
├── __init__.py      导出 API（Version 0.1.0）
├── __main__.py      python -m er1lib
├── _binary.py       u8/s8/s16/u16le/u32le/read_cstring/java_char
├── frame.py         crc8 / CRC8_TABLE / Frame / FrameParser / CommandEncoder / encode / parse_frame
├── protocol.py      17 命令 + LepuDevice/RtParam/RtWave/RtData/RtAxis/Er1Config/Er1FileList/
│                    Er1EventFile/Er1File/Ack/ErrorResponse/RawResponse + parse_response
├── ecg.py           DatHeader/DatFile/parse_dat/build_dat/encode_delta/decode_delta/
│                    EcgText/parse_ecg_text/write_txt/write_csv/write_svg/render_svg/
│                    slice_seconds/adc_to_mv/parse_aecg_lead
├── transport.py     BLE（bleak 可选；未真机验证）
├── cli.py           replay/info/files/plot/live/download/scan
├── README.md        安装/用法/格式摘要/限制
└── samples/         自测产物（见 §5）
scripts/er1_selftest.py   28 项离线自测（exit 0）
docs/er1lib.md           本文件
```
