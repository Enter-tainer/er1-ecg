# iOS 无 Xcode 构建链（`ios/toolchain/`）

> 目标：在**只装了 CommandLineTools 的 Mac**上，把 Objective-C 源码编译成**未签名 arm64 `.ipa`**（交给 SideStore 重签名安装）。
> 不装 Xcode、不用 Apple ID、不需要 provisioning profile、不连真机。
>
> 状态：**【已核实】全链路打通**（2026-10-27 实测）。smoke 产物 `out/smoke/SmokeTest.ipa` 通过 28 项校验，
> 多文件/多目录健壮性验证通过，两次构建字节级一致。证据见 `out/smoke/verify-output.txt`、`out/smoke/robust-test.txt`。

---

## ⚠️ v35 起：主链路已换成 XcodeGen 工程

SwiftUI 层（v34 起 `ios/app/*.swift`）之后，「clang 一条命令 + 手工 swiftc」不再是完整链路。
v35 起**日常构建走 XcodeGen**，本目录下的 `build_ipa.sh` 保留为通用 clang 打包器（不删除、仍可用）：

| 想做的事 | 命令（Mac，仓库根） | 产物 |
|---|---|---|
| 真机**未签名** IPA（主链路） | `bash ios/toolchain/xcodebuild_ipa.sh` | `out/tech40/ER1RRBridge-xcode-<n>.ipa`（+ 自检报告） |
| 模拟器 .app（截图/UI 迭代） | `bash ios/toolchain/xcodebuild_sim.sh` | `out/tech40/sim/ER1RRBridge.app` |
| 只重建 `.xcodeproj` | `xcodegen generate --spec ios/project.yml --project ios` | `ios/ER1RRBridge.xcodeproj`（生成物，不入库） |
| 旧入口（v34 的老命令，仍可用） | `bash ios/app/build_local.sh [out.ipa]` / `bash ios/toolchain/sim_build.sh [outdir]` | 委派给上面两条 |
| 纯 clang 打包器（ObjC 源集 / smoke） | `bash ios/toolchain/build_ipa.sh -s … -p … -n … -o …` | 见 §4 |

工程声明的唯一来源是 **`ios/project.yml`**（XcodeGen 2.46）。`.xcodeproj` 是生成物，
`.gitignore` 已按 untracker 的写法忽略；**不要手改 pbxproj**。
Swift 混编现在由 `xcodebuild` 原生完成，`ios/app/ER1Bridging.h` 仍是唯一的 bridging header。
本文件下面各节讲的都是**旧 clang 链**（`build_ipa.sh`），仍然有效、仍然用于 smoke 与最小依赖验证。

---

## 0. 一页纸速查

| 项 | 值 |
|---|---|
| 构建机 | `ssh mgt@<your-host>`（macOS 26.6.2 / M2 Pro / 只有 CLT） |
| 编译器 | Apple clang 21.0.0（`/Library/Developer/CommandLineTools`） |
| SDK | `theos/sdks` 的 `iPhoneOS16.5.sdk` → `/Users/<you>/lepu-ios/sdk/theos-sdks/`（**221 MB**） |
| 远端工作根 | `/Users/<you>/lepu-ios/`（`sdk/`、`src/`、`out/`、`build/`） |
| 一条命令（Windows） | `powershell -NoProfile -ExecutionPolicy Bypass -File ios\toolchain\build_remote.ps1` → `out\ER1RRBridge.ipa` |
| 一条命令（mac/Linux） | `sh ios/toolchain/build_remote.sh` → `out/ER1RRBridge.ipa` |
| 目标三元组 | `arm64-apple-ios14.0`（部署版本只写在这里） |
| 产物校验 | `file`=Mach-O arm64、`otool -l` 有 `LC_BUILD_VERSION platform 2`(=IOS)、`unzip -l` 只有 `Payload/<Name>.app/*` |

---

## 1. 为什么不需要 Xcode

Xcode 提供了两样东西：**clang/ld 工具链** 和 **iPhoneOS SDK**。这台机器两样都有替代：

