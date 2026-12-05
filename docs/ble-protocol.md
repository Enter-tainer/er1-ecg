# ER1（乐普心安宝 ER1 心电贴）BLE 空中协议完整逆向

> 目标 APK：`lepu.apk` = `com.lepu.lepucare` v2.8.0（乐普健康）
> 目标设备：乐普心安宝 ER1（单导联心电贴；App 设备信息页显示 已连接 / 电量 94% / 预计可测量 2 天 20 小时 / 固件升级 2.0.0 / 心率提醒 / 恢复出厂设置 / 解绑）
>
> **三路独立证据交叉验证**（本版新增官方资料，见 §18）：
> 1. **App 反编译**：`extract/jadx/sources/`（jadx 全量 Java）+ dexsql smali；
> 2. **官方 Android SDK 1.4.3**：`extract/sdk/LepuDemo/app/libs/lepu-blepro-1.4.3.aar` → jadx 反编译到 `extract/ble/aar143-src/`（内部实现被混淆，但结构与 App 同源）；
> 3. **官方文档 + 官方样本**：`extract/sdk/LepuDemo/README.md`（ER1 章）、`extract/sdk/LepuDemo-HarmonyOS/README.md`（ER1 章）、`extract/sdk/Lepu-AI/ecg_demo_file/*.dat`（3 份真机 ECG 文件）。
>
> 标注：**【已核实】** = 直接读到实现代码/官方文档/实测样本；**【官方确认】** = 官方 SDK/文档与逆向结论一致；**〔推测〕** = 推断、未真机验证。
> 配套脚本：`scripts/ble_er1.py`（帧/CRC/实时流/配置/文件/.dat 编解码，含自检）、`scripts/ble_crc_probe.py`（`.dat` dataCrc 算法穷举，已命中）。
> 维护者的共享核实稿：`设计记录（未随仓库公开）`。
>
> 方法：`dexsql` 查类/方法 → jadx 全量源码定位实现 → 逐字节还原 → Python 复现 → **用 3 份官方真机 `.dat` 样本做统计与 CRC 验证**（`dataCrc` 算法已由此解出）。

> **关于文中引用的 `extract/...` 路径**
> 这些指的是在**本机**从官方公开的分发包（App APK / SDK Demo / 官方文档）中提取的内容，
> 用来交叉核对协议事实，**不随本仓库分发**——详见 [CONTRIBUTING](../CONTRIBUTING.md) 的版权红线。
> 本文要传达的是协议**事实**（帧格式、命令码、字段语义、文件布局）；
> 引用的类名/行号只用于让"这条结论是怎么来的"可被复核。
> 这是**互操作性**用途：让你自己能读自己设备的记录，不含对方任何源码或资源。

---

## 0. 结论速览

1. **不是 protobuf**，是裸字节二进制帧：`0xA5 | cmd | ~cmd | pkgType | pkgNo | len(LE16) | content | CRC8`。**【已核实】**
2. GATT 用**自定义 128 bit 服务** `14839ac4-7d7e-415c-9a42-167340cf2339`，写 `8B00ACE7-…`、通知 `0734594A-…`。**【已核实】**
3. CRC = **CRC-8/ATM（poly 0x07, init 0, 无反射, xorout 0）**，覆盖整帧去掉最后 1 字节。**【已核实】**
4. 命令集共 **17 个请求命令**（0x00/0x03/0x04/0x05/0x09/0xE0/0xE1/0xE2/0xE3/0xEA/0xEB/0xEC/0xEE/0xF1/0xF2/0xF3/0xF4）。
5. **实时流可解**：`0x03 GET_RT_DATA` 轮询（App 每 **200 ms** 一次），响应 content = 20 B 状态 + `[u16 点数][int16×N]` 波形，125 Hz，换算 `int16 × 1806.3 / 732119.04 mV`。
6. **文件可解**：`0xF1` 列表（16 B 文件名）→ `0xF2` 取文件大小（u32 LE）→ 循环 `0xF3` 按 offset 取块 → `0xF4` 结束；`.dat` 结构 = 10 B 头 + 1 字节/点差分压缩样本区 + 20 B 尾（recordingTime/crc/magic），magic `0xA55A0438`，125 Hz。
7. **`.dat` 全部字段已解**（官方样本实测）：
   - 波形区 = `file[10 : L-20)`（**含** App 循环跳过的最后 30 B）；
   - `recordingTime`(u32 LE @ L-20) 秒；样本数 = `recordingTime × 125`（3 份样本全部精确相等）；
   - `dataCrc`(u16 LE @ L-16) = **CRC-16/CCITT-FALSE（poly 0x1021, init 0xFFFF, 无反射, xorout 0）算 `file[0 : L-20)`**——已在 3 份样本上穷举 13 种 CRC16 变体 × 11 种范围命中并交叉验证。
8. **无鉴权、无加密、无配对密钥、无 challenge**：官方 SDK 的加密机型白名单 `ENCRYPT_DEVICES` 不含任何 ER1 型号（含 7/16/127/145-148），ER1 命令构造器为明文裸帧。**【官方确认】** "绑定"只是 App 侧把 GET_INFO 结果写本地 Realm/SP；"解绑"只清本地，**不发 BLE 命令**。
9. 固件升级走 **Nordic Secure DFU**（`DfuServiceInitiator` + `app.zip`/`bootloader.zip`），不是自定义 0xEA/0xEB 命令。
10. 最大不确定点：`.dat` 头 `[1..9]` 语义、尾部 10 B（`L-14..L-5`）、RT_WAVE/RT_PARAM 推送命令的触发条件、`0x03` 请求载荷 `0x7D` 的确切含义、DFU 设备侧 UUID（见 §16）。

---

## 1. 复现环境与工具命令表

| 目的 | 命令（PowerShell） |
|---|---|
| 列出 ER1 相关方法 | `& 'C:\Users\<you>\AppData\Local\DexSQL\0.1.0\dexsql.exe' query-cache --cache-file out\dexsql-cache\cache.dxc2 --sql "SELECT class_descriptor,name,descriptor FROM methods WHERE class_descriptor LIKE '%Er1%'"` |
| 反汇编某类 smali | `& $exe query -i lepu.apk --class 'Lcom/lepu/blepro/ble/Er1BleManager;'` |
| 反汇编某方法 | `& $exe query -i lepu.apk --method 'Lcom/lepu/blepro/ble/Er1BleInterface;->hasResponse([B)[B'` |
| 查表结构（别猜列名） | `& $exe tables --input lepu.apk` |
| 读 Java 反编译源码 | `extract\jadx\sources\com\lepu\blepro\...`（jadx 全量产物，直接 grep/read） |
| 运行本协议脚本自检 | `py scripts\ble_er1.py selftest` |
| 解码一份真机 `.dat` | `py scripts\ble_er1.py dat R20261018103000.dat` |
| 生成一份合成 `.dat`（验证解码器） | `py scripts\ble_er1.py make-dat test.dat` |

> 注：本机 `python` 是 uv 包装器会报 "no Python installed"，用 `py`（C:\Python312\python.exe）即可。

---

## 2. 扫描 / 广播识别 【已核实】

- **不用 ScanFilter**：`LpWorkManager` 扫描回调里 `bluetoothLeScanner.startScan((List<ScanFilter>) null, scanSettings, leScanCallback)`，`ScanSettings = SCAN_MODE_LOW_LATENCY(2) + CALLBACK_TYPE_ALL_MATCHES(1)`（`base/LpWorkManager.java:514-524`）。即：**扫到所有设备，App 自己按名字过滤**。
- 设备名来源优先级：`ScanRecord.getDeviceName()` → `BluetoothDevice.getName()` → 系统缓存 `BluetoothController.c(address)`（`LpWorkManager.java:253-261`）。
- **名字 → 机型**：`com.lepu.utilpro.data.ble.Bluetooth.c(name)` 用 `str.contains()` 匹配（`utilpro/data/ble/Bluetooth.java:620-637`）：
  - `"ER1"`（不含其它后缀）→ **MODEL_ER1 = 7**
  - `"ER1S"` → 127；`"ER1-S"` → 145；`"ER1-H"` → 146；`"ER1-W"` → 147；`"ER1-L"` → 148；`"VBeat"`→ 16（= `BT_NAME_ER1_N`）
  - 常量定义：`utilpro/data/ble/Bluetooth.java:59-65`；机型号：同文件 `:240-246`
- **官方文档给出的 ER1 家族完整蓝牙名**（可作为扫描白名单）：
  - Android SDK README：`ER1 / VBeat / HHM1 / ER1S / ER1-S / ER1-H / ER1-W / ER1-L`
  - HarmonyOS SDK README（更全）：再加 `ER1-SP / CB1L-1 / LEPU ER1`
  - 匹配建议：`name.contains("ER1")` 覆盖 ER1/ER1S/ER1-S/ER1-SP/ER1-H/ER1-W/ER1-L/LEPU ER1/CB1L-1；`VBeat`、`HHM1` 需单独匹配（App 用 `BT_NAME_ER1_N="VBeat"` 常量，`HHM1` 在 2.8.0 的 `Bluetooth.c()` 里没有对应分支，属新机型）。**【官方确认】**
- 扫描结果再按 `filterResult()`（`LpWorkManager.java:402-409`）判断机型是否在目标集合里；`ConnectEr1Fragment.getModel()` 返回 `ModelCategoryKt.e()`（所有 ER1 变体）。扫描有 3 次重扫机制（`LpWorkManager.java:182-198`）。
- **广播包内容没有被解析**：App 不使用 Service UUID / manufacturer data / service data 做识别（全局仅按名字）。官方 SDK 同样只按名字（`BleServiceHelper.registerCustomModel(name, model)` 就是"注册自定义蓝牙名 → 机型"，README「registerCustomModel」）。〔推测〕真机广播里可能带 manufacturer data，但不是协议必需。
- 内嵌机型内部名：`com/viatom/baselib/obj/Bluetooth.java:34` 的 `"ic_er1"` 是给 UI/资源用的机型键，与 BLE 名字无直接关系。
- 绑定页：`bind/ConnectEr1Fragment.java`（列表 → 点击 → `processConnect`）。

