"""ER1 私有通道（central 侧）：bleak 轮询 GET_RT_DATA → 125 Hz 波形 + 状态流。

复用什么
--------
帧构造/拆包/解析**全部复用** ``er1lib``（不在桥里重写协议）：

* ``er1lib.protocol.Er1Protocol.get_rt_data(125)`` —— 组 ``0x03`` 请求帧
* ``er1lib.frame.FrameParser`` —— 处理 BLE notify 的粘包/半包/坏 CRC 重同步
* ``er1lib.protocol.parse_rt_data`` —— 解析 ``RtData``（20 B RtParam + RtWave）

``er1lib.transport.Er1BleClient`` 是一次性请求/下载用的高层封装，不适合"长跑轮询 +
断线重连"，所以这里只借用它的 UUID 常量，收发自己做（逻辑同样对着
``Er1BleManager.java`` / ``Er1BleInterface.java`` 写的）。

本模块的三种数据源
------------------
* :class:`Er1Central` —— 真机（bleak，Linux/Windows/macOS 都能当 central）
* :class:`MockCentral` —— 合成 125 Hz 心电（不碰真机，单测/演示用）
* :class:`ReplayCentral` —— 回放一段抓包帧（``er1lib/samples/demo_capture.bin``）

共同产出 :class:`RtChunk`：``hr`` + ``125 Hz 波形(mV)`` + ``sysFlag`` 分解 + 设备时间。

``firstIndex`` 对齐
-------------------
``RtParam.firstIndex``（u32，第 9..12 字节）是波形首样本的全局序号。真机实测每个
``RT_DATA`` 响应约带 128 个样本（≈1 s），但**轮询周期 / 是否重叠 / 是否重复下发尚未核实**，
所以用 :class:`IndexAligner` 按 ``firstIndex`` 做三种处理：

* 递增且连续 → 直接拼接
* 递增但跳号 → 数据缺口：插一个"不连续"标记（检测器重置，不跨缺口算 RR）
* 不增（重复窗口/设备不维护序号）→ 自动降级为"累计计数"模式（只按块拼接）

这套逻辑有单测覆盖（``bridge/tests/test_aligner.py``），真机行为一变就能定位。
"""

from __future__ import annotations

import asyncio
import logging
import math
import pathlib
import sys
import time
from dataclasses import dataclass, field
from typing import AsyncIterator, List, Optional, Protocol, Sequence, Tuple

import numpy as np

try:  # 正常情况：bridge 包已把仓库根加进 sys.path
    from er1lib.frame import Frame, FrameParser
    from er1lib.protocol import CMD_GET_RT_DATA, Er1Protocol, RtData, parse_rt_data
    from er1lib.transport import NOTIFY_UUID, SERVICE_UUID, WRITE_UUID
except ModuleNotFoundError:  # pragma: no cover - 允许 `python bridge/er1_central.py`
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
    from er1lib.frame import Frame, FrameParser
    from er1lib.protocol import CMD_GET_RT_DATA, Er1Protocol, RtData, parse_rt_data
    from er1lib.transport import NOTIFY_UUID, SERVICE_UUID, WRITE_UUID

try:  # bleak 是可选依赖：Windows 上做 central 也能用，但 RPi 部署才需要
    from bleak import BleakClient, BleakScanner  # type: ignore

    BLEAK_AVAILABLE = True
except Exception:  # pragma: no cover - 取决于环境
    BleakClient = None  # type: ignore
    BleakScanner = None  # type: ignore
    BLEAK_AVAILABLE = False

__all__ = [
    "BLEAK_AVAILABLE",
    "SERVICE_UUID",
    "WRITE_UUID",
    "NOTIFY_UUID",
    "SAMPLE_RATE",
    "RT_CHUNK_MAX_SAMPLES",
    "RtChunk",
    "AlignedChunk",
    "IndexAligner",
    "CentralStats",
    "CentralError",
    "CentralUnavailableError",
    "CentralDisconnected",
    "sanitize_samples",
    "CentralSource",
    "Er1Central",
    "MockCentral",
    "ReplayCentral",
    "scan_er1",
    "rt_data_to_chunk",
]