| 需要的东西 | 替代方案 | 实测结论 |
|---|---|---|
| clang / ld64 / codesign / lipo / otool / plutil | CommandLineTools 自带 | 【已核实】版本够新（Apple clang 21），认识 `-target arm64-apple-ios14.0` |
| iPhoneOS SDK（头文件 + `.tbd` 链接桩） | `github.com/theos/sdks` 的 `iPhoneOS16.5.sdk` | 【已核实】197 个 framework、239 个 `.tbd`、`usr/include` 199 项，够编 ObjC + UIKit + CoreBluetooth |
| Swift 标准库 / storyboard / asset catalog | **不用**（本项目全 ObjC、纯代码 UI） | SPEC §0 已定死：不引入 Swift/xib/storyboard/Assets.car |

> 装 Xcode 要 Apple ID + ~10 GB 下载 + ~20 GB 安装，收益只是「更标准」；而这条链已经在 smoke 上证明能产出结构合法的 `.ipa`。
> 只有当出现「SDK 缺库 / ld 行为差异」导致编不出来时才考虑退化（见 §3.3）。

---

## 2. 取 SDK（`fetch_sdk.sh`）

### 2.1 精确可复现命令

在 **Mac** 上：

```bash
# 一条命令（幂等：已存在且完整就跳过）
bash ios/toolchain/fetch_sdk.sh

# 等价的手工步骤（脚本内部就是这么做的）
mkdir -p ~/lepu-ios/sdk && cd ~/lepu-ios/sdk
git clone --depth 1 --single-branch --filter=blob:none --no-checkout \
    https://github.com/theos/sdks.git theos-sdks
cd theos-sdks
git sparse-checkout init --cone
git sparse-checkout set iPhoneOS16.5.sdk      # 只拉这一个 SDK 目录
git checkout                                   # 这一步才真正下载文件
```

**为什么要 sparse-checkout + `--filter=blob:none`**：整个 theos/sdks 仓库包含多个版本的 SDK（数 GB）。
上面三步只下载一个 SDK 的 blob，实测 `iPhoneOS16.5.sdk` 落地 **221 MB**，1 分钟内完成。
若 blob filter 不可用（老 git / 代理不支持），脚本会自动退化成 `--depth 1 --single-branch` 全量 clone（慢、占空间大）。

### 2.2 结构校验（脚本会逐项打印）

```
SDKSettings.plist            OK（plutil -lint 通过）
usr/include/                 199 项
usr/lib/                     266 项
System/Library/Frameworks/   197 个，其中 .tbd 桩 239 个
Foundation.framework/Foundation.tbd      6,448,568 字节
UIKit.framework/UIKit.tbd                  420,176 字节
CoreBluetooth.framework/CoreBluetooth.tbd   21,537 字节
CoreGraphics.framework/CoreGraphics.tbd     92,135 字节
实际占用：221M
```

### 2.3 三个必须知道的口径差异【已核实，复现时最容易困惑】

1. **目录名叫 16.5，SDK 自称 16.4。**
   `plutil -extract CanonicalName raw SDKSettings.plist` → `iphoneos16.4`；
   编译时 clang 也报 `-target-sdk-version=16.4`；产物 `LC_BUILD_VERSION` 的 `sdk` 字段是 **16.4**。
   这是 theos 提取 SDK 的方式决定的，**不影响使用**（我们只要头文件和 `.tbd`）。
   构建脚本按 SPEC/维护者契约把 `DTSDKName` 写成 **`iphoneos16.5`**（跟目录名一致），`DTPlatformVersion=16.5`。
2. **SDK 里没有 `.dylib` 二进制**，只有 `.tbd` 文本链接桩（`usr/lib/*.dylib` 数量 = 0）。这是正常的：链接期只需要符号声明，运行时 dylib 在手机里。
3. **`otool -l` 打印的是数字 `platform 2`，不是 `platform IOS`。**
   `PLATFORM_IOS = 2`。`build_ipa.sh` 用 python3 直接解析 Mach-O 的 `LC_BUILD_VERSION`（`cmd=0x32`）拿数字断言 `== 2`，比 grep 文本可靠。

