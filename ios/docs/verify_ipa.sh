#!/bin/bash
# =============================================================================
# verify_ipa.sh —— ER1 RR 桥 .ipa 结构自检（在 macOS 上跑）
#
# 用法：
#     bash ios/docs/verify_ipa.sh                      # 默认检查 out/ER1RRBridge.ipa
#     bash ios/docs/verify_ipa.sh path/to/xxx.ipa      # 检查指定 ipa
#     bash ios/docs/verify_ipa.sh --help
#
# 退出码：
#     0 = 全部 PASS（可以安装）
#     1 = 至少一项 FAIL（不要安装，先修 ipa）
#     2 = 用法错误 / 环境缺工具
#
# 依赖（macOS 系统自带，无需安装）：unzip / plutil / otool / file / codesign / shasum
# 只读：解压到 mktemp 临时目录，结束（含异常退出）自动删除，不改动工作区。
# 兼容 macOS 自带 bash 3.2：不使用关联数组 / mapfile / ${var,,} 等 bash4+ 特性。
#
# 检查项（对应 ios/SPEC.md §5 / §4.4 / §6 关 0）：
#   1) zip 可解压
#   2) 顶层结构恰好 Payload/<X>.app/（Payload 下无散落条目）
#   3) 无 __MACOSX/ 、._* 、.DS_Store 等垃圾条目
#   4) 解压 App 包
#   5) Info.plist 可被 plutil 解析 + 关键键（版本/BundleID/MinimumOSVersion/UIBackgroundModes/蓝牙用途描述/ER1BuildTime）
#   6) CFBundleExecutable 指向的文件存在且有执行权限、是 Mach-O 且含 arm64
#   7) otool -l 有 LC_BUILD_VERSION 且 platform = IOS(2)
#   8) codesign -dv 结果（未签名 = 预期，由 SideStore 重签名）
# =============================================================================

set -u

# ---------- 输出小工具 ----------
COUNT_PASS=0
COUNT_FAIL=0
COUNT_WARN=0
COUNT_SKIP=0
FAILED_LIST=""

p() { COUNT_PASS=$((COUNT_PASS + 1)); printf '[PASS] %s\n' "$*"; }
f() {
    COUNT_FAIL=$((COUNT_FAIL + 1))
    printf '[FAIL] %s\n' "$*"
    FAILED_LIST="${FAILED_LIST}  - $*
"
}
w() { COUNT_WARN=$((COUNT_WARN + 1)); printf '[WARN] %s\n' "$*"; }
s() { COUNT_SKIP=$((COUNT_SKIP + 1)); printf '[SKIP] %s\n' "$*"; }
sec() { printf '\n== %s ==\n' "$*"; }
info() { printf '       %s\n' "$*"; }

# ---------- 参数 ----------
case "${1:-}" in
    -h|--help)
        sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
        exit 0
        ;;
esac

IPA="${1:-out/ER1RRBridge.ipa}"

printf '================================================================\n'
printf ' ER1 RR 桥 · ipa 结构自检\n'
printf '================================================================\n'
info "ipa: $IPA"
info "时间: $(date '+%Y-%m-%d %H:%M:%S %z')"
info "主机: $(uname -s) $(uname -r) / bash $BASH_VERSION"
printf '\n'

# ---------- 环境检查 ----------
sec '环境'
MISSING=""
for tool in unzip plutil otool file; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        MISSING="$MISSING $tool"
    fi
done
if [ -n "$MISSING" ]; then
    printf '[FAIL] 缺少必要工具:%s\n' "$MISSING"
    printf '       这个脚本要在 macOS 上跑（Linux/Windows 上没有 plutil/otool）。\n'
    exit 2
fi
p "必要工具齐全（unzip / plutil / otool / file）"
if command -v codesign >/dev/null 2>&1; then
    p "codesign 可用"
    HAVE_CODESIGN=1
else
    HAVE_CODESIGN=0
    s "codesign 不可用（跳过签名状态检查）"
fi
if command -v lipo >/dev/null 2>&1; then
    HAVE_LIPO=1
else
    HAVE_LIPO=0
    s "lipo 不可用（架构检查退化为仅用 file）"
fi

# ---------- 文件本身 ----------
sec '文件'
if [ ! -e "$IPA" ]; then
    printf '[FAIL] 文件不存在: %s\n' "$IPA"
    printf '       先构建：bash ios/toolchain/build_remote.sh（产物 out/ER1RRBridge.ipa）\n'
    exit 2