LOG = logging.getLogger("bridge.central")

#: ER1 实时波形采样率（官方文档 + .dat 交叉验证）
SAMPLE_RATE = 125
#: 单次 RT_DATA 响应里最多返回的点数（请求 content = 0x7D = 125）
RT_CHUNK_MAX_SAMPLES = 125

#: 设备用 int16 0x7FFF 表示"无效/间隙"样本（App 直接当 0 mV 处理）
INVALID_SENTINEL = 0x7FFF


class CentralError(RuntimeError):
    """ER1 连接/轮询层面的错误。"""


class CentralUnavailableError(CentralError):
    """没有可用的 BLE central 后端（未装 bleak）。"""


class CentralDisconnected(CentralError):
    """连接已断开，需要外层重连。"""


# ---------------------------------------------------------------------------
# 数据块
# ---------------------------------------------------------------------------
@dataclass
class RtChunk:
    """一次 ``GET_RT_DATA`` 响应解析后的结果。"""

    t_rx: float                       #: 收到该块的 time.monotonic()
    samples: np.ndarray               #: 波形 mV（125 Hz），无效样本处为 NaN
    hr: int                           #: 设备自算心率（bpm）
    r_flag: bool = False              #: sysFlag bit0
    bad_signal: bool = False          #: sysFlag bit1
    poor_signal: bool = False         #: sysFlag bit2
    cur_status: int = 0               #: runStatus 低 4 位（7=导联脱落）
    battery: int = 0                  #: 电量 %
    record_time: int = 0              #: 已记录秒数（仅 recordTimeValid 时有效）
    first_index: int = 0              #: 波形首样本的全局序号（RtParam.firstIndex）
    sample_rate: int = SAMPLE_RATE
    chunk_no: int = 0                 #: 本桥收到的第几块（从 1 数）

    @property
    def n(self) -> int:
        return int(self.samples.size)

    @property
    def nan_fraction(self) -> float:
        if self.samples.size == 0:
            return 0.0
        return float(np.mean(~np.isfinite(self.samples)))

    @property
    def contact_ok(self) -> bool:
        """给 0x2A37 的"接触检测"位用：导联脱落/信号差 ⇒ 视为未接触。

        注意 ``sysFlag`` 的 bit0/bit1/bit2 语义来自 ``Er1BleResponse$RtParam`` 与官方
        文档的对应关系（rFlag/badSignal/poorSignal）；``curStatus==7`` 是官方文档
        明确写的"lead off"。这里做保守合并，宁可在信号差时告诉客户端"未接触"，
        也不要把伪 RR 广播成有效心率。
        """
        if self.cur_status == 7:
            return False
        return not (self.bad_signal or self.poor_signal)

    def as_dict(self, with_samples: bool = False) -> dict:
        d = {
            "chunk_no": self.chunk_no,
            "t_rx": round(self.t_rx, 3),
            "n": self.n,
            "hr": self.hr,
            "r_flag": self.r_flag,
            "bad_signal": self.bad_signal,
            "poor_signal": self.poor_signal,
            "cur_status": self.cur_status,
            "battery": self.battery,
            "record_time": self.record_time,
            "first_index": self.first_index,
            "nan_fraction": round(self.nan_fraction, 3),
            "mv_range": (
                [round(float(np.nanmin(self.samples)), 4),
                 round(float(np.nanmax(self.samples)), 4)]
                if self.n and self.nan_fraction < 1.0 else []
            ),
        }
        if with_samples:
            d["samples"] = [round(float(v), 5) for v in self.samples]
        return d