---

## 3. GATT / 连接参数 【已核实】

来源：`ble/Er1BleManager.java:87-98`（`initUUID()`）、`:49-84`（`dealReqQueue`）、`ble/Er1BleInterface.java:479-501`（`initManager`）。

| 项 | 值 |
|---|---|
| Service UUID | `14839ac4-7d7e-415c-9a42-167340cf2339` |
| Write Characteristic | `8B00ACE7-EB0B-49B0-BBE9-9AEE0A26E1A3` |
| Notify Characteristic | `0734594A-A8E7-4B1A-A6B1-CD5243059A57` |
| MTU | 连接后 `requestMtu(247)`；`support2MPhy` 时再 `setPreferredPhy(2,2,0)` |
| 连接优先级 | `requestConnectionPriority(1)`（HIGH） |
| 连接参数 | `connect(device).useAutoConnect(false).timeout(10000).retry(3,100)` |
| Write 类型 | `write_char.setWriteType(properties&0x04 ? 1 : 2)`（`LpBleManager.java:255-262`）⇒ 若特征支持 Write Without Response(0x04) 用 **no-response**，否则 **write with response**。〔推测〕ER1 固件两种属性都支持，App 实际走 no-response |
| 通知使能 | `enableNotifications(notify_char)`（`LpBleManager.java:173-183`），要求 `PROPERTY_NOTIFY(0x10)` 置位（`:246-252`） |
| 长包 | 写用 nordicsemi `.split()`（`LpBleManager.java:400-418`），按 MTU 自动拆；但 ER1 请求帧最大 28 B（`0xF2`），MTU≥31 时**永远单次写** |
| 服务缺失 | `isRequiredServiceSupported()` 找不到 service 时返回 false，连接即失败（`LpBleManager.java:240-266`） |

> 同一套 UUID 在旧 Viatom 栈里也写死：`com/viatom/v2/ble/io/BleCmdRw.java:56-59`、`BleCmdTool.java:46`、`BleWriter.java:24`（写 `8B00ACE7…`）、`BleFileReader` 用 `N(String,String)` 传入 notify/write UUID。

---

## 4. 帧格式（请求/响应同一套）【已核实】

来源：`ble/cmd/Er1BleCmd.java`（全部 `b()..q()` 构造）、`ble/cmd/Er1BleResponse$Er1Response.java:58-68`（解析）、`ble/cmd/BleCRC.java:10-21`（CRC）。旧栈同构：`com/viatom/v2/ble/protocol/RequestPkg.java:41-65`、`RespPkg.java:36-47`。

| offset | 长度 | 字段 | 含义 / 取值 |
|---|---|---|---|
| 0 | 1 | `head` | 固定 **`0xA5`**（signed -91） |
| 1 | 1 | `cmd` | 命令字（见 §5） |
| 2 | 1 | `cmd_chk` | **`~cmd & 0xFF`**（如 cmd=0x03→0xFC；cmd=0xE1→0x1E）。收包时用它快速定位帧头 |
| 3 | 1 | `pkgType` | 请求=0；响应 **1=成功**，其它值=错误码。`Er1BleInterface` 里大量 `if (getPkgType()!=1)` 判失败 |
| 4 | 1 | `pkgNo` | 包序号。请求侧全局自增（0,1,2,…,254,0 回绕，`Er1BleCmd.a()`）；App 收到响应**不校验** pkgNo |
| 5 | 2 | `len` | content 长度，**小端 u16** |
| 7 | len | `content` | 载荷（见各命令） |
| 7+len | 1 | `crc8` | **CRC-8 poly 0x07 / init 0 / 无反射 / xorout 0**，覆盖 `[0, 7+len)` |

整帧长度 = `8 + len`（最小 8 字节：无载荷命令）。

### 4.1 CRC 算法（直接可抄）

`BleCRC.java:10` 是查表法，表首项 `{0,7,14,9,28,27,18,21,56,63,…}` 正是 poly=0x07 的标准 CRC-8 表，更新式 `crc = table[(crc ^ byte) & 0xFF]`（MSB-first）。等价实现（`scripts/ble_er1.py: crc8()`，自检表项已比对一致）：

```python
def crc8(data: bytes) -> int:      # 对 data[:-1] 算，最后 1 字节是 CRC 本身
    crc = 0
    for b in data:
        crc ^= b
        for _ in range(8):
            crc = ((crc << 1) ^ 0x07) & 0xFF if crc & 0x80 else (crc << 1) & 0xFF
    return crc
```

### 4.2 真实字节例子（由 `scripts/ble_er1.py selftest` 生成，可直接用 nRF Connect 发）

| 动作 | 帧（hex） |
|---|---|
| `GET_CONFIG 0x00`（pkgNo=0） | `A5 00 FF 00 00 00 00 B8` |
| `GET_RT_DATA 0x03`, content=`7D`（pkgNo=1） | `A5 03 FC 00 01 01 00 7D 35` |
| `GET_INFO 0xE1`（pkgNo=2） | `A5 E1 1E 00 02 00 00 BF` |
| `SET_TIME 0xEC` 2026-10-18 10:30:00（pkgNo=3） | `A5 EC 13 00 03 07 00 EA 07 0A 12 0A 1E 00 CD` |
| `READ_FILE_START 0xF2` `R20261018103000` off=0（pkgNo=4） | `A5 F2 0D 00 04 14 00 52 32 30 32 36 31 30 31 38 31 30 33 30 30 30 00 00 00 00 00 50` |
| `READ_FILE_DATA 0xF3` off=0（pkgNo=5） | `A5 F3 0C 00 05 04 00 00 00 00 00 C8` |
| `READ_FILE_END 0xF4`（pkgNo=6） | `A5 F4 0B 00 06 00 00 D8` |

一个完整 **RT_DATA 响应**（cmd=0x03, pkgType=1, pkgNo=7, len=0x26=38）：
```
A5 03 FC 01 07 26 00
   48 00 C3 5E 10 0E 00 00 22 40 E2 01 00 00 00 00 00 00 00 00   <- RtParam(20B): hr=72, sysFlag=0xC3, bat=94,
                                                                   recordTime=3600, runStatus=0x22, firstIndex=123456
   08 00                                                          <- wave: 点数 8
   64 00 69 00 6F 00 78 00 84 00 80 00 74 FF 00 00               <- 8 x int16 LE（0x0064=100 ... 0xFF74=-140）
   2F                                                             <- CRC8
```
解析结果（脚本实测）：`hr=72, rFlag=True, badSignal=True, batteryState=3, battery=94, recordTime=3600, curStatus=2, lastStatus=2`；波形 mV 前 4 点 `0.2467, 0.2591, 0.2739, 0.2961`。

### 4.3 拆包 / 粘包 / 超时【已核实】

- 收包缓冲：`BleInterface.onNotify()` 把每次 notif 的字节 append 到 `pool`，再交给子类 `hasResponse(pool)`（`base/BleInterface.java:865-875`）。
- `Er1BleInterface.hasResponse()`（`Er1BleInterface.java:166-194`）：逐字节找 `b[i]==0xA5 && b[i+1]==~b[i+2]`；用 `i+8+len` 算整帧边界；长度不够就返回剩余字节等下一包；CRC 错则发 `ResponseError(model, cmd, 2)` 并继续向后找。**因此通知可以在任意字节处被切分/合并。**
- 同逻辑的旧栈实现：`BleCmdRw.i()`（`:85-117`）、`BleFileReader.A()`（`:255-276`）。
- 超时/重试：Lepu 新栈**没有 per-command 超时**，状态机完全由响应推进；连接层重试靠 `connect().timeout(10000).retry(3,100)`。旧 Viatom 栈有 100 s 超时 + 重试 2 次（`BleFileReader.K()/y()` 里 `sendMessageDelayed(...,100000L)`，`f56220k==2` 判失败）。→ 自研实现建议：每条命令 2~5 s 超时、文件块 2~3 s 超时并重发同一 offset 的 `0xF3`。〔推测/工程建议〕

---

## 5. 命令表（全部 17 个请求命令）【已核实】

来源：`ble/cmd/Er1BleCmd.java` 各方法（行号见下表），响应分发 `ble/Er1BleInterface.java:196-476`。

| 命令 | cmd | 请求 content | 响应 content | 用途 | 源码 |
|---|---|---|---|---|---|
| GET_CONFIG | `0x00` | 空（8B 帧） | 12 B `Er1Config` | 读测量/提醒配置 | `Er1BleCmd.java:126-139`（`i()`） |
| GET_RT_DATA | `0x03` | `7D`（1 B） | 20 B RtParam + RtWave | 取实时数据（轮询） | `:111-124`（`h()`） |
| SET_CONFIG | `0x04` | 12 B `Er1Config` | pkgType=1 即成功 | 写配置（波形/电量/事件/心率阈值开关） | `:210-225`（`n()`） |
| SET_VIBRATE | `0x04` | 3 B `[switch, th1, th2]` | 同上 | 旧式心率提醒（App 现路径**未调用**，死代码） | `:246-266`（`p()`） |
| STOP_ECG | `0x05` | 空 | pkgType=1 | 停止实时测量 | `:268-280`（`q()`） |
| GET_RT_AXIS | `0x09` | 空 | 18 B 头 + N×int16 | 取三轴（加速度）数据 | `:97-109`（`g()`） |
| ECHO | `0xE0` | 任意字节 | 原样回显 | 连通性/协议测试 | `LpBleCmd.c()` → `m(224,…)`；响应处理 `Er1BleInterface.java:313-316` |
| GET_INFO | `0xE1` | 空 | ≥38 B `LepuDevice` | 设备信息（型号/固件/branchCode/SN/时间/最大包长） | `:83-95`（`f()`） |
| RESET | `0xE2` | 空 | pkgType=1 | 软复位 | `:195-208`（`m()`） |
| FACTORY_RESET | `0xE3` | 空 | pkgType=1 | 恢复出厂（保留文件） | `:38-51`（`c()`） |
| BURN_FACTORY_INFO | `0xEA` | —（工厂工具用；App 无请求构造） | pkgType=1 | 烧写工厂信息 | 仅响应侧 `Er1BleInterface.java:344-351` |
| BURN_LOCK_FLASH | `0xEB` | 空 | pkgType=1 | 锁 flash（产线） | `:23-36`（`b()`） |
| SET_TIME | `0xEC` | 7 B `TimeData` | pkgType=1 | 时间同步 | `:227-244`（`o()`） |
| FACTORY_RESET_ALL | `0xEE` | 空 | pkgType=1 | 恢复出厂并清文件 | `:53-66`（`d()`） |
| GET_FILE_LIST | `0xF1` | 空 | `[n][n×16B 文件名]` | 文件列表 | `:68-81`（`e()`） |
| READ_FILE_START | `0xF2` | 16 B 文件名 + 4 B offset(LE) | 4 B 文件总长(LE) | 开始读文件 | `:175-193`（`l()`） |
| READ_FILE_DATA | `0xF3` | 4 B offset(LE) | 本块原始数据 | 继续读文件 | `:141-158`（`j()`） |
| READ_FILE_END | `0xF4` | 空 | pkgType=1 | 结束读文件 | `:160-173`（`k()`） |

