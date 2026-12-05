# ER1 RR 桥 · iOS 安装手册

> 读者：**非开发者**（会照着点、会复制粘贴命令就够）。
> 目标：把 `out/ER1RRBridge.ipa` 装到 iPhone，装完能自己确认版本、每 7 天能续签。
> 适用产物：`0.1.0 (1)` · 未签名 arm64 ipa（由 SideStore 安装时重签名）· iOS 14.0+ · iPhone 6s 及以后（含 XR）——见 `ios/SPEC.md §0`。
>
> 事实来源标注：**【已核实】**= 仓库文件/实测（给路径:行号）；**【推测】**= 推理，需你实测确认；
> 未标注的 UI 细节（SideStore 菜单位置、文案）**以你当前 SideStore 版本为准**——不同版本按钮位置会变，意思一样的就点那个。

---

## 0. 装完你会得到什么（30 秒读完）

装好后，iPhone 会同时干两件事：

1. **用蓝牙连上胸口的 ER1 心电贴**，每 200 ms 读一次它的私有数据，拿到 125 Hz 波形；
2. **自己变成一条标准 BLE 心率带**：广播名 `ER1-RR-Bridge`，广播标准心率服务 `0x180D`，
   `0x2A37` 每条通知带 `flags=0x16` + 心率 + **一个真实 RR 间期**（单位 1/1024 秒）。

于是 Apple Watch / Garmin / nRF Connect / Strava 这类"能配心率带"的客户端，就能像配一条普通
心率带一样配这台 iPhone（`ios/SPEC.md §0`、`设计记录（未随仓库公开）:13`）。

关键词（后面日志/文档里会出现）：

| 词 | 意思 |
|---|---|
| 桥 / bridge | 这个 App 在做的事：ER1 → 算 RR → 广播成心率带 |
| RR 间期 | 相邻两次心跳的间隔（毫秒）。HRV、跑步动态类功能要的是它，普通心率显示不需要 |
| 模拟模式 | App 内置的假心电（60 bpm），不连 ER1 也能验证"手机能不能当心率带"。验收关 1 用它 |
| RR CSV | App 把每一拍的 RR 记成 CSV（`Documents/rr_<日期>_<时间>.csv`），可以导出来做 HRV 分析 |

### 0.1 谁能用上这条"心率带"（别过度承诺，这决定你验收要测什么）

这个项目的**真正目的不是给手表看心率，而是拿到逐拍 RR 做 HRV**（`ios/SPEC.md §4.5–§4.6`）。按消费端分：

| 消费端 | 能拿到什么 | 依据 |
|---|---|---|
| **同一台 iPhone 上的 HRV App**（Elite HRV / Kubios / HRV Logger 等） | **完整逐拍 RR** → RMSSD / SDNN / PNN50 等。它们是 central，把 `ER1-RR-Bridge` 当普通心率带连；iOS 允许同一台手机上 App 之间互为 peripheral/central | `ios/SPEC.md §4.6` |
| **App 自带「导出 RR CSV」** | 一张逐拍表（列：`t_ms_since_start,unix_ms,rr_ms,hr_bpm,contact,flags,rpeak_index`）。**【已核实】一条命令出 HRV**：`python3 scripts/rr_csv_report.py rr_xxx.csv`（SDNN/RMSSD/pNN50/伪差/可用率，口径对齐 nk2）。⚠️ 直接进 `nk2/` 的**波形**流水线仍需适配器（【待办】，RR-only 无波形） | `ios/SPEC.md §4.5`；`scripts/rr_csv_report.py:215-227` |
| **Garmin 等 BLE 心率带世代手表** | 心率、心率区间、基于 HR 的卡路里/训练效果等 **HR 类功能**；跑步动态、乳酸阈、HRV Status 拿不到（Garmin 的 HRV Status 本来就用腕部光学自算，外接带不参与） | `设计记录（未随仓库公开）:16, 99-106` |
| **Apple Watch** | **只能当心率来源**：`设置 > 蓝牙 > 健康设备` 配对后 Workout 优先用它（绿光灭）；**watchOS 不会用第三方带的 RR 算 HRV** | `ios/SPEC.md §4.6`；`设计记录（未随仓库公开）:114-124` |
| 电脑验收工具（`ios/tools/hrscan` / nRF Connect） | 原始 `0x2A37` 字节：flags / HR / RR，用来留证据 | `bridge/README.md:144-170` |