fi
if [ ! -f "$IPA" ]; then
    printf '[FAIL] 不是普通文件: %s\n' "$IPA"
    exit 2
fi
p "文件存在：$IPA"

SIZE_BYTES=$(wc -c < "$IPA" | tr -d ' ')
SIZE_HUMAN=$(du -h "$IPA" 2>/dev/null | awk '{print $1}')
[ -n "$SIZE_HUMAN" ] || SIZE_HUMAN="?"
info "大小: ${SIZE_HUMAN}（${SIZE_BYTES} 字节）"
if [ "$SIZE_BYTES" -lt 20000 ]; then
    w "文件小于 20 KB，对 iOS App 来说异常小（可能打包失败/只有空壳）"
else
    p "文件大小合理（> 20 KB）"
fi

if command -v shasum >/dev/null 2>&1; then
    info "SHA-256: $(shasum -a 256 "$IPA" | awk '{print $1}')"
fi

# ---------- 临时目录 ----------
WORK=$(mktemp -d "${TMPDIR:-/tmp}/er1ipa.XXXXXX") || {
    printf '[FAIL] 无法创建临时目录\n'
    exit 2
}
trap 'rm -rf "$WORK"' EXIT HUP INT TERM

# ---------- 1. zip 完整性 ----------
sec '1. zip 完整性'
if unzip -t "$IPA" > "$WORK/unzip_t.log" 2>&1; then
    p "archive 校验通过（unzip -t 无错误）"
else
    f "archive 损坏（unzip -t 报错）"
    sed -n '1,10p' "$WORK/unzip_t.log"
    printf '\n结论：ipa 损坏，无法继续检查。\n'
    exit 1
fi

# 列出条目（zipinfo -1 模式）
if unzip -Z1 "$IPA" > "$WORK/list.txt" 2>"$WORK/list.err"; then
    p "可列出条目（共 $(wc -l < "$WORK/list.txt" | tr -d ' ') 条）"
else
    f "无法列出 archive 条目（unzip -Z1 失败）"
    sed -n '1,10p' "$WORK/list.err"
    printf '\n结论：无法继续检查。\n'
    exit 1
fi
if [ ! -s "$WORK/list.txt" ]; then
    f "archive 里没有任何条目"
    printf '\n结论：空 ipa。\n'
    exit 1
fi

# ---------- 2. 顶层结构 ----------
sec '2. 顶层结构（必须恰好 Payload/<X>.app/）'
TOP_LIST=$(awk -F/ 'NF >= 1 && $1 != "" {print $1}' "$WORK/list.txt" | sort -u)
TOP_COUNT=$(printf '%s\n' "$TOP_LIST" | grep -c . )
if [ "$TOP_COUNT" -eq 1 ] && [ "$TOP_LIST" = "Payload" ]; then
    p "顶层只有 Payload/"
else
    f "顶层不止 Payload/（发现: $(printf '%s' "$TOP_LIST" | tr '\n' ' ')）"
    info "常见多余项：__MACOSX/、SwiftSupport/、iTunesArtwork、根目录的 .DS_Store"
fi

# Payload/ 下的直接子项（目录或文件），先从条目推导
SUBS=$(awk -F/ '$1 == "Payload" && NF >= 2 && $2 != "" {print $2}' "$WORK/list.txt" | sort -u)
# 其中应当是且仅是一个 *.app
APP_NAMES=$(printf '%s\n' "$SUBS" | grep -E '\.app/?$')
APP_COUNT=$(printf '%s\n' "$APP_NAMES" | grep -c . )
if [ "$APP_COUNT" -eq 1 ]; then
    APP_DIR_NAME="$APP_NAMES"
    APP_DIR_NAME=$(printf '%s' "$APP_DIR_NAME" | sed 's:/*$::')
    p "Payload 下恰好一个 .app：$APP_DIR_NAME"
else
    f "Payload 下应恰好一个 .app，实际 $APP_COUNT 个：$(printf '%s' "$APP_NAMES" | tr '\n' ' ')"
    APP_DIR_NAME=""
fi

# Payload/ 下除了那个 .app 不该有别的条目
OTHER_SUBS=$(printf '%s\n' "$SUBS" | grep -vE '\.app/?$' | grep -c . )
if [ "$OTHER_SUBS" -eq 0 ]; then
    p "Payload/ 下没有除 .app 之外的散落条目"