补充：

- **官方 SDK 1.4.3 交叉验证**：`extract/ble/aar143-src/sources/doad/ifbf.java`（混淆版 `Er1BleCmd`）逐字节复核了上表：`doak()`=0xEC(len=7)、`doag()`=0x03(len=1,内容 125)、`doaf()`=0x09、`doae()`=0xE1、`doaj()`=0xE2、`doac()`=0xEE、`doab()`=0xE3、`doah()`=0x00、`doad()`=0xF1、`doai()`=0xF4、`doa(byte[],int)`=0xF2(len=20)、`doa(int)`=0xF3(len=4 LE)、`doa(bool,int,int)`=**0x04(len=3)**。**【官方确认】**
- **`0x04` 有两种载荷长度**（都能被固件接受，但语义不同）：
  - **官方 SDK/公开 API**：`Er1Handler.setConfig(Er1Config)` → `ifbf.doa(vibration, threshold1, threshold2)` = **3 字节** `[开关, 阈值1, 阈值2]`（`ext/api/Er1Handler.java`）。这就是 `Er1BleCmd.p()` 的形式——**它不是死代码，而是官方 SDK 的配置格式**。
  - **LepuCare 2.8.0 App（新协议）**：`Er1BleCmd.n()` = **12 字节** `[位域, th1, th2, hrLow, 0×8]`，带电量/波形/三轴/事件开关。见 §7。
  - 两者 cmd 都是 0x04，响应也都是 `pkgType=1` 即成功（`Er1BleInterface.java:239-248`）。做兼容实现时建议：**读配置用 0x00（返回 12 字节，读前 4 字节即可拿到 3 字节格式的字段），写配置按目标固件选 3 字节或 12 字节**。
- **cmd=0x01 / 0x02 是"仅响应"命令**：`0x01=RT_WAVE`（裸波形，content=`[u16 len][int16×N]`）、`0x02=RT_PARAM`（纯 20 B 状态），`Er1BleInterface.java:211-228` 处理它们，但 App **没有构造对应请求**的方法。官方 SDK 也没有对应请求构造器（`ifbf` 里没有 0x01/0x02）。〔推测〕这是固件在特定配置下主动推送的旧式流；`waveSwitch/batSwitch` 打开后可能出现，未真机验证。
- **0xE4**：旧 Viatom 栈把 `respPkg.cmd == -28` 解析为电量推送（`DuoekBleService.java:889-891`，`BatteryInfo` 4 B）。Lepu 新栈与官方 SDK 均未处理 0xE4。〔推测〕旧固件行为。
- 错误响应：`pkgType != 1` 时该字节即错误码；`Er1BleInterface` 只在文件读失败处打印 `((int) pkgType)`（`:385`），其余命令只判真假。
- 时间格式 `TimeData`（`ble/data/TimeData.java:39-42`）：`年低 年高 月 日 时 分 秒`（年小端 u16；App 语义即手机本地时间；`0xEC` 的 `len` 恒为 7）。官方 SDK 同构：`ifbf.doak()` 用 `doae.doga(new Date()).doa()`（7 B）。
- 注意：工厂烧写 `0xEA` 的**请求**在 App 和官方 SDK 里都找不到（只能确认响应分支存在，`Er1BleInterface.java:344-351`）。

---

## 6. 设备信息 GET_INFO（0xE1）字段表【已核实】

`data/LepuDevice.java:87-120`；响应 content ≥38 B。设备信息页显示的"固件 2.0.0 / branchCode / SN"都来自这里。

| offset | 长度 | 类型 | 含义 | 备注 |
|---|---|---|---|---|
| 0 | 1 | u8/char | `hwV` 硬件版本 | |
| 1..4 | 4 | u8×4 | 固件版本，**显示顺序 4.3.2.1** | `fwV = b[4]+"."+b[3]+"."+b[2]+"."+b[1]`；UI 会把首段为 0 的做 "1.x" 修补（`Er1InfoActivity.java:360-369`）→ 用户看到的 "2.0.0" 来自这里 |
| 5..8 | 4 | u8×4 | Bootloader 版本，同样逆序 | 升级时与服务器 `bltVersion` 比对 |
| 9..16 | 8 | ASCII | **branchCode**（分支/型号码） | 真机例 `"40013101"`/`"40013201"`/`"40013301"`/`"40014201"`/`"40014301"` → 24h/24h/72h/72h/168h（`Er1InfoActivity.java:331-354`）。**用户在 App 里看到的 "ER1 0300" 就是这 8 字节**（`Er1InfoActivity.java:164`：`binding.B.setText(deviceInfo.getBranchCode())`） |
| 17 | 1 | u8 | `fileV` | |
| 18..19 | 2 | bytes | `projectUid` | |
| 20..21 | 2 | u16 LE | `deviceType` | |
| 22,23 | 2 | u8 | 协议版本 `major.minor` | |
| 24..25 | 2 | u16 LE | 设备当前年 | |
| 26..30 | 5 | u8×5 | 月,日,时,分,秒 | |
| 31..32 | 2 | u16 LE | `protocolMaxLen` 协议最大包长 | 下载分包上限参考 |
| 33..36 | 4 | ? | 未使用 | 语义未解 |
| 37 | 1 | u8 | `snLen`（>18 截到 18） | |
| 38.. | snLen | ASCII/UTF-8 | SN（App 显示时转 hex） | 升级接口用 `SN.substring(0,10)` |

> 例：`0x48` 长度固定报文（38+snLen）也可能更长；`hasResponse` 只要求 `content.length>=38`（`Er1BleInterface.java:225`）。

---

## 7. Er1Config（0x00 读 / 0x04 写）与"心率提醒"【已核实】

`data/Er1Config.java`：解析 `:152-167`，构造请求 `c()` `:73-96`。content 固定 **12 字节**（`1 + 1 + 1 + 1 + 8`）。

| offset | 位/字段 | 含义 | App 里对应开关 |
|---|---|---|---|
| 0 | bit0 | `hrHighSwitch` 心率提醒使能 | 心率提醒页大开关（`Er1HrAlertActivity.java:341-360`） |
| 0 | bit1 | `batSwitch` | 设备信息页"电量"开关（`Er1InfoActivity.java:449-471`，`lambda$initUI$2`→`i()`） |
| 0 | bit2 | `waveSwitch` | 设备信息页"波形"开关（`:473-482`，`n()`） |
| 0 | bit3 | `axisSwitch` | App 无 UI（仅解析） |
| 0 | bit4 | `eventSwitch` | 设备信息页"事件"开关（`:448-459`，`j()`） |
| 0 | bit5 | `hrLowSwitch` | App 无 UI（仅解析） |
| 1 | u8 | `hrHigh1` | **"心率提醒"下限**（默认 120，pref `HR_TARGET_1`） |
| 2 | u8 | `hrHigh2` | **"心率提醒"上限**（默认 170，pref `HR_TARGET_2`） |
| 3 | u8 | `hrLow` | 构造器默认 30；App 心率页不回写它 |
| 4..11 | 8 B | 0 | 固定填 0 |

- **心率提醒页**（`Er1HrAlertActivity.java`）：
  - 两个阈值：`hrLow`(页面显示的"下限", 默认 120) / `hrHigh`(页面显示的"上限", 默认 170)，字段 `:57-58`；约束 `下限 < 上限`（`:75-80`、`:139-144`）。
  - 选择范围：新版 branchCode（`DeviceUtil.c(branchCode)==true`，即 24h/72h/168h 贴片）30–250 bpm，否则 80–200 bpm（`:93-101`、`:157-165`）。
  - 确认后 `updateHrTarget()`（`:291-309`）：`er1Config.m(switch)`（bit0）、`er1Config.k(hrLow)`→**bytes[1]**、`er1Config.l(hrHigh)`→**bytes[2]**，然后 `BleUtilService.G0(model, config)` → `0x04 SET_CONFIG`。
  - 开关切换 `onVbSwitcherClick()`（`:253-288`）同样用 pref 的 120/170 组合下发。
  - 结果确认：响应 `0x04` pkgType==1 → LiveEventBus `com.lepu.ble.er1.set.config`（`Er1BleInterface.java:239-248`），页面弹"设置完成"（`Er1HrAlertActivity.java:226-250`）。
- **阈值的真实语义（官方文档确认）**：`extract/sdk/LepuDemo/README.md` ER1 章原文：
  > `vibration : vibration warning switch`
  > `threshold1 : vibrate every ten seconds above the threshold`
  > `threshold2 : vibrate every two seconds above the threshold`
  ⇒ **bytes[1] = 一级高心率阈值（超过后每 10 秒震动一次）**，**bytes[2] = 二级更高阈值（超过后每 2 秒震动一次）**，因此必须 `阈值1 < 阈值2`。App UI 文案写成"下限/上限"只是界面表述，二义性来自字段名 `hrHigh1/hrHigh2`。**【官方确认】**