> 一句话：**要 HRV 就看「同一台手机的 HRV App」或「导出的 RR CSV」；手表只解决"看心率"。**

---

## 1. 前置条件（逐项打勾，缺一项后面会卡）

| 项目 | 要求 | 怎么确认 |
|---|---|---|
| iPhone 机型/系统 | **iOS 14.0 及以上**，arm64（iPhone 6s 及以后，含 XR） | 设置 > 通用 > 关于本机：看「iOS 版本」 |
| SideStore | 已装好，桌面有图标，**已用 Apple ID 登录**，**已完成配对（pairing file）** | 打开 SideStore，右上角/Settings 里能看到你的 Apple ID、没有红色"未配对"告警（菜单名以你版本为准） |
| 本地签名通道 | **LocalDevVPN 已安装并可用**（SideStore 在本机续签/安装时要用它） | 设置 > 通用 > VPN 与设备管理 里能看到 LocalDevVPN；状态栏出现 VPN 图标 |
| 网络 | iPhone 与"放 ipa 的 Mac"在**同一个 Wi-Fi**（不能是开了客户端隔离的访客网络） | 两台设备各自看一眼 Wi-Fi 名字是否一致 |
| 乐普健康 App | 建议装着（只在真机验收时用来开一次「实时波形」，之后必须退出） | 桌面图标 |
| 电脑 | 一台 Mac（用来放 ipa / 校验 ipa）。Windows 也行，命令换成对应写法 | — |

### 1.1 免费 Apple ID 的限制（决定你后面怎么操作）

用免费 Apple ID 签名（SideStore 用的就是免费账号）有硬限制，这不是我们 App 的问题：

| 限制 | 数值 | 对你的影响 |
|---|---|---|
| 签名有效期 | **7 天** | 每 7 天内要续签一次，否则点图标闪退/打不开（见 §5） |
| 同时可装自签 App 数 | **3 个** | SideStore 自身通常占 1 个名额。名额满了装不了第 4 个（见 §4 路线 B） |
| App ID 配额 | 约 **10 个 / 7 天** | 每次改 Bundle ID 重新签都消耗一个；**不要反复改包名重装**，会耗尽配额 |
| 能力限制 | 无推送、无 iCloud、无 App Groups 等 | 我们只用蓝牙，**不受影响** |
| 证书/描述文件 | 由 Apple 免费签发，7 天到期 | 同上 |

> 【推测】"3 个 App / 10 个 App ID"是 Apple 免费开发者账号的通用限制，SideStore 只是把它显示出来；
> 具体数字以你 SideStore 里显示的为准。

### 1.2 LiveContainer 是干什么的、什么时候才用

LiveContainer 是一个"容器 App"：把别的 ipa 当 guest **在它自己的进程里**跑，guest 不需要单独签名，
所以 **guest 不占那 3 个名额**（LiveContainer 自己占 1 个、自己受 7 天限制）。

代价是 guest 跑在别人的进程里，**guest 自己的 Info.plist 权限声明和后台模式不生效**（见 §4.2 风险表）。

**建议：第一次装、以及做验收（关 1/关 2）时，一律走路线 A 直接装。** 名额不够再考虑路线 B。

---

## 2. 准备 ipa（3 分钟）

1. 拿到构建产物 `out/ER1RRBridge.ipa`（`ios/SPEC.md §0`）。
   如果在 Mac 上构建的，同时在 Mac 的 `/Users/<you>/lepu-ios/build/` 下也有一份。
