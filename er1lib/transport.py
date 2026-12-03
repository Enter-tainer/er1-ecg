"""ER1 BLE 传输层（依赖 ``bleak``，**未真机验证**）。

GATT 依据 ``com/lepu/blepro/ble/Er1BleManager.java:87-98``::

    Service : 14839ac4-7d7e-415c-9a42-167340cf2339
    Write   : 8B00ACE7-EB0B-49B0-BBE9-9AEE0A26E1A3
    Notify  : 0734594A-A8E7-4B1A-A6B1-CD5243059A57

连接参数依据 ``Er1BleManager.dealReqQueue()``（requestMtu(247) +
requestConnectionPriority(1)，支持 2M PHY 时 setPreferredPhy(2,2,0)）和
``Er1BleInterface.java:495``（``connect(device).useAutoConnect(false).timeout(10000).retry(3,100)``）；
bleak 由操作系统自动协商 MTU，这里只读取并记录 ``mtu_size``。

设计约束：

* **本模块不是离线自测的一部分**。没装 bleak 时导入本模块不会失败，
  但任何连接方法都会抛 :class:`BleUnavailableError`。
* 下载状态机复刻 ``Er1BleInterface.java:378-470``：START 拿文件大小 →
  循环 DATA(offset) 累加 → END 校验 index==fileSize。
* 所有 BLE 行为都**没有在真实 ER1 上跑过**，联调步骤见 ``docs/er1lib.md``。
"""

from __future__ import annotations

import asyncio
import logging
import time
from pathlib import Path
from typing import Awaitable, Callable, Dict, List, Optional, Sequence, Tuple, Union

from . import protocol as P
from .frame import CommandEncoder, Frame, FrameParser

try:  # pragma: no cover - 取决于本机是否装了 bleak
    from bleak import BleakClient, BleakScanner  # type: ignore

    BLE_AVAILABLE = True
except Exception:  # pragma: no cover
    BleakClient = None  # type: ignore
    BleakScanner = None  # type: ignore
    BLE_AVAILABLE = False

__all__ = [
    "BLE_AVAILABLE",
    "SERVICE_UUID",
    "WRITE_UUID",
    "NOTIFY_UUID",
    "DEFAULT_MTU",
    "BleUnavailableError",
    "Er1BleClient",
    "scan_er1",
]

SERVICE_UUID = "14839ac4-7d7e-415c-9a42-167340cf2339"
WRITE_UUID = "8B00ACE7-EB0B-49B0-BBE9-9AEE0A26E1A3"
NOTIFY_UUID = "0734594A-A8E7-4B1A-A6B1-CD5243059A57"
DEFAULT_MTU = 247

LOG = logging.getLogger("er1lib.transport")


class BleUnavailableError(RuntimeError):
    """未安装 bleak，或当前环境无法使用 BLE。"""


def _require_bleak() -> None:
    if not BLE_AVAILABLE:
        raise BleUnavailableError(
            "未安装 bleak，BLE 功能不可用。离线解析/导出不需要它；"
            "需要真机联调时再 `py -3 -m pip install bleak`。"
        )