### 2.4 版本选择理由：为什么是 16.5

- 需求只要 `MinimumOSVersion=14.0`，任何 ≥14 的 SDK 都能编；16.5 是 theos/sdks 里较新且完整的版本。
- 我们需要的 4 个 framework（Foundation / UIKit / CoreBluetooth / CoreGraphics）在 16.5 里**全部齐全**，链接自测通过 → **不需要退化**。
- 退化顺序（`fetch_sdk.sh --fallback` 已实现）：`16.5 → 15.6 → 14.5`。
  判断「不可用」的标准不是「文件在不在」，而是脚本末尾的**链接自测**（真的用 clang 链一遍 `UIApplicationMain`+`CBUUID`+`CGRectZero`）。
- 如果将来真的要退化，**必须先告诉维护者**（缺哪个 `.tbd` 要先报出来），不要自己加 `-Wl,-undefined,dynamic_lookup`——iOS 上对 ObjC 类符号用动态查找会在启动时崩，风险不可接受。

> 版权/来源提示：theos/sdks 是从 Xcode 里提取的 SDK 头文件与 `.tbd`，用于越狱/tweak 开发场景。
> 本项目只在本地构建自用 app，不分发 SDK 内容；仓库里不提交 SDK（只在 Mac 上 `~/lepu-ios/sdk/`）。

---

## 3. 构建：`build_ipa.sh`

### 3.1 用法

```bash
./build_ipa.sh \
  -s <源码目录> \
  -p <Info.plist> \
  -n <可执行名> \
  -o <输出.ipa> \
  [-S <SDK>] [-t arm64-apple-ios14.0] \
  [-f <额外framework>]... [-I <include目录>]... [-r <资源路径>]... \
  [-b <bundle-id>] [-v <版本>] [-V <build号>] [-A] [--assets <图标目录>] [--keep]
```

完整参数：`./build_ipa.sh -h`。

真实 app 的等价调用（`build_remote.ps1` 内部生成的就是这个）：

```bash
cd /Users/<you>/lepu-ios/src
bash toolchain/build_ipa.sh \
  -s app -p app/Info.plist -n ER1RRBridge -o /Users/<you>/lepu-ios/out/ER1RRBridge.ipa \
  -b com.mgt.er1rrbridge --assets assets -I core -I . -f CoreBluetooth
```

### 3.2 它做了什么（顺序）

1. 校验参数、SDK 结构（缺 `SDKSettings.plist` / `Foundation.tbd` / `UIKit.tbd` 直接报人话错误）。
2. 递归收集 `*.m *.mm *.c *.s *.S`，**默认排除 `tests/`、`tools/`、`core_stub/`**（这些目录里的桌面 CLI/单测有自己的 `main()`，一起链会 `duplicate symbol _main`）。可用 `-x` 追加排除、`--no-default-excludes` 关闭。
3. **一条 clang 命令**完成编译+链接：
   `-target arm64-apple-ios14.0 -isysroot <SDK> -O2 -fobjc-arc -I<src> … -framework Foundation -framework UIKit -framework CoreGraphics -framework <额外>`
4. 组 `Payload/<Name>.app/`：可执行文件 + `Info.plist`（注入/校正，见 §5）+ 图标 + 可选资源 + `PkgInfo`。
5. `cd` 到 staging 目录后用 `zip -q -r -X -y` 打包（见 §6 的 zip 坑）。
6. 逐项校验并打印 `✓/✗`，任何一项失败 → 非零退出。

### 3.3 关键链接细节（踩过的坑）

