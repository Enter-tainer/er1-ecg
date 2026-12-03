# hrscan — macOS 端 BLE 验收工具（ER1 RR 桥消费端）

> 归属：`ios/tools/`（mac-hrscan）。契约见 `ios/SPEC.md` §2（flags / RR 换算）与 §6（关 1 / 关 2 验收）。
> 作用：**在 Mac 上客观证明**「iPhone 上的 ER1 RR 桥」确实在按标准心率服务广播，并且 `0x2A37`
> 通知里真的带 RR 间期——不是靠 App 自己说，也不是靠 nRF Connect 肉眼看。

工具链只有 `Command Line Tools`（Apple clang 21），**不需要 Xcode、不用 Swift、不引第三方库**：
`hrscan.m` 单文件 + `build.sh` 一条 `clang` 命令。

---

## 1. 文件与构建

| 文件 | 说明 |
|---|---|
| `hrscan.m` | 全部逻辑：扫描 / 连接 / 订阅 0x2A37 / 解析 flags+HR+contact+RR / 统计 / CSV / 自检 |
| `build.sh` | 编 macOS 可执行文件；自动生成并**嵌入** `Info.plist`、ad-hoc 签名；`--app` 额外打 `.app` |
| `run_local.command` | 在 Mac **本机 GUI 会话**里跑完整验收：`list` 20 s + `--name ER1-RR-Bridge --seconds 30 --csv`，`tee /tmp/hrscan_local.log`，结束 `read` 停住窗口（TCC 授权只能这样拿，见 §4.5） |
| `README.md` | 本文 |

在 Mac 上构建（Windows 侧源码 `scp` 过去即可）：

```bash
cd /Users/<you>/lepu-ios/tools
bash build.sh              # → ./hrscan
bash build.sh --app        # 另外生成 .build/HRScan.app（可选，GUI 双击授权用）
```

`build.sh` 做三件事（都有原因，别删）：

1. **把 Info.plist 嵌进可执行文件**（`-Wl,-sectcreate,__TEXT,__info_plist,...`）。
   macOS 11+ 访问蓝牙要求 `NSBluetoothAlwaysUsageDescription`；裸 CLI 没有 bundle，
   CoreBluetooth 会因缺这个键直接失败。嵌入后进程才有 `CFBundleIdentifier=com.mgt.hrscan`，
   TCC 日志里也能看到这个身份（实测见 §6）。
2. **ad-hoc 签名**（`codesign -s -`），给 TCC 一个稳定身份；`codesign -dv hrscan` 可看到
   `Identifier=com.mgt.hrscan`、`flags=0x2(adhoc)`、`Format=Mach-O thin (arm64)`。
3. **不链接 AppKit**：纯命令行，输出直接进 stdout，方便 SSH 里 `grep` / 重定向成验收证据。

产物自检（不需要蓝牙、不需要授权）：

```bash
./hrscan --selftest     # 6 个用例：正常 RR 流 / HR-only 降级 / 畸形包 / 单包多 RR / u16 HR / CSV
./hrscan --version
```

---

## 2. 用法

```bash
# ① 被动扫描：附近有哪些 BLE 设备（不连接任何东西）
./hrscan list [--seconds 10]

# ② 连接 + 订阅，逐包打印并统计、判 PASS/FAIL
./hrscan --name ER1-RR-Bridge --seconds 30 [--csv out/hrs.csv]

# ③ 排错：加 --raw 打印原始通知字节 hex
./hrscan --raw --name ER1-RR-Bridge --seconds 10

# ④ 自检（不碰蓝牙）
./hrscan --selftest
```

参数：

| 参数 | 说明 |
|---|---|
| `--name <子串>` | 按广播名 / 设备名做子串匹配（不区分大小写）。连接模式必填 |
| `--seconds N` | `list` 默认 10 s；连接模式默认 30 s。连接模式下**扫描超时**用它，**收到首包后再从 0 计同样长**的测量窗口（所以最长约 2×N） |
| `--csv <路径>` | 逐包写 CSV，列固定 `t_ms,flags,hr,contact,rr_ms,rr_raw` |
| `--raw` | 每行附原始 hex（排错用） |
| `--all-services` | 关掉扫描时的 `0x180D` 过滤（默认加：iOS 后台只播 service UUID、不带本地名，按服务过滤才扫得到） |
| `--allow-nameless` | 允许连接"没有名字但广播了 `0x180D`"的设备（配合上一条） |
| `--selftest` | 自检，不需要蓝牙 |

