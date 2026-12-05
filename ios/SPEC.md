# iOS RR 桥 · SPEC（契约文档，所有人以本文为准）

> 2026-10-27 · 维护者
> 目标：把「乐普 ER1 心电贴」变成一个**标准 BLE 心率带 + 真 RR 间期**，跑在 iPhone 上（原方案要一台树莓派）。
> 与既有实现等价：`bridge/`（Python/树莓派）、`webble/`（浏览器，只能 central）。
> 交付物：`out/ER1RRBridge.ipa`（未签名 arm64）+ 文档 + 验收工具。

---

## 0. 一页纸

| 项 | 值 |
|---|---|
| 产物 | `out/ER1RRBridge.ipa` |
| App 桌面名 / CFBundleDisplayName | `ER1 RR 桥` |
| 可执行名 / CFBundleExecutable | `ER1RRBridge` |
| Bundle ID | `com.mgt.er1rrbridge` |
| 版本 | `0.1.0`（CFBundleShortVersionString）/ `CFBundleVersion=1` |
| 构建时间键 | Info.plist 自定义键 **`ER1BuildTime`**（ISO8601 UTC，构建脚本注入，如 `2026-10-27T02:11:00Z`） |
| MinimumOSVersion | `14.0`（arm64，iPhone 6s 及以上；iPhone XR 支持） |
| 架构 | `arm64`（不加 arm64e，不用 bitcode） |
| 签名 | **不签名**，由 SideStore 安装时重签名 |
| 广播名 | `ER1-RR-Bridge` |
| 广播/服务 | 标准 HR Service `0x180D`：`0x2A37`(notify) + `0x2A38`(read=0x01) |
| 语言 | Objective-C（无 Xcode，见 §5）+ 可移植 C 核心 |
| 不做的事 | 不改固件、不做写入类设备操作（除了 `GET_RT_DATA` 轮询这个读命令） |

**为什么 ObjC**：目标 Mac 只有 CommandLineTools，没有 Xcode 的 iOS Swift stdlib；CLT 的 clang 能 `-target arm64-apple-ios14.0`，ObjC 只需 SDK 头文件+`.tbd`。**不要引入 Swift / storyboard / xib / asset catalog / CocoaPods / SPM**，构建必须是一条 clang 命令能完成。

---

## 1. 目录与归属（写别人 scope = 违规）

| 路径 | 归属 | 内容 |
|---|---|---|
| `ios/SPEC.md` | **维护者** | 本文 |
| `ios/toolchain/` | mac-toolchain | `build_ipa.sh`、`build_remote.sh`、SDK 获取脚本、README |
| `ios/core/` | core-port | 可移植 C：拆帧/解析/对齐/R 峰/HRV + 单测 + 桌面 CLI |
| `ios/app/` | ios-app | ObjC iOS App 全部源码 + Info.plist |
| `ios/docs/` | docs-accept | INSTALL / ACCEPTANCE / TROUBLESHOOT / verify_ipa.sh |
| `ios/tools/` | mac-hrscan | macOS 端验收工具 `hrscan`（CoreBluetooth 消费端：扫描/订阅 2A37/解 RR/统计） |
| `out/` | 维护者汇总 | `out/ER1RRBridge.ipa`、`out/smoke/`、验收 CSV |
| `设计记录（未随仓库公开）` | **维护者** | 最终总结报告 |

---

## 2. 协议事实（【已核实】，坐标给到文件）

帧（`er1lib/frame.py`、`er1lib/protocol.py:1-30`，真机抓包 `er1lib/samples/demo_capture.bin`）：

| off | len | 字段 | 说明 |
|---|---|---|---|
| 0 | 1 | head | 固定 `0xA5` |
| 1 | 1 | cmd | 命令字 |
| 2 | 1 | cmd_chk | `cmd ^ 0xFF` |
| 3 | 1 | pkgType | 请求=0；响应 1=成功，其余=错误码 |
| 4 | 1 | pkgNo | 序号 0..254 |
| 5 | 2 | len | content 长度，**小端** |
| 7 | len | content | 负载 |
| 7+len | 1 | crc8 | CRC-8/ATM：poly `0x07`, init `0x00`, 无反射, xorout 0；覆盖 `bytes[0 : 7+len]` |

- 总长 = `8 + len`；解析要能处理粘包/分包/垃圾字节。
- `GET_RT_DATA` 请求帧（**9 字节** = 7 头 + 1 content + 1 CRC）：`A5 03 FC 00 <pkgNo> 01 00 7D <crc>`（content = `0x7D` = 125）。真机抓包校验：`A5 03 FC 00 01 01 00 7D 35`。

