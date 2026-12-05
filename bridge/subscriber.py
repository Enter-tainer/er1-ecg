"""验收工具：当"另一个客户端"，订阅桥的 0x2A37，解码 HR/RR 并实时算 RMSSD。

用途
----
桥跑在树莓派上时，在**另一台电脑**（Windows/Linux 都行，只要装 bleak）跑这个脚本
验证"广播出去的心率确实带 RR"，并给出客户端侧看到的 RR/HRV 指标：

    # 扫描（列出附近带 0x180D 的设备）
    uv run --with bleak python -m bridge.subscriber --scan

    # 按名字连（桥默认名 ER1-RR-Bridge），订阅 20 s
    uv run --with bleak python -m bridge.subscriber --name ER1-RR-Bridge --seconds 20

    # 已知地址
    uv run --with bleak python -m bridge.subscriber --address AA:BB:CC:DD:EE:FF --seconds 30

输出示例::

    [ 1] 2026-10-23T01:40:12.345  flags=0x16  HR=61  RR=1002.0 ms
    ...
    统计: 通知=19  RR=18  平均 HR=60.1 bpm  RR均值=1001.3 ms  RMSSD=28.4 ms  SDNN=19.9 ms
    提示: 若 RR=0 条 ⇒ 桥处于 HR-only 降级（无波形/R峰未检出），看桥日志的 last_mode。

这个脚本**只读**：订阅 0x2A37，不写任何 characteristic。
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import pathlib
import sys
import time
from typing import List, Optional

try:  # 允许 `python bridge/subscriber.py`
    from .hr_peripheral import HR_MEASUREMENT_UUID, HR_SERVICE_UUID, parse_hr_measurement
    from .rpeak import hrv_metrics
except ImportError:  # pragma: no cover - 直接执行
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
    from bridge.hr_peripheral import HR_MEASUREMENT_UUID, HR_SERVICE_UUID, parse_hr_measurement
    from bridge.rpeak import hrv_metrics

LOG = logging.getLogger("bridge.subscriber")

__all__ = ["subscribe", "scan"]


async def scan(timeout: float = 10.0) -> List[dict]:
    """扫描附近的 BLE 设备，标出带 0x180D 的（桥/心率带）。"""
    from bleak import BleakScanner  # 延迟 import：只有真跑 BLE 时才需要

    out: List[dict] = []
    result = await BleakScanner.discover(timeout=timeout, return_adv=True)
    items = result.values() if isinstance(result, dict) else []
    for item in items:
        device, adv = item if isinstance(item, tuple) else (item, None)
        services = [s.lower() for s in (getattr(adv, "service_uuids", []) or [])] if adv else []
        out.append({
            "address": getattr(device, "address", ""),
            "name": getattr(device, "name", None) or "",
            "rssi": getattr(adv, "rssi", None) if adv else None,
            "services": services,
            "is_hr": HR_SERVICE_UUID in services,
        })
    out.sort(key=lambda d: (not d["is_hr"], -(d["rssi"] or -999)))
    return out


async def subscribe(
    address: Optional[str] = None,
    name: Optional[str] = None,
    seconds: float = 20.0,
    *,
    scan_timeout: float = 10.0,
) -> dict:
    """连上并订阅 0x2A37，打印每条通知，返回统计。"""
    from bleak import BleakClient, BleakScanner

    if not address:
        if not name:
            raise ValueError("需要 address 或 name")
        found = await scan(scan_timeout)
        match = [d for d in found if d["is_hr"] and name.lower() in (d["name"] or "").lower()]
        if not match:
            match = [d for d in found if name.lower() in (d["name"] or "").lower()]
        if not match:
            raise RuntimeError(f"扫不到名字匹配 {name!r} 的设备；发现: "
                               + ", ".join(f"{d['name']!r}@{d['address']}" for d in found[:8]))
        address = match[0]["address"]
        LOG.info("使用设备 %s (%s, rssi=%s)", match[0]["name"], address, match[0]["rssi"])

    hr_list: List[int] = []
    rr_list: List[float] = []
    n_notify = 0
    n_rr = 0
    t0 = time.monotonic()

    def _on_notify(_sender, data: bytearray) -> None:
        nonlocal n_notify, n_rr
        n_notify += 1
        try:
            d = parse_hr_measurement(bytes(data))
        except Exception as exc:  # pragma: no cover - 异常负载
            LOG.warning("无法解析 0x2A37 负载 %s: %r", bytes(data).hex(" "), exc)
            return
        hr_list.append(d["hr_bpm"])
        stamp = time.strftime("%H:%M:%S", time.localtime()) + f".{int(time.time() * 1000) % 1000:03d}"
        rr_txt = " ".join(f"{v:.1f}" for v in d["rr_ms"]) or "-"
        print(f"[{n_notify:3d}] {stamp}  flags=0x{d['flags']:02X}  HR={d['hr_bpm']:3d}  "
              f"contact={'是' if d['contact'] else '否'}  RR(ms)={rr_txt}")
        if d["rr_ms"]:
            n_rr += len(d["rr_ms"])
            rr_list.extend(d["rr_ms"])

    client = BleakClient(address, timeout=10.0)
    await client.connect()
    try:
        services = [s.uuid.lower() for s in client.services]
        LOG.info("已连接，服务: %s", services)
        if HR_SERVICE_UUID not in services:
            raise RuntimeError(f"设备没有 0x180D 心率服务（{services}）")
        await client.start_notify(HR_MEASUREMENT_UUID, _on_notify)
        LOG.info("已订阅 0x2A37，采样 %.0f s…", seconds)
        await asyncio.sleep(float(seconds))
        await client.stop_notify(HR_MEASUREMENT_UUID)
    finally:
        await client.disconnect()

    stats = hrv_metrics(rr_list)
    elapsed = time.monotonic() - t0
    print("-" * 78)
    print(f"统计: 时长={elapsed:.1f}s 通知={n_notify}  RR 条数={n_rr}  "
          f"平均 HR={stats['mean_hr_bpm']:.1f} bpm  RR 均值={stats['mean_rr_ms']:.1f} ms  "
          f"RMSSD={stats['rmssd_ms']:.1f} ms  SDNN={stats['sdnn_ms']:.1f} ms  PNN50={stats['pnn50'] * 100:.1f}%")
    if n_rr == 0:
        print("提示: 一条 RR 都没收到 ⇒ 桥在 HR-only 降级（无波形 / R 峰未检出）。"
              "看桥端日志的 mode 与 detector 统计。")
    return {"notifications": n_notify, "rr_count": n_rr, "hrv": stats}


def main(argv: Optional[List[str]] = None) -> int:
    p = argparse.ArgumentParser(description="订阅 ER1 RR 桥（或原生心率带）的 0x2A37 做验收")
    p.add_argument("--address", default=None)
    p.add_argument("--name", default="ER1-RR-Bridge")
    p.add_argument("--seconds", type=float, default=20.0)
    p.add_argument("--scan", action="store_true", help="只扫描并列出设备")
    p.add_argument("--scan-timeout", type=float, default=10.0)
    p.add_argument("--log-level", default="INFO")
    args = p.parse_args(argv)

    logging.basicConfig(level=getattr(logging, args.log_level, logging.INFO),
                        format="%(asctime)s %(levelname)-7s %(name)s %(message)s")
    try:
        if args.scan:
            for d in asyncio.run(scan(args.scan_timeout)):
                print(("★ 0x180D  " if d["is_hr"] else "         ")
                      + f"{d['name'] or '(无名)':24s} {d['address']}  rssi={d['rssi']}  "
                      f"services={d['services']}")
            return 0
        asyncio.run(subscribe(args.address, args.name, args.seconds,
                              scan_timeout=args.scan_timeout))
    except ImportError as exc:  # 没装 bleak
        print(f"需要 bleak：{exc}\n请用：uv run --with bleak python -m bridge.subscriber …"
              "（或 pip install bleak）", file=sys.stderr)
        return 2
    except KeyboardInterrupt:  # pragma: no cover
        print("\n已中断", file=sys.stderr)
        return 130
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