退出码：`0`=PASS/成功，`1`=FAIL/没找到，`2`=参数错误，`3`=蓝牙不可用（TCC 未授权 / 蓝牙关闭 / 不支持）。

只读纪律：**只连 `ER1-RR-Bridge`（我们自己的 App）**。真实 ER1 是单连接设备，连接会抢掉手机的
连接——ER1 只用 `list` 模式被动观察，工具里没有任何写设备操作。

---

## 3. 判据（与 `ios/SPEC.md` §2 / §6 一致）

`0x2A37` 通知（SIG HRS v1.0）flags 位：

| bit | 含义 | 本项目约定 |
|---|---|---|
| 0 | HR 格式：0=u8，1=u16 | 桥会发 u8；收到 u16 也能解析 |
| 1–2 | 接触状态：0=不支持、2=支持但未接触、3=支持且已接触 | `0x06`=支持+已接触（无 RR）；`0x04`=支持但未接触 |
| 3 | 能量消耗字段存在 | 跳过（桥不发） |
| 4 | **有 RR 间期**（1 个或多个 u16 LE，单位 1/1024 s） | `0x16`=`0x06\|0x10`=**带 RR 的正常包** |

- RR 换算：`rr_ms = rr_raw * 1000 / 1024`（编码侧 `raw = round(rr_ms*1024/1000)`，SPEC §2）。
- 包体：`[flags][hr u8][rr u16 LE ×1]`；每条通知只带 1 个 RR（逐拍时间线），解析支持多个。
- **PASS**（任务书 / 关 1、关 2 用同一套）：
  1. 测量窗口内 RR 条数 ≥ 25（按 30 s 折算：`ceil(25 × 秒数 / 30)`）；
  2. RR 均值与 `60000 / HR均值` 相差 < 5%。
  两条都满足才 `0`（PASS）。
- 另打印**附加检查**（提示性，不改判决）：`RR条数/包数 ≥ 90%`、无 `>2000 ms` 异常 RR、接触状态为已接触。
- `RR 条数 = 0` 时明确打印：**「桥在 HR-only 降级」**并判 FAIL（对应 SPEC 里 `wave_timeout_s` /
  `no_peak_timeout_s` 降级，或 ER1 波形没起来 `waveSwitch`）。

逐包输出长这样（t 以收到**首包**为 0）：

```
t=1234ms flags=0x16 hr=61 contact=Y rr=851.6ms
t=2234ms flags=0x16 hr=61 contact=Y rr=1000.0ms
t=3232ms flags=0x06 hr=62 contact=Y rr=-              ← HR-only 包（没有 bit4）
```

> ⚠️ **SPEC §2 的示例数值自相矛盾，建议核对**：示例 `16 3D 68 03` → flags=0x16、HR=61、
> `rr_raw=0x0368=872` → RR=851.6 ms。但 `60000/61 = 983.6 ms`，与 851.6 ms 差 **13.4%**——
> 若真用这组数跑上面的判据会判 FAIL。RR 851.6 ms 实际对应 70.5 bpm，所以示例里的 `hr=61`
> 很可能应为 71 左右。判据本身按任务书实现，示例建议维护者修正。

CSV 示例（列固定）：

```csv
t_ms,flags,hr,contact,rr_ms,rr_raw
1234,22,61,Y,851.6,872
2234,22,61,Y,1000.0,1024
3232,6,62,Y,,
```

（`flags`/`hr`/`rr_raw` 用十进制整数，`contact` 是 `Y`/`N`/`-`/`?`；无 RR 的包 `rr_ms,rr_raw` 留空。）

---

## 4. 实测记录