`RtParam`（RT_DATA content 的前 20 字节，`er1lib/protocol.py` `parse_rt_param`，对应 `Er1BleResponse$RtParam.java:81-100`）：

| off | len | 字段 | 说明 |
|---|---|---|---|
| 0 | 2 | `hr` | **u16 LE**，bpm |
| 2 | 1 | `sysFlag` | bit0 `rFlag`（本块有 R 波）、bit1 `badSignal`、bit2 `poorSignal`、bit6-7 `batteryState` |
| 3 | 1 | `battery` | 电量 % |
| 4 | 4 | `recordTime` | u32 LE，**仅当 b[8] bit1 置位时有效** |
| 8 | 1 | `runStatus` | 低 4 位 `curStatus`、高 4 位 `lastStatus` |
| 9 | 4 | `firstIndex` | u32 LE，该块首样本的样本序号 |
| 13 | 7 | — | 保留/未用 |

`RtWave`（RT_DATA content 的 `[20:]`）：

| off | len | 字段 |
|---|---|---|
| 0 | 2 | `declared` u16 LE 样本点数（若与实际 `(len-2)/2` 不符，以实际为准） |
| 2 | n*2 | int16 LE 样本，125 Hz |

- `mV = raw × 1806.3 / 732119.04`（≈ 0.0024672 mV/LSB，`er1lib/ecg.py:113`）。
- **`0x7FFF` = 无效哨兵**：桥里转 NaN 后线性插值；NaN 占比过高则整块丢弃（`bridge/er1_central.py:301-340`）。

`rFlag` 的用途（重要）：**只做质量门控，绝不用来算 RR**。它是"这一秒内有拍"的秒级标志，量化误差 ±500 ms，会毁掉 HRV（论证见 `设计记录（未随仓库公开）` §2）。RR 一律从 125 Hz 波形算。

降级阈值（对齐 `bridge/main.py:119-135,513-540`）：
- `wave_timeout_s = 3.0`：3 s 没拿到可用波形 → 降级 HR-only
- `no_peak_timeout_s = 5.0`：5 s 没检出峰 → 降级 HR-only
- `contact_ok = !badSignal && !poorSignal && curStatus != 7`（信号差时清 contact 位、不发 RR）
- 恢复条件：又拿到可用波形并且检出峰 → 自动回到 RR 模式

GATT（ER1 侧，central 角色）：
- Service `14839ac4-7d7e-415c-9a42-167340cf2339`
- Write `8B00ACE7-EB0B-49B0-BBE9-9AEE0A26E1A3`（write-without-response 优先）
- Notify `0734594A-A8E7-4B1A-A6B1-CD5243059A57`
- 扫描按**名字**匹配（App 不使用 ScanFilter）：`ER1`/`ER1S`/`ER1-S`/`ER1-H`/`ER1-W`/`ER1-L`/`VBeat`/`HHM1`；界面可改子串，默认 `ER1`
- 轮询节奏 **200 ms**

重播（手机侧，peripheral 角色）：标准 HRS
- Service `0x180D`；`0x2A37` notify；`0x2A38` read = `0x01`（胸部）
- flags（SIG HRS v1.0）：bit0 HR 格式(0=u8)｜bit1-2 接触状态｜bit4 RR 存在
  - `0x06` = 支持接触 + 已接触（无 RR）
  - `0x16` = `0x06 | 0x10` = **带 RR 的正常包**
  - `0x04` = 支持接触但未接触；`0x14` = 上面 + RR（信号差时不发 RR，所以实际不会出现 0x14）
  - 初始值（未开始）：`flags=0x04, hr=0`
- 包体：`[flags][hr u8][RR u16 LE ×1]`；**每条通知只带 1 个 RR**（逐拍时间线，理由见 `rr-bridge.md` §1）
- RR 编码：`raw = round(rr_ms × 1024 / 1000)`，clamp 到 u16；解码 `rr_ms = raw × 1000 / 1024`
- 示例：`16 3D 68 03` → flags=0x16, HR=61, RR=872 → 851.6 ms（`rr-bridge.md` §5-A）
- HR 用设备上报的 `hr`（u16→u8，>255 时改 u16 并置 bit0）；RR 用波形算，两者不互相覆盖

---

## 3. C 核心 API 契约（`ios/core/`，ios-app 照此调用）

