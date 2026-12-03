#!/bin/sh
# =============================================================================
# build_remote.sh — Windows / macOS / Linux 侧「一条命令」把 iOS 源码同步到 Mac 编译并拉回 .ipa
#
# 两个实现（同一份契约）：
#   - build_remote.ps1  ：Windows 主实现（本机实测通过；Windows PowerShell 5.1 与 7 都能跑）
#   - build_remote.sh   ：本文件，POSIX 版，适合 macOS / Linux / Git Bash
#
# 为什么 Windows 上优先用 .ps1：本机沙箱里 bash.exe 与 wsl.exe 都起不来
# （WSL E_ACCESSDENIED；Git Bash 报 "couldn't create signal pipe, Win32 error 5"）。
# 因此本脚本在 MINGW/MSYS/CYGWIN 下会自动转交给 build_remote.ps1。
#
# 用法（默认参数就是 ER1RRBridge 那套）：
#   sh ios/toolchain/build_remote.sh                 # → out/ER1RRBridge.ipa
#   sh ios/toolchain/build_remote.sh --smoke         # → out/smoke/SmokeTest.ipa
#   sh ios/toolchain/build_remote.sh --adhoc         # 额外做 ad-hoc 签名
#
#   覆盖参数（环境变量，全部可选）：
#     SRC=ios/app  CORE=ios/core  PLIST=ios/app/Info.plist  NAME=ER1RRBridge
#     OUT=out/ER1RRBridge.ipa  BUNDLE_ID=com.mgt.er1rrbridge  ASSETS=ios/assets
#     FRAMEWORKS="CoreBluetooth"  REMOTE_ROOT=/Users/<you>/lepu-ios
#     SSH_HOST=mgt@<your-host>
#
# 退出码：0 = 成功；非 0 = 失败（远端输出原样透传）
# =============================================================================
set -eu

# --- 在 Windows 下转交给 PowerShell 实现 -----------------------------------
case "$(uname -s 2>/dev/null || echo unknown)" in
  MINGW*|MSYS*|CYGWIN*)
    HERE=$(cd "$(dirname "$0")" && pwd)
    PS="$HERE/build_remote.ps1"
    ps_args=""
    for a in "$@"; do
      case "$a" in
        --smoke) ps_args="$ps_args -Smoke" ;;
        --adhoc) ps_args="$ps_args -Adhoc" ;;
        *) echo "[build_remote] Windows 下只支持 --smoke/--adhoc 转交；其它参数请直接用 build_remote.ps1 -Xxx" >&2 ;;
      esac
    done
    if command -v pwsh >/dev/null 2>&1; then
      exec pwsh -NoProfile -File "$PS" $ps_args
    elif command -v powershell >/dev/null 2>&1; then
      exec powershell -NoProfile -ExecutionPolicy Bypass -File "$PS" $ps_args
    fi
    echo "[build_remote] 找不到 pwsh/powershell，无法在 Windows 上构建" >&2
    exit 1
    ;;
esac

# ---------------------------------------------------------------------------
# 参数
# ---------------------------------------------------------------------------
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)

SRC="${SRC:-ios/app}"
CORE="${CORE:-ios/core}"
PLIST="${PLIST:-ios/app/Info.plist}"
NAME="${NAME:-ER1RRBridge}"
OUT="${OUT:-out/ER1RRBridge.ipa}"
BUNDLE_ID="${BUNDLE_ID:-com.mgt.er1rrbridge}"
ASSETS="${ASSETS:-ios/assets}"
FRAMEWORKS="${FRAMEWORKS:-CoreBluetooth}"
REMOTE_ROOT="${REMOTE_ROOT:-/Users/<you>/lepu-ios}"
SSH_HOST="${SSH_HOST:-mgt@<your-host>}"
ADHOC=0

for a in "$@"; do
  case "$a" in
    --smoke) SRC=ios/toolchain/smoke; CORE=""; PLIST=ios/toolchain/smoke/Info.plist
             NAME=SmokeTest; OUT=out/smoke/SmokeTest.ipa
             BUNDLE_ID=com.mgt.er1rrbridge.smoke ;;
    --adhoc) ADHOC=1 ;;
    -h|--help) sed -n '2,35p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "[build_remote] 未知参数：$a" >&2; exit 2 ;;
  esac
done

log()  { printf '[build_remote] %s\n' "$*"; }
info() { printf '    · %s\n' "$*"; }
die()  { printf '[build_remote] ✗ 失败：%s\n' "$*" >&2; exit 1; }