- **命名陷阱**：设备字段叫 `hrHigh1/hrHigh2`，App 里叫 `HR_TARGET_1/HR_TARGET_2`（120/170）；官方 SDK 叫 `threshold1/threshold2`。字节序都是 `[开关, 阈值1, 阈值2, hrLow, 0×8]`。
- `bytes[3]`（`hrLow`，构造器默认 30，App 心率页不回写）：官方文档与 SDK 都未暴露此字段，语义未知〔推测：心率过低阈值/保留〕。
- `SET_VIBRATE 0x04 + 3 字节`（`Er1BleCmd.p()`）：**官方 SDK 的 setConfig 就用这种 3 字节形式**（`Er1Handler.setConfig` → `ifbf.doa(bool,int,int)`）；LepuCare 2.8.0 App 改用 12 字节形式。见 §5 补充。
- 设备上报配置用 `0x00`，响应 cmd=0 → `Er1Config(content)`（`Er1BleInterface.java:200-209`）；设备信息页进入时会先 `getInfo` 再 `getEr1VibrateConfig`（`Er1InfoActivity.java:372`）。官方 API：`er1GetConfig(model)` / `er1SetConfig(model, config)`（`BleServiceHelper.java` 元数据；SDK `BleServiceHelper_Java` 同名）。

---

## 8. 实时流（0x03 GET_RT_DATA）【已核实】

### 8.1 轮询时序

- App 启动实时任务：`BleUtilService.U0(model, delayMillis)` → `BleServiceHelper.startRtTask(model)` → `BleInterface.runRtTask()`（`BleUtilService.java:466-469`、`BleServiceHelper.java:6537-6542`、`base/BleInterface.java:894-900`）。
- `runRtTask()`：`isRtStop=false`，`rtHandler.postDelayed(rTask, 500)`（首包 500 ms 后）。
- `RtTask.run()`（`BleInterface.java:112-131`）：每 tick 先 `postDelayed(this, delayMillis)`，再 `getRtData()`（若未 stop）。
- `delayMillis` 默认 500 ms（`BleInterface.java:95`），但业务层固定传 **200 ms**：`BaseDashboardFragment.onDashboardSelected()/onBleStateChanged()` 调 `companion.U0(curModel, 200L)`（`BaseDashboardFragment.java:247-257, 289-303`）→ `setRTDelayTime`（`BleServiceHelper.setRTDelayTime`）。**刷心率/波形节奏 = 200 ms**。
- **官方 SDK 实现完全同构**（`extract/ble/aar143-src/sources/doa/doa.java`）：`delayMillis` 字段默认 **500**（`:85`）；`docg()`（=runRtTask）`postDelayed(rtTask, 500L)`（`:610-614`）；RtTask 每 tick 先 `postDelayed(self, delay)` 再 `getRtData()`；`setRTDelayTime` 只改 `delay`（`:668`）。**【官方确认】**
- 官方 API 名：`startRtTask(model)` / `stopRtTask(model)` / `setRTDelayTime(model, delayMillis)`（README ER1 章第 4/5 条），与 App 的 `BleUtilService.U0/c1` 一一对应。
- 停止：`stopRtTask()`（`BleInterface.java:1035-1041`）→ 延时 500 ms 后执行回调（常为 `stopEcg()` 0x05）并发 `com.lepu.ble.realtime.stop`；业务侧入口 `BleUtilService.c1(model)`（= `stopRtTask(model)`，`BleUtilService.java:563-565`）。
- 实时数据回调：LiveEventBus **`com.lepu.ble.er1.rtData`**（`Er1BleInterface.java:234-237`），数据对象 `Er1BleResponse$RtData`；观察者 `BaseDashboardFragment.java:106-186`、`Er1InfoActivity.java:310-320`、`Er1DownLoadIm.java:895`。
- 波形显示另有本地绘制定时器（`startWaveTimer`，`period` 39/41 ms，`BaseDashboardFragment.java:408-425`），与 200 ms 收包解耦。
- `0x03` 请求 content = 单字节 **`0x7D`(125)**（`Er1BleCmd.java:111-124`）。〔推测〕语义是"单次最多返回 125 个采样点"（≈125 Hz 下 1 s），固件按自身缓冲返回实际点数；也可能是采样率参数，需真机确认。

### 8.2 RT_DATA 响应结构

`cmd=0x03` 的 content = **前 20 B `RtParam` + 其余 `RtWave`**（`Er1BleResponse$RtData.java:50-57`）。

**RtParam（20 B，`Er1BleResponse$RtParam.java:81-100`）**

| offset | 类型 | 字段 | 说明 |
|---|---|---|---|
| 0..1 | u16 LE | `hr` | 心率 bpm |
| 2 | u8 | `sysFlag` | bit0 `rFlag`（心律标志/结果有效）、bit1 `badSignal`、bit2 `poorSignal`、bit6-7 `batteryState`（`(v&0xC0)>>6`） |
| 3 | u8 | `battery` | 电量 %（App 显示 94% 即此字节） |
| 4..7 | u32 LE | `recordTime` | 已记录秒数；**仅当 byte[8] bit1 置位时有效**，否则读 0 |
| 8 | u8 | `runStatus` | 低 4 位 `curStatus`，高 4 位 `lastStatus` |
| 9..12 | u32 LE | `firstIndex` | 首样本序号（用于对齐波形；App 只打日志） |
| 13..19 | — | 保留 | 0 |

**字段语义（官方文档确认，`extract/sdk/LepuDemo/README.md` ER1 章）**：
- `batteryState`：**0 未充电 / 1 充电中 / 2 充电完成 / 3 低电量**（也与 HarmonyOS README「KtBleBattery」一致：0 正常使用 / 1 充电中 / 2 充满 / 3 低电量）。
- `curStatus`：**0 idle / 1 preparing / 2 measuring / 3 saving file / 4 save succeed / 5 less than 30s → file not saved / 6 6 retests / 7 lead off**（导联脱落）。这是判断"设备当前在干什么"的关键字段。
- `recordTime`：单位秒；用于进度/超时提示（App 里有"测量超过 1 天"的提示，`BaseDashboardFragment.java:365-373`）。
- 官方 SDK 的 `RtParam` 字段名：`hr / rSignal / badSignal / poorSignal / batteryState / battery / recordTime / curStatus`（`extract/ble/aar143-src/.../ext/er1/RtParam.java`）。**【官方确认】**

**RtWave（`Er1BleResponse$RtWave.java:59-83`）**

| offset | 类型 | 含义 |
|---|---|---|
| 0..1 | u16 LE | `len` 点数 N；若 `N*2 != len(rest)` 则强制 `N=len(rest)/2`（容错） |
| 2.. | N × int16 LE | 采样值（ADC 原始） |

换算（`data/Er1DataController.java:17-22`）：
```python
mv = int16 * 1806.3 / 732119.04        # ≈ int16 * 0.00246717 mV
# 特例: int16 == 0x7FFF (b1=-1,b2=127) 表示"无效/间隙"，App 直接返回 0.0f
```
→ 满量程 int16 ±32767 ≈ ±80.85 mV。**1 LSB ≈ 2.467 µV**。
**官方文档原文**：`sampling rate : 125HZ`、`mV = n * 0.002467`、`ecgFloats = ecgShorts * 0.002467`（`extract/sdk/LepuDemo/README.md` ER1 章）→ 与上面公式一致。**【官方确认】**
采样率 **125 Hz** 交叉验证：文件解码 125 Hz（§10）；200 ms 轮询若回 25 点 = 50 B，content=72 B，帧 80 B，正好符合 MTU 247 与实时节奏。
`RtParam` 未显式给采样率，`0x09` 的 `content[0]` 是"samplingRate"字段（`Er1BleInterface.java:282`），〔推测〕其值=125。
官方 SDK 的 `RtWave` 字段：`ecgBytes / ecgShorts / ecgFloats / ecgFloatsFilter`（滤波后波形），见 `ext/er1/RtWave.java`；HarmonyOS 文档要求接入方用 `EcgFilter.filter()` 再显示（App 内对应 `DuoekHomeActivity.a1()` 等本地滤波）。

**RT_AXIS（0x09，`Er1BleInterface.java:259-301`）**：`content[0]=samplingRate`、`content[17]=samplingNum(N)`、`content[18..18+2N)=N×int16`。App 只是打印/事件，不参与显示。

### 8.3 另一条实时通路（旧 Viatom 栈）

`DuoekBleService.O()`：发 `0x03` content `{125}`；`R()` 里用 `60000/DataController.f55376i` ms 定时重发（`DuoekBleService.java:858-865, 904-924`），`f55376i` 由另一条标准 HR Measurement 特征（UUID `00002A37-…`，`E(10807)`，`:694-696`）的 `bArr[1]` 赋值（`:1466-1470`）。〔推测〕旧实现按心率动态调整轮询周期；**新 App（Lepu 栈）固定 200 ms**，以新栈为准。

---

## 9. 文件列表与下载【已核实】

### 9.1 文件列表（0xF1）

`Er1BleResponse$Er1FileList.java:51-61`：

| offset | 类型 | 含义 |
|---|---|---|
| 0 | u8 | 文件个数 n |
| 1+16i .. 16+16i | 16 B | 第 i 个文件名，UTF-8，`\0` 补齐；`trim()` 后使用 |

- 列表为空时 content 长度==0（`Er1BleInterface.java:366-376`）。
- 文件名约定：`R<yyyyMMddHHmmss>` = 心电记录文件；`E<yyyyMMddHHmmss>` = 事件/标记文件。〔已核实于 App 判定逻辑：`Er1DownLoadIm.java:1648` `getFileName().contains("E")`；`:1402,1416,1433` 用 `contains("R")` 区分；`Er2File.java:26` `DATE_PATTERN_IN_ER1="yyyyMMddHHmmss"`，`:501-509` 按 `[1..4]=年,[5..6]=月…` 解析文件名时间〕
- 例：`R20261018103000`（15 字符，第 16 字节 0）。

### 9.2 下载状态机（`Er1BleInterface.java:378-470`）