```c
/* er1_frame.h */
typedef struct Er1FrameParser Er1FrameParser;
typedef void (*er1_frame_cb)(void *ud, uint8_t cmd, uint8_t pkg_type,
                             uint8_t pkg_no, const uint8_t *content, uint16_t len);
Er1FrameParser *er1_frame_new(void);
void            er1_frame_free(Er1FrameParser *p);
void            er1_frame_feed(Er1FrameParser *p, const uint8_t *buf, size_t n,
                               er1_frame_cb cb, void *ud);
unsigned        er1_frame_crc_errors(const Er1FrameParser *p);
unsigned        er1_frame_dropped_bytes(const Er1FrameParser *p);
uint8_t         er1_crc8(const uint8_t *data, size_t n);

/* er1_proto.h */
enum { ER1_CMD_GET_RT_DATA = 0x03, ER1_RT_DATA_SAMPLES = 125 };
/* 写入 GET_RT_DATA 请求帧，返回帧长 = 9（7 头 + 1 content + 1 CRC）。
   调用方必须给 >=16 字节缓冲；不要假设 8。 */
size_t er1_build_get_rt_data(uint8_t out[16], uint8_t pkg_no);
typedef struct {
    uint16_t hr; uint8_t sys_flag, battery; uint32_t record_time;
    uint8_t run_status; uint32_t first_index;
    /* 便捷位域，由解析函数填好 */
    uint8_t r_flag, bad_signal, poor_signal, cur_status, last_status;
    uint8_t record_time_valid, battery_state, contact_ok;
} Er1RtParam;
#define ER1_INVALID_SAMPLE 0x7FFF
float er1_adc_to_mv(int16_t raw);
/* content → param + 波形（mV，无效样本=NaN）。返回样本数，<0 = 解析失败 */
int er1_parse_rt_data(const uint8_t *content, uint16_t len, Er1RtParam *out_param,
                      float *wave_mv, int wave_cap, int *n_invalid);

/* index_aligner.h */
typedef struct IndexAligner IndexAligner;
IndexAligner *ia_new(void);
void          ia_free(IndexAligner *a);
/* 输入一块 → 输出「新样本」（已裁掉重叠、补过缺口、必要时丢重复块）。
   返回 >=0 输出样本数；<0 表示整块忽略（重复块/纯无效）。gap=1 表示发生过缺口（需 rpd_mark_gap）。 */
int ia_push(IndexAligner *a, uint32_t first_index, const float *mv, int n,
            const float **out_mv, int *gap);
uint32_t ia_last_index(const IndexAligner *a);

/* rpeak.h  —— 流式，严格对齐 bridge/rpeak.py */
typedef struct RPeakDetector RPeakDetector;
typedef void (*rpd_rr_cb)(void *ud, double rr_ms, long peak_sample_index, double hr_bpm);
RPeakDetector *rpd_new(void);
void           rpd_free(RPeakDetector *d);
/* 返回本次新增 RR 数；每个 RR 回调一次 */
int  rpd_push(RPeakDetector *d, const float *mv, int n, int sample_rate, rpd_rr_cb cb, void *ud);
void rpd_mark_gap(RPeakDetector *d);
int  rpd_signal_usable(const RPeakDetector *d);   /* 噪声门控结论 p99/median<4.5 */
long rpd_peak_count(const RPeakDetector *d);

/* hrv.h */
void   hrv_reset(void);
void   hrv_add(double rr_ms);
double hrv_rmssd(void);
double hrv_sdnn(void);
double hrv_pnn50(void);
int    hrv_count(void);
```

规则：
- 只用 C99 + `<math.h>`；没有 malloc 以外的外部依赖；同一份源码必须能同时编 iOS arm64 和 macOS arm64。
- 检测器**流式**（逐块喂、增量出峰），内存 ≤ 32 KB，不加锁（单线程 BLE 队列调用）。
- double 精度；与 Python 逐拍 RR 交叉对比，容差 ≤ **0.05 ms**（对不上要查算法差异，不许改容差蒙混）。

---

## 4. iOS App 契约（`ios/app/`）

### 4.1 结构
```
main.m                     UIApplicationMain
AppDelegate.{h,m}          单 UIWindow + BridgeViewController（无 scene/storyboard）
Er1Central.{h,m}           CBCentralManager：扫/连/发现/订阅/写/重连
HrPeripheral.{h,m}         CBPeripheralManager：0x180D 广播 + 2A37 通知 + 2A38 read
BridgeController.{h,m}     状态机：central → ia → rpd → peripheral，统计与降级
BridgeViewController.{h,m} 纯代码 UI
Log.{h,m}                  环形缓冲 + Documents/er1bridge.log + 可选 UDP 遥测
Info.plist
```