2. **强烈建议先在 Mac 上校验一遍**（关 0，不需要手机）：

   ```bash
   cd <仓库根目录>            # 例：cd ~/lepu
   bash ios/docs/verify_ipa.sh out/ER1RRBridge.ipa
   ```

   看到最后一行 `结论：全部 PASS` 且退出码为 0 再往下（脚本逐项说明见脚本输出，或 ACCEPTANCE 关 0）。
   如果 ipa 只在 Windows 上，先拷到 Mac：

   ```bash
   # 在 Mac 上执行（IP 换成你 Windows 机器的）
   scp user@host:'C:/Users/<you>/Desktop/proj/lepu/out/ER1RRBridge.ipa' ~/Downloads/
   ```

3. 记一下 ipa 的大小（`ls -lh out/ER1RRBridge.ipa`）。**【推测】** 几百 KB 到几 MB 量级；
   如果只有几百字节，说明打包出错，别装。

---

## 3. 路线 A：SideStore 直接安装（推荐，验收请用这条）

### A1 把 ipa 传到 iPhone（三选一）

#### 方式 1：局域网 HTTP（推荐，命令可直接复制）

**Mac 上**，开一个终端：

```bash
cd <ipa 所在目录>              # 例：cd ~/lepu/out  （或 ~/lepu-ios/build）
python3 -m http.server 8000
```

> 如果提示 `python3: command not found`：装 Xcode Command Line Tools（`xcode-select --install`）
> 会自带 python3；或者改用 `python -m http.server 8000`。**【推测】**

**再开一个终端**查 Mac 的局域网 IP：

```bash
ipconfig getifaddr en0         # Wi-Fi 一般是 en0
# 如果没输出，试 en1；或者直接看：系统设置 > Wi-Fi > 详细信息 > IP 地址
```

**iPhone 上**：用 **Safari** 打开（一定要 Safari，别用微信内置浏览器）：

```
http://<mac-ip>:8000/ER1RRBridge.ipa     # 例：http://192.168.1.23:8000/ER1RRBridge.ipa
```

出现下载提示就点「下载」；如果 Safari 直接在页面里"预览"，**长按链接 → 下载链接文件**。

下载完：

1. 打开「文件」App → 「浏览」→「下载项」（或「我的 iPhone」→「下载」）；
2. 点那个 `ER1RRBridge.ipa` → 右上角**分享按钮** → 在 App 列表里找 **SideStore**
   （列表里没有就点「更多」/「编辑操作」再找"用 SideStore 打开"之类的项）；
3. 如果分享面板里没有 SideStore，用右下「存储到"文件"」先存好，再到 SideStore 里从文件选择器选它（见 A2）。

常见坑：

- Mac 防火墙拦截：系统设置 > 网络 > 防火墙，允许 `python3` 接受传入连接；
- 手机和 Mac 不在同一 Wi-Fi（或用了访客网络/开了 AP 隔离）→ 手机打不开这个地址；
- 复制地址时把 `http://` 漏了，Safari 会当成搜索。

#### 方式 2：AirDrop（Mac + iPhone，最省事）

1. Mac 访达里找到 `ER1RRBridge.ipa` → 右键 → **共享 > 隔空投送** → 选你的 iPhone
   （Mac 与 iPhone 的 AirDrop 都要开着；"仅联系人"时确保你的 Apple ID 在联系人里）；
2. iPhone 弹窗里选 **「存储到"文件"」**（不要选"用某 App 打开"，除非列表里就有 SideStore）；
3. 到「文件」App 里点它 → 分享 → SideStore（同方式 1 第 2 步）。

#### 方式 3：iCloud Drive / 邮件 / 微信「文件传输助手」

能用，但**最容易出问题**：

- 微信/QQ 可能改文件名或不让发 `.ipa`：先压成 zip 再发，或改用「文件」App 里的 iCloud Drive 同步；
- 无论怎么传，**最后必须是「文件」App 里一个后缀为 `.ipa` 的文件**——后缀丢了 SideStore 就认不出来
  （可以在文件 App 里长按 → 重命名，确认后缀是 `.ipa`）。