1. 发 `READ_FILE_START(0xF2)`：content = 文件名 16 B（不足补 0）+ offset 4 B LE（首次 0），len=20，整帧 28 B。
2. 响应 `0xF2`（`pkgType==1`）：content = **4 B 文件总大小 u32 LE**（`ByteArrayKt.toUInt(content)`，`:388`）。
   - 大小==0 → 直接发 `READ_FILE_END(0xF4)`；
   - 否则创建 `Er1File(model, name, size, userId, offset)`，发 `READ_FILE_DATA(0xF3)` + 当前 offset。
   - 若 `isCancelRF/isPausedRF` → 发 `0xF4` 中止。
3. 响应 `0xF3`（`pkgType==1`）：content = 本块数据；`Er1File.a(content)` 把数据 `System.arraycopy` 到 `content[offset..]`，同时 `DownloadHelper.c(...)` **边收边追加落盘**；`index += len(content)`。
   - `index >= fileSize` → 发 `0xF4`；否则发 `0xF3` + 新 offset（**offset = 已收字节数**）。
   - 进度事件：`com.lepu.ble.er1.reading.file.progress` = `index*1000/fileSize`（`:423`）。
4. 响应 `0xF4`（`pkgType==1`）：校验 `index == fileSize` → `com.lepu.ble.er1.read.file.complete`，否则 `read.file.error`（`:439-470`）。
- 中途失败/断连：`com.lepu.ble.er1.read.file.error`；恢复读用 `continueRf(userId, fileName, offset)` → `dealContinueRF`（`BleInterface.java:297-302`、`Er1BleInterface.java:81-101`）。
- **每包长度**：由设备决定，App 不请求固定长度；理论上限受 `protocolMaxLen`（GET_INFO b[31..32]）与 MTU 247 约束〔推测：一包通常几百字节〕。请求帧 `0xF3`/`0xF4` 都是 8/12 字节，远小于 MTU。
- 无 per-block 超时（见 §4.3）。
- 落盘：`DownloadHelper.c(model,userId,fileName,suffix,data)` → `<rawFolder[model]>/<userId><HexString.c(fileName)>.dat`，**末尾追加**（`download/DownloadHelper.java:74-99`；`HexString.c` 把非安全字符转成安全文本，正常 ASCII 文件名基本原样）。

### 9.3 触发链（谁在调）

`Er1DownLoadIm`（`mvp/inter/Er1DownLoadIm.java`）负责 UI/调度：`BleUtilService.Z0/U0/...`→`BleServiceHelper.readFile`；`read.file.complete` 后：含 `"E"` 走事件标记入库（`RealmHelper.l0`），否则走 ECG 记录入库（`RealmHelper.k0`，写入 `"125,II,405,"+样本` 文本，`:1089-1145`、`:1216-1218`）。USB OTG 通路同文件 `g1()/K0()/q0()`（VID 0x1915 / PID 0xF34E，扫描 `startsWith("R")/("E")`，`:658-680, :672`）。

---

## 10. `.dat` 心电图文件格式【已核实 + 脚本验证】

解析器：`com/viatom/lib/duoek/model/Record.java`（`parse()` `:644-665`、`getWaveData()` `:580-586`、`setFilterWaveData()` `:1184-1207`）；同款 `Er2File.java:271-289/:457-475`。差分解码：`com/viatom/lib/duoek/utils/DataConvert.java:108-144`。

### 10.1 整体布局

解析器：**App** `Record.java`；**官方 SDK** `ext/er1/Er1EcgFile` + 混淆实现 `doae/docj.java`（`extract/ble/aar143-src/sources/doae/docj.java`）——两者一致。官方 `docj` 直接给出：`waveData = bytes[10, L-20)`、`recordingTime = bytes[L-20, L-16)`、`dataCrc = bytes[L-16, L-14)`、`magic = bytes[L-4, L)`。**【官方确认】**

| 区域 | offset | 长度 | 内容 |
|---|---|---|---|
| 头 | 0 | 10 B | `[0]=fileVersion`（App 显示 "V" + 值）；`[1..9]` 官方解析器**完全忽略**（真机样本里疑似创建时间，见 §10.4） |
| 样本区 | 10 | `L-30` | **1 字节/采样点**的差分压缩数据，范围 `[10, L-20)`（= 官方 `Er1EcgFile.waveData`） |
| `recordingTime` | `L-20` | 4 B | u32 LE，录音时长(秒)；样本数 = `recordingTime × 125`（实测精确相等） |
| `dataCrc` | `L-16` | 2 B | u16 LE = **CRC-16/CCITT-FALSE over `file[0:L-20)`**（poly 0x1021, init 0xFFFF, refin/refout=false, xorout 0） |
| 未知 | `L-14` | 10 B | 未解（3 份样本全 0，见 §10.4） |
| `magic` | `L-4` | 4 B | u32 LE = **`0xA55A0438`**（signed -1520827336）→ 文件末尾字节 `38 04 5A A5` |

`L = len(file)`，最小 30 B。校验：`magic == 0xA55A0438` 否则判"文件标志错误"（`Record.java:651-657`）。

> ⚠️ **纠正一个常见误解（含维护者早前结论）**：波形区是 `[10, L-20)`，**不是** `[10, L-51)`。
> App 的 `setFilterWaveData()` 循环写的是 `for (i=0; i<L-60; i++) h(data[i+10])`，最后一个字节是 `data[L-51]`，因此**少解了最后 25~30 个样本**（0.2~0.24 s）。
> 用 3 份官方真机样本实测：
>
> | 样本 | L | recordingTime | 官方范围 `[10,L-20)` 解出样本 | `rt×125` | App 范围 `[10,L-51]` |
> |---|---|---|---|---|---|
> | R20210525181552.dat | 11,078,764 | 86400 | 10,800,000 | 10,800,000 ✓ | 10,799,970（少 30） |
> | R20210930114104.dat | 421,090 | 2820 | 352,500 | 352,500 ✓ | 352,470（少 30） |
> | R20211015090642.dat | 11,510,916 | 86400 | 10,800,000 | 10,800,000 ✓ | 10,799,975（少 25） |
>
> ⇒ **用 `[10, L-20)` 解码，样本数恒等于 `recordingTime × 125`**；App 的少 30 是它自己的循环边界 bug（不影响 App 显示，但自己写解析器时不要照抄）。

### 10.2 差分压缩状态机（`DataConvert.h(byte)`）【已核实】

解码器维护 `prev`（当前样本值）与 `state`：

| 输入 | 行为 | 输出样本？ |
|---|---|---|
| `state=0` 且 b ∈ [-126,126]（有符号） | `prev += b` | 输出 `prev`（1 B / 点） |
| `state=0` 且 b = `0x7F` | `state=3` | 不输出（该字节返回 `Short.MIN_VALUE` 被丢） |
| `state=0` 且 b = `0x81` | `state=4` | 不输出 |
| `state=0` 且 b = `0x80` | `state=1` | 不输出 |
| `state=1` | `low = b`；`state=2` | 不输出 |
| `state=2` | `prev = (b<<8) | low`（**16 bit LE 绝对值**）；`state=0` | 输出 `prev` |
| `state=3` | `prev += b + 127`（delta 127..382）；`state=0` | 输出 `prev` |
| `state=4` | `prev -= b + 127`（delta -382..-127）；`state=0` | 输出 `prev` |

⇒ 编码规则：**\|Δ\|≤126 → 1 B；127..382 → `7F x`；-382..-127 → `81 x`；更大跳变 → `80 lo hi`（3 B 绝对重同步）**。
`0x7FFF`(=32767) 是 padding 标记：`setFilterWaveData` 会统计末尾连续 `0x7FFF`（`endNullValueCount`）并裁掉，同时用它修正实时 `recordingTime`（`recordingTime -= endNullValueCount/125`，余数再 -1）。
`Short.MIN_VALUE(-32768)` 是"控制字节占位"，解码后必须丢弃 —— 这也是为什么不能简单按固定 1 B/点解析。

脚本 `scripts/ble_er1.py` 完整实现了这套解码器，并用逆编码器做了 **500 点 round-trip 完全一致**验证（`py scripts\ble_er1.py selftest`）。

### 10.3 采样率与幅度

- 采样率 **125 Hz**：`RealmHelper.java:994/1103/1105/1440`、`RealmTools.java:378`、`DuoekBleService.java:533` 都写 `"125,II,405,"` 作为 AI 分析输入头；`Er2File.java:100-106` 用 `/125` 把 padding 点数换算成秒。样本数值与实时流同为 ADC 域，可按同一公式变 mV（§8.2）。
- 时长 = `recordingTime`（秒，u32 LE），也可用 `样本数/125` 校验。
- 事件文件 `E*.dat`（`ble/data/Er1EventFile.java:64-80`）：`[0]=fileVersion,[1]=fileType,[8..9]=deviceModel(u16 LE)`，之后每 **16 B** 一个 Event：`[0..3]=tagIndex`（u32 LE 样本号）、`[4..5]=tagType`（u16 LE）。App 用 `时间戳 + tagIndex/125` 定位标记点（`RealmHelper.java:1216-1218` 一带）。

### 10.4 尾部 / 头部细节（真机样本实测）

- **尾部结构已闭合**：`[L-20, L-16)`=recordingTime、`[L-16, L-14)`=CRC16、`[L-14, L-4)`=10 B 未知、`[L-4, L)`=magic。3 份样本的 `[L-14, L-4)` **全部为 0**。
- `dataCrc` **算法已解**：CRC-16/CCITT-FALSE，范围 `file[0:L-20)`。用 `scripts/ble_crc_probe.py` 在最小样本上穷举 13 种 CRC16 变体 × 11 种范围命中（`0:L-20` + `CRC16/CCITT-FALSE`），再在 3 份样本上全部验证通过。
  ```python
  def crc16_ccitt_false(data: bytes) -> int:   # poly 0x1021, init 0xFFFF, 无反射, xorout 0
      crc = 0xFFFF
      for b in data:
          crc ^= b << 8
          for _ in range(8):
              crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
      return crc
  assert crc16_ccitt_false(blob[0:len(blob)-20]) == u16le(blob[-16:-14])
  ```