- **必须显式 `-framework CoreGraphics`**【已核实·重点】
  theos 裁剪版 `UIKit.tbd` 的 `reexported-libraries` 指向
  `/System/Library/PrivateFrameworks/UIKitCore.framework/UIKitCore`，
  而裁剪 SDK **不含 `PrivateFrameworks/`**。真实 Xcode SDK 里 UIKit → UIKitCore → CoreGraphics 的再导出链是通的，
  这里断了：于是 `_CGRectZero`、`kCGColorWhite` 这类**真符号**（不是 inline 函数）会 `Undefined symbols`。
  实测报错原文：
  ```
  ld: Undefined symbols for architecture arm64:
    "_CGRectZero", referenced from:
        -[AppDelegate application:didFinishLaunchingWithOptions:] in main-c8ab62.o
  ```
  解决：`build_ipa.sh` 默认就带 `-framework CoreGraphics`。**任何用 UIKit 的 app 都会踩到，别自己拼 clang。**
- **不要传 `-Wl,-undefined,error`**：本机 ld64 会警告 `-undefined error is deprecated`，而它本来就是这个平台的默认行为（未定义符号必然报错）。脚本已去掉。
- **`libobjc` / `libSystem` / `CoreFoundation` 不需要手动加**：`otool -L` 实测它们由 Foundation 的 reexport 与 clang driver 自动带入。
- **`-miphoneos-version-min` 不单独传**：部署版本只写在 `-target arm64-apple-ios14.0` 里，两处同时写容易打架。

### 3.4 Swift / SwiftUI 混编（v34 起）

`build_ipa.sh` 本身**不认 `.swift`**（它只 `find *.m *.mm *.c *.s *.S`），所以 Swift 层的编译放在
调用方（`ios/app/build_local.sh` 的 4c 步 / `ios/toolchain/sim_build.sh`），再把产物当普通静态库交给它链接：

```bash
# 1) swiftc 编译（注意 -parse-as-library）
xcrun --sdk iphoneos swiftc -target arm64-apple-ios16.0 -sdk "$SDK" \
  -O -parse-as-library -module-name ER1RRBridge \
  -import-objc-header ios/app/ER1Bridging.h -I ios/app -I ios/core \
  -c ios/app/*.swift
# 2) 打成静态库放进 stage，让 build_ipa.sh 用 -l 链接
libtool -static -o <stage>/libER1Swift.a ./*.o
# 3) build_ipa.sh 参数追加：-f SwiftUI -l ER1Swift（-L <stage> 本来就有）
```

四个必须知道的点：

| 点 | 说明 |
| --- | --- |
| `-parse-as-library` | 不加的话 swiftc 把 `.swift` 当 main 文件，`.o` 里带 `_main` → 与 `main.m` 撞 `duplicate symbol _main` |
| `-import-objc-header` | Swift 直接看到 ObjC 类型（本工程只暴露 `ER1Bridging.h`）。ObjC **看不到** Swift，除非用 `@_cdecl` 导出 C 符号 —— 本工程就是这么做的（`ER1MakeSwiftUIRootViewController`），不需要 swiftc 生成 `-Swift.h` |
| target 必须一致 | Swift 与 ObjC 的 `-target` 都必须是 `arm64-apple-ios16.0`，否则 `LC_BUILD_VERSION` 的 minos 与 `MinimumOSVersion` 不一致，第 4 项校验会挂 |
| Swift 运行时不用打包 | iOS 12.2+ 系统自带 `/usr/lib/swift/*.dylib`；`libswiftCore` 等由 Swift 对象的 autolink 条目自动带入（实测 `otool -L` 有 `/usr/lib/swift/libswiftCore.dylib`，`-L $SDK/usr/lib/swift` 都不需要） |

---

## 4. 一条命令构建（`build_remote.ps1` / `build_remote.sh`）

### 4.1 Windows（主实现，已实测）

```powershell
# 默认参数就是 ER1RRBridge 那套，直接跑：
powershell -NoProfile -ExecutionPolicy Bypass -File ios\toolchain\build_remote.ps1
# → out\ER1RRBridge.ipa

# 参数（默认值已设好，一般不用改）
-Src ios\app  -Core ios\core  -Plist ios\app\Info.plist `
-Name ER1RRBridge  -Out out\ER1RRBridge.ipa  -BundleId com.mgt.er1rrbridge