### A2 在 SideStore 里安装

以你当前 SideStore 版本的菜单为准，意思是这几个：

1. 打开 **SideStore**；
2. 进 **My Apps（我的 App）** 标签页；
3. 点 **左上角/右上角的 `+`**（不同版本位置不同；有的版本是「My Apps」右上角小加号）；
4. 弹出文件选择器 → 选刚才那个 `ER1RRBridge.ipa`；
5. 如果问是否安装 App Extension/插件 → **我们的 App 没有扩展，选默认/跳过即可**；
6. 等 10–60 秒（要联网让 Apple 签发临时描述文件并重签名）。中途可能要你**输入 Apple ID 密码**
   或**双重认证验证码**（验证码发到你 Apple ID 信任的设备上）；
7. 成功后回到桌面，找图标 **`ER1 RR 桥`**。

安装提示对照：

| SideStore 说什么 | 意思 / 怎么办 |
|---|---|
| `Unable to install` / `The operation couldn't be completed` | 见 `TROUBLESHOOT.md` #10（描述文件/配额/网络） |
| 达到 App 数量上限（`Maximum number of apps` 之类） | 3 个名额满了：删掉一个不用的自签 App，或走路线 B |
| 提示设备/系统不支持 | iOS < 14.0，升系统或换机 |
| 一直转圈 / 卡在签名 | 先开 LocalDevVPN、确认 Wi-Fi、再重试一次 |

### A3 首次启动（30 秒）

1. 点桌面 `ER1 RR 桥`；
2. iOS 弹窗 **「"ER1 RR 桥"想使用蓝牙」→ 必须点「允许」**。
   点错了也不致命：设置 > 隐私与安全性 > 蓝牙 > `ER1 RR 桥` 打开即可；
   > 如果**完全没弹窗**就被杀/闪退 → 见 `TROUBLESHOOT.md` #11/#12。
3. 首页应显示（文案固定，`ios/SPEC.md §4.3`）：

   ```
   ER1 RR 桥
   状态：未开始
   ER1：未连接
   HR -- bpm ｜ RR -- ms ｜ RMSSD -- ms
   块 0 ｜ 波形 0 ｜ R峰 0 ｜ 已发 RR 0 ｜ 丢块 0 ｜ 重连 0 ｜ CRC错 0

   [开始桥]  [导出日志] [清空日志] [重连 ER1] [导出 RR CSV]
   [模拟模式 ▢]  [保持屏幕常亮 ▢]  [UDP 遥测 ▢]
   ER1 名称匹配（子串）：ER1
   遥测地址：（默认空）
   日志
   ...
   v0.1.0 (1) · 构建 2026-10-27T02:11:00Z     ← 页脚，最关键的一行
   ```

   > 按钮/开关的确切排布可能随实现微调，但**这些文字**是固定的（`ios/SPEC.md §4.3`）；
   > 找不到某个按钮就在同一屏上下找找，或看 `TROUBLESHOOT.md` #13。

4. 通知权限弹窗（若有）：**可选，允许与否都不影响功能**。

### A4 确认"装的是我们的版本"（重要，回传证据时也要截这行）

看 App **页脚**：

```
v0.1.0 (1) · 构建 2026-10-27T02:11:00Z
```

- `v0.1.0` = `CFBundleShortVersionString`，`(1)` = `CFBundleVersion`（`ios/SPEC.md §0/§4.3`）；
- `构建 ...` = Info.plist 自定义键 **`ER1BuildTime`**（ISO8601 UTC，构建脚本注入，`ios/SPEC.md §0`）。

**核对构建时间**（Mac 上，验 ipa 里的是不是同一个）：

```bash
plutil -p out/ER1RRBridge.ipa 2>/dev/null || true        # 这一步对 ipa 不适用，见下面正确写法
mkdir -p /tmp/er1ipa && ditto -x -k out/ER1RRBridge.ipa /tmp/er1ipa
plutil -p /tmp/er1ipa/Payload/ER1RRBridge.app/Info.plist | grep -E 'ER1BuildTime|CFBundleShortVersionString'
```