class Er1BleClient:
    """异步 ER1 BLE 客户端。

    典型用法::

        async with Er1BleClient() as cli:
            dev = await cli.get_info()
            files = await cli.get_file_list()
            data = await cli.download_file(files.names[0], "out.dat")

    未真机验证：API 形状按 bleak 现有文档写，错误处理/时序可能需要在真机上调整。
    """

    def __init__(self, timeout: float = 10.0, logger: Optional[logging.Logger] = None):
        self.timeout = timeout
        self.log = logger or LOG
        self.proto = P.Er1Protocol()
        self.parser = FrameParser()
        self.client = None  # type: ignore[assignment]
        self._waiters: Dict[int, asyncio.Future] = {}
        self._callbacks: List[Callable[[Frame], None]] = []
        self.raw_capture: Optional[bytearray] = None
        self.connected = False
        self.mtu: Optional[int] = None
        self.received_frames = 0

    # -- 生命周期 ---------------------------------------------------------
    async def __aenter__(self) -> "Er1BleClient":
        return self

    async def __aexit__(self, exc_type, exc, tb) -> None:
        await self.disconnect()

    async def connect(
        self,
        address: Optional[str] = None,
        name: Optional[str] = None,
        timeout: Optional[float] = None,
    ) -> str:
        """连接设备；只给 name 时先扫描。返回连上的 MAC/地址串。"""
        _require_bleak()
        if address is None:
            if name is None:
                raise ValueError("connect() 需要 address 或 name")
            address = await self.find_address(name, timeout=timeout or self.timeout)
        timeout = timeout or self.timeout
        self.client = BleakClient(address, timeout=timeout)
        await self.client.connect()
        if not self.client.is_connected:
            raise RuntimeError(f"连接 {address} 失败")
        self.connected = True
        try:
            self.mtu = getattr(self.client, "mtu_size", None)
        except Exception:  # pragma: no cover
            self.mtu = None
        self.log.info("已连接 %s, mtu=%s", address, self.mtu)
        await self.client.start_notify(NOTIFY_UUID, self._on_notify)
        return address

    async def disconnect(self) -> None:
        if self.client is not None and self.connected:
            try:
                await self.client.stop_notify(NOTIFY_UUID)
            except Exception:  # pragma: no cover
                pass
            try:
                await self.client.disconnect()
            except Exception:  # pragma: no cover
                pass
        self.connected = False
        self.client = None

    async def find_address(self, name: str, timeout: float = 10.0) -> str:
        """扫描并返回名字匹配（前缀或包含）的设备地址。"""
        devices = await scan_er1(timeout=timeout)
        for addr, dev_name in devices:
            if dev_name == name or (dev_name and name in dev_name):
                return addr
        raise RuntimeError(f"扫描不到名字匹配 {name!r} 的设备，发现: {devices}")

    # -- 收发 -------------------------------------------------------------
    def add_callback(self, cb: Callable[[Frame], None]) -> None:
        """注册每条响应帧的回调（用于实时流）。"""
        self._callbacks.append(cb)

    def start_capture(self) -> None:
        """开始记录 notify 原始字节（可用 ``er1lib replay`` 离线复现）。"""
        self.raw_capture = bytearray()

    def stop_capture(self, path: Optional[Union[str, Path]] = None) -> Optional[Path]:
        if self.raw_capture is None:
            return None
        data = bytes(self.raw_capture)
        self.raw_capture = None
        if path is None:
            return None
        path = Path(path)
        path.write_bytes(data)
        return path

    def _on_notify(self, _sender, data: bytearray) -> None:
        payload = bytes(data)
        if self.raw_capture is not None:
            self.raw_capture += payload
        frames = self.parser.feed(payload)
        for frame in frames:
            self.received_frames += 1
            waiter = self._waiters.pop(frame.cmd, None)
            if waiter is not None and not waiter.done():
                waiter.set_result(frame)
            for cb in self._callbacks:
                try:
                    cb(frame)
                except Exception:  # pragma: no cover
                    self.log.exception("回调异常")

    async def send_raw(self, raw: bytes, response: bool = True) -> None:
        _require_bleak()
        if self.client is None or not self.client.is_connected:
            raise RuntimeError("未连接")
        try:
            await self.client.write_gatt_char(WRITE_UUID, raw, response=response)
        except TypeError:  # pragma: no cover - 老版 bleak
            await self.client.write_gatt_char(WRITE_UUID, raw)

    async def request_frame(self, raw: bytes, expect_cmd: int, timeout: Optional[float] = None) -> Frame:
        """发送一条帧并等待指定 cmd 的响应（按 cmd 匹配，不校验 pkgNo）。"""
        loop = asyncio.get_event_loop()
        fut: asyncio.Future = loop.create_future()
        self._waiters[expect_cmd] = fut
        try:
            await self.send_raw(raw)
            return await asyncio.wait_for(fut, timeout=timeout or self.timeout)
        finally:
            self._waiters.pop(expect_cmd, None)

    # -- 高层命令 ---------------------------------------------------------
    async def get_info(self) -> P.LepuDevice:
        frame = await self.request_frame(self.proto.get_info(), P.CMD_GET_INFO)
        return P.parse_device_info(frame.content)

    async def get_config(self) -> P.Er1Config:
        frame = await self.request_frame(self.proto.get_config(), P.CMD_GET_CONFIG)
        return P.Er1Config.from_bytes(frame.content)

    async def set_config(self, config: P.Er1Config) -> bool:
        frame = await self.request_frame(
            self.proto.set_config(config), P.CMD_SET_CONFIG
        )
        return frame.pkg_type == 1

    async def set_vibrate(self, enabled: bool, hr_high1: int = 0, hr_high2: int = 0) -> bool:
        frame = await self.request_frame(
            self.proto.set_vibrate(enabled, hr_high1, hr_high2), P.CMD_SET_CONFIG
        )
        return frame.pkg_type == 1

    async def stop_ecg(self) -> bool:
        frame = await self.request_frame(self.proto.stop_ecg(), P.CMD_STOP_ECG)
        return frame.pkg_type == 1

    async def get_rt_axis(self) -> P.RtAxis:
        frame = await self.request_frame(self.proto.get_rt_axis(), P.CMD_GET_RT_AXIS)
        return P.parse_rt_axis(frame.content)

    async def sync_time(self) -> bool:
        frame = await self.request_frame(self.proto.sync_time(), P.CMD_SYNC_TIME)
        return frame.pkg_type == 1

    async def reset(self) -> bool:
        frame = await self.request_frame(self.proto.reset(), P.CMD_RESET)
        return frame.pkg_type == 1

    async def get_file_list(self) -> P.Er1FileList:
        frame = await self.request_frame(
            self.proto.get_file_list(), P.CMD_GET_FILE_LIST
        )
        return P.parse_file_list(frame.content)

    async def get_rt_data(self) -> P.RtData:
        frame = await self.request_frame(
            self.proto.get_rt_data(), P.CMD_GET_RT_DATA
        )
        return P.parse_rt_data(frame.content)

    async def download_file(
        self,
        name: str,
        path: Optional[Union[str, Path]] = None,
        on_progress: Optional[Callable[[int, int], None]] = None,
        max_chunk: Optional[int] = None,
    ) -> bytes:
        """按 App 状态机下载一个文件（``Er1BleInterface.java:378-470``）。

        返回完整文件内容；给了 ``path`` 就同时写盘。
        """
        if self.mtu:
            chunk_hint = max(1, self.mtu - 3)
        else:
            chunk_hint = 20
        if max_chunk is not None:
            chunk_hint = max_chunk
        del chunk_hint  # 单包大小由设备决定，这里只保留给日志/未来使用

        start = await self.request_frame(
            self.proto.read_file_start(name, 0), P.CMD_READ_FILE_START
        )
        if start.pkg_type != 1:
            raise RuntimeError(f"READ_FILE_START 失败, pkgType={start.pkg_type}")
        size = (start.content + b"\x00\x00\x00\x00")[:4]
        size = int.from_bytes(size, "little")
        if size == 0:
            await self.request_frame(self.proto.read_file_end(), P.CMD_READ_FILE_END)
            data = b""
        else:
            cur = P.Er1File(model=0, name=name, size=size)
            offset = 0
            while offset < size:
                frame = await self.request_frame(
                    self.proto.read_file_data(offset), P.CMD_READ_FILE_DATA
                )
                if frame.pkg_type != 1:
                    raise RuntimeError(
                        f"READ_FILE_DATA 失败 offset={offset}, pkgType={frame.pkg_type}"
                    )
                if not frame.content:
                    raise RuntimeError(f"READ_FILE_DATA 返回空包 offset={offset}")
                cur.append(frame.content)
                offset = cur.index
                if on_progress:
                    on_progress(offset, size)
            end = await self.request_frame(
                self.proto.read_file_end(), P.CMD_READ_FILE_END
            )
            if end.pkg_type != 1:
                raise RuntimeError(f"READ_FILE_END 失败, pkgType={end.pkg_type}")
            if not cur.complete:
                raise RuntimeError(f"下载不完整: {cur.index}/{cur.size}")
            data = bytes(cur.content)
        if path is not None:
            Path(path).write_bytes(data)
        return data

    async def stream_rt_data(
        self,
        seconds: float = 10.0,
        poll_interval: float = 0.2,
        on_data: Optional[Callable[[P.RtData], None]] = None,
    ) -> List[P.RtData]:
        """轮询 GET_RT_DATA 取实时流（App 的心率/波形路径；未真机验证）。"""
        out: List[P.RtData] = []
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            data = await self.get_rt_data()
            out.append(data)
            if on_data:
                on_data(data)
            await asyncio.sleep(poll_interval)
        return out


async def scan_er1(timeout: float = 5.0) -> List[Tuple[str, str]]:
    """扫描附近设备，返回 ``[(address, name), ...]``。

    过滤规则参考 ``设计记录（未公开）`` §0/§10：名字前缀 ``ER1`` 或
    广播里带 ER1 Service UUID（**广播内容未真机核实**，所以这里同时返回全部设备
    供人工判断）。
    """
    _require_bleak()
    found: List[Tuple[str, str]] = []
    try:  # bleak >= 0.20: return_adv=True -> dict[address, (device, adv)]
        result = await BleakScanner.discover(timeout=timeout, return_adv=True)
        if isinstance(result, dict):
            for addr, item in result.items():
                device = item[0] if isinstance(item, tuple) else item
                found.append((addr, getattr(device, "name", None) or ""))
        else:
            for device in result:  # pragma: no cover
                found.append((device.address, device.name or ""))
    except TypeError:  # pragma: no cover - 老版 bleak
        devices = await BleakScanner.discover(timeout=timeout)
        for device in devices:
            found.append((device.address, device.name or ""))
    found.sort(key=lambda x: (0 if (x[1] or "").upper().startswith("ER1") else 1, x[1]))
    return found