@dataclass
class AlignedChunk:
    """经 :class:`IndexAligner` 对齐后的样本块。"""

    samples: np.ndarray
    first_index: int              #: 对齐后的绝对首样本序号
    gap_samples: int = 0          #: 与上一块之间的缺口（样本数）；>0 表示数据不连续
    discontinuity: bool = False   #: 需要重置 R 峰检测器（缺口/首块/设备重开）
    mode: str = "index"           #: "index" 或 "count"（累计计数降级模式）


class IndexAligner:
    """按 ``RtParam.firstIndex`` 去重/去重叠/识别缺口。

    统计字段 ``stats`` 用来在日志里暴露"设备到底怎么下发"：

    * ``contiguous`` —— 序号连续、直接拼接的次数（最理想）
    * ``overlap`` —— 与上一块重叠、已裁掉前缀的次数
    * ``duplicate`` —— 完全重复的窗口（丢弃）
    * ``gap`` —— 序号跳号（缺数据）
    * ``count_mode`` —— 自动降级为累计计数的次数

    自动降级：连续 3 次看到 ``firstIndex`` 不变（而样本在变），说明设备不维护全局序号，
    之后一律按累计计数拼接（并记一次 discontinuity，让检测器重新起算）。
    """

    def __init__(self, *, trust_first_index: bool = True) -> None:
        self._trust = bool(trust_first_index)
        self._next = 0                 # 下一个期望的绝对样本序号
        self._last_fi: Optional[int] = None
        self._same_fi_streak = 0
        self._started = False
        self.stats = {
            "contiguous": 0, "overlap": 0, "duplicate": 0,
            "gap": 0, "count_mode": 0,
        }

    @property
    def mode(self) -> str:
        return "index" if self._trust else "count"

    def reset(self) -> None:
        self._next = 0
        self._last_fi = None
        self._same_fi_streak = 0
        self._started = False

    def feed(self, first_index: int, samples: Sequence[float]) -> AlignedChunk:
        x = np.asarray(samples, dtype=np.float64).reshape(-1)
        n = int(x.size)
        fi = int(first_index) if first_index is not None else -1

        # -- count 模式（设备不维护序号，或调用方要求） ---------------------
        if not self._trust or fi < 0:
            first = self._next
            disc = not self._started
            if not self._started:
                self.stats["count_mode"] += 1
            self._started = True
            self._next += n
            return AlignedChunk(x, first, 0, disc, "count")

        # -- 首块 ----------------------------------------------------------
        if not self._started:
            self._started = True
            self._next = fi + n
            self._last_fi = fi
            return AlignedChunk(x, fi, 0, True, "index")

        # -- 检测 firstIndex 是否真的在递增 --------------------------------
        if self._last_fi is not None and fi == self._last_fi:
            self._same_fi_streak += 1
            if self._same_fi_streak >= 3:
                LOG.warning("firstIndex 连续 %d 次不变（=%d），自动降级为累计计数模式",
                            self._same_fi_streak, fi)
                self._trust = False
                self._same_fi_streak = 0
                first = self._next
                disc = True
                self._started = True
                self._next += n
                self.stats["count_mode"] += 1
                return AlignedChunk(x, first, 0, disc, "count")
        else:
            self._same_fi_streak = 0
        self._last_fi = fi

        delta = fi - self._next
        if delta == 0:                                     # 连续
            self.stats["contiguous"] += 1
            first = self._next
            self._next += n
            return AlignedChunk(x, first, 0, False, "index")

        if delta > 0:                                      # 跳号 = 缺口
            self.stats["gap"] += 1
            first = fi
            self._next = fi + n
            return AlignedChunk(x, first, int(delta), True, "index")

        # delta < 0：重叠 / 重复
        overlap = -delta
        if overlap >= n:                                   # 整个块都是旧的
            self.stats["duplicate"] += 1
            return AlignedChunk(np.empty(0, dtype=np.float64), self._next, 0, False, "index")
        self.stats["overlap"] += 1
        cut = overlap
        first = fi + cut
        self._next = fi + n
        return AlignedChunk(x[cut:], first, 0, False, "index")