else
    STRAY=$(printf '%s\n' "$SUBS" | grep -vE '\.app/?$' | tr '\n' ' ')
    f "Payload/ 下有不该存在的散落条目：$STRAY"
fi

# ---------- 3. 垃圾条目 ----------
sec '3. 垃圾条目（__MACOSX / ._* / .DS_Store 等）'
JUNK=$(grep -E '(^|/)__MACOSX/|(^|/)\._[^/]*$|(^|/)\.DS_Store$' "$WORK/list.txt")
if [ -z "$JUNK" ]; then
    p "没有 __MACOSX/ 、._* 、.DS_Store"
else
    f "发现垃圾条目（会破坏签名/安装）："
    printf '%s\n' "$JUNK" | sed -n '1,15p' | while IFS= read -r line; do printf '         %s\n' "$line"; done
    info "修法：打包前清理（zip 不要带 -r 从 Finder 压缩），见 ios/SPEC.md §5"
fi

# ---------- 4. 解压 ----------
sec '4. 解压与 App 包'
APP=""
if [ -n "$APP_DIR_NAME" ]; then
    if unzip -q -o "$IPA" -d "$WORK/x" > "$WORK/unzip_x.log" 2>&1; then
        APP="$WORK/x/Payload/$APP_DIR_NAME"
        if [ -d "$APP" ]; then
            p "解压成功：Payload/$APP_DIR_NAME"
        else
            f "解压后找不到目录 Payload/$APP_DIR_NAME"
            APP=""
        fi
    else
        f "解压失败"
        sed -n '1,10p' "$WORK/unzip_x.log"
    fi
else
    s "跳过解压（.app 目录名未确定）"
fi

PLIST="$APP/Info.plist"
EXE=""