- **头部 `[1..9]`**：官方解析器忽略。真机样本观察（3 份）：`[1..2]`=年(u16 LE)、`[3]`=月、`[4]`=日、`[5]`=时 **都与文件名 `R<yyyyMMddHHmmss>` 的年/月/日/时一致**；`[6]`=分、`[7]`=秒 与文件名差几秒~十几分钟（例：R20210930114104 → 头 `e5 07 09 1e 0b 28 3b` = 2021-09-30 11:40:59；R20211015090642 → `e5 07 0a 0f 09 06 25` = 2021-10-15 09:06:37）。〔推测〕设备 RTC 的"文件创建/开始记录时刻"，文件名用另一时刻或下载时刻；**写解析器时忽略即可**。
- 样本区首尾可能出现连续 `0x7FFF`（`R20210525181552.dat` **开头**就有 84 个 0x7FFF；`R20210930114104.dat` **结尾**有 6,579 个）。`setFilterWaveData` 只裁**尾部**连续 0x7FFF，**不裁头部**，所以 App 可能把开头 padding 当 0 mV 画出来。自己解析时建议两端都裁（或按 `curStatus=lead off` 处理）。
- `E*.dat` 事件文件的 `fileType` 取值与 event 语义：App 只用 `tagIndex/tagType` 打标（`Er1EventFile.java`），官方 SDK 未暴露事件文件解析类。

### 10.5 第二种文件：HR 文件（VBeat / Er1HrFile）【官方确认】

官方 SDK 除 `Er1EcgFile` 外还暴露 `Er1HrFile`（混淆实现 `doae/dogd.java`，toString 里叫 "VBeatHrFile"），是 ER1 家族（VBeat/HHM1 等心率手环形态）的**心率记录文件**：

| 区域 | offset | 长度 | 内容 |
|---|---|---|---|
| 头 | 0 | 10 B | `[0]=fileVersion`；其余忽略 |
| 点数据 | 10 | `(L-30)/3` × 3 B | 每点 3 字节：`[0]=hr(u8)`、`[1]=motion(u8)`、`[2]=flags(u8, bit7=vibration)` |
| `recordingTime` | `L-20` | 4 B | u32 LE 秒 |
| 未知 | `L-16` | 12 B | 未用 |
| `magic` | `L-4` | 4 B | 同上（`0xA55A0438`） |

⇒ 点数据恰好止于 `L-20`（`10 + 3×n = L-20`，`n=(L-30)/3`）。**注意：它没有 dataCrc 字段**（`dogd` 不读 L-16）。区分 ECG 文件与 HR 文件：ECG 文件有 CRC 且波形是差分压缩；HR 文件每点 3 字节且 hr 直接可读（可用 `(L-30)%3==0` + 第 3 字节是否只在 bit7 有值来启发式判断，最稳妥是按设备型号/文件名来源区分）。【官方确认（`doae/dogd.java` 解析逻辑）】

> 与 `assets/demo_test_ecg_data.xml` 的关系：**无关**。该资产是 **HL7 aECG (AnnotatedECG) XML 模板**，由 `com/lepu/lepucare/util/XmlUtil.java:137` 读取并填充，调用方是 ER3/Lepod 路径（`Er3DashboardFragment.java:3359`），不参与 ER1 `.dat` 解析。模板里 `TIME_ABSOLUTE increment="0.004"`（250 Hz）与 ER1 的 125 Hz **不一致**，不要拿它当 ER1 采样率依据。

---

## 11. 鉴权 / 加密 / 绑定 / 解绑【已核实 + 官方确认】

### 11.1 是否加密：**ER1 不加密，明文裸帧**（三条独立证据）

1. **官方 SDK 加密白名单不含 ER1**：`lepu-blepro-1.4.3.aar` 的 `com/lepu/blepro/objs/Bluetooth.java:2009`：
   ```java
   public static boolean isEncryptDevice(int i) { return ENCRYPT_DEVICES.contains(i); }
   ```
   `ENCRYPT_DEVICES`（同文件 `:516`）=
   `{30,42,14,37,35,36,38,57,85,86,87,88,58,60,89,90,70,80,81,83,84,97,98, PC_60NW_NO_SN, PO6B_WE, POD_1W_WU, S5W_VU, CMB590611, PC66B_VE, KS60FW, LD_TECK, 51, 93, 99}`
   —— **没有任何 ER1 型号（7/16/127/145/146/147/148）**。SDK 基类 `doa/doa.java:591` 只有在 `isEncryptDevice(model)` 为真时才走 `encrypt()`。
2. **官方 SDK 的 ER1 命令构造器全是明文**：`doad/ifbf.java` 里 17 个 `bArr[0]=-91(0xA5); bArr[1]=cmd; bArr[2]=~cmd; … bArr[len+7]=CRC8`，没有 `EncryptUtil`/AES 调用；ER1 接口实现 `doab/docd.java` 也没有 `encrypt`/`needEncrypt` 覆写。对比：官方只有 `ventilatorEncrypt(model,id)`（呼吸机）和通用 `setEncryptKey(key,token)`（给加密机型用）。**【官方确认】**
3. **App 侧同结论**：`Er1BleCmd.java` 所有构造直接写 content（`LpBleCmd.m()` 里才 `EncryptUtil.b(data,key)`），`Er1BleInterface` 未覆写 `needEncrypt()`（默认 false，`base/BleInterface.java:563-565`），也没有调用 `encrypt()`。**【已核实】**
4. 实测抓到的帧（README 示例/样本）没有加密头/填充；`.dat` 文件本身也未加密。

> 参考：`setEncryptKey(key, token)` 是通用 API（自定义 key/token，连设备前调用；`extract/sdk/LepuDemo/README.md:83-88`），与 ER1 无关。

### 11.2 无配对/绑定握手

- 连接后 `onDeviceReady()` 直接 `syncTime()`（0xEC）；没有 challenge/token/白名单命令（`base/BleInterface.java:824-863`）。官方 README/HarmonyOS 文档也是"初始化后一般自动同步时间"（HarmonyOS `Er1Device.init()` → `setTime()` 自动）。
- Android 层不强制配对；`needPair` 只用于弹系统配对框，ER1 路径不需要。
- **"绑定"= 纯 App 侧**：`ConnectEr1Fragment` 里 `com.lepu.ble.er1.info` 事件 → `BleUtilService.d(lepuDevice, bluetooth)` 判断机型匹配 → `RealmHelper.a0(...)` 存设备信息 + `LiveEventBus("BleBindState").post(2)`（`bind/ConnectEr1Fragment.java:64-83`）。**设备端不知道是否被绑定**。
- **"解绑"= 纯本地，无 BLE 命令**：`Er1InfoActivity.onClickUnbind()` → `BindUIHelper.showUnBindTip(deviceType)` → `unbind(3)` → `unbindLocal(3)` → `SyncManager.f()` + `BindDeviceUtils.D(3)` + `BleUtilService.k1(3)`；`k1(3)` 只做：删 SP `er1_device_name`/`er1_device_address`、把所有 ER1 机型接口标记断开并从 `BleServiceHelper` 映射里移除（`util/BindUIHelper.java:192-239`、`bind/BleUtilService.java:1023-1037, 1163-1183`）。云解绑只对 deviceType 21/36/48/51 生效（`:192-220`），ER1 不请求云。
- **恢复出厂设置**（设备信息页按钮，`Er1InfoActivity.java:524-540`）：
  - `sendFactoryReset()` → `BleUtilService.O(model)` → `0xE3 FACTORY_RESET`：清配置，**保留记录文件**（响应 `com.lepu.ble.er1.reset.factory`）。
  - `sendResetAll()` → `BleUtilService.P(model)` → `0xEE FACTORY_RESET_ALL`：连文件一起清（响应 `com.lepu.ble.er1.reset.factory.all`）。
  - 选择逻辑：`showResetAllDialog(145==model||8==model||7==model)`（`:229-236`）—— ER1 会弹"是否连数据一起清"。
  - 另有 `0xE2 RESET`（软复位，`er1Reset(model)`，响应 `com.lepu.ble.er1.reset`）。
  - 官方 API：`er1FactoryReset` / `er1FactoryResetAll` / `er1Reset`（README ER1 章第 9 条只公开 `er1FactoryReset`）。

---

## 12. 固件升级（DFU）【已核实（框架）/ 推测（设备侧 UUID）】

- 入口：设备信息页"固件升级"→ 服务器查版本 `DeviceUpdateActivity.getO2Version()`（`er1/DeviceUpdateActivity.java:73-94`）：POST `https://lepucare.lepudev.com` 的 `firmwareUpgradeVerification`，参数 `accountId, deviceType="121", serialNumber=SN[0:10], bltVersion, versionCode=fwVersion`；返回 `Er1UpdateBean{ versionCode, fileZipUrl(app), btlLocate(bootloader), bltVersion, isUpgrade, description }`（`mvp/model/entity/Er1UpdateBean.java`）。
- 升级执行：`er1/DfuUpdateFragment.java`
  - 下载两个 zip 到 `Constant.e()/app.zip`、`bootloader.zip`（`:41-44, 230-253`）；
  - 先用 `0xF1`/读文件/`0xEC` 走不到；此处先比较 bootloader 版本，需要时先升 bootloader，再升 app（`:313-335, 367-398`）；
  - **Nordic Secure DFU**：`DfuServiceInitiator(address).setDeviceName(name).setKeepBond(false).setForceDfu(false).setPacketsReceiptNotificationsEnabled(false).setPacketsReceiptNotificationsValue(12).setUnsafeExperimentalButtonlessServiceInSecureDfuEnabled(true).setZip(uri,path).start(context, DfuService.class)`（`:400-417`）；
  - `DfuService extends no.nordicsemi.android.dfu.DfuBaseService`（`er1/DfuService.java`），进度/结果由 Nordic `DfuProgressListener` 回调。