# smoke 自测 / ad-hoc 签名 / 只同步不编译
... -Smoke
... -Adhoc
... -SyncOnly
```

流程：参数检查 → ssh 连通性 → **本地 staging（整目录，不维护文件清单）** → 清空远端 `/Users/<you>/lepu-ios/src/` 后 scp → 远端跑 `build_ipa.sh`（日志实时打印）→ 拉回 `out\*.ipa` 并打印大小 + SHA256。
失败时远端输出原样透传并 `exit 1`；远端源码保留在 `/Users/<you>/lepu-ios/src/` 方便手动复跑（脚本会打印复跑命令）。

**同步排除规则**（任意层级）：`core_stub/ tests/ test/ tools/ .git/ .svn/ .hg/ node_modules/ __pycache__/ .venv/`，
文件 `*.pyc *.pyo *.o *.dSYM .DS_Store Thumbs.db *.ipa *.zip`。
队友加文件**不用改脚本**——整目录同步。

> 为什么 Windows 侧主实现是 `.ps1`：本机沙箱里 bash 起不来（WSL `E_ACCESSDENIED`，Git Bash 报
> `couldn't create signal pipe, Win32 error 5`）。`build_remote.sh` 在 MINGW/MSYS/CYGWIN 下会自动转交给 `.ps1`。

### 4.2 macOS / Linux（POSIX 版）

```bash
sh ios/toolchain/build_remote.sh              # → out/ER1RRBridge.ipa
sh ios/toolchain/build_remote.sh --smoke      # → out/smoke/SmokeTest.ipa
SRC=ios/app NAME=ER1RRBridge sh ios/toolchain/build_remote.sh   # 环境变量覆盖
```

> 状态说明：该脚本在 Mac 上 `bash -n` / `sh -n` 均通过（bash 3.2.57），逻辑与 `.ps1` 对齐；
> 但**没有做过端到端实测**（Windows 沙箱里 bash 不可用，Mac 自连自的 ssh 未配）。生产路径请用 `.ps1`。

---

## 5. Info.plist 注入了什么（排错必查）

脚本以**你给的模板为底**，然后**强制校正**下面这些键。原则：
**构建环境决定的键由脚本说了算**（写错必然装不上/跑不起来），**应用身份键保留 App 自己的值，缺了才补**。

### 5.1 强制覆盖（平台标记类，跟构建环境绑定）

| 键 | 值 | 为什么必须有 |
|---|---|---|
| `CFBundleExecutable` | `-n` 传的名字（如 `ER1RRBridge`） | 必须等于 `.app` 里二进制文件名，不一致装上也起不来 |
| `MinimumOSVersion` | 从 `-target` 解析（`14.0`） | 必须与 `LC_BUILD_VERSION` 的 `minos` 一致，否则装不上或行为异常 |
| `CFBundleSupportedPlatforms` | `["iPhoneOS"]` | 平台标记；缺失时 installd/侧载器可能拒装或按兼容模式跑 |
| `DTPlatformName` | `iphoneos` | 同上（Xcode 产物必有） |
| `DTSDKName` | `iphoneos16.5` | 同上；跟实际用的 SDK 版本一致 |
| `DTPlatformVersion` | `16.5` | 同上 |
| `DTPlatformBuild` | `""`（空字符串） | 没有 Xcode build 号，留空即可 |
| `LSRequiresIPhoneOS` | `true` | 声明这是 iOS app |
| `UILaunchScreen` | `{}`（空字典） | **必须**。缺了会被当「无 launch screen」的兼容模式跑（黑边/错位/屏幕尺寸按老机型算） |
| `UIRequiredDeviceCapabilities` | `["arm64","bluetooth-le"]` | 设备能力声明；蓝牙 LE 是硬需求 |
| `CFBundleIconFiles` | `["AppIcon60x60"]`（有图标时） | 桌面图标（基名，不带扩展名/尺寸） |
| `ER1BuildTime` | `date -u +%Y-%m-%dT%H:%M:%SZ` | 维护者契约：App 页脚显示，用户回报问题时据此确认版本 |

### 5.2 缺了才补（应用身份类，App 的 Info.plist 是权威）