（`verify_ipa.sh` 也会把这些值打印出来，直接看脚本输出更省事。）

如果页脚版本/构建时间跟 ipa 对不上 → 手机上装的是旧包，删掉重装。

---

## 4. 路线 B：LiveContainer（备用；验收阶段不推荐）

### B1 两种装法（二选一）

**装法 1：安装时直接装进 LiveContainer**

1. 先确认 LiveContainer 已装（它也是通过 SideStore 装的）；
2. 在 SideStore 里导入 ipa 时，选择 **`Install into LiveContainer`** 之类的选项
   > 不同版本位置不同：可能出现在 My Apps 里长按/侧滑那个 ipa 的菜单里，也可能要先在
   > SideStore 设置里启用 LiveContainer 相关开关。**按你当前版本的菜单找"装到 LiveContainer"意思的项。**
3. 装完不会出现在桌面，而是出现在 **LiveContainer 的 App 列表**里。

**装法 2：在 LiveContainer 里导入**

1. 先把 ipa 传到 iPhone（同 A1，随便哪种方式）；
2. 打开 **LiveContainer** → 右上角 `+` → 选 ipa → 导入；
3. 在 LiveContainer 列表里点 `ER1 RR 桥` 运行。

### B2 已知风险（务必先读，这是容器方案的固有代价）

guest app 跑在 LiveContainer 的进程里，所以它的 Info.plist 权限声明/后台模式**不会被系统当真**：

| # | 风险 | 原因 | 你会看到的现象 |
|---|---|---|---|
| 1 | **蓝牙权限弹窗归属 LiveContainer** | 系统只认宿主 App 的 `NSBluetoothAlwaysUsageDescription` | 点「开始桥」**完全没有蓝牙弹窗**；或直接闪退（系统因缺用途描述杀进程） |
| 2 | **后台模式可能不生效** | `UIBackgroundModes` 属于 guest，进程却是宿主的 | 锁屏/切后台 1–2 分钟后 ER1 断开、手表断流 |
| 3 | **广播可能不正常** | `CBPeripheralManager` 在容器进程里 | 另一台设备**扫不到** `ER1-RR-Bridge`（前台也可能不行） |
| 4 | **文件路径/日志不同** | guest 的 Documents 被容器重定向 | 点「导出日志」找不到文件、或导出的 txt 是空的 |
| 5 | 通知权限归宿主 | 同上 | 无通知（对我们无影响） |
| 6 | 多开冲突 | 容器共享一个进程 | 同时跑两个 guest 会互相打断蓝牙 |

> 说明：风险 1–4 是"guest app 跑在容器里"这一机制的必然结果（【推测】，基于 iOS 权限模型与 LiveContainer 工作原理）；
> 我们没有在 LiveContainer 上做过真机验证，**以你实测为准**。这也是为什么验收必须用路线 A。

### B3 判断树：出现下面任一情况 → 放弃 LiveContainer，改用路线 A

```
点「开始桥」后 …
├─ 10 秒内没有蓝牙权限弹窗，且 设置 > 隐私与安全性 > 蓝牙 里找不到「ER1 RR 桥」条目
│     → 改路线 A（风险 1）
├─ 有权限，但 App 里一直「扫描中」，列表里没有 ER1
│     → 先按 TROUBLESHOOT #1 查 ER1 是否被乐普 App 占用；
│       若确认 ER1 正常、路线 A 能连上、而容器里连不上 → 改路线 A（风险 1/6）
├─ 能连 ER1 且状态「桥接中(RR)」，但另一台设备扫不到 ER1-RR-Bridge
│     → 改路线 A（风险 3）
├─ 前台正常，锁屏 1–2 分钟就断
│     → 改路线 A（风险 2，容器里无法修）
├─ 「导出日志」拿不到文件（但界面能看到日志）
│     → 验收可先用截图代替；仍建议改路线 A
└─ 以上都正常
      → 可以继续用 LiveContainer（省名额），但长跑稳定性自负
```