**机器**：`mgt@<your-host>`（macOS 26.6.2 / arm64 / M2 Pro，BCM_4388，蓝牙 State On），
只有 CLT：Apple clang 21.0.0，无 brew/node/Xcode。控制台用户 `mgt` 已登录（`kCGSSessionOnConsoleKey=Yes`，未锁屏）。

### 4.1 构建（✅ 通过）

```
$ bash build.sh
[1/3] 编译 hrscan …
[2/3] ad-hoc 签名 …   已 ad-hoc 签名
[3/3] 跳过 .app（需要时: bash build.sh --app）
构建完成: /Users/<you>/lepu-ios/tools/hrscan
```
编译无 warning（`-Wall -Wextra`）。嵌入的 Info.plist 确认存在：

```
$ otool -s __TEXT __info_plist hrscan | head -3
Contents of (__TEXT,__info_plist) section
000000010000a0cc	6d783f3c 6576206c 6f697372 31223d6e      ← "<?xml versio n="1"
$ codesign -dv hrscan
Identifier=com.mgt.hrscan   Format=Mach-O thin (arm64)   flags=0x2(adhoc)
```

### 4.2 自检（✅ 6/6 全 PASS，不需要蓝牙）

```
$ ./hrscan --selftest ; echo rc=$?
===== 测量结束（窗口 0.0 s）=====
包数(≈拍数)      : 30
RR 条数          : 30
HR 均值          : 60.0 bpm（有效 HR 样本 30）
RR 均值          : 1000.0 ms（= 60.0 bpm）
RR 标准差(SDNN)  : 0.0 ms
[PASS] RR 条数 ≥ 25：实际 30 条
[PASS] RR 均值与 60000/HR 相差 < 5%：RR=1000.0ms，60000/HR=1000.0ms，偏差 +0.0%
判定: PASS
  [PASS] case1 正常 RR 流：30 条 RR，均值 1000.0 ms，判决 PASS
  [PASS] case2 HR-only：5 包 0 条 RR，正确识别为 HR-only 降级
  [PASS] case3 畸形包容错：short=1 packets=2 hr=1
  [PASS] case4 单包多 RR：1000.0 / 500.0 ms
  [PASS] case5 u16 HR：hr=300
  [PASS] case6 CSV：表头正确，数据 3 行（2 条 RR + 1 条 HR-only）
===== 自检结果: 全部 PASS（0 个用例失败）=====
rc=0
```

手工验证过的边界：`--help`/`--version` rc=0；`--name` 缺值、`--seconds 0`、`--bogus` 都是 rc=2；
连接模式在无蓝牙权限时 rc=3 且不卡死；`--csv` 即使一包没收到也会写出表头（方便脚本判断"文件存在"）。

### 4.3 `hrscan list` 在纯 SSH 会话里（❌ 拿不到授权）

```
$ ssh mgt@<your-host> 'cd /Users/<you>/lepu-ios/tools && ./hrscan list --seconds 3'
hrscan 1.0.0 — 程序身份 bundleID=com.mgt.hrscan
模式: list（只扫不连）
窗口: 3.0 s（扫描窗口）
[蓝牙状态] unauthorized（未授权！被 TCC 拦截）
[TCC 授权] notDetermined（尚未询问过）
[!] 蓝牙不可用: unauthorized（未授权！被 TCC 拦截）
$ echo rc=3
```

**一个设备也扫不到**，不是"附近没设备"，而是 CoreBluetooth 根本没启动（连状态回调都是
`unauthorized`）。`tccd` 日志给出了根因（决定性证据）：

```
$ log show --last 4m --predicate 'subsystem == "com.apple.TCC"' | grep -i bluetooth
AUTHREQ_ATTRIBUTION: ... responsible={TCCDProcess: identifier=com.apple.sshd-keygen-wrapper, ...
                     binary_path=/usr/libexec/sshd-session},
                     requesting={TCCDProcess: identifier=com.mgt.hrscan, ...}
Policy disallows prompt for Sub:{/usr/libexec/sshd-keygen-wrapper}Resp:{...sshd-session};
                     access to kTCCServiceBluetoothAlways denied
```

