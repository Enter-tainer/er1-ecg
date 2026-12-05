#!/bin/bash
#
# 在 Mac 上起一个 HTTP 服务，供 iPhone 用 Safari 直接下载 ipa。
# 免 AirDrop（需要手机点确认）、免插线（USB 只能给 Xcode 签名安装用）。
#
# 用法:
#   bash ios/toolchain/serve_ipa.sh            # 端口 8777，目录 out/
#   bash ios/toolchain/serve_ipa.sh 9000       # 换端口
#
# 手机端:
#   Safari 打开脚本打印的地址 → 下载到「文件」→ 点 ipa → 分享 → LiveContainer
#
set -euo pipefail

PORT="${1:-8777}"
HERE="$(cd "$(dirname "$0")" && pwd)"
DIR="$(cd "$HERE/../.." && pwd)/out"

if [ ! -d "$DIR" ]; then
  echo "[!] 目录不存在: $DIR" >&2
  exit 1
fi
cd "$DIR"

echo "服务目录: $DIR"
echo "包含的包:"
ls -1 *.ipa 2>/dev/null | sed 's/^/  /' || echo "  （空的，先构建）"
echo
echo "在 iPhone 的 Safari 里打开下面任一地址（按手机所处网络选一个）:"
for IF in en0 en1 en2; do
  A=$(ipconfig getifaddr "$IF" 2>/dev/null || true)
  if [ -n "$A" ]; then
    echo "  同一 Wi-Fi:  http://$A:$PORT/ER1RRBridge.ipa"
  fi
done
TS=$(ifconfig 2>/dev/null | awk '/inet 100\./{print $2; exit}')
if [ -n "$TS" ]; then
  echo "  Tailscale:   http://$TS:$PORT/ER1RRBridge.ipa"
fi
echo
echo "按 Ctrl-C 停止服务。"
echo

exec /usr/bin/python3 -m http.server "$PORT" --bind 0.0.0.0