---

## 5. 7 天续签（不续签第 8 天就打不开）

### 5.1 为什么要续

免费 Apple ID 签发的描述文件只有 **7 天** 有效期。到期表现：

- 点图标**闪一下就退出**；
- 或提示「无法验证 App」「开发者不再受信任」。

### 5.2 自动续签（开着就行）

1. 手机保持联网（Wi-Fi 更稳）；
2. **打开 LocalDevVPN**（状态栏出现 VPN 图标；设置 > 通用 > VPN 与设备管理 里显示已连接）；
   > SideStore 在本机完成签名验证依赖它；VPN 没开时续签会被跳过。
3. SideStore > Settings（设置）→ 打开**后台刷新 / 启动时自动刷新**一类开关
   （英文常见 `Background Refresh`、`Refresh Apps on Launch`；**按你版本的菜单找**）；
4. 之后只要 SideStore 在后台被唤醒就会尝试续签——**但别指望它 100% 成功**，见 5.3。

### 5.3 手动续签（每 5–6 天做一次，最稳，1 分钟）

1. 打开 **LocalDevVPN**，等它显示已连接；
2. 打开 **SideStore > My Apps**；
3. **下拉刷新**，或点该 App 右侧的**刷新图标**，或点 **Refresh All**；
4. 等它跑完，看 App 下面的剩余天数是否变回 **7 天 / Expires in 7 days** → 成功。

**怎么判断快过期**：My Apps 里每个 App 下方都标着剩余天数；**≤1 天就必须续**。

### 5.4 续签失败怎么查

按顺序：

1. LocalDevVPN 开着吗？（最常见原因）
2. 换过 Wi-Fi / 公司网络封了端口？先改用手机热点试一次；
3. Apple ID 还登着吗？SideStore 里重新登录一次；
4. 双重认证验证码能收到吗？
5. 还是不行 → `TROUBLESHOOT.md` #9（过期）/ #10（签名失败）。

### 5.5 已经过期了怎么办

1. 打开 SideStore → My Apps → **手动刷新该 App** → 一般能直接续上，**App 里的数据（含日志）保留**；
2. 如果提示无法续签、或刷新后仍打不开 → 只能删除重装（**先想办法导出日志**，删除后 `Documents` 一起没）。

---

## 6. 装完的 3 分钟自检（做完再去验收）

- [ ] 页脚是 `v0.1.0 (1) · 构建 <时间>`，且构建时间与 ipa 一致（§A4）
- [ ] 设置 > 隐私与安全性 > 蓝牙 > `ER1 RR 桥` = **开**
- [ ] App 里打开「**模拟模式**」→ 点「**开始桥**」→ 状态变成 `桥接中(RR)`，
      HR ≈ 60 bpm、RR ≈ 1000 ms（`ios/SPEC.md §4.7`）
- [ ] 另一台设备（Mac 上 `ios/tools/hrscan`，首次要先 `cd ios/tools && bash build.sh`；或 nRF Connect）
      能扫到 `ER1-RR-Bridge` 并订阅到 `flags=0x16` → 完整步骤见 `ACCEPTANCE.md` 关 1
- [ ] 点「**导出 RR CSV**」能弹出分享面板、文件里前面几行是表头 + 数据（`ios/SPEC.md §4.5`）
- [ ] 真机：ER1 贴胸 + 退出乐普 App + 点「开始桥」→ 计数行持续增长 → 见 `ACCEPTANCE.md` 关 2

### 6.1 把 RR CSV / 日志拿到电脑（做分析、交证据都要）

App 里点「**导出 RR CSV**」（或「导出日志」）→ 分享面板：

- 选 **隔空投送** → 投给 Mac（最省事，Mac 会自动存到「下载」）；
- 或选 **存储到"文件"** → iCloud Drive → Mac 上在访达的 iCloud Drive 里就能看到；
- 或选 **邮件** 发给自己。

拿到 CSV 后可以直接看（前两行示例）：