### 4.2 状态机
`idle → scanning → connecting → streaming(RR) → degraded(hr_only) → reconnecting → error`
- 断连：指数退避重扫（0.5s→1s 封顶），重连后 `rpd_mark_gap` 并复位 aligner
- 蓝牙 `poweredOff/unauthorized/unsupported`：UI 明示原因，恢复后自动继续（不要崩）
- peripheral 侧 `updateValue` 返回 NO（发送队列满）：缓存待发包，在 `peripheralManagerIsReadyToUpdateSubscribers:` 补发（**iOS 上最容易丢 RR 的坑**）
- **RR 发布前必须过噪声门控**：`rpd_signal_usable()` 为假时**不发 RR**（只发 HR-only 的 `flags=0x06`），因为流式检测器在纯噪声上仍会输出假峰（实测：纯高斯噪声 σ=0.1 mV、60 s 会出 27 个「峰」）。原则是"宁可不发 RR 也不发假 RR"（`设计记录（未随仓库公开）` §7）。

### 4.3 UI 文案（**固定，文档会照抄**）
- 标题：`ER1 RR 桥`
- 状态行：`状态：<未开始｜扫描中｜连接中｜桥接中(RR)｜降级(仅 HR)｜重连中｜错误>`
- 设备行：`ER1：未连接` / `ER1：<设备名>`
- 数据行：`HR 62 bpm ｜ RR 968 ms ｜ RMSSD 41 ms`
- 计数行：`块 1234 ｜ 波形 157952 ｜ R峰 210 ｜ 已发 RR 208 ｜ 丢块 3 ｜ 重连 1 ｜ CRC错 0`
- 按钮（同一位置切换）：`开始桥` / `停止桥`
- 开关：`模拟模式`、`保持屏幕常亮`、`UDP 遥测`
- 按钮：`导出日志`、`清空日志`、`重连 ER1`
- 输入：「ER1 名称匹配（子串）」默认 `ER1`；「遥测地址」默认空（如 `<your-host>:9999`）
- 页脚：`v0.1.0 (1) · 构建 <ER1BuildTime>`
- 日志区标题：`日志`（尾 15 行，等宽小字）

### 4.4 Info.plist 必备键
`CFBundleIdentifier=com.mgt.er1rrbridge`、`CFBundleExecutable=ER1RRBridge`、`CFBundleDisplayName=ER1 RR 桥`、`CFBundleName=ER1RRBridge`、`CFBundlePackageType=APPL`、`CFBundleShortVersionString=0.1.0`、`CFBundleVersion=1`、`MinimumOSVersion=14.0`、`UIDeviceFamily=[1]`、`UIRequiredDeviceCapabilities=[bluetooth-le]`、`UIBackgroundModes=[bluetooth-central, bluetooth-peripheral]`、`NSBluetoothAlwaysUsageDescription=需要蓝牙连接心电贴并广播心率/ RR 间期`、`NSBluetoothPeripheralUsageDescription=同上（iOS 12 兼容）`、`UILaunchScreen={}`、`UIViewControllerBasedStatusBarAppearance=false`、`ER1BuildTime=<构建时注入>`。
> 不要 `UIApplicationSceneManifest`、不要 `UIStatusBarStyle` 依赖。

### 4.5 RR 记录与导出（本项目真正的用途）
- 每拍写一行到 `Documents/rr_<yyyyMMdd_HHmmss>.csv`，列固定：
  `t_ms_since_start,unix_ms,rr_ms,hr_bpm,contact,flags,rpeak_index`
- 界面加按钮 `导出 RR CSV`（UIActivityViewController 分享；有多个文件时用最近一个，长按可多选——实现里给最新文件即可）
- 停止桥时不要删除文件；文件按天/按会话滚动，单个上限 5 MB
- 用途：用户拿 CSV 直接进 `nk2/` 分析流水线做 HRV/形态学分析，不依赖任何第三方 App

### 4.6 消费端现实（别过度承诺）
- 手表：Garmin 等「BLE 心率带世代」设备可把桥当心率带配对；**Apple Watch 只能把它当 HR 来源，watchOS 不会用第三方带的 RR 算 HRV**（`设计记录（未随仓库公开）:121`）。所以别在 UI/文档里写「Apple Watch 能拿到 HRV」。
- 手机：真正的 RR 消费者是**同一台 iPhone 上的 HRV App**（Elite HRV / Kubios / HRV Logger 等，它们是 central，把桥当心率带连）——iOS 允许同机 App 互为 peripheral/central。加一句说明到 App README。