`CFBundleIdentifier`（也可用 `-b` 强制）、`CFBundleShortVersionString`、`CFBundleVersion`、
`CFBundleName`、`CFBundleDisplayName`、`CFBundlePackageType=APPL`、`CFBundleInfoDictionaryVersion=6.0`、
`CFBundleDevelopmentRegion=en`、`UIDeviceFamily=[1]`。

### 5.3 图标：为什么不用 `CFBundleIconName` / `CFBundleIcons`

没有 asset catalog 就没有 `Assets.car`；而 `CFBundleIconName` / `CFBundleIcons` 会让系统去 `Assets.car` 找图标，
找不到就是**白图标**。iOS 14 仍然认 `CFBundleIconFiles`（直接放 png 到 `.app` 根目录）。
所以脚本：把 `AppIcon60x60@2x.png`(120px) 和 `AppIcon60x60@3x.png`(180px) 原样拷进 `.app/`，
注入 `CFBundleIconFiles=["AppIcon60x60"]`，并在校验阶段**断言 `CFBundleIconName`/`CFBundleIcons` 不存在**。
图标源在 `ios/assets/`（不在 app 目录里），所以 `--assets` 默认指向脚本目录的 `../assets`，`build_remote` 会把整个目录同步上去。

### 5.4 蓝牙权限文案

`NSBluetoothAlwaysUsageDescription` 缺失时脚本会**告警**（iOS 13+ 第一次用 `CBCentralManager` 直接崩）。
这个键由 `ios/app/Info.plist` 负责，脚本不覆盖你的文案。

### 5.5 注入手段

用 `plutil`（随 CLT 自带）：
- 【已核实】本机 `plutil -replace KEY -string VAL` 在 **键不存在时会自动插入**，所以不用先 `-insert`。
- 数组/字典用 `plutil -replace KEY -json '["a","b"]'` / `'{}'`。
- 注入后 `plutil -lint` 复查，非法直接失败。

---

## 6. `.ipa` 打包与 zip 的坑

```bash
cd "$STAGE"                                   # 必须先 cd 进来！
zip -q -r -X -y "$OUT_ABS" Payload \
    -x '*.DS_Store' -x '__MACOSX/*' -x '*/._*' -x '*.git*'
```

- **必须在 staging 目录里 `zip`**：否则会把绝对路径或 `../` 前缀打进包里，结构就不是 `Payload/xxx.app/xxx` 了。
- **`-X` 是关键**：不写「额外文件属性」（扩展属性/资源分支），这是 `__MACOSX/._*` 的来源。
- **`-y`** 把符号链接存成符号链接本身，而不是跟随展开。
- 打包前 `xattr -cr` 清扩展属性，双保险。
- 校验阶段会 grep 一遍 `__MACOSX|.DS_Store|/._`，还会断言 zip 顶层**只有 `Payload/`**。
- **不要用 `ditto`**（它天生带 `__MACOSX` 处理，且拷目录语义容易出错）。

---

## 7. 如何验证产物（逐项 + 预期输出）

Mac 上解包并检查（完整实测输出见 `out/smoke/verify-output.txt`）：

```bash
unzip -q out/SmokeTest.ipa -d /tmp/v && cd /tmp/v
BIN=Payload/SmokeTest.app/SmokeTest

file "$BIN"                       # → Mach-O 64-bit executable arm64
lipo -info "$BIN"                 # → Non-fat file: ... architecture: arm64
otool -l "$BIN" | grep -A4 LC_BUILD_VERSION
#   cmd LC_BUILD_VERSION / platform 2 / minos 14.0 / sdk 16.4     ← platform 2 = IOS，别以为是 macOS
otool -L "$BIN"                   # → Foundation / UIKit / CoreGraphics / CoreBluetooth / libobjc / libSystem
plutil -lint Payload/SmokeTest.app/Info.plist      # → OK
plutil -p     Payload/SmokeTest.app/Info.plist     # 查 §5 那些键
unzip -l ../../out/SmokeTest.ipa                   # → 只有 Payload/SmokeTest.app/*，无垃圾
codesign -dv Payload/SmokeTest.app                 # → code object is not signed at all（未签名，正常）
```