# ---------------------------------------------------------------------------
# 样本清洗
# ---------------------------------------------------------------------------
def sanitize_samples(
    samples: Sequence[float] | np.ndarray,
    max_nan_fraction: float = 0.2,
) -> Tuple[np.ndarray, bool]:
    """把 NaN（设备 0x7FFF 无效样本）线性插值补上。

    返回 ``(清洗后数组, ok)``；``ok=False`` 表示无效样本比例超过阈值，这一块应当
    视为"无波形"（导联脱落/数据损坏），不要喂给 R 峰检测。
    """
    x = np.asarray(samples, dtype=np.float64).reshape(-1).copy()
    if x.size == 0:
        return x, False
    bad = ~np.isfinite(x)
    frac = float(np.mean(bad))
    if frac == 0.0:
        return x, True
    if frac > float(max_nan_fraction):
        return x, False
    idx = np.arange(x.size, dtype=np.float64)
    x[bad] = np.interp(idx[bad], idx[~bad], x[~bad])
    return x, True


def rt_data_to_chunk(
    rt: RtData,
    *,
    t_rx: Optional[float] = None,
    chunk_no: int = 0,
) -> RtChunk:
    """``er1lib.protocol.RtData`` → :class:`RtChunk`（无效样本转 NaN）。"""
    p = rt.param
    shorts = rt.wave.wave_short
    samples = np.asarray(rt.wave.w_fs, dtype=np.float64)
    if samples.size and any(v == INVALID_SENTINEL for v in shorts):
        mask = np.fromiter((v == INVALID_SENTINEL for v in shorts),
                           dtype=bool, count=len(shorts))
        samples = samples.copy()
        samples[mask] = np.nan
    return RtChunk(
        t_rx=time.monotonic() if t_rx is None else float(t_rx),
        samples=samples,
        hr=int(p.hr),
        r_flag=bool(p.r_flag),
        bad_signal=bool(p.bad_signal),
        poor_signal=bool(p.poor_signal),
        cur_status=int(p.cur_status),
        battery=int(p.battery),
        record_time=int(p.record_time),
        first_index=int(p.first_index),
        chunk_no=int(chunk_no),
    )


# ---------------------------------------------------------------------------
# 数据源接口
# ---------------------------------------------------------------------------
class CentralSource(Protocol):
    """central 数据源接口：``connect()`` 后 ``stream()`` 无限产出 :class:`RtChunk`。"""

    async def connect(self) -> str:  # pragma: no cover - Protocol
        ...

    async def stream(self) -> AsyncIterator[RtChunk]:  # pragma: no cover
        ...

    async def close(self) -> None:  # pragma: no cover
        ...


# ---------------------------------------------------------------------------
# 真机：bleak central
# ---------------------------------------------------------------------------
@dataclass
class CentralStats:
    """central 累计统计。"""

    connects: int = 0
    disconnects: int = 0
    polls: int = 0
    chunks: int = 0
    samples: int = 0
    timeouts: int = 0
    error_responses: int = 0
    invalid_frames: int = 0

    def as_dict(self) -> dict:
        return dict(self.__dict__)