### 4.7 模拟模式（无设备验收的关键）
不连 ER1，内置合成 125 Hz ECG（60 bpm、含小噪声；算法同 `bridge/synth_ecg.py` 思路），走同一条 `rpd → HrPeripheral` 管线。用途：验证 peripheral 侧在 iPhone 上能被扫到、能推 `0x16` 包、RR≈1000 ms。**必须在真实设备上可用**。

---

## 5. 构建（Mac，无 Xcode）

- Mac：`ssh mgt@<your-host>`（macOS 26.6.2 / M2 Pro / 只有 CLT），SDK 用 theos/sdks 的 `iPhoneOS16.5.sdk`（版权/来源见 toolchain README）。
- 远端工作目录：`/Users/<you>/lepu-ios/`（`sdk/`、`src/`、`build/`）。
- 一条命令（Windows 侧）：`bash ios/toolchain/build_remote.sh` → 产出 `out/ER1RRBridge.ipa`。
- 编译要点：`clang -target arm64-apple-ios14.0 -isysroot <SDK> -fobjc-arc -O2 -framework UIKit -framework Foundation -framework CoreBluetooth -os_version_min 14.0`（具体以 `build_ipa.sh` 实现为准），产物须 `otool -l` 有 `LC_BUILD_VERSION platform IOS`。
- `.ipa` 用 `zip` 打，**不能**有 `__MACOSX/`、`._*`、`.DS_Store`；结构必须恰好 `Payload/<Name>.app/{可执行, Info.plist}`。
- 不做 codesign（SideStore 会重签）；ad-hoc 签名可选，见 toolchain README。

---

## 6. 验收（分三关，细节在 `ios/docs/ACCEPTANCE.md`）

**关 0（不需要手机）**：`bash ios/core/tests/run_tests.sh` 全绿；与 Python 逐拍 RR 对比 ≤0.05 ms；`bash ios/docs/verify_ipa.sh out/ER1RRBridge.ipa` 全 PASS。

**关 1（手机 + 模拟模式，不需要 ER1）**：App 开「模拟模式」→ Mac 上 `ios/tools/hrscan`（或 nRF Connect）扫到 `ER1-RR-Bridge`，订阅 2A37，收到 `flags=0x16`，RR 均值 1000±50 ms。

**关 2（手机 + 真 ER1）**：ER1 贴胸、**退出乐普 App**（单连接会抢设备）→ App 点「开始桥」→ `块/波形/R峰/已发 RR` 持续增长、状态=`桥接中(RR)`；hrscan 记录 30 s：RR 条数 ≥ 拍数×0.9、RR 均值 ≈ 60000/HR ±5%、无 >2000 ms 的异常值。
**关 3（稳定性）**：锁屏/后台 10 min 不断流；手表/码表能当心率带连上（Apple Watch：设置 > 蓝牙 > 健康设备）。

证据：App「导出日志」txt + `hrscan --csv` 的 CSV + 截图。

---

## 7. 风险与开放问题

| 风险 | 说明 | 处置 |
|---|---|---|
| iOS 后台广播限制 | 后台只广播 service UUID（无本地名），扫描端**必须按 0x180D 过滤**才能发现 | 文档写清；前台使用为主；声明两个 background mode |
| LiveContainer 里 BLE | guest app 跑在容器进程，蓝牙权限归属/后台模式可能异常 | 首选 SideStore 直接装；文档给判断树 |
| 免费签名 7 天 | 过期需续签，后台长跑会被打断 | 文档写续签步骤 |
| 无 Xcode 构建 | theos SDK 可能缺个别 tbd / CLT ld 行为差异 | 关 0 的 smoke 先证明；退化到 15.6/14.5 |
| ER1 波形需 waveSwitch | 设备侧不开波形就永远 HR-only | 先在乐普 App 开一次「实时波形」；日志里 `wave_samples=0` 即此症 |
| 真机 2A37 未验证 | 手机当心率带被手表发现，未实测 | 关 1 用 nRF Connect/hrscan 先证明 GATT 正确 |
| 无法远程调试 iPhone | 只能靠日志回传 | 内置文件日志 + 导出 + 可选 UDP 遥测 |