- 结论：**升级包 = 标准 Nordic DFU zip**（含 manifest + init packet + bin），走 Nordic 库与设备 bootloader 的 DFU 服务；`setUnsafeExperimentalButtonlessServiceInSecureDfu` = 通过 App 内 buttonless 特征跳 bootloader。
- **官方 SDK 不提供 ER1 升级 API**：【官方确认】`lepu-blepro-1.4.3.aar` 的 `classes.jar` 里 **0 个** `dfu/Dfu/OTA` 类；Android README 的 ER1 API 列表（er1GetInfo/…/er1FactoryReset）也没有升级接口。所以升级流程完全在 LepuCare App 内、由 App 自带 `no.nordicsemi.android.dfu` 库实现（APK 内 `no/nordicsemi/android/dfu/*` 完整存在）。**要自己做升级，只能复刻 Nordic DFU；官方不给 ER1 的 DFU 协议封装。**
- 〔推测〕设备侧 DFU 服务/特征 UUID 采用 Nordic 标准（Secure DFU `0000FE59-…` 或 buttonless `8EC9000x-F315-4F60-9FB8-838830DAEA50`）——APK/SDK 里都**没有**写死 ER1 的 DFU UUID（全局搜索 `FE59`/`8EC9000` 只命中第三方 icomon 库），因此无法从 APK 100% 确认，需真机 gatt 枚举。
- 能否自己打补丁：理论上可自建 Nordic DFU zip 重刷（bootloader 若已解锁 flash 写保护则受 `0xEB BURN_LOCK_FLASH` 状态影响）〔推测〕；风险高，未验证。
- 官方服务器接口（升级查询）：`POST https://lepucare.lepudev.com/... firmwareUpgradeVerification`，`deviceType="121"`、`serialNumber=SN[0:10]`、`bltVersion`、`versionCode=fwVersion`（`DeviceUpdateActivity.java:82-92`）—— 需要账号 token（`PasmUtil.b()` 包装），自己刷机可绕过 App 直接下 `fileZipUrl`/`btlLocate` 两个 zip。〔推测：接口鉴权细节未验证〕

---

## 13. 从扫描到拿到一段 ECG 的最小命令序列（可直接照做）

### 13.1 前置

- 打开蓝牙 → 扫描（**不加 ScanFilter**）→ 找名字含 `ER1`（或 `ER1-S/-H/-L/ER1S/VBeat`）的设备；记下 MAC 与 advertised name。
- 连接 → 请求 MTU 247（可选 2M PHY、HIGH priority）→ 按 §3 UUID 找 service/write/notify → 打开 notify。

### 13.2 握手（3 条命令，绑定/展示信息）

```
1) SET_TIME 0xEC   年(LE16) 月 日 时 分 秒            -> 响应 0xEC pkgType=1
2) GET_INFO 0xE1   空                                  -> 响应 0xE1 content≥38B（LepuDevice，§6）
3) GET_CONFIG 0x00 空                                  -> 响应 0x00 content=12B（Er1Config，§7）
   （可选 SET_CONFIG 0x04 打开需要的开关，例如 wave/bat/event；心率提醒阈值也在这里）
```
> App 实际顺序：连接就绪自动发 `0xEC`（`onDeviceReady`），随后页面/绑定流程发 `0xE1`，拿到 info 后发 `0x00` 读配置（`Er1InfoActivity.java:372`）。绑定 = 把 `0xE1` 内容存本地（§11）。

### 13.3 A. 实时波形（内存里拿一段 ECG）

```
rtHandler.postDelayed(loop, 500ms)                       # 首包 500ms
loop():
    send(0x03, content=[0x7D])                           # GET_RT_DATA
    等待 0x03 响应（pkgType=1）：
        param = content[0:20]                            # hr/battery/recordTime/runStatus/firstIndex
        n     = u16le(content[20:22])
        adc   = int16le(content[22 : 22+2n])             # 125 Hz
        mv    = [v*1806.3/732119.04 if not 0x7FFF else 0 for v in adc]
        ecg.extend(mv)                                   # 拼帧：按收到顺序连续拼接即可
    rtHandler.postDelayed(loop, 200ms)                   # 200ms 一包 ≈ 25 点/包（推测）
停止：send(0x05, 空)  # STOP_ECG；同时停止定时器
```
- 若需要状态/电量：直接用 param.battery / param.hr / param.sysFlag，无需额外命令。
- 若固件推送 `0x01`/`0x02`（旧式流），按 §8.2 解析（`0x01` 是裸 `[u16 len][int16×N]`，`0x02` 是纯 20 B RtParam）。

### 13.4 B. 离线 ECG 文件（拿设备里已记录的一段，推荐）

```
# 1. 列文件
send(0xF1, 空)                        -> 响应 0xF1: [n][n×16B 名]  # 取一个 "R..." 名字
# 2. 开始读，拿总大小
send(0xF2, name16 + u32le(0))         -> 响应 0xF2: content = u32le(fileSize)
offset = 0; buf = b""
while offset < fileSize:
    # 3. 读一块
    send(0xF3, u32le(offset))         -> 响应 0xF3: content = chunk
    buf += chunk; offset += len(chunk)
# 4. 结束
send(0xF4, 空)                        -> 响应 0xF4: pkgType=1
# 5. 解码 .dat（§10）
magic = u32le(buf[-4:])               # 必须 == 0xA55A0438
recordingTime = u32le(buf[-20:-16]);  dataCrc = u16le(buf[-16:-14])
assert dataCrc == crc16_ccitt_false(buf[0:len(buf)-20])   # CRC16/CCITT-FALSE
version = buf[0]
prev=0; state=0; samples=[]
for b in buf[10 : len(buf)-20]:       # 官方 Er1EcgFile.waveData 范围，§10.2 状态机
    ...（见 scripts/ble_er1.py 的 decompress_wave）
assert len(samples) == recordingTime * 125        # 官方样本实测恒成立
去除首/尾连续 0x7FFF padding（尾部 App 会裁，头部 App 不裁）→ 得到 125 Hz 采样序列
```
> 校验码：3 份官方样本 `dataCrc` 全部通过（`R20210525181552`: 0xD85A；`R20210930114104`: 0xD2C8；`R20211015090642`: 0xAF54）。

### 13.5 时序图（文件下载）

```
App                                  ER1
 |-- connect / MTU / notify enable -->|
 |-- 0xEC SET_TIME ----------------->|
 |<-- 0xEC ok -----------------------|
 |-- 0xE1 GET_INFO ----------------->|
 |<-- 0xE1 LepuDevice --------------|
 |-- 0xF1 GET_FILE_LIST ------------>|
 |<-- 0xF1 [n][names] --------------|
 |-- 0xF2 READ_FILE_START(name,0) -->|
 |<-- 0xF2 u32 fileSize ------------|
 |-- 0xF3 READ_FILE_DATA(0) -------->|
 |<-- 0xF3 chunk ...（可多帧粘在一起）|
 |-- 0xF3 READ_FILE_DATA(offset) --->|
 |<-- 0xF3 chunk --------------------|
 |            ... 循环 ...            |
 |-- 0xF4 READ_FILE_END ------------>|
 |<-- 0xF4 ok (pkgType=1) ----------|
```

---

## 14. 命令速查（tl;dr）

- 读配置 `A5 00 FF 00 xx 00 00 CRC`
- 实时 `A5 03 FC 00 xx 01 00 7D CRC`（每 200 ms）
- 设备信息 `A5 E1 1E 00 xx 00 00 CRC`
- 对时 `A5 EC 13 00 xx 07 00 [yy yLo 年Hi 月 日 时 分 秒] CRC`
- 文件 `F2`（28 B 帧）→ `F3`（12 B 帧）循环 → `F4`（8 B 帧）
- 心率提醒 `A5 04 FB 00 xx 0C 00 [bitfield th1 th2 30 0×8] CRC`，bit0=1 开启

---

## 15. 来源索引（关键文件/行号）

| 内容 | 文件:行号 |
|---|---|
| GATT UUID / MTU / PHY | `ble/Er1BleManager.java:49-98` |
| 连接参数 | `ble/Er1BleInterface.java:479-501` |
| 帧构造（全部命令） | `ble/cmd/Er1BleCmd.java:23-280` |
| 帧解析 | `ble/cmd/Er1BleResponse$Er1Response.java:58-68` |
| CRC | `ble/cmd/BleCRC.java:10-21` |
| 收包/拆粘包/响应分发 | `ble/Er1BleInterface.java:166-476` |
| RT 轮询 | `base/BleInterface.java:95-131, 894-900, 1035-1041`；`blepro/BleServiceHelper.java:6537-6542`；`lepucare/bind/BleUtilService.java:466-469, 563-565` |
| RtParam/RtWave/RtData | `ble/cmd/Er1BleResponse$RtParam.java:81-100`、`$RtWave.java:59-83`、`$RtData.java:50-57` |
| mV 换算 | `ble/data/Er1DataController.java:17-22` |
| Er1Config | `ble/data/Er1Config.java:73-96, 152-167` |
| 心率提醒页 | `lepucare/mvp/ui/activity/Er1HrAlertActivity.java:57-58, 93-101, 253-309` |
| 设备信息页 | `lepucare/mvp/ui/activity/Er1InfoActivity.java:164, 331-372, 403-540, 622-711` |
| LepuDevice | `ble/data/LepuDevice.java:87-120` |
| 文件列表/文件对象 | `ble/cmd/Er1BleResponse$Er1FileList.java:51-61`、`$Er1File.java:41-68` |
| 下载状态机 | `ble/Er1BleInterface.java:378-470` |
| 落盘 | `blepro/download/DownloadHelper.java:32-99` |
| .dat 解析 | `com/viatom/lib/duoek/model/Record.java:580-586, 644-665, 1184-1207`；`Er2File.java:271-289, 457-475` |
| 差分解压 | `com/viatom/lib/duoek/utils/DataConvert.java:108-144` |
| 事件文件 | `ble/data/Er1EventFile.java:64-80` |
| 绑定 | `lepucare/bind/ConnectEr1Fragment.java:64-120` |
| 解绑 | `lepucare/util/BindUIHelper.java:192-239`；`lepucare/bind/BleUtilService.java:1023-1037, 1163-1183` |
| 扫描 | `base/LpWorkManager.java:236-351, 402-409, 514-524`；`utilpro/data/ble/Bluetooth.java:59-65, 240-246, 620-637` |
| DFU | `lepucare/er1/DfuUpdateFragment.java:41-44, 230-253, 400-417`；`DeviceUpdateActivity.java:73-94`；`er1/DfuService.java` |
| 旧栈对照（同一协议） | `com/viatom/v2/ble/protocol/RequestPkg.java`、`RespPkg.java`、`io/BleFileReader.java`、`io/BleCmdRw.java`、`utils/CRCUtils.java` |
| **官方 SDK 1.4.3（混淆）** | `extract/ble/aar143-src/sources/doad/ifbf.java`（Er1BleCmd）、`doab/docd.java`（Er1BleInterface）、`doa/doa.java`（BleInterface）、`doae/docj.java`（Er1EcgFile）、`doae/dogd.java`（Er1HrFile）、`com/lepu/blepro/objs/Bluetooth.java:516`（ENCRYPT_DEVICES）、`com/lepu/blepro/ext/api/Er1Handler.java`、`ext/er1/*.java` |
| **官方文档** | `extract/sdk/LepuDemo/README.md` ER1 章（UUID/125Hz/mV/curStatus/config/API）、`extract/sdk/LepuDemo-HarmonyOS/README.md` 第五章（蓝牙名全表/API/LepuDevice 字段/KtBleBattery） |
| **官方真机样本** | `extract/sdk/Lepu-AI/ecg_demo_file/*.dat`（3 份，验证 .dat 全字段与 dataCrc） |