if [ -n "$APP" ]; then
    # ---------- 5. Info.plist ----------
    sec '5. Info.plist'
    if [ -f "$PLIST" ]; then
        p "Info.plist 存在"
    else
        f "Info.plist 缺失：Payload/$APP_DIR_NAME/Info.plist"
    fi

    if [ -f "$PLIST" ]; then
        if /usr/bin/plutil -lint "$PLIST" > "$WORK/plutil_lint.log" 2>&1; then
            p "plutil -lint 通过（plist 语法正确）"
        else
            f "plutil -lint 失败（plist 损坏或不是 plist）"
            sed -n '1,5p' "$WORK/plutil_lint.log"
        fi

        if /usr/bin/plutil -p "$PLIST" > "$WORK/plist_p.txt" 2>&1; then
            p "plutil -p 可解析（内容见下）"
            sed -n '1,40p' "$WORK/plist_p.txt" | sed 's/^/         /'
            if [ "$(wc -l < "$WORK/plist_p.txt" | tr -d ' ')" -gt 40 ]; then
                info "…（共 $(wc -l < "$WORK/plist_p.txt" | tr -d ' ') 行，只显示前 40 行）"
            fi
        else
            f "plutil -p 无法解析 Info.plist"
        fi

        # ---- 取值的两个小函数（plutil 优先，PlistBuddy 兜底） ----
        plist_scalar() {
            _key="$1"
            /usr/bin/plutil -extract "$_key" raw -o - "$PLIST" 2>/dev/null && return 0
            if [ -x /usr/libexec/PlistBuddy ]; then
                /usr/libexec/PlistBuddy -c "Print :$_key" "$PLIST" 2>/dev/null && return 0
            fi
            return 1
        }
        plist_json() {
            /usr/bin/plutil -extract "$1" json -o - "$PLIST" 2>/dev/null
        }

        # ---- 关键字符串键 ----
        EXE=$(plist_scalar CFBundleExecutable)
        if [ -n "$EXE" ]; then
            p "CFBundleExecutable = $EXE"
        else
            f "CFBundleExecutable 缺失或为空"
        fi

        BUNDLE_ID=$(plist_scalar CFBundleIdentifier)
        if [ -n "$BUNDLE_ID" ]; then
            p "CFBundleIdentifier = $BUNDLE_ID"
            if [ "$BUNDLE_ID" = "com.mgt.er1rrbridge" ]; then
                p "Bundle ID 与 SPEC 一致（com.mgt.er1rrbridge）"
            else
                w "Bundle ID 与 SPEC 期望的 com.mgt.er1rrbridge 不同（如果你有意改过就忽略）"
            fi
        else
            f "CFBundleIdentifier 缺失或为空"
        fi

        DISPLAY_NAME=$(plist_scalar CFBundleDisplayName)
        if [ -n "$DISPLAY_NAME" ]; then
            p "CFBundleDisplayName = $DISPLAY_NAME"
        else
            w "CFBundleDisplayName 缺失（桌面可能显示 CFBundleName）"
        fi

        SHORT_VER=$(plist_scalar CFBundleShortVersionString)
        if [ -n "$SHORT_VER" ]; then
            p "CFBundleShortVersionString = $SHORT_VER"
            if [ "$SHORT_VER" = "0.1.0" ]; then
                p "版本号符合 SPEC（0.1.0）"
            else
                w "版本号不是 SPEC 期望的 0.1.0（当前 $SHORT_VER）"
            fi
        else
            f "CFBundleShortVersionString 缺失（App 内页脚会显示不出 vX.Y.Z）"
        fi

        BUILD_VER=$(plist_scalar CFBundleVersion)
        if [ -n "$BUILD_VER" ]; then
            p "CFBundleVersion = $BUILD_VER"
        else
            f "CFBundleVersion 缺失"
        fi

        PKG_TYPE=$(plist_scalar CFBundlePackageType)
        if [ "$PKG_TYPE" = "APPL" ]; then
            p "CFBundlePackageType = APPL"
        else
            f "CFBundlePackageType 应为 APPL，实际: ${PKG_TYPE:-（缺失）}"
        fi

        BUILD_TIME=$(plist_scalar ER1BuildTime)
        if [ -n "$BUILD_TIME" ]; then
            p "ER1BuildTime = $BUILD_TIME"
            case "$BUILD_TIME" in
                dev|DEBUG|test)
                    w "ER1BuildTime 还是占位值 '$BUILD_TIME'：构建脚本没注入真实时间，App 页脚会显示 \"构建 $BUILD_TIME\"，用户无法核对装的是哪次构建（ios/app/Info.plist:23-24 是 dev，应由 toolchain 覆盖）"
                    ;;
                *)
                    info "       手机 App 页脚应显示：v${SHORT_VER:-?} (${BUILD_VER:-?}) · 构建 $BUILD_TIME"
                    ;;
            esac
        else
            w "ER1BuildTime 缺失（App 页脚无法显示构建时间，用户没法核对装的是哪次构建）"
        fi

        # ---- MinimumOSVersion ----
        MIN_OS=$(plist_scalar MinimumOSVersion)
        if [ -n "$MIN_OS" ]; then
            p "MinimumOSVersion = $MIN_OS"
            if [ "$MIN_OS" = "14.0" ]; then
                p "最低系统版本符合 SPEC（iOS 14.0）"
            else
                w "MinimumOSVersion 不是 SPEC 期望的 14.0（当前 $MIN_OS）；装前确认你的 iPhone 系统够"
            fi
        else
            f "MinimumOSVersion 缺失"
        fi

        # ---- UIBackgroundModes（数组） ----
        BG_JSON=$(plist_json UIBackgroundModes)
        if [ -n "$BG_JSON" ]; then
            p "UIBackgroundModes = $(printf '%s' "$BG_JSON" | tr -d '\n' | tr -s ' ')"
            case "$BG_JSON" in
                *bluetooth-central*) p "UIBackgroundModes 含 bluetooth-central" ;;
                *) f "UIBackgroundModes 缺 bluetooth-central（锁屏后会断连）" ;;
            esac
            case "$BG_JSON" in
                *bluetooth-peripheral*) p "UIBackgroundModes 含 bluetooth-peripheral（没有它当不了心率带）" ;;
                *) f "UIBackgroundModes 缺 bluetooth-peripheral（锁屏后手表会断流）" ;;
            esac
        else
            f "UIBackgroundModes 缺失（两个后台蓝牙模式都没有）"
        fi

        # ---- 蓝牙用途描述 ----
        BT_DESC=$(plist_scalar NSBluetoothAlwaysUsageDescription)
        if [ -n "$BT_DESC" ]; then
            p "NSBluetoothAlwaysUsageDescription 存在"
            info "       内容: $BT_DESC"
        else
            f "NSBluetoothAlwaysUsageDescription 缺失（iOS 13+ 会导致 App 被系统直接杀死）"
        fi
        BT_DESC_OLD=$(plist_scalar NSBluetoothPeripheralUsageDescription)
        if [ -n "$BT_DESC_OLD" ]; then
            p "NSBluetoothPeripheralUsageDescription 存在（iOS 12 兼容）"
        else
            w "NSBluetoothPeripheralUsageDescription 缺失（只在 iOS 12 上有影响，可忽略）"
        fi

        # ---- 其余建议项（WARN 级别） ----
        UIF=$(plist_json UIDeviceFamily)
        case "$UIF" in
            *"1"*) p "UIDeviceFamily 含 1（iPhone）" ;;
            "") w "UIDeviceFamily 缺失（建议 [1]）" ;;
            *) w "UIDeviceFamily = $(printf '%s' "$UIF" | tr -d '\n ')，建议 [1]（iPhone）" ;;
        esac

        CAPS=$(plist_json UIRequiredDeviceCapabilities)
        case "$CAPS" in
            *bluetooth-le*) p "UIRequiredDeviceCapabilities 含 bluetooth-le" ;;
            "") w "UIRequiredDeviceCapabilities 缺失（建议含 bluetooth-le）" ;;
            *) w "UIRequiredDeviceCapabilities 不含 bluetooth-le" ;;
        esac

        if /usr/bin/plutil -extract UILaunchScreen xml1 -o - "$PLIST" >/dev/null 2>&1; then
            p "UILaunchScreen 存在"
        else
            w "UILaunchScreen 缺失（iOS 14+ 可能黑屏/显示异常）"
        fi

        if /usr/bin/plutil -extract UIApplicationSceneManifest xml1 -o - "$PLIST" >/dev/null 2>&1; then
            w "存在 UIApplicationSceneManifest（SPEC 要求不要，App 用的是单 Window 无 scene）"
        else
            p "没有 UIApplicationSceneManifest（符合 SPEC）"
        fi

        # ---- 可执行文件 ----
        sec '6. 可执行文件'
        if [ -z "$EXE" ]; then
            s "跳过可执行文件检查（CFBundleExecutable 未知）"
        elif [ ! -f "$APP/$EXE" ]; then
            f "CFBundleExecutable 指向的文件不存在：Payload/$APP_DIR_NAME/$EXE"
        else
            p "可执行文件存在：Payload/$APP_DIR_NAME/$EXE"
            if [ -x "$APP/$EXE" ]; then
                p "有执行权限"
            else
                w "没有执行权限（+x）；iOS 可能无法启动。修法：chmod +x 后按 macOS 的 zip 重新打包"
            fi

            FILE_OUT=$(file -b "$APP/$EXE" 2>/dev/null)
            info "file: $FILE_OUT"
            case "$FILE_OUT" in
                *Mach-O*)
                    p "是 Mach-O 可执行文件"
                    ;;
                *)
                    f "不是 Mach-O（可能是脚本/空文件/文本）"
                    ;;
            esac
            case "$FILE_OUT" in
                *arm64*)
                    p "含 arm64 架构"
                    ;;
                *)
                    f "不含 arm64 架构（真机 iPhone 装不上）"
                    ;;
            esac
            case "$FILE_OUT" in
                *arm64e*)
                    w "含 arm64e（SPEC 说不加；一般也能装，但 SideStore 重签名时可能不一致）"
                    ;;
            esac
            case "$FILE_OUT" in
                *x86_64*|*i386*)
                    f "含 x86_64/i386（这是模拟器构建，不能装真机）"
                    ;;
            esac

            if [ "$HAVE_LIPO" -eq 1 ]; then
                ARCHS=$(lipo -archs "$APP/$EXE" 2>/dev/null)
                if [ -n "$ARCHS" ]; then
                    info "lipo -archs: $ARCHS"
                    case " $ARCHS " in
                        *" arm64 "*) p "lipo 确认含 arm64" ;;
                        *) f "lipo 显示不含 arm64：$ARCHS" ;;
                    esac
                else
                    w "lipo 无法读取架构（文件可能不是 fat/thin Mach-O）"
                fi
            fi

            # ---- LC_BUILD_VERSION ----
            sec '7. Mach-O load commands（LC_BUILD_VERSION）'
            if otool -l "$APP/$EXE" > "$WORK/otool.txt" 2>&1; then
                if grep -q 'LC_BUILD_VERSION' "$WORK/otool.txt"; then
                    PLATFORM=$(awk '/LC_BUILD_VERSION/ {f=1; next} f && /platform/ {print $2; exit}' "$WORK/otool.txt")
                    MINOS_LC=$(awk '/LC_BUILD_VERSION/ {f=1; next} f && /minos/ {print $2; exit}' "$WORK/otool.txt")
                    SDK_LC=$(awk '/LC_BUILD_VERSION/ {f=1; next} f && /sdk/ {print $2; exit}' "$WORK/otool.txt")
                    info "LC_BUILD_VERSION: platform=${PLATFORM:-?} minos=${MINOS_LC:-?} sdk=${SDK_LC:-?}"
                    case "$PLATFORM" in
                        2)
                            p "platform = 2（IOS），符合要求"
                            ;;
                        1)
                            f "platform = 1（MACOS）：这是 macOS 程序，不是 iOS App"
                            ;;
                        7)
                            f "platform = 7（IOSSIMULATOR）：模拟器构建，不能装真机"
                            ;;
                        *)
                            f "platform = ${PLATFORM:-未知}（期望 2 = IOS）"
                            ;;
                    esac
                elif grep -q 'LC_VERSION_MIN_IPHONEOS' "$WORK/otool.txt"; then
                    w "没有 LC_BUILD_VERSION，只有旧式 LC_VERSION_MIN_IPHONEOS（老 SDK 产物；仍可装，建议用新 SDK 重编以获得 LC_BUILD_VERSION）"
                else
                    f "既没有 LC_BUILD_VERSION 也没有 LC_VERSION_MIN_IPHONEOS（不像 iOS 可执行文件）"
                fi
            else
                f "otool -l 读取失败"
            fi
        fi
    fi

    # ---------- 8. 签名状态 ----------
    sec '8. 签名状态（预期：未签名，由 SideStore 重签名）'
    if [ "$HAVE_CODESIGN" -eq 1 ]; then
        if codesign -dv "$APP" > "$WORK/cs.log" 2>&1; then
            w "ipa 里已经带签名（预期应未签名，由 SideStore 安装时重签）"
            grep -E 'Identifier|Authority|TeamIdentifier|Signature' "$WORK/cs.log" | sed -n '1,8p' | sed 's/^/         /'
            info "SideStore 安装时会剥离并用你的 Apple ID 重签，一般不影响；若安装报签名冲突就重新打一个未签名包"
        else
            if grep -qi 'not signed at all' "$WORK/cs.log"; then
                p "未签名（符合预期：由 SideStore 重签名）"
            else
                w "codesign 无法验证（预期未签名）"
                sed -n '1,3p' "$WORK/cs.log" | sed 's/^/         /'
            fi
        fi
        if [ -d "$APP/_CodeSignature" ]; then
            w "存在 _CodeSignature/（说明打过签名；安装仍可能成功，但预期是未签名包）"
        else
            p "没有 _CodeSignature/（与未签名包一致）"
        fi
    else
        s "codesign 不可用，跳过"
    fi
