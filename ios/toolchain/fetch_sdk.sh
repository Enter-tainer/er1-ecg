#!/bin/bash
# =============================================================================
# fetch_sdk.sh — 在 Mac 上取 iPhoneOS SDK（不需要 Xcode / Apple ID）
#
# 为什么要这个脚本：这台 Mac 只有 CommandLineTools，没有 iPhoneOS*.sdk。
# clang 能认 -target arm64-apple-ios14.0，但没有 SDK 就没有头文件和 .tbd 桩，
# 编不了也链不了。https://github.com/theos/sdks 提供从 Xcode 里提取出来的 SDK
# （theos 社区为越狱/tweak 开发维护，纯头文件 + .tbd，不含二进制）。
#
# 取法：sparse-checkout 只拉一个 SDK 目录，blob filter 只按需下载，
#       221 MB 的 iPhoneOS16.5.sdk 大约几十秒；不拉整个仓库（几 GB）。
#
# 用法：
#   ./fetch_sdk.sh                      # 默认取 iPhoneOS16.5.sdk 到 ~/lepu-ios/sdk/
#   ./fetch_sdk.sh --dest /path/to/sdk  # 换目标目录
#   ./fetch_sdk.sh --version 15.6       # 指定版本
#   ./fetch_sdk.sh --fallback           # 16.5 失败/不完整时自动退化 15.6 → 14.5
#   ./fetch_sdk.sh --full-clone         # blob filter 不可用时的退路（慢、大）
#
# 【已核实 2026-10-27】git 2.50 + github.com 支持 --filter=blob:none + sparse-checkout，
# 拉到 /Users/<you>/lepu-ios/sdk/theos-sdks/iPhoneOS16.5.sdk 实测 221M。
# =============================================================================
set -euo pipefail

PROG=$(basename "$0")
log()  { printf '[fetch_sdk] %s\n' "$*"; }
warn() { printf '[fetch_sdk] ⚠ %s\n' "$*" >&2; }
die()  { printf '[fetch_sdk] ✗ 错误：%s\n' "$*" >&2; exit 1; }

REPO_URL="${LEPU_SDK_REPO:-https://github.com/theos/sdks.git}"
DEST="${LEPU_SDK_DEST:-$HOME/lepu-ios/sdk}"
VERSION="${LEPU_SDK_VERSION:-16.5}"
FALLBACK=0
FULL_CLONE=0
FRAMEWORKS="Foundation UIKit CoreBluetooth CoreGraphics"

while [ $# -gt 0 ]; do
  case "$1" in
    --dest)      [ $# -ge 2 ] || die "--dest 需要参数"; DEST=$(printf '%s' "$2" | tr -d '\015'); shift 2 ;;
    --version)   [ $# -ge 2 ] || die "--version 需要参数"; VERSION=$(printf '%s' "$2" | tr -d '\015'); shift 2 ;;
    --frameworks) [ $# -ge 2 ] || die "--frameworks 需要参数"; FRAMEWORKS=$(printf '%s' "$2" | tr -d '\015'); shift 2 ;;
    --fallback)  FALLBACK=1; shift ;;
    --full-clone) FULL_CLONE=1; shift ;;
    -h|--help)   sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)           die "未知参数：$1" ;;
  esac
done

command -v git >/dev/null 2>&1 || die "缺少 git"
mkdir -p "$DEST"
CLONE_DIR="$DEST/theos-sdks"

# ---------------------------------------------------------------------------
# 一个版本是否「结构完整」：这几个东西缺一个，链接就会莫名其妙地失败
# ---------------------------------------------------------------------------
validate_sdk() {  # $1 = SDK 绝对路径；成功打印摘要并返回 0
  local sdk="$1" fw rc=0
  [ -d "$sdk" ] || { warn "SDK 目录不存在：$sdk"; return 1; }
  [ -f "$sdk/SDKSettings.plist" ] || { warn "缺 SDKSettings.plist：$sdk"; rc=1; }
  if [ -d "$sdk/usr/include" ] && [ -n "$(ls -A "$sdk/usr/include" 2>/dev/null)" ]; then
    :
  else
    warn "缺 usr/include（或为空）：$sdk"; rc=1
  fi
  if [ -d "$sdk/usr/lib" ] && [ -n "$(ls -A "$sdk/usr/lib" 2>/dev/null)" ]; then :; else
    warn "缺 usr/lib：$sdk"; rc=1
  fi
  for fw in $FRAMEWORKS; do
    if [ -f "$sdk/System/Library/Frameworks/$fw.framework/$fw.tbd" ]; then :; else
      warn "缺 $fw.framework/$fw.tbd"; rc=1
    fi
  done
  [ $rc -eq 0 ] || return 1

  local ver size nfw ntbd
  ver=$(plutil -extract CanonicalName raw "$sdk/SDKSettings.plist" 2>/dev/null || echo '?')
  size=$(du -sh "$sdk" 2>/dev/null | awk '{print $1}')
  nfw=$(ls -1 "$sdk/System/Library/Frameworks" 2>/dev/null | wc -l | tr -d ' ')
  ntbd=$(find "$sdk/System/Library/Frameworks" -name '*.tbd' 2>/dev/null | wc -l | tr -d ' ')
  log "校验通过："
  log "  路径            = $sdk"
  log "  CanonicalName   = $ver（注意：目录名是 $(basename "$sdk")，theos 的 SDK 这两个不一定一致）"
  log "  实际占用        = $size"
  log "  Frameworks      = $nfw 个，其中 .tbd 桩 $ntbd 个"
  log "  usr/include     = $(ls -1 "$sdk/usr/include" 2>/dev/null | wc -l | tr -d ' ') 项"
  log "  usr/lib         = $(ls -1 "$sdk/usr/lib" 2>/dev/null | wc -l | tr -d ' ') 项"
  for fw in $FRAMEWORKS; do
    local tbd; tbd=$(ls -l "$sdk/System/Library/Frameworks/$fw.framework/$fw.tbd" | awk '{print $5}')
    log "  $fw.framework: $fw.tbd $tbd 字节"
  done
  return 0
}