`build_ipa.sh` 每次构建都会自动跑这 28 项（含 ipa 内可执行文件与构建产物的 sha256 一致性校验）。

---

## 8. codesign：要不要 ad-hoc 签？（实测结论）

【已核实】实测 `codesign --force --sign - <Name>.app`（ad-hoc，不联网、不用证书）**成功**：

```
Format=bundle
CodeDirectory v=20100 size=227 flags=0x2(adhoc) hashes=1+3 location=embedded
Signature=adhoc
TeamIdentifier=not set
```

对 `.ipa` 的影响：
- 多出 `.app/_CodeSignature/{CodeResources,CodeDirectory,CodeSignature,CodeRequirements}`，包体大约 +1~2 KB；
- 二进制里多一条 `LC_CODE_SIGNATURE`；
- **结构仍然合法**（`Payload/<Name>.app/*`），`unzip -l` 校验同样 PASS；
- SideStore 安装时会**整包重签**，所以 ad-hoc 签名既不必要也不会造成冲突。

**结论：默认不签名**（更接近 Xcode「不签」的语义、包更小、少一步失败可能）。
需要时加 `-A`（`build_ipa.sh`）或 `-Adhoc`（`build_remote.ps1`）即可，脚本会校验签名状态并在日志里显示 `Signature=adhoc`。

---

## 9. 踩过的坑一览（按踩到的顺序）

| # | 坑 | 现象 | 解法 |
|---|---|---|---|
| 1 | `_CGRectZero` undefined | `Undefined symbols ... _CGRectZero` | 显式 `-framework CoreGraphics`（theos `UIKit.tbd` 的 reexport 链断在 `PrivateFrameworks/UIKitCore`） |
| 2 | `-Wl,-undefined,error` 已废弃 | `ld: warning: -undefined error is deprecated` | 别传，是默认行为 |
| 3 | otool 打印数字平台 | `platform 2` 而不是 `platform IOS` | `PLATFORM_IOS=2`；脚本用 python3 解 Mach-O 断言 |
| 4 | SDK 目录名 vs 自称版本 | 目录 `iPhoneOS16.5.sdk`，`CanonicalName=iphoneos16.4`，`sdk 16.4` | 正常现象；`DTSDKName` 按契约写 `iphoneos16.5` |
| 5 | clang 的 `-v` 有 3 条 `ignoring nonexistent directory` | 提示 `usr/local/include`、`SubFrameworks`、`Library/Frameworks` 不存在 | 裁剪 SDK 的正常副作用，**可忽略**（不是 sysroot 警告） |
| 6 | zip 里出现 `__MACOSX/._*` | 解包有垃圾，部分工具拒装 | `zip -X -y` + `xattr -cr` + `cd` 到 staging + `-x` 兜底 |
| 7 | 把 `tests/tools/core_stub` 的 `main()` 也编进来 | `duplicate symbol _main` | 脚本默认排除这些目录（`-x` 可扩展） |
| 8 | `CFBundleExecutable` 与二进制名不一致 | 装上了点开闪退 | 强制覆盖为 `-n` 的名字 |
| 9 | `MinimumOSVersion` 与 `-target` 不一致 | 可能拒装 / 兼容模式 | 从 target 解析后强制写一致 |
| 10 | 缺 `UILaunchScreen` | 兼容模式：黑边/尺寸按老机型 | 注入 `UILaunchScreen={}` |
| 11 | BSD `tr` 不认 `'\r'` | 把 `Users` 删成 `Uses`（把所有字母 r 删掉！） | 用八进制 `tr -d '\015'` |
| 12 | PowerShell 管道喂 `ssh` 给最后一行加 CRLF | 参数尾多 `\r`，`assets\r` 找不到目录 | 改成「写文件 → scp → 远程 bash 执行」，且脚本内 `clean()` 兜底去 CR |
| 13 | Windows PowerShell 5.1 按 ANSI 读无 BOM 的 .ps1 | 中文注释导致**解析报错** | `.ps1` 存成 **UTF-8 with BOM** |
| 14 | `trap ... ERR` 与 `set +e` 抢跑 | 真实 clang 报错被吞掉，只看到「第 N 行失败」 | 去掉 ERR trap，clang 调用改成 `if ! clang ...` 显式处理 |
| 15 | bash 3.2（macOS 自带）空数组 + `set -u` | `unbound variable` | 数组展开统一写 `${arr[@]+"${arr[@]}"}` |
| 16 | 远端 `otool`/`plutil` 参数含中文/引号被 PowerShell 二次解析 | 命令被拆坏、`==` 语法错误 | 远端命令一律走「脚本文件 + ssh」而不是内联字符串 |