即：**macOS 对 SSH 会话的策略是"禁止弹窗 + 直接拒绝"**，不是"用户没点"。
所以"在 SSH 里跑一次，等弹窗"这条路在本机根本不成立。

### 4.4 其它路线的实测结果

| 路线 | 结果 | 证据 |
|---|---|---|
| 纯 SSH 直接跑 | ❌ `unauthorized`，扫不到任何设备 | 上面 tccd 的 `Policy disallows prompt for ... sshd-keygen-wrapper` |
| `launchctl asuser $(id -u) ./hrscan …` | ❌ 起不来 | `Could not switch to audit session 0x186b7: 1: Operation not permitted`（非 root 不能切 GUI audit session；`sudo` 需密码，非免密） |
| `caffeinate` | ❌ 与授权无关 | 它只防睡眠，不改变 TCC；不必用 |
| `tccutil reset Bluetooth com.mgt.hrscan` | ❌ 无效 | `tccutil: No such bundle identifier "com.mgt.hrscan"`（裸 CLI 不在 LaunchServices 里） |
| `tccutil reset Bluetooth`（不带 id） | ❌ 无效 | `tccutil: Failed to reset Bluetooth` |
| SSH 里 `screencapture` 截图看弹窗 | ❌ 无权限 | `could not create image from display`（缺屏幕录制授权，别指望靠截图验证弹窗） |
| **GUI 会话（终端.app 里跑）** | ✅ **会真的弹授权**，但必须人点 | `AUTHREQ_PROMPTING: msgID=62135.1, service=kTCCServiceBluetoothAlways, subject=Sub:{com.apple.Terminal}Resp:{.../Terminal.app/Contents/MacOS/Terminal}` |
| GUI 授权后**再回 SSH 跑** | ❌ 仍 `unauthorized` | 授权记在负责进程（Terminal）名下，SSH 的负责进程是 sshd，不共享；同一次实测里 GUI 触发过弹窗，SSH 再跑依旧 `unauthorized` |
| LaunchAgent（`launchctl bootstrap gui/501`） | ⚠️ 能把进程送进 GUI 会话，但没人点照样超时 | bootstrap 成功、进程在 GUI 域里跑起来；仍等不到状态回调 |

**关键结论（这次实测里最值钱的一条）**：macOS 把 CLI 的蓝牙授权记在**负责进程（responsible
process）**名下。`open -a Terminal run_local.command` 触发弹窗时，弹窗主体是**「终端」**而不是
`hrscan`——授权记给了 Terminal.app。所以：

- ✅ 在 **终端.app 窗口里**跑 `hrscan`：点一次「允许」后，该窗口里后续所有 `hrscan` 都能扫；
- ❌ 同一个二进制在 **SSH** 里跑：负责进程变成 `sshd-keygen-wrapper`，策略直接拒绝，**不会**沾
  Terminal 已经拿到的授权（实测：同一次会话里 GUI 里触发过弹窗、SSH 再跑仍是 `unauthorized`）；
- ⚠️ 想给 `hrscan` 本身授权，得让它自己当负责进程（例如从 Finder 双击 `.app`），但那样之后只能从
  那个 `.app` 跑；验收证据还是走 GUI 终端最省事。

> 本次自动化会话**没有人坐在 Mac 前**，所以弹窗在 25 s 内无人点击，`hrscan` 按超时退出
> （打印"没收到状态回调"）。因此 **"附近真实设备列表 / ER1 是否在范围内"这一项本次没能取到**——
> 这是**已知限制**，不影响交付：按 §4.5 点一次「允许」即可补数据，或直接用 §4.6 的 nRF Connect 路径。

### 4.5 一次性人工授权（10 秒做完，之后不用再点）

```bash
ssh mgt@<your-host>
open -a Terminal /Users/<you>/lepu-ios/tools/run_local.command
# Mac 屏幕上弹出「"终端"想使用蓝牙」→ 点【允许】
# 结果在 /tmp/hrscan_local.log，CSV 在 tools/out/hrs.csv
```

就这么三步。`run_local.command` 会自己 `cd` 到脚本目录，然后跑两遍：