abs_path() {  # 相对仓库根 → 绝对路径
  case "$1" in
    /*) printf '%s' "$1" ;;
    *)  printf '%s/%s' "$REPO_ROOT" "$1" ;;
  esac
}

SRC_ABS=$(abs_path "$SRC")
PLIST_ABS=$(abs_path "$PLIST")
OUT_ABS=$(abs_path "$OUT")
ASSETS_ABS=$(abs_path "$ASSETS")
CORE_ABS=$(abs_path "$CORE")

log "仓库根    = $REPO_ROOT"
log "源码      = $SRC_ABS"
log "核心      = $CORE_ABS"
log "Info.plist= $PLIST_ABS"
log "产物      = $OUT_ABS"
log "远端      = $SSH_HOST:$REMOTE_ROOT/src"

[ -d "$SRC_ABS" ]   || die "源码目录不存在：$SRC_ABS"
[ -f "$PLIST_ABS" ] || die "Info.plist 不存在：$PLIST_ABS"
[ -f "$SCRIPT_DIR/build_ipa.sh" ] || die "找不到 build_ipa.sh"

HAVE_CORE=0;   [ -d "$CORE_ABS" ]   && HAVE_CORE=1
HAVE_ASSETS=0; [ -d "$ASSETS_ABS" ] && HAVE_ASSETS=1

# ---------------------------------------------------------------------------
# ssh 检查
# ---------------------------------------------------------------------------
log "检查 ssh..."
ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_HOST" 'echo __SSH_OK__' >/dev/null 2>&1 \
  || die "ssh 连不上 $SSH_HOST"
info "ssh 可用"

# ---------------------------------------------------------------------------
# staging（整目录复制 + 排除规则；不维护文件清单）
# ---------------------------------------------------------------------------
STAGE=$(mktemp -d "${TMPDIR:-/tmp}/lepu-stage.XXXXXX")
cleanup() { rm -rf "$STAGE"; }
trap cleanup EXIT INT TERM

EXCLUDES="--exclude=core_stub --exclude=tests --exclude=test --exclude=tools \
--exclude=.git --exclude=.svn --exclude=node_modules --exclude=__pycache__ --exclude=.venv \
--exclude=*.pyc --exclude=*.pyo --exclude=*.o --exclude=.DS_Store --exclude=Thumbs.db --exclude=*.ipa"

log "staging（整目录同步；排除 core_stub/tests/tools/.git/*.pyc ...）"
mkdir -p "$STAGE/app"
# shellcheck disable=SC2086
tar -cf - -C "$SRC_ABS" $EXCLUDES . 2>/dev/null | tar -xf - -C "$STAGE/app" \
  || die "复制源码到 staging 失败"
info "app  <- $SRC（$(find "$STAGE/app" -type f | wc -l | tr -d ' ') 个文件）"

if [ "$HAVE_CORE" = 1 ]; then
  mkdir -p "$STAGE/core"
  # shellcheck disable=SC2086
  tar -cf - -C "$CORE_ABS" $EXCLUDES . 2>/dev/null | tar -xf - -C "$STAGE/core" \
    || die "复制 core 到 staging 失败"
  info "core <- $CORE（$(find "$STAGE/core" -type f | wc -l | tr -d ' ') 个文件）"
fi
if [ "$HAVE_ASSETS" = 1 ]; then
  mkdir -p "$STAGE/assets"
  tar -cf - -C "$ASSETS_ABS" . 2>/dev/null | tar -xf - -C "$STAGE/assets" || die "复制 assets 失败"
  info "assets <- $ASSETS（$(find "$STAGE/assets" -type f | wc -l | tr -d ' ') 个文件）"
fi
mkdir -p "$STAGE/toolchain"
cp "$SCRIPT_DIR/build_ipa.sh" "$STAGE/toolchain/build_ipa.sh"

# Info.plist 在源码目录内就跟着 app 走，否则单独同步
SRC_PREFIX="$SRC_ABS/"
case "$PLIST_ABS" in
  "$SRC_PREFIX"*)
    REL=${PLIST_ABS#"$SRC_PREFIX"}
    REMOTE_PLIST="app/$REL"
    info "Info.plist 在源码目录内 -> 远端 $REMOTE_PLIST" ;;
  *)
    mkdir -p "$STAGE/_plist"
    cp "$PLIST_ABS" "$STAGE/_plist/Info.plist"
    REMOTE_PLIST="_plist/Info.plist"
    info "Info.plist 在源码目录外 -> 单独同步" ;;
esac

# staging 内 .sh 去 CR / 去 BOM（远端 bash 遇 CRLF 会报 $'\r': command not found）
find "$STAGE" -type f -name '*.sh' | while IFS= read -r f; do
  if LC_ALL=C grep -q "$(printf '\015')" "$f" 2>/dev/null; then
    tr -d '\015' < "$f" > "$f.tmp" && mv "$f.tmp" "$f"
  fi
done

# ---------------------------------------------------------------------------
# 远端：先清空再传（幂等）
# ---------------------------------------------------------------------------
log "清空远端 $REMOTE_ROOT/src 并传输"
ssh -o BatchMode=yes "$SSH_HOST" "set -e
mkdir -p '$REMOTE_ROOT' '$REMOTE_ROOT/out' '$REMOTE_ROOT/build'
rm -rf '$REMOTE_ROOT/src'
mkdir -p '$REMOTE_ROOT/src'
echo __PREP_OK__" >/dev/null || die "远端准备失败"

for d in app core assets toolchain _plist; do
  [ -d "$STAGE/$d" ] || continue
  scp -q -r -o BatchMode=yes "$STAGE/$d" "$SSH_HOST:$REMOTE_ROOT/src/" || die "scp $d 失败"
  info "已传 $d"
done

ssh -o BatchMode=yes "$SSH_HOST" "set -e
cd '$REMOTE_ROOT/src'
for f in \$(find . -type f -name '*.sh'); do tr -d '\\015' < \"\$f\" > \"\$f.tmp\"; mv \"\$f.tmp\" \"\$f\"; done
chmod +x toolchain/build_ipa.sh
echo __CR_OK__" >/dev/null || die "远端 CR 修正/chmod 失败"

# ---------------------------------------------------------------------------
# 远端编译（输出实时透传；失败原样退出）
# ---------------------------------------------------------------------------
REMOTE_IPA="$REMOTE_ROOT/out/$NAME.ipa"
FW_ARGS=""
for fw in $FRAMEWORKS; do FW_ARGS="$FW_ARGS -f '$fw'"; done
INC_ARGS="-I 'core' -I '.'"
ASSETS_ARG="--no-icon"
[ "$HAVE_ASSETS" = 1 ] && ASSETS_ARG="--assets assets"
ADHOC_ARG=""
[ "$ADHOC" = 1 ] && ADHOC_ARG="-A"

BUILD_SH="$STAGE/remote_build.sh"
{
  printf 'set -uo pipefail\n'
  printf "cd '%s/src'\n" "$REMOTE_ROOT"
  printf "echo '--- 远端构建开始 ---'\n"
  printf "bash toolchain/build_ipa.sh \\\\\n"
  printf "  -s app \\\\\n"
  printf "  -p '%s' \\\\\n" "$REMOTE_PLIST"
  printf "  -n '%s' \\\\\n" "$NAME"
  printf "  -o '%s' \\\\\n" "$REMOTE_IPA"
  printf "  -b '%s' \\\\\n" "$BUNDLE_ID"
  printf '  %s \\\n' "$ASSETS_ARG"
  printf '  %s %s \\\n' "$INC_ARGS" "$FW_ARGS"
  printf '  %s\n' "$ADHOC_ARG"
  printf 'rc=$?\n'
  printf 'echo "--- 远端构建结束（rc=$rc）---"\n'
  printf 'exit $rc\n'
} > "$BUILD_SH"

scp -q -o BatchMode=yes "$BUILD_SH" "$SSH_HOST:/tmp/lepu_build.sh" || die "scp 构建脚本失败"
ssh -o BatchMode=yes "$SSH_HOST" 'bash /tmp/lepu_build.sh' || die "远端编译/校验失败（识别上面的输出）"

# ---------------------------------------------------------------------------
# 拉回
# ---------------------------------------------------------------------------
log "拉回 .ipa"
OUT_DIR=$(dirname "$OUT_ABS")
[ -d "$OUT_DIR" ] || mkdir -p "$OUT_DIR"
scp -q -o BatchMode=yes "$SSH_HOST:$REMOTE_IPA" "$OUT_ABS" || die "scp 拉回失败"
[ -f "$OUT_ABS" ] || die "拉回后本地没有 $OUT_ABS"

SIZE=$(wc -c < "$OUT_ABS" | tr -d ' ')
if command -v shasum >/dev/null 2>&1; then
  SHA=$(shasum -a 256 "$OUT_ABS" | awk '{print $1}')
elif command -v sha256sum >/dev/null 2>&1; then
  SHA=$(sha256sum "$OUT_ABS" | awk '{print $1}')
else
  SHA="(无 sha 工具)"
fi
printf '\n[build_remote] ✅ 完成：%s\n' "$OUT_ABS"
printf '[build_remote]    大小：%s 字节\n' "$SIZE"
printf '[build_remote]    SHA256：%s\n' "$SHA"
printf '[build_remote]    安装：把 .ipa 交给 SideStore 导入（它会重签名）\n'