```csv
t_ms_since_start,unix_ms,rr_ms,hr_bpm,contact,flags,rpeak_index
1024,1761523200123,968.8,62,1,22,12345
```

（`flags` 列是十进制 22 = `0x16`。列定义见 `ios/SPEC.md §4.5`。）

**怎么核对这份 CSV**：

- 【已核实】**一条命令出指标**（维护者交付的脚本，纯 stdlib，Mac 自带 python3 直接跑）：

  ```bash
  python3 scripts/rr_csv_report.py rr_20261027_1030.csv
  python3 scripts/rr_csv_report.py rr_a.csv rr_b.csv --csv-out out/hrv_windows.csv   # 多份 + 300s 分窗
  ```

  输出：拍数/可用/伪差、HR、RR 均值与范围、SDNN / RMSSD / pNN50 / sd1 / sd2 / CV、可用率判定，
  外加 300 s 分窗表（列名对齐 `nk2/metrics/hrv_windows.csv`）。伪差规则与口径见 `ACCEPTANCE.md` 3.2.1。
- 也可以直接用 Excel / Numbers / pandas 打开逐列看；
- ⚠️ **不能直接进 `nk2/` 的波形流水线**：`nk2/pipeline/ingest.py:1-16` 明确规定它的输入是 ER1
  原始 `.dat`（ADC 波形是唯一 ground truth）；RR-only 要另写适配器（【待办】）。

---

## 7. 卸载 / 回滚

- 长按桌面图标 → 删除 App；SideStore 的 My Apps 列表会同步消失（不会占名额）。
- App 留在自己 Documents 里的文件：日志 `Documents/er1bridge.log`（`ios/SPEC.md §4.1`）、
  逐拍 RR 的 `Documents/rr_<yyyyMMdd_HHmmss>.csv`（`ios/SPEC.md §4.5`）。
  **删除 App 会把它们一起删掉**；要留证据先「导出日志」/「导出 RR CSV」。
- 想回滚到上一个构建：删掉当前 App → 用旧 ipa 重新走 §3（注意每次重装可能消耗 App ID 配额）。

---

## 8. 名词对照（看日志/回传时用）

界面文案固定来自 `ios/SPEC.md §4.3`；内部计数名来自 Python 版同名实现
（`bridge/main.py:154-159`，iOS 版对齐）：

| 界面上的字 | 日志里的名字 | 含义 |
|---|---|---|
| `块 N` | `chunks` | 收到多少块 ER1 实时数据（每块约 1 秒的波形） |
| `波形 N` | `wave_samples` | 累计波形样本数；正常每秒 +约 125 |
| `R峰 N` | `peaks` | 检测到的 R 波个数；正常约等于心跳次数 |
| `已发 RR N` | `rr_notified` | 已广播出去的 RR 条数 |
| `丢块 N` | `wave_gaps` | 波形不连续（丢包/重连）次数 |
| `重连 N` | `reconnects` | 与 ER1 重连次数 |
| `CRC错 N` | `crc_errors` | 收到的帧 CRC 校验失败数 |
| `状态：桥接中(RR)` | `mode=rr` | 正在发带 RR 的包（`flags=0x16`） |
| `状态：降级(仅 HR)` | `mode=hr_only` | 只发心率不带 RR（`flags=0x06`），见 `TROUBLESHOOT.md` #4 |
| `导出日志` / `导出 RR CSV` | — | 两个按钮：导出运行日志 txt / 导出逐拍 RR 的 CSV（`ios/SPEC.md §4.3/§4.5`） |
| `flags=0x16` | — | 心率测量包的标志位：bit4=1 表示带 RR，bit1/2 表示支持并已接触电极（`ios/SPEC.md §2`） |

---

## 9. 下一步

装完 → 打开 **`ACCEPTANCE.md`**，按关 0 → 关 1 → 关 2 → 关 3 走一遍，最后按 §4 回传证据。
任何一步不对 → **`TROUBLESHOOT.md`**（按现象查表，每条都写了"看哪个计数/点哪里"）。