class Er1Central:
    """bleak 连 ER1，按 ``poll_interval`` 轮询 ``GET_RT_DATA``。

    ``is_finite=False``：真机是无限流，断开就重连。

    用法::

        c = Er1Central(name="ER1", poll_interval=0.2)
        await c.connect()
        async for chunk in c.stream():
            ...
        await c.close()

    连接参数参考 App：MTU 247、连接优先级高、2M PHY（bleak 由 OS/BlueZ 协商，这里只记录）。
    """

    is_finite = False

    def __init__(
        self,
        address: Optional[str] = None,
        name: Optional[str] = "ER1",
        *,
        poll_interval: float = 0.2,
        timeout: float = 5.0,
        scan_timeout: float = 10.0,
        sample_rate: int = SAMPLE_RATE,
        logger: Optional[logging.Logger] = None,
    ) -> None:
        self.address = address
        self.name = name
        self.poll_interval = max(0.02, float(poll_interval))
        self.timeout = max(0.5, float(timeout))
        self.scan_timeout = float(scan_timeout)
        self.sample_rate = int(sample_rate)
        self.log = logger or LOG
        self.stats = CentralStats()

        self._client: Optional["BleakClient"] = None
        self._proto = Er1Protocol()
        self._parser = FrameParser()
        self._pending: dict = {}
        self._connected = False
        self._running = False
        self._chunk_no = 0

    # -- 生命周期 ---------------------------------------------------------
    @staticmethod
    def _require_bleak() -> None:
        if not BLEAK_AVAILABLE:
            raise CentralUnavailableError(
                "未安装 bleak，无法连真机 ER1。离线/合成数据源请用 --source mock/replay；"
                "真机请在 Linux/树莓派上 `pip install bleak`（或用 uv --with bleak）。"
            )

    async def find_address(self, name: str) -> str:
        """扫描并返回名字匹配的地址（先精确、再前缀、再包含）。"""
        self._require_bleak()
        devices = await scan_er1(timeout=self.scan_timeout)
        if not devices:
            raise CentralError(f"扫描 {self.scan_timeout:.0f}s 没有发现任何 BLE 设备")
        lower = (name or "").strip().lower()
        exact = [d for d in devices if (d["name"] or "").lower() == lower]
        prefix = [d for d in devices if (d["name"] or "").lower().startswith(lower)]
        contains = [d for d in devices if lower and lower in (d["name"] or "").lower()]
        for group in (exact, prefix, contains):
            if group:
                return group[0]["address"]
        raise CentralError(f"扫描不到名字匹配 {name!r} 的设备；发现: "
                           + ", ".join(f"{d['name']!r}@{d['address']}" for d in devices[:10]))

    async def connect(self) -> str:
        """连接并订阅私有 notify。返回连上的地址。"""
        self._require_bleak()
        addr = self.address
        if not addr:
            if not self.name:
                raise CentralError("connect() 需要 address 或 name")
            addr = await self.find_address(self.name)
        assert BleakClient is not None
        self._client = BleakClient(addr, timeout=self.timeout)
        try:
            await self._client.connect()
        except Exception as exc:
            raise CentralError(f"连接 {addr} 失败: {exc!r}") from exc
        if not getattr(self._client, "is_connected", False):
            raise CentralError(f"连接 {addr} 后 is_connected=False")
        self._parser = FrameParser()
        self._proto = Er1Protocol()
        self._pending.clear()
        try:
            await self._client.start_notify(NOTIFY_UUID, self._on_notify)
        except Exception as exc:
            raise CentralError(f"订阅 {NOTIFY_UUID} 失败: {exc!r}") from exc
        self._connected = True
        self._running = True
        self.stats.connects += 1
        mtu = getattr(self._client, "mtu_size", None)
        self.log.info("已连接 ER1 %s（mtu=%s），订阅 0x2A37 之外的私有 notify 完成", addr, mtu)
        return addr

    async def close(self) -> None:
        self._running = False
        self._connected = False
        if self._client is not None:
            try:
                await self._client.stop_notify(NOTIFY_UUID)
            except Exception:  # pragma: no cover - 断开时忽略
                pass
            try:
                await self._client.disconnect()
            except Exception:  # pragma: no cover
                pass
            self._client = None
            self.stats.disconnects += 1

    # -- 收发 -------------------------------------------------------------
    def _on_notify(self, _sender, data: bytearray) -> None:
        """bleak notify 回调（同步）：拆帧 → 唤醒等待该 cmd 的 Future。"""
        try:
            frames = self._parser.feed(bytes(data))
        except Exception:  # pragma: no cover - FrameParser 理论上不抛
            self.stats.invalid_frames += 1
            self.log.exception("拆帧异常")
            return
        for frame in frames:
            fut = self._pending.get(frame.cmd)
            if fut is not None and not fut.done():
                fut.set_result(frame)

    async def _request(self, raw: bytes, expect_cmd: int, timeout: Optional[float] = None) -> Frame:
        """写一帧并等待对应 cmd 的响应帧（按 cmd 匹配，不校验 pkgNo）。"""
        if self._client is None or not getattr(self._client, "is_connected", False):
            raise CentralDisconnected("连接已断开")
        loop = asyncio.get_running_loop()
        fut = loop.create_future()
        self._pending[expect_cmd] = fut
        try:
            try:
                # 私有 Write UUID 是 write-without-response（App 侧就是 no-rsp）
                await self._client.write_gatt_char(WRITE_UUID, raw, response=False)
            except TypeError:  # pragma: no cover - 老版 bleak 无 response 参数
                await self._client.write_gatt_char(WRITE_UUID, raw)
            return await asyncio.wait_for(fut, timeout=timeout or self.timeout)
        finally:
            self._pending.pop(expect_cmd, None)

    async def stream(self) -> AsyncIterator[RtChunk]:
        """无限轮询 RT_DATA；连接异常时抛 :class:`CentralDisconnected` 由外层重连。"""
        if not self._connected:
            raise CentralDisconnected("stream() 前需要先 connect()")
        backoff = 0.0
        while self._running:
            t0 = time.monotonic()
            self.stats.polls += 1
            try:
                frame = await self._request(
                    self._proto.get_rt_data(RT_CHUNK_MAX_SAMPLES),
                    CMD_GET_RT_DATA,
                    timeout=self.timeout,
                )
            except asyncio.TimeoutError:
                self.stats.timeouts += 1
                backoff = min(1.0, (backoff * 2.0) if backoff > 0 else 0.1)
                self.log.warning("RT_DATA 超时（连续退避 %.2fs）", backoff)
                await asyncio.sleep(backoff)
                if self._client is None or not getattr(self._client, "is_connected", False):
                    raise CentralDisconnected("超时后检查到连接已断开")
                continue
            except CentralDisconnected:
                raise
            except Exception as exc:
                raise CentralDisconnected(f"轮询异常: {exc!r}") from exc

            backoff = 0.0
            if frame.pkg_type != 1:
                self.stats.error_responses += 1
                self.log.warning("RT_DATA 响应 pkgType=%d（错误码）", frame.pkg_type)
            else:
                try:
                    rt = parse_rt_data(frame.content)
                except Exception as exc:  # pragma: no cover - 帧残缺
                    self.stats.invalid_frames += 1
                    self.log.warning("RT_DATA 解析失败: %r", exc)
                else:
                    self._chunk_no += 1
                    chunk = rt_data_to_chunk(rt, chunk_no=self._chunk_no)
                    self.stats.chunks += 1
                    self.stats.samples += chunk.n
                    yield chunk

            dt = time.monotonic() - t0
            await asyncio.sleep(max(0.0, self.poll_interval - dt))