---

## 10. 从零复现（完整步骤）

```bash
# ==== 在 Mac 上 ====
# 1) 取 SDK（幂等，自带结构校验 + 链接自测）
ssh mgt@<your-host>
mkdir -p ~/lepu-ios
# 把本仓库的 ios/toolchain/ 同步到 Mac（或直接 clone 仓库）
bash ios/toolchain/fetch_sdk.sh
# → 选定 SDK：/Users/<you>/lepu-ios/sdk/theos-sdks/iPhoneOS16.5.sdk

# 2) 构建 smoke（验证链路）
bash ios/toolchain/build_ipa.sh \
  -s ios/toolchain/smoke -p ios/toolchain/smoke/Info.plist \
  -n SmokeTest -o /tmp/SmokeTest.ipa -f CoreBluetooth --assets ios/assets

# ==== 在 Windows（一条命令） ====
powershell -NoProfile -ExecutionPolicy Bypass -File ios\toolchain\build_remote.ps1 -Smoke   # 自测
powershell -NoProfile -ExecutionPolicy Bypass -File ios\toolchain\build_remote.ps1          # 真实构建
# → out\ER1RRBridge.ipa
```

---

## 11. 已知限制 / 风险

1. **theos SDK 不含 `PrivateFrameworks/`**：再导出链不完整，除 CoreGraphics 外若用到别的私有再导出符号，同样要显式加 framework（遇到就报 `Undefined symbols`）。
2. **只出 arm64，无 arm64e、无 bitcode**：SPEC 要求如此；真机 iPhone 6s 及以上都跑 arm64。
3. **未在真机验证**：本链只保证「结构合法 + 链接正确」，能不能装/能不能连 ER1 需要关 1/关 2 验证。
4. **`build_remote.sh`（POSIX）未端到端实测**：仅语法检查通过；Windows 上请用 `.ps1`。
5. **SDK 来源合规**：见 §2.4 末尾提示，不要把 SDK 提交进仓库。
6. **签名**：产物未签名（或 ad-hoc），必须经 SideStore 重签；免费签名 7 天过期需续签（见 `ios/docs/`）。

---

## 12. 文件清单

| 文件 | 作用 |
|---|---|
| `fetch_sdk.sh` | 取/校验 iPhoneOS SDK（sparse-checkout，失败可退化版本） |
| `build_ipa.sh` | 编译 → 组 `.app` → 注 plist/图标 → 打 zip → 28 项校验（核心） |
| `build_remote.ps1` | Windows 侧一条命令（**主实现，已实测**）：同步 → 远端编译 → 拉回 |
| `build_remote.sh` | POSIX 版一条命令（mac/Linux/Git Bash；Windows 下转交 `.ps1`） |
| `smoke/main.m` `smoke/smoke_core.c/h` `smoke/Info.plist` | smoke 用的最小 ObjC+C App（UIApplicationMain + ARC + 3 框架 + CBUUID + 构建时间回读） |
| `../../out/smoke/SmokeTest.ipa` | smoke 产物（可反复重建） |
| `../../out/smoke/verify-output.txt` | 逐项外部校验的原始命令输出（证据） |
| `../../out/smoke/robust-test.txt` | 多文件/排除规则/幂等性验证证据 |