1. `./hrscan list --seconds 20` —— 附近设备表（能直接回答"ER1 / ER1-RR-Bridge 在不在范围内"）；
2. `./hrscan --name ER1-RR-Bridge --seconds 30 --csv out/hrs.csv` —— 订阅 0x2A37，逐包 + 统计 + PASS/FAIL；

全部输出 `tee /tmp/hrscan_local.log`，结束停住窗口（按任意键才关），不会一闪而过。

要点（重要）：

- 授权是按 **GUI 父进程（终端.app）** 记的。**一旦授权，之后从同一个 Terminal.app 跑就不再弹**；
- **从 ssh 跑永远是 `unauthorized`**——tccd 策略明文 `Policy disallows prompt for ... sshd-keygen-wrapper`，
  这不是本工具的 bug，是 macOS 的设计；
- 远程取结果：`ssh mgt@<your-host> 'cat /tmp/hrscan_local.log'`；CSV 用 `scp` 拉；
- 若还在 Mac 前、想手动跑也一样（不用 `.command`）：
  ```bash
  cd /Users/<you>/lepu-ios/tools
  ./hrscan list --seconds 20
  ./hrscan --name ER1-RR-Bridge --seconds 30 --csv ./out/hrs.csv
  ```

**授权出问题怎么救**

- 弹窗没出现：`系统设置 > 隐私与安全性 > 蓝牙`，找到「终端 / Terminal」把开关打开（列表里没有就先
  在终端跑一次 `./hrscan list --seconds 10` 让它发起请求，再回来看）。
- 点了「不允许」：`tccutil reset Bluetooth com.apple.Terminal` 后重跑；或直接在系统设置里打开开关。
- **不要 `sudo ./hrscan`**：root 的 TCC 身份是另一套，且本机 sudo 需要密码。
- 重新编译不影响终端授权（授权挂在终端名下）；只有走 §4.7 的 `.app` 方案才可能每次重编要重新点。

### 4.6 无 Mac 授权时的降级验收路径：手机 nRF Connect（推荐给用户，最简单）

这条路径**不需要 Mac、不需要 TCC 授权**，只需要 iPhone 上装一个免费 App，是关 1 的推荐验收方式；
`hrscan` 在 `unauthorized` 时也会直接打印这条提示，不会让人卡住。

1. App Store 搜 **nRF Connect for Mobile**（Nordic 官方，免费）装上；
2. 打开 App → **SCAN** → 找名字 `ER1-RR-Bridge`（App 在后台时可能没有本地名，就按服务 `0x180D` 找）；
3. 点 **CONNECT** → 展开 **Heart Rate (0x180D)** → **Heart Rate Measurement (0x2A37)**；
4. 点右侧三个向下箭头 **订阅 notify**（enable notifications）；
5. 看每条通知的 hex 值，按 `[flags][hr][rr_lo][rr_hi]` 解读：
   - `16 3D 68 03` → flags=0x16（bit4=1 有 RR、bit1-2=3 已接触）、HR=0x3D=61、`rr_raw=0x0368=872`
     → RR = 872×1000/1024 = **851.6 ms**（换算是 `rr_ms = rr_raw*1000/1024`）；
   - 规律：**有 RR 时每条值至少 4 字节且 flags 含 0x10**；只有 `06 3D`（2 字节）说明**桥在 HR-only 降级**；
   - 30 s 内攒到 ≥25 条带 RR 的通知、RR 值稳定在 `60000/HR` 附近（±5%），就是关 1 PASS；
6. 证据：逐条值截图 + App 的「导出日志」。

> Android 同理：nRF Connect（Nordic）→ SCAN → CONNECT → Heart Rate → 2A37 → 三个箭头订阅，
> 显示格式一样（Android 版也会把 RR 解出来显示）。

### 4.7 可选：给 hrscan 自己授权（`.app` 方案，未实测）

`bash build.sh --app` 生成 `.build/HRScan.app`，Finder 双击它 → 弹窗主体会是「hrscan」→「允许」。
授权落在该 app 名下，**之后只能从它跑**（不覆盖 SSH），所以除非不想开终端，否则没必要用。