async def scan_er1(timeout: float = 10.0) -> List[dict]:
    """扫描附近 BLE 设备，返回 ``[{address,name,rssi,services}]``（ER1 排最前）。"""
    if not BLEAK_AVAILABLE:
        raise CentralUnavailableError("未安装 bleak，无法扫描")
    assert BleakScanner is not None
    found: List[dict] = []
    try:  # bleak >= 0.20：return_adv=True → dict[address, (device, adv)]
        result = await BleakScanner.discover(timeout=timeout, return_adv=True)
        items = result.values() if isinstance(result, dict) else []
        for item in items:
            device, adv = item if isinstance(item, tuple) else (item, None)
            found.append({
                "address": getattr(device, "address", ""),
                "name": getattr(device, "name", None) or "",
                "rssi": getattr(adv, "rssi", None) if adv is not None else None,
                "services": list(getattr(adv, "service_uuids", []) or []) if adv is not None else [],
            })
    except TypeError:  # pragma: no cover - 老版 bleak
        devices = await BleakScanner.discover(timeout=timeout)
        for device in devices:
            found.append({
                "address": getattr(device, "address", ""),
                "name": getattr(device, "name", None) or "",
                "rssi": getattr(device, "rssi", None),
                "services": [],
            })
    found.sort(key=lambda d: (
        0 if (d["name"] or "").upper().startswith("ER1") else 1,
        0 if "0000180d-0000-1000-8000-00805f9b34fb" in [s.lower() for s in d["services"]] else 1,
        d["name"] or "",
    ))
    return found


