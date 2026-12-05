"""``python -m er1lib`` 命令行：离线回放 / 导出 / （可选）真机 BLE。

子命令::

    python -m er1lib replay <capture.bin|file.dat|file.txt> [--json] [--show-samples]
    python -m er1lib info   <capture.bin>
    python -m er1lib files  <capture.bin>
    python -m er1lib plot   <file.dat|capture.bin|file.txt> [--svg out.svg] [--csv out.csv]
                            [--txt out.txt] [--start 0] [--seconds 10] [--app-compat]
    python -m er1lib live   --address AA:BB:.. [--seconds 10] [--csv out.csv] [--capture out.bin]
    python -m er1lib download --address AA:BB:.. [--file R2026...] [--out dir]
    python -m er1lib scan   [--timeout 5]

离线子命令（replay/info/files/plot）不需要蓝牙、不需要 bleak。
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path
from typing import Iterable, List, Optional, Sequence, Tuple

from . import protocol as P
from .ecg import (
    DatError,
    DatFile,
    EcgText,
    adc_to_mv,
    parse_dat,
    parse_ecg_text,
    slice_seconds,
    write_csv,
    write_svg,
    write_txt,
)
from .frame import Frame, FrameParser, hexdump

__all__ = ["main", "describe"]

CMD_NAME = P.CMD_NAMES

#: 超过这么多点（约 2 分钟）时，plot 默认只画前 10 秒，避免生成几十 MB 的 SVG
DEFAULT_PLOT_SECONDS = 10.0
BIG_FILE_POINTS = 125 * 120


def describe(obj, show_samples: bool = False) -> str:
    """把 :func:`er1lib.protocol.parse_response` 的结果压成一行摘要。"""
    if isinstance(obj, P.LepuDevice):
        return (
            f"GET_INFO hwV={obj.hw_v!r} fwV={obj.fw_v} btlV={obj.btl_v} "
            f"branch={obj.branch_code!r} protocol={obj.protocol_v} "
            f"maxLen={obj.protocol_max_len} sn={obj.sn!r} time={obj.cur_time}"
        )
    if isinstance(obj, P.Er1Config):
        return (
            f"GET_CONFIG hrHigh={obj.hr_high_switch} bat={obj.bat_switch} "
            f"wave={obj.wave_switch} axis={obj.axis_switch} "
            f"event={obj.event_switch} hrLowSw={obj.hr_low_switch} "
            f"hrHigh1={obj.hr_high1} hrHigh2={obj.hr_high2} hrLow={obj.hr_low}"
        )
    if isinstance(obj, P.RtData):
        prm, wave = obj.param, obj.wave
        head = (
            f"RT_DATA hr={prm.hr} bat={prm.battery} rFlag={prm.r_flag} "
            f"badSignal={prm.bad_signal} n={len(wave.wave_short)}"
        )
        if show_samples:
            head += f" samples={wave.wave_short[:8]}{'...' if len(wave.wave_short) > 8 else ''}"
        return head
    if isinstance(obj, P.RtWave):
        return f"RT_WAVE n={len(obj.wave_short)}"
    if isinstance(obj, P.RtParam):
        return f"RT_PARAM hr={obj.hr} bat={obj.battery} cur={obj.cur_status} last={obj.last_status}"
    if isinstance(obj, P.RtAxis):
        return (
            f"RT_AXIS rate={obj.sampling_rate} n={obj.sampling_num} "
            f"datas={obj.axis_datas[:6]}{'...' if obj.sampling_num > 6 else ''}"
        )
    if isinstance(obj, P.Er1FileList):
        return f"READ_FILE_LIST n={obj.size} names={obj.names}"
    if isinstance(obj, P.Ack):
        return f"ACK {CMD_NAME.get(obj.cmd, hex(obj.cmd))} ok={obj.ok} pkgType={obj.pkg_type}"
    if isinstance(obj, P.ErrorResponse):
        return f"ERROR cmd=0x{obj.cmd:02X} code={obj.error_code}"
    if isinstance(obj, P.RawResponse):
        return f"RAW cmd=0x{obj.cmd:02X} pkgType={obj.pkg_type} content={obj.content.hex().upper()}"
    if isinstance(obj, DatFile):
        return (
            f".dat size={len(obj.raw)} version={obj.file_version} "
            f"recordingTime={obj.recording_time}s (raw={obj.recording_time_raw}s) "
            f"samples={len(obj.samples)} crc=0x{obj.data_crc:04X} model={obj.device_model}"
        )
    if isinstance(obj, EcgText):
        return (
            f"ECG_TEXT filter={obj.filter_config} rate={obj.sample_rate} "
            f"lead={obj.lead} amplify={obj.amplify:g} samples={len(obj.samples)}"
        )
    return repr(obj)


def _load_bytes(path: str) -> bytes:
    return Path(path).read_bytes()


def _parse_capture(path: str) -> Tuple[List[Frame], bytes, int]:
    data = _load_bytes(path)
    parser = FrameParser()
    frames = parser.feed(data)
    return frames, parser.pending, len(parser.errors)


def _collect_waves(frames: Iterable[Frame]) -> List[int]:
    """从抓包里按顺序拼出所有实时波形样本（int16）。"""
    samples: List[int] = []
    for frame in frames:
        try:
            parsed = P.parse_response(frame)
        except Exception:
            continue
        if isinstance(parsed, P.RtData):
            samples.extend(parsed.wave.wave_short)
        elif isinstance(parsed, P.RtWave):
            samples.extend(parsed.wave.wave_short)
    return samples


def _input_kind(path: str) -> str:
    suffix = Path(path).suffix.lower()
    if suffix == ".dat":
        return "dat"
    if suffix in (".txt", ".csv"):
        return "txt"
    return "capture"


def _slice(samples: Sequence[int], args: argparse.Namespace) -> Tuple[List[int], str]:
    """按 --start/--seconds 截取；大文件默认只取 10 秒。"""
    seconds = args.seconds
    if seconds is None and len(samples) > BIG_FILE_POINTS:
        seconds = DEFAULT_PLOT_SECONDS
    if seconds is None and args.start == 0:
        return list(samples), "all"
    part = slice_seconds(samples, args.start, seconds)
    info = f"{args.start:g}s"
    if seconds is not None:
        info += f"..{args.start + seconds:g}s"
    return part, info


def _export(args: argparse.Namespace, samples: Sequence[int], title: str) -> None:
    """按 args 里的 --csv/--svg/--txt 导出。"""
    part, info = _slice(samples, args)
    if args.csv:
        write_csv(args.csv, part, mv=args.mv, ai_format=args.ai)
        print(f"CSV -> {args.csv} ({len(part)} pts, {info})")
    if args.txt:
        write_txt(args.txt, part)
        print(f"TXT -> {args.txt} ({len(part)} pts, 官方 F-0-01,125,II,405 格式)")
    if args.svg:
        write_svg(args.svg, part, title=f"{title} ({info})")
        print(f"SVG -> {args.svg} ({len(part)} pts, {info})")


# ---------------------------------------------------------------------------
# 子命令实现
# ---------------------------------------------------------------------------
def cmd_replay(args: argparse.Namespace) -> int:
    kind = _input_kind(args.input)
    if kind == "dat":
        dat = parse_dat(_load_bytes(args.input), app_compat=args.app_compat)
        print(describe(dat))
        if args.app_compat:
            print("# app_compat=True: 复刻 App setFilterWaveData() 的 [10, L-50) 区间")
        if args.show_samples:
            print("samples:", dat.samples[: args.max])
        if args.json:
            print(json.dumps(dat.as_dict(with_samples=args.show_samples), ensure_ascii=False, indent=2))
        if args.csv or args.svg or args.txt:
            _export(args, dat.samples, Path(args.input).name)
        return 0

    if kind == "txt":
        text = Path(args.input).read_text(encoding="utf-8", errors="replace")
        ecg = parse_ecg_text(text)
        print(describe(ecg))
        if args.show_samples:
            print("samples:", ecg.samples[: args.max])
        if args.json:
            print(json.dumps(ecg.as_dict(with_samples=args.show_samples), ensure_ascii=False, indent=2))
        if args.csv or args.svg or args.txt:
            _export(args, ecg.samples, Path(args.input).name)
        return 0

    frames, pending, errors = _parse_capture(args.input)
    print(f"# {args.input}: {len(frames)} frame(s), {errors} bad CRC, {len(pending)} pending byte(s)")
    for i, frame in enumerate(frames[: args.max]):
        name = CMD_NAME.get(frame.cmd, f"0x{frame.cmd:02X}")
        print(
            f"[{i:03d}] cmd=0x{frame.cmd:02X} {name:<20s} "
            f"pkgType={frame.pkg_type} pkgNo={frame.pkg_no} len={len(frame.content)}"
        )
        print(f"      raw: {hexdump(frame.raw, 48)}")
        try:
            parsed = P.parse_response(frame)
            print(f"      {describe(parsed, show_samples=args.show_samples)}")
            if args.json:
                print("      " + json.dumps(_as_dict(parsed, args.show_samples), ensure_ascii=False))
        except Exception as exc:
            print(f"      ! parse error: {exc}")
    if len(frames) > args.max:
        print(f"... ({len(frames) - args.max} more frames)")
    if args.csv or args.svg or args.txt:
        samples = _collect_waves(frames)
        _export(args, samples, Path(args.input).name)
    return 0


def _as_dict(obj, show_samples: bool) -> dict:
    if hasattr(obj, "as_dict"):
        try:
            return obj.as_dict(with_samples=show_samples)  # type: ignore[call-arg]
        except TypeError:
            return obj.as_dict()
    return {"repr": repr(obj)}


def cmd_info(args: argparse.Namespace) -> int:
    frames, pending, errors = _parse_capture(args.input)
    found = 0
    for frame in frames:
        if frame.cmd != P.CMD_GET_INFO:
            continue
        found += 1
        dev = P.parse_device_info(frame.content)
        print(describe(dev))
        if args.json:
            print(json.dumps(dev.as_dict(), ensure_ascii=False, indent=2))
    if not found:
        print(f"抓包里没有 GET_INFO(0xE1) 响应（{len(frames)} 帧, {errors} 坏 CRC）", file=sys.stderr)
        return 1
    return 0


def cmd_files(args: argparse.Namespace) -> int:
    frames, pending, errors = _parse_capture(args.input)
    found = 0
    for frame in frames:
        if frame.cmd != P.CMD_GET_FILE_LIST:
            continue
        found += 1
        lst = P.parse_file_list(frame.content)
        print(describe(lst))
        for name in lst.names:
            print(f"  {name}")
    if not found:
        print(f"抓包里没有 READ_FILE_LIST(0xF1) 响应（{len(frames)} 帧, {errors} 坏 CRC）", file=sys.stderr)
        return 1
    return 0


def cmd_plot(args: argparse.Namespace) -> int:
    kind = _input_kind(args.input)
    if kind == "dat":
        dat = parse_dat(_load_bytes(args.input), app_compat=args.app_compat)
        samples = dat.samples
        title = Path(args.input).name
    elif kind == "txt":
        ecg = parse_ecg_text(Path(args.input).read_text(encoding="utf-8", errors="replace"))
        samples = ecg.samples
        title = Path(args.input).name
    else:
        frames, _pending, _errors = _parse_capture(args.input)
        samples = _collect_waves(frames)
        title = Path(args.input).name
    if not samples:
        print("没有可画的样本", file=sys.stderr)
        return 1
    svg_path = args.svg or str(Path(args.input).with_suffix(".svg"))
    part, info = _slice(samples, args)
    write_svg(svg_path, part, title=f"{title} ({info})", mv=not args.raw)
    print(f"SVG -> {svg_path} ({len(part)}/{len(samples)} pts, {info})")
    if args.csv:
        write_csv(args.csv, part, mv=args.mv, ai_format=args.ai)
        print(f"CSV -> {args.csv} ({len(part)} pts, {info})")
    if args.txt:
        write_txt(args.txt, part)
        print(f"TXT -> {args.txt} ({len(part)} pts)")
    return 0


def cmd_scan(args: argparse.Namespace) -> int:
    from .transport import BLE_AVAILABLE, BleUnavailableError, scan_er1

    if not BLE_AVAILABLE:
        print(
            "未安装 bleak，无法扫描。离线解析不需要 BLE；真机联调请先 "
            "`py -3 -m pip install bleak`。",
            file=sys.stderr,
        )
        return 2
    try:
        devices = asyncio.run(scan_er1(timeout=args.timeout))
    except BleUnavailableError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    for addr, name in devices:
        print(f"{addr}  {name}")
    return 0


async def _live_async(args: argparse.Namespace) -> int:
    from .transport import Er1BleClient

    client = Er1BleClient()
    client.start_capture()
    address = await client.connect(address=args.address, name=args.name)
    print(f"# connected {address}, mtu={client.mtu}")
    try:
        try:
            info = await client.get_info()
            print("# " + describe(info))
        except Exception as exc:
            print(f"# get_info 失败（继续）: {exc}", file=sys.stderr)
        try:
            await client.sync_time()
            print("# sync_time ok")
        except Exception as exc:
            print(f"# sync_time 失败（继续）: {exc}", file=sys.stderr)

        csv_rows: List[str] = []
        deadline = asyncio.get_event_loop().time() + args.seconds

        async def one() -> None:
            data = await client.get_rt_data()
            print(
                f"hr={data.param.hr:3d} bat={data.param.battery:3d} "
                f"n={len(data.wave.wave_short):3d} "
                f"first={data.wave.wave_short[:6]}"
            )
            csv_rows.extend(str(v) for v in data.wave.wave_short)

        while asyncio.get_event_loop().time() < deadline:
            try:
                await one()
            except Exception as exc:
                print(f"# RT_DATA 失败: {exc}", file=sys.stderr)
                break
            await asyncio.sleep(args.interval)
        if args.csv:
            Path(args.csv).write_text(",".join(csv_rows) + "\n", encoding="utf-8")
            print(f"# CSV -> {args.csv} ({len(csv_rows)} samples)")
        if args.stop:
            try:
                await client.stop_ecg()
                print("# stop_ecg ok")
            except Exception as exc:
                print(f"# stop_ecg 失败: {exc}", file=sys.stderr)
    finally:
        if args.capture:
            client.stop_capture(args.capture)
            print(f"# raw capture -> {args.capture}")
        await client.disconnect()
    return 0


def cmd_live(args: argparse.Namespace) -> int:
    from .transport import BLE_AVAILABLE

    if not BLE_AVAILABLE:
        print(
            "未安装 bleak，live 不可用。离线解析/导出不需要 BLE；"
            "真机联调请先 `py -3 -m pip install bleak`。",
            file=sys.stderr,
        )
        return 2
    if not args.address and not args.name:
        print("live 需要 --address 或 --name", file=sys.stderr)
        return 2
    return asyncio.run(_live_async(args))


async def _download_async(args: argparse.Namespace) -> int:
    from .transport import Er1BleClient

    client = Er1BleClient()
    address = await client.connect(address=args.address, name=args.name)
    print(f"# connected {address}, mtu={client.mtu}")
    try:
        listing = await client.get_file_list()
        print(describe(listing))
        names = [args.file] if args.file else list(listing.names)
        out_dir = Path(args.out)
        for name in names:
            if not name:
                continue
            target = out_dir / f"{name}.dat"
            print(f"# downloading {name} -> {target}")
            data = await client.download_file(
                name,
                target,
                on_progress=lambda done, total: print(f"\r  {done}/{total}", end=""),
            )
            print(f"\r  done {len(data)} bytes")
    finally:
        await client.disconnect()
    return 0


def cmd_download(args: argparse.Namespace) -> int:
    from .transport import BLE_AVAILABLE

    if not BLE_AVAILABLE:
        print(
            "未安装 bleak，download 不可用。也可以直接用 USB OTG 把 ER1 当 U 盘拷 "
            "`.dat`（见 docs/er1lib.md），再用 `python -m er1lib plot` 离线解析。",
            file=sys.stderr,
        )
        return 2
    if not args.address and not args.name:
        print("download 需要 --address 或 --name", file=sys.stderr)
        return 2
    return asyncio.run(_download_async(args))


# ---------------------------------------------------------------------------
# argparse
# ---------------------------------------------------------------------------
def _add_export_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--csv", help="CSV 输出路径（index,time_s,value）")
    p.add_argument("--svg", help="SVG 输出路径")
    p.add_argument("--txt", help="官方 AI 平台格式 .txt 输出路径")
    p.add_argument("--mv", action="store_true", help="CSV 用 mV（默认 ADC 原始值）")
    p.add_argument("--raw", action="store_true", help="SVG 用 ADC 原始值（默认 mV）")
    p.add_argument("--ai", action="store_true", help="CSV 写成官方 AI 文本格式")
    p.add_argument("--start", type=float, default=0.0, help="从第几秒开始（默认 0）")
    p.add_argument("--seconds", type=float, default=None, help="导出多少秒（大文件默认 10s）")
    p.add_argument("--app-compat", action="store_true", help=".dat 用 App 的 [10,L-50) 区间")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m er1lib",
        description="ER1 心电设备 BLE 协议工具（0xA5 裸帧 + CRC8 + .dat 差分压缩）",
    )
    parser.add_argument("--version", action="version", version="er1lib 0.1.0")
    sub = parser.add_subparsers(dest="command", required=True)

    p_replay = sub.add_parser("replay", help="离线回放：解析抓包 .bin / .dat / 官方 .txt")
    p_replay.add_argument("input")
    p_replay.add_argument("--json", action="store_true", help="额外打印 JSON")
    p_replay.add_argument("--show-samples", action="store_true", help="打印波形样本")
    p_replay.add_argument("--max", type=int, default=50, help="最多打印多少帧/样本")
    _add_export_args(p_replay)
    p_replay.set_defaults(func=cmd_replay)

    p_info = sub.add_parser("info", help="从抓包里取 GET_INFO(0xE1)")
    p_info.add_argument("input")
    p_info.add_argument("--json", action="store_true")
    p_info.set_defaults(func=cmd_info)

    p_files = sub.add_parser("files", help="从抓包里取文件列表(0xF1)")
    p_files.add_argument("input")
    p_files.set_defaults(func=cmd_files)

    p_plot = sub.add_parser("plot", help="把 .dat / 官方 .txt / 抓包波形导成 SVG/CSV/TXT")
    p_plot.add_argument("input")
    _add_export_args(p_plot)
    p_plot.set_defaults(func=cmd_plot)

    p_scan = sub.add_parser("scan", help="扫描附近 BLE 设备（需要 bleak）")
    p_scan.add_argument("--timeout", type=float, default=5.0)
    p_scan.set_defaults(func=cmd_scan)

    p_live = sub.add_parser("live", help="实时取心率/波形（需要 bleak + 真机）")
    p_live.add_argument("--address")
    p_live.add_argument("--name")
    p_live.add_argument("--seconds", type=float, default=10.0)
    p_live.add_argument("--interval", type=float, default=0.2)
    p_live.add_argument("--csv")
    p_live.add_argument("--capture", help="把 notify 原始字节存成 .bin，之后可 replay")
    p_live.add_argument("--stop", action="store_true", help="结束时发 STOP_ECG")
    p_live.set_defaults(func=cmd_live)

    p_down = sub.add_parser("download", help="下载设备记录（需要 bleak + 真机）")
    p_down.add_argument("--address")
    p_down.add_argument("--name")
    p_down.add_argument("--file", help="只下这个文件名；默认下载列表里全部")
    p_down.add_argument("--out", default=".", help="输出目录（默认当前目录）")
    p_down.set_defaults(func=cmd_download)
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    # Windows 控制台默认 GBK/936，中文/UTF-8 输出会乱码；能改就改成 UTF-8。
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
        except Exception:  # pragma: no cover - 重定向流可能不支持
            pass
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except (DatError, P.ProtocolError, ValueError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