---

## 16. 仍未解 / 推测清单（诚实标注，本版已大幅缩短）

已由官方 SDK/样本**结案**：帧格式、CRC8、命令表（17 条，官方 `ifbf` 逐字节复核）、.dat 波形范围与样本数、`dataCrc` 算法、1 字节/点差分压缩、文件下载状态机、加密（无）、扫描规则、实时轮询周期。

| # | 项 | 现状 |
|---|---|---|
| 1 | `.dat` 头 `[1..9]` | 官方解析器忽略；〔推测〕文件创建时间（年月日时与文件名一致，分秒有偏差） |
| 2 | `.dat` 尾部 `[L-14, L-4)` 10 B | 3 份样本全 0；用途未知（可能是预留/对齐） |
| 3 | `0x03` 请求载荷 `0x7D`=125 语义 | 〔推测〕单包点数上限（≈1 s@125Hz）；官方 SDK 也固定发 125（`ifbf.doag()`），文档未解释 |
| 4 | `0x01` RT_WAVE / `0x02` RT_PARAM / `0xE4` 电量推送 的触发条件 | 〔推测〕旧固件主动推送；新 App 与官方 SDK 都只用 0x03 轮询 |
| 5 | `Er1Config` bit1-4（bat/wave/axis/event）在设备侧的确切作用 | UI 语义已确认（电量/波形/事件开关）；〔推测〕控制设备推送哪些数据。**官方 SDK 的 setConfig 只发 3 字节（无这些开关）**，说明这是新协议扩展，需真机验证 bit 语义 |
| 6 | `.dat` `E*` 事件文件 `fileType` 取值 | 未展开 |
| 7 | 文件块大小、`protocolMaxLen` 与 MTU 的实际约束 | 设备决定；未见固定值（官方/App 都按收到的块推进 offset） |
| 8 | DFU 服务/特征 UUID、升级包 manifest 规则 | 〔推测〕Nordic 标准；APK/SDK 内均无 ER1 DFU UUID（见 §12） |
| 9 | 实时采样率是否严格 125 Hz | 强证据（文件 125 Hz = rt×125 精确 + 官方文档 125HZ），未逐点计数 |
| 10 | 真机广播是否含 manufacturer data / advertise service UUID | 未见解析代码；App 与官方 SDK 都按**设备名**识别 |
| 11 | `0xEA BURN_FACTORY_INFO` 请求体 | App 与官方 SDK 均无请求构造，只有响应分支 |
| 12 | 设备"预计可测量 2 天 20 小时"的估算 | App 本地算法（`commonres/utils/er1/BatteryUtil`），非设备字段 |
| 13 | HR 文件（`Er1HrFile`）的设备型号适用范围 | 官方类名 "VBeatHrFile"，〔推测〕VBeat/HHM1 等手环形态；ER1 贴片用 ECG 文件 |

---

## 17. 脚本说明

| 脚本 | 用途 |
|---|---|
| `scripts/ble_er1.py` | 主脚本：`crc8/build_frame/parse_stream`（帧与拆粘包）；`Er1Config`；`parse_rt_param/wave/data/axis`（实时流+mV）；`parse_file_list`；`parse_lepu_device`；`decompress_wave/parse_dat/build_dat`（.dat 编解码） |
| `scripts/ble_crc_probe.py` | `.dat` `dataCrc` 算法穷举：13 种 CRC16 变体 × 11 种范围 × 3 份官方样本 → 命中 `CRC16/CCITT-FALSE over [0,L-20)` |

```powershell
py scripts\ble_er1.py selftest            # 打印所有示例帧 hex + 解析演示 + .dat round-trip
py scripts\ble_er1.py dat <真机.dat>       # 解码一份 .dat（打印样本数/magic/CRC/头部/尾部）
py scripts\ble_er1.py make-dat out.dat    # 生成合成 .dat（验证解码器）
py scripts\ble_crc_probe.py               # 复核 dataCrc 算法（官方样本目录可传参）
```

`selftest` 会打印 §4.2 表里的全部 hex，可直接复制到 nRF Connect / bleak 脚本。

---

## 18. 官方 SDK / 文档交叉验证索引（本版新增证据）

### 18.1 官方资料位置

| 资料 | 路径 | 用途 |
|---|---|---|
| 官方 Android SDK（AAR） | `extract/sdk/LepuDemo/app/libs/lepu-blepro-1.4.3.aar` | 反编译出 `extract/ble/aar143-src/sources/`，与 App 同源的第二份实现 |
| 官方接入文档（Android） | `extract/sdk/LepuDemo/README.md`（ER1 章 ~1046-1130 行） | UUID、125Hz、mV 公式、curStatus 枚举、config 语义、API 列表 |
| 官方接入文档（HarmonyOS） | `extract/sdk/LepuDemo-HarmonyOS/README.md` 第五章 | ER1 蓝牙名全表、API 列表（init/setTime/getDeviceInfo/getConfig/setConfig/getRealTimeData/stopRealTimeData/getFileList/getFileStart/getFileEnd/resetFactory）、`LepuDevice` 字段表、`KtBleBattery` |
| 官方真机样本 | `extract/sdk/Lepu-AI/ecg_demo_file/R20210525181552.dat`、`R20210930114104.dat`、`R20211015090642.dat` | 验证 .dat 格式、样本数=rt×125、dataCrc 算法、头/尾字段 |
| 官方 iOS 参考 | `extract/sdk/iOSERModule/...`（`VTER1Utils.mm` 为桩；真实现在 `ERModule.framework` 二进制里） | 未能从源码复核协议，仅作旁证 |

### 18.2 App 类 ↔ 官方 SDK 混淆类 对照

| 功能 | App（可读） | 官方 SDK 1.4.3（混淆） |
|---|---|---|
| ER1 命令构造 | `ble/cmd/Er1BleCmd.java` | `doad/ifbf.java` |
| ER1 BLE 接口 | `ble/Er1BleInterface.java` | `doab/docd.java`（`extends doa.doa`） |
| 响应包解析 | `Er1BleResponse$Er1Response` | `ifbi`（cmd/content/pkgType/offset） |
| 波形/参数/状态 | `Er1BleResponse$RtWave/RtParam/RtData` | `ifbk` / `ext/er1/RtParam`、`RtWave`、`RtData` |
| GET_INFO 解析 | `data/LepuDevice.java` | `dofa` + `ext/er1/DeviceInfo` |
| ECG 文件解析 | `Record.java`（App 侧 `com.viatom.*` 业务层） | `ext/er1/Er1EcgFile` → `doae/docj.java` |
| HR 文件解析 | （App 未用） | `ext/er1/Er1HrFile` → `doae/dogd.java` |
| CRC | `ble/cmd/BleCRC.java` | `dobm.doa(byte[])`（同表） |
| 基类（RT 任务/加密/连接） | `base/BleInterface.java` | `doa/doa.java` |
| GATT 管理 | `base/LpBleManager.java` | `dobd`（`setWriteType`/`sendCmd`） |
| 对外 API | `BleServiceHelper`（`er1GetInfo/er1GetFileList/er1ReadFile/startRtTask/stopRtTask/er1GetConfig/er1SetConfig/er1FactoryReset…`） | `BleServiceHelper_Java` + **Handler API**：`ext/api/Er1Handler`（`getInfo/syncTime/factoryReset/startRtTask/stopRtTask/readFile/getFileList/getConfig/setConfig/cancelReadFile`） |

### 18.3 与官方文档一致的结论（可直接引用）

- GATT UUID 三件套相同（README ER1 章明文）。
- `sampling rate 125HZ`、`mV = n * 0.002467`。
- `curStatus` 0~7 枚举、`batteryState` 0~3 枚举。
- config = `vibration switch + threshold1(超过每 10 s 震动) + threshold2(超过每 2 s 震动)`。
- 连接成功即发 SetTime（README："SDK will send this event when BluetoothDevice connected … EventEr1SetTime"；HarmonyOS："一般初始化后自动同步"）。
- 设备名集合：**Android README**：ER1 / VBeat / HHM1 / ER1S / ER1-S / ER1-H / ER1-W / ER1-L；**HarmonyOS README 更全**：再加 ER1-SP / CB1L-1 / LEPU ER1。→ 与 App 的 `Bluetooth.c(name)` 的 `contains("ER1")` 规则吻合（这些名字都含 "ER1"，VBeat/HHM1 需单独常量映射）。
- 文件下载 API：`getFileList()` → `getFileStart(fileName)` → 内部按 offset 循环 → `getFileEnd()`，与 §9 状态机一致。
- **加密**：官方 SDK 的 `ENCRYPT_DEVICES` 白名单无 ER1 型号（§11.1）。