# ---------------------------------------------------------------------------
# 合成数据源（不碰真机）
# ---------------------------------------------------------------------------
class MockCentral:
    """合成 125 Hz 心电的假 ER1（单测/演示/``--source mock``）。

    * 默认每次 ``chunk_ms=1000`` 下发约 125 个样本（≈真机实测的 128 样本/块）
    * ``wave_off=True`` 模拟"拿不到波形"（块里样本为空）→ 触发 HR-only 降级
    * ``bad_signal=True`` 模拟 sysFlag 报信号差
    * ``gap_after_s`` 之后跳过 ``gap_ms`` 的数据，模拟设备丢包 → 验证缺口处理
    * ``realtime=False`` 不 sleep（单测里跑得快）

    ``is_finite=True``：合成数据播完就结束，桥会直接退出而不是无限重连重播。
    """

    is_finite = True

    def __init__(
        self,
        *,
        bpm: float = 60.0,
        hrv_ms: float = 40.0,
        duration_s: float = 60.0,
        chunk_ms: float = 1000.0,
        wave_off: bool = False,
        bad_signal: bool = False,
        gap_after_s: Optional[float] = None,
        gap_ms: float = 500.0,
        realtime: bool = True,
        seed: int = 0,
        noise_mv: float = 0.02,
        fs: float = float(SAMPLE_RATE),
    ) -> None:
        from .synth_ecg import synth_ecg  # 局部 import：避免顶层循环依赖

        self.bpm = float(bpm)
        self.hrv_ms = float(hrv_ms)
        self.duration_s = float(duration_s)
        self.chunk_samples = max(1, int(round(float(chunk_ms) * fs / 1000.0)))
        self.chunk_ms = self.chunk_samples / fs * 1000.0
        self.wave_off = bool(wave_off)
        self.bad_signal = bool(bad_signal)
        self.gap_after_s = gap_after_s
        self.gap_samples = int(round(float(gap_ms) * fs / 1000.0))
        self.realtime = bool(realtime)
        self.fs = float(fs)
        self._ecg = synth_ecg(duration_s=self.duration_s, fs=self.fs, bpm=self.bpm,
                              hrv_ms=self.hrv_ms, noise_mv=noise_mv, seed=seed)
        self._beats = self._ecg.r_peak_indices
        self._rr = self._ecg.truth_rr_ms()
        self._closed = False
        self._chunk_no = 0

    async def connect(self) -> str:
        return "mock://er1"

    async def close(self) -> None:
        self._closed = True

    def _hr_at(self, pos: int) -> int:
        """设备视角的心率：最近一个已发生 R 峰的瞬时心率。"""
        if self._beats.size == 0:
            return 0
        idx = int(np.searchsorted(self._beats, pos, side="right")) - 1
        if idx < 0:
            return int(round(self.bpm))
        if idx == 0:
            rr = float(self._rr[0]) if self._rr.size else 60000.0 / self.bpm
        else:
            rr = float(self._rr[min(idx - 1, self._rr.size - 1)])
        return int(round(60000.0 / rr)) if rr > 0 else 0

    async def stream(self) -> AsyncIterator[RtChunk]:
        x = self._ecg.samples
        n_total = int(x.size)
        pos = 0
        gap_done = False
        while pos < n_total and not self._closed:
            if self.realtime:
                await asyncio.sleep(self.chunk_ms / 1000.0)
            # 模拟丢包：跳过一段样本，并把 first_index 跳到跳过后的位置
            if (self.gap_after_s is not None and not gap_done
                    and pos / self.fs >= float(self.gap_after_s)):
                gap_done = True
                pos = min(n_total, pos + self.gap_samples)
                if pos >= n_total:
                    return
            end = min(n_total, pos + self.chunk_samples)
            seg = np.array(x[pos:end], dtype=np.float64)
            first_index = pos

            self._chunk_no += 1
            hr = self._hr_at(pos)
            r_flag = bool(np.any((self._beats >= pos) & (self._beats < end)))
            yield RtChunk(
                t_rx=time.monotonic(),
                samples=np.empty(0, dtype=np.float64) if self.wave_off else seg,
                hr=hr,
                r_flag=r_flag,
                bad_signal=self.bad_signal,
                poor_signal=False,
                cur_status=2,        # measuring
                battery=80,
                record_time=int(pos / self.fs),
                first_index=first_index,
                sample_rate=int(round(self.fs)),
                chunk_no=self._chunk_no,
            )
            pos = end