# ---------------------------------------------------------------------------
# 链接自测：证明「头文件 + .tbd」真的能被 ld 用起来（不是光看文件在不在）
# ---------------------------------------------------------------------------
link_test() {  # $1 = SDK
  local sdk="$1" tmp fw
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/linksdk.XXXXXX")
  cat > "$tmp/t.m" <<'OBJC'
#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <CoreBluetooth/CoreBluetooth.h>
int main(void) {
    @autoreleasepool {
        CBUUID *u = [CBUUID UUIDWithString:@"180D"];
        CGRect r = CGRectZero;                  /* CoreGraphics 真符号（UIKit 再导出链在 theos SDK 里是断的） */
        NSLog(@"%@ %@", u, NSStringFromCGRect(r));
    }
    return 0;
}
OBJC
  local args=(-target arm64-apple-ios14.0 -isysroot "$sdk" -fobjc-arc -o "$tmp/t" "$tmp/t.m")
  for fw in $FRAMEWORKS; do args+=(-framework "$fw"); done
  if clang "${args[@]}" 2> "$tmp/err"; then
    log "链接自测通过：$(file -b "$tmp/t") / 框架 [$FRAMEWORKS] 全部解析成功"
    rm -rf "$tmp"
    return 0
  else
    warn "链接自测失败，clang 输出："
    sed 's/^/    /' "$tmp/err" >&2
    rm -rf "$tmp"
    return 1
  fi
}

# ---------------------------------------------------------------------------
# 取一个版本
# ---------------------------------------------------------------------------
fetch_one() {  # $1 = 版本号，如 16.5
  local v="$1" dir="$CLONE_DIR/iPhoneOS$v.sdk"

  if [ -d "$dir" ]; then
    log "已存在，跳过下载：$dir"
    validate_sdk "$dir" && { echo "$dir"; return 0; }
    warn "已存在的目录不完整，重新拉取"
    rm -rf "$dir"
  fi

  if [ ! -d "$CLONE_DIR/.git" ]; then
    log "初始化 theos/sdks 仓库（--depth 1 --filter=blob:none --no-checkout）..."
    if [ "$FULL_CLONE" = 1 ]; then
      git clone --depth 1 --single-branch "$REPO_URL" "$CLONE_DIR" || die "git clone 失败"
    else
      if ! git clone --depth 1 --single-branch --filter=blob:none --no-checkout \
             "$REPO_URL" "$CLONE_DIR"; then
        warn "blob filter 不可用，退化到全量 clone（慢、占空间）"
        rm -rf "$CLONE_DIR"
        git clone --depth 1 --single-branch "$REPO_URL" "$CLONE_DIR" || die "git clone 失败"
      fi
    fi
  fi

  ( cd "$CLONE_DIR"
    if [ "$FULL_CLONE" != 1 ]; then
      git sparse-checkout init --cone 2>/dev/null || true
    fi
    log "sparse-checkout set iPhoneOS$v.sdk ..."
    git sparse-checkout set "iPhoneOS$v.sdk" || die "sparse-checkout 失败（版本名写错了？）"
    log "checkout 文件（这一步才是真正下载）..."
    git checkout 2>/dev/null || git checkout -f || die "git checkout 失败"
  )

  [ -d "$dir" ] || { warn "仓库里没有 iPhoneOS$v.sdk"; return 1; }
  validate_sdk "$dir" || return 1
  echo "$dir"
  return 0
}

# ---------------------------------------------------------------------------
# 主流程：先试指定版本；--fallback 时按 15.6 → 14.5 退化
# ---------------------------------------------------------------------------
CANDIDATES="$VERSION"
if [ "$FALLBACK" = 1 ]; then
  case "$VERSION" in
    16.5) CANDIDATES="16.5 15.6 14.5" ;;
    15.6) CANDIDATES="15.6 14.5" ;;
  esac
fi

PICKED=""
for v in $CANDIDATES; do
  log "==== 尝试 iPhoneOS$v.sdk ===="
  if out=$(fetch_one "$v"); then
    PICKED="$out"
    break
  fi
  warn "iPhoneOS$v.sdk 不可用，继续退化"
done

[ -n "$PICKED" ] || die "所有候选版本都失败（试过：$CANDIDATES）。手工检查：git -C $CLONE_DIR ls-tree -d --name-only HEAD | grep iPhoneOS"
log "选定 SDK：$PICKED"

# 链接自测（只对选中的版本做）
if link_test "$PICKED"; then :; else
  warn "链接自测未通过 —— SDK 结构完整但链接不通，请把上面的 clang 输出发给 mac-toolchain"
  warn "若是缺某个 .tbd，可换版本重试：$PROG --version 15.6 --fallback"
  exit 1
fi

echo
log "=========================================================="
log "SDK 就绪：$PICKED"
log "用法（在 build_ipa.sh / build_remote 里）："
log "  export LEPU_IOS_SDK=\"$PICKED\""
log "  或 ./build_ipa.sh -S \"$PICKED\" ..."
log "=========================================================="