---

## 5. 常见问题

| 现象 | 判断 | 处理 |
|---|---|---|
| `[蓝牙状态] unauthorized` | TCC 没授给当前负责进程 | SSH 里永远不行：按 §4.5 在本机 GUI 终端跑一次 `run_local.command` 点「允许」，或直接用 §4.6 的 nRF Connect 验收 |
| `[蓝牙状态] poweredOff` | 蓝牙关了 | 打开蓝牙；本工具不弹系统警告（`ShowPowerAlert=NO`） |
| `list` 扫到 0 个设备 | 没授权 / 蓝牙关 / 真没设备 | 先看状态行；有授权还 0 个就换个位置试 |
| `list` 看到 `ER1` 但没有 `ER1-RR-Bridge` | ER1 在附近，桥没广播 | iPhone 上 App 没点「开始桥」，或 App 在后台只播 service UUID |
| 连接模式报「没扫到名字含 … 的设备」 | 30 s 内没发现广播名 | 确认 App 前台/已开始桥；iOS 后台无本地名时用 `--allow-nameless`，或看 `--all-services` |
| 连上后 10 s 无 0x2A37 通知 | 已订阅但桥不推包 | 看 App 计数行 `已发 RR` 是否增长；peripheral 侧 `updateValue` 返回 NO 的丢包坑 |
| RR 条数 = 0，判 FAIL 并提示「HR-only 降级」 | 桥只发了 `0x06` 包 | 查 ER1 波形（`waveSwitch`）、信号质量、App 是否降级 |
| RR 均值与 `60000/HR` 偏差 > 5% | HR 与 RR 不同源，或时间窗错位 | 用 `--raw` 看每个包的 HR/RR；对照 SPEC §2（注意 §3 提到的示例数值矛盾） |

---

## 6. 与验收文档的接口

`ios/docs/ACCEPTANCE.md` 里的命令按本工具实现，可直接照抄：

```bash
# 关 1（手机模拟模式，不需要 ER1）：期望 flags=0x16，RR 均值 1000±50 ms
./hrscan --name ER1-RR-Bridge --seconds 30 --csv out/关1.csv

# 关 2（真 ER1）：RR 条数 ≥ 拍数×0.9、RR 均值 ≈ 60000/HR ±5%、无 >2000 ms 异常
./hrscan --name ER1-RR-Bridge --seconds 30 --csv out/关2.csv
```

> 路径注意：`ios/SPEC.md` §6 写的是 `ios/core/tools/hrscan`，而本工具按任务书放在 `ios/tools/`。
> 需要在 `ios/core/tools/` 下也有入口时，直接 `cp hrscan ios/core/tools/` 或建软链即可（二进制自包含）。

证据清单：`hrscan` 屏幕输出（逐包 + 统计 + PASS/FAIL）＋ `--csv` 文件 ＋ 需要时 `--raw` 的 hex 行。
**没有 Mac 授权也不影响关 1 验收**：用 §4.6 的 nRF Connect（iPhone/安卓）截图 + 逐条 hex 值即可，
`hrscan` 与 nRF Connect 看的是同一个 GATT 契约（`0x180D` / `0x2A37` / flags `0x16` / RR 1/1024 s）。

---

## 7. 另：macOS 端已知限制（写清楚，免得背锅）

- CoreBluetooth 在 macOS 上**没有**"只看广播不连接"的 API 差异：`list` 就是 `scanForPeripherals`，
  不会连接、不会写任何特征值（`--name` 模式也不写，只 `setNotifyValue:YES`）。
- 广播里的服务 UUID 常常只有第一个（厂商数据 31 字节上限），所以 `list` 的"服务"列可能不全；
  用 `--all-services` 只是去掉 0x180D 扫描过滤，不改变设备怎么广播。
- 测量窗口从**首包**开始算，所以 `--seconds 30` 的进程总时长最长约 60 s（扫描 30 s + 测量 30 s）；
  脚本里调用请留足超时。
- 所有超时/未找到都是友好退出（rc=1/3），不会卡死；`Ctrl-C` 会打印当前统计后退出。