class ReplayCentral:
    """回放一段 BLE 抓包（``.bin``）里的 RT_DATA 帧。

    ``er1lib replay`` 用的 ``demo_capture.bin`` 只有 3 个样本，不足以算 R 峰，
    但足够验证"帧 → RtChunk"这条链路；真正的长回放可以先把真机抓包存成 .bin。
    """

    def __init__(
        self,
        path: str | pathlib.Path,
        *,
        loop: bool = False,
        realtime: bool = False,
        interval_s: float = 0.2,
    ) -> None:
        self.path = pathlib.Path(path)
        self.loop = bool(loop)
        self.realtime = bool(realtime)
        self.interval_s = float(interval_s)
        #: 非循环回放是"有限数据源"：播完由 main 退出，而不是无限重连重播
        self.is_finite = not self.loop
        self._closed = False
        self._chunks: List[RtChunk] = []
        self._load()

    def _load(self) -> None:
        data = self.path.read_bytes()
        parser = FrameParser()
        frames = parser.feed(data)
        if not frames and data:
            raise CentralError(f"{self.path} 里没有可解析的帧（{len(data)} 字节）")
        t = 0.0
        no = 0
        for frame in frames:
            if frame.cmd != CMD_GET_RT_DATA or frame.pkg_type != 1:
                continue
            try:
                rt = parse_rt_data(frame.content)
            except Exception:  # pragma: no cover - 抓包残缺
                continue
            no += 1
            chunk = rt_data_to_chunk(rt, t_rx=t, chunk_no=no)
            # 抓包没有时间戳：按块内样本数 / 125 Hz 推进，保证 firstIndex 逻辑自洽
            t += max(1.0, chunk.n / float(chunk.sample_rate))
            self._chunks.append(chunk)
        if not self._chunks:
            raise CentralError(f"{self.path} 里没有 RT_DATA 帧")

    async def connect(self) -> str:
        return f"replay://{self.path.name}"

    async def close(self) -> None:
        self._closed = True

    async def stream(self) -> AsyncIterator[RtChunk]:
        while not self._closed:
            for chunk in self._chunks:
                if self._closed:
                    return
                if self.realtime:
                    await asyncio.sleep(self.interval_s)
                yield chunk
            if not self.loop:
                return


if __name__ == "__main__":  # pragma: no cover - 手工自检（不连真机）
    async def _demo() -> None:
        src = MockCentral(duration_s=6.0, realtime=False)
        await src.connect()
        async for ch in src.stream():
            print(ch.as_dict())

    asyncio.run(_demo())