else
    s "跳过 Info.plist / 可执行文件 / 签名检查（App 包结构未确定）"
fi

# ---------- 汇总 ----------
printf '\n================================================================\n'
printf ' 检查汇总\n'
printf '================================================================\n'
printf '  PASS: %d    FAIL: %d    WARN: %d    SKIP: %d\n' \
    "$COUNT_PASS" "$COUNT_FAIL" "$COUNT_WARN" "$COUNT_SKIP"

if [ "$COUNT_FAIL" -eq 0 ]; then
    printf '\n 结论：全部 PASS（可以安装）\n'
    if [ "$COUNT_WARN" -gt 0 ]; then
        printf '       有 %d 条 WARN，不阻塞安装，但建议看一眼上面带 [WARN] 的项。\n' "$COUNT_WARN"
    fi
    printf '\n 下一步：按 ios/docs/INSTALL.md 装到 iPhone，再按 ios/docs/ACCEPTANCE.md 验收。\n'
    exit 0
else
    printf '\n 结论：%d 项 FAIL —— 不要安装，先修 ipa。\n' "$COUNT_FAIL"
    printf '%s' "$FAILED_LIST"
    printf '\n 常见修法：\n'
    printf '   - 结构/垃圾条目 → 重新打包（ios/SPEC.md §5：恰好 Payload/<X>.app/，不要 __MACOSX）\n'
    printf '   - Info.plist 键缺失 → 补 ios/app/Info.plist 后重编\n'
    printf '   - 架构不是 arm64 / platform≠IOS → 检查 clang -target arm64-apple-ios14.0\n'
    printf '   - 报给构建负责人（ios/toolchain/），不要手改 ipa\n'
    exit 1
fi
