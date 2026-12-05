#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ER1 WebBLE 控制台 —— 本地静态服务器（纯标准库，无依赖）

为什么需要它：浏览器的 Web Bluetooth API 只在**安全上下文**里可用，
`http://127.0.0.1` / `http://localhost` 被浏览器视为安全上下文，所以本机联调
用这个服务器就够了（不需要证书、不需要 https）。

用法：
    py -3 webble/serve.py                # http://127.0.0.1:8787  （默认）
    py -3 webble/serve.py --open         # 起完自动开浏览器
    py -3 webble/serve.py --port 9000
    py -3 webble/serve.py --host 0.0.0.0 # 局域网可访问（注意：非 localhost 的
                                         # http 不是安全上下文，Web Bluetooth
                                         # 会被浏览器拒绝；给手机用请配 adb reverse）

手机 + USB 数据线 + adb 的推荐路径（安卓 Chrome 上 localhost 也是安全上下文）：
    adb reverse tcp:8787 tcp:8787
    手机 Chrome 打开 http://localhost:8787/
"""

from __future__ import annotations

import argparse
import http.server
import os
import socket
import sys
import webbrowser

ROOT = os.path.dirname(os.path.abspath(__file__))
DEFAULT_PORT = 8787


class Handler(http.server.SimpleHTTPRequestHandler):
    """给静态资源补上正确的 MIME，并关掉缓存（改代码后刷新即可生效）。"""

    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".html": "text/html; charset=utf-8",
        ".svg": "image/svg+xml",
        ".dat": "application/octet-stream",
        ".bin": "application/octet-stream",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        super().end_headers()

    def log_message(self, fmt, *args):  # noqa: A003 - 基类签名
        code = str(args[1]) if len(args) > 1 else ""
        # 只记录非 200/304，避免波形轮询把控制台刷爆
        if code and code not in ("200", "304"):
            sys.stderr.write("  [%s] %s\n" % (code, args[0]))


def pick_port(host: str, port: int, auto: bool) -> int:
    """端口被占用时自动往后找一个（只有在没有显式 --port 时才自动换）。"""
    for candidate in range(port, port + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind((host, candidate))
                return candidate
            except OSError:
                if not auto:
                    raise
                continue
    raise SystemExit(f"端口 {port}..{port + 19} 都被占用了，请用 --port 指定其它端口")


def main() -> int:
    ap = argparse.ArgumentParser(description="ER1 WebBLE 控制台本地服务器")
    ap.add_argument("--host", default="127.0.0.1", help="监听地址（默认 127.0.0.1）")
    ap.add_argument("--port", type=int, default=DEFAULT_PORT, help="监听端口（默认 8787）")
    ap.add_argument("--open", action="store_true", help="启动后自动打开浏览器")
    args = ap.parse_args()

    explicit_port = "--port" in sys.argv or any(a.startswith("--port=") for a in sys.argv)
    port = pick_port(args.host, args.port, auto=not explicit_port)

    httpd = http.server.ThreadingHTTPServer((args.host, port), Handler)
    url = f"http://{'127.0.0.1' if args.host in ('0.0.0.0', '::') else args.host}:{port}/"

    print("=" * 68)
    print("  ER1 WebBLE 控制台（乐普心安宝 ER1 · 浏览器直连心电贴）")
    print("=" * 68)
    print(f"  根目录 : {ROOT}")
    print(f"  打开   : {url}")
    print()
    print("  真机需要：Chrome / Edge + 蓝牙适配器（Web Bluetooth 在 Firefox / Safari 不可用）")
    print("  没有蓝牙适配器：页面里选「模拟设备」也能跑完整流程（含官方真实样本回放）")
    print("  手机（安卓 Chrome + USB 调试）：adb reverse tcp:%d tcp:%d 然后开 http://localhost:%d/"
          % (port, port, port))
    print()
    print("  Ctrl+C 停止")
    print("=" * 68)
    sys.stdout.flush()

    if args.open:
        try:
            webbrowser.open(url)
        except Exception as exc:  # pragma: no cover
            print(f"  （自动打开浏览器失败：{exc}）")

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n  已停止。")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
