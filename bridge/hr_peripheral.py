"""标准 BLE 心率外设：广播 0x180D，notify 0x2A37（含 RR 间期）。

组包严格按 Bluetooth SIG 规范
------------------------------
**Heart Rate Measurement (0x2A37)** 负载布局::

    octet 0    Flags
               bit0 = HR 值宽度：0=uint8，1=uint16
               bit1-2 = 传感器接触状态：
                        0b00 / 0b01 = 不支持接触检测
                        0b10        = 支持，但当前未接触
                        0b11        = 支持，且已接触
               bit3 = 是否带 Energy Expended（u16, kJ）
               bit4 = 是否带 RR 间期（一个或多个 u16）
    octet 1..  HR（u8 或 u16 LE）
    [可选]     Energy Expended（u16 LE，单位 kJ）
    [可选]     RR interval × n（u16 LE，**单位 1/1024 秒**）

    RR 编码：``raw = round(rr_ms * 1024 / 1000)``；解码：``rr_ms = raw * 1000 / 1024``。
    u16 上限 0xFFFF ⇒ 最长可表示 ≈ 63.999 s 的 RR。

**Body Sensor Location (0x2A38)**：1 字节，``0x01`` = Chest。ER1 是胸贴，照抄。

**广播**：bless(BlueZ) 只会把**第一个**注册的服务 UUID 放进广播包，所以 0x180D
必须第一个 ``add_new_service``；名字用 ``BlessServer(name=...)``（会写进 adapter Alias，
且 BlueZ 的 GATT app 路径只保留 ASCII，名字里别放中文）。

为什么 0x2A37 同时给 ``read`` 属性
----------------------------------
规范里 0x2A37 只有 notify。但不少客户端/调试工具（含 nRF Connect 的"读一次"、
部分 Android 心率 App 的初始化）会先对 0x2A37 做一次 Read 拿初始值；只给 notify 时
Read 会失败、个别客户端直接放弃订阅。因此这里额外给 ``read`` + readable 权限，
初始值放 ``flags=0x04, hr=0``（"接触检测支持但未接触"），客户端的兼容性更好，
对严格按规范走的客户端也无副作用。此偏差在 README/报告里明确写出。

测试策略
--------
:func:`build_hr_measurement` / :func:`parse_hr_measurement` 是纯函数，单测直接断言字节；
:class:`FakePeripheral` 记录包内容，让端到端单测不依赖 bless/BlueZ。
"""

from __future__ import annotations

import asyncio
import inspect
import logging
from dataclasses import dataclass, field
from typing import Any, List, Optional, Protocol, Sequence, Tuple

__all__ = [
    "HR_SERVICE_UUID",
    "HR_MEASUREMENT_UUID",
    "BODY_SENSOR_LOCATION_UUID",
    "BATTERY_SERVICE_UUID",
    "BATTERY_LEVEL_UUID",
    "BODY_SENSOR_LOCATION_CHEST",
    "FLAG_HR_U16",
    "FLAG_CONTACT_SUPPORTED",
    "FLAG_CONTACT_DETECTED",
    "FLAG_ENERGY_EXPENDED",
    "FLAG_RR",
    "rr_ms_to_units",
    "rr_units_to_ms",
    "build_hr_measurement",
    "build_hr_packets",
    "parse_hr_measurement",
    "HrSample",
    "Peripheral",
    "PeripheralStats",
    "PeripheralUnavailableError",
    "FakePeripheral",
    "NullPeripheral",
    "BlessPeripheral",
    "bless_available",
]

LOG = logging.getLogger("bridge.peripheral")

# 16-bit UUID 展开成 128-bit（BLE 基址 0000xxxx-0000-1000-8000-00805f9b34fb）
HR_SERVICE_UUID = "0000180d-0000-1000-8000-00805f9b34fb"          # Heart Rate
HR_MEASUREMENT_UUID = "00002a37-0000-1000-8000-00805f9b34fb"      # Heart Rate Measurement
BODY_SENSOR_LOCATION_UUID = "00002a38-0000-1000-8000-00805f9b34fb"  # Body Sensor Location
BATTERY_SERVICE_UUID = "0000180f-0000-1000-8000-00805f9b34fb"     # Battery（可选）
BATTERY_LEVEL_UUID = "00002a19-0000-1000-8000-00805f9b34fb"       # Battery Level（可选）

#: Body Sensor Location = Chest（ER1 是胸贴）
BODY_SENSOR_LOCATION_CHEST = 0x01

# -- Flags 位 ---------------------------------------------------------------
FLAG_HR_U16 = 0x01
FLAG_CONTACT_SUPPORTED = 0x04      # bit2：支持接触检测但当前未接触（0b10）
FLAG_CONTACT_DETECTED = 0x06       # bit1+bit2：支持且已接触（0b11）
FLAG_ENERGY_EXPENDED = 0x08
FLAG_RR = 0x10

#: RR 的 u16 上限（≈63.999 s）
RR_MAX_UNITS = 0xFFFF

#: 单包最多放几个 RR（有的客户端对一包多 RR 兼容性差，默认 1 个/包）
DEFAULT_MAX_RR_PER_PACKET = 8


class PeripheralUnavailableError(RuntimeError):
    """当前平台没有可用的 BLE peripheral 后端（例如 Windows / 未装 bless）。"""


# ---------------------------------------------------------------------------
# RR 编码
# ---------------------------------------------------------------------------
def rr_ms_to_units(rr_ms: float) -> int:
    """RR(ms) → 1/1024 s 单位（四舍五入，clamp 到 u16）。"""
    units = int(round(float(rr_ms) * 1024.0 / 1000.0))
    return max(0, min(RR_MAX_UNITS, units))


def rr_units_to_ms(units: int) -> float:
    """1/1024 s 单位 → RR(ms)。"""
    return float(units) * 1000.0 / 1024.0


# ---------------------------------------------------------------------------
# 组包 / 拆包（纯函数，单测重点）
# ---------------------------------------------------------------------------
def build_hr_measurement(
    hr_bpm: int,
    rr_ms: Sequence[float] = (),
    *,
    contact: bool = True,
    energy_expended_kj: Optional[int] = None,
) -> bytes:
    """组一个 0x2A37 通知负载。

    :param hr_bpm: 心率。>255 时自动切 uint16（flags bit0=1）
    :param rr_ms: RR 间期列表（ms）；空列表/全非法 ⇒ 不带 RR（flags bit4=0）
    :param contact: 传感器接触状态。``True`` ⇒ 0b11（支持且已接触），``False`` ⇒ 0b10
    :param energy_expended_kj: 可选 Energy Expended（kJ, u16）
    """
    hr = int(round(float(hr_bpm)))
    hr = max(0, min(0xFFFF, hr))

    rr_units: List[int] = []
    for v in (rr_ms or ()):
        try:
            f = float(v)
        except (TypeError, ValueError):
            continue
        if f <= 0.0 or f != f or f == float("inf"):  # 过滤 0/NaN/inf
            continue
        u = rr_ms_to_units(f)
        if u > 0:
            rr_units.append(u)
        if len(rr_units) >= 0xFFFF:
            break

    flags = 0
    if hr > 0xFF:
        flags |= FLAG_HR_U16
    flags |= FLAG_CONTACT_DETECTED if contact else FLAG_CONTACT_SUPPORTED
    if energy_expended_kj is not None:
        flags |= FLAG_ENERGY_EXPENDED
    if rr_units:
        flags |= FLAG_RR

    out = bytearray([flags & 0xFF])
    if flags & FLAG_HR_U16:
        out += int(hr).to_bytes(2, "little")
    else:
        out.append(int(hr) & 0xFF)
    if flags & FLAG_ENERGY_EXPENDED:
        e = max(0, min(0xFFFF, int(energy_expended_kj or 0)))
        out += e.to_bytes(2, "little")
    for u in rr_units:
        out += int(u).to_bytes(2, "little")
    return bytes(out)


def build_hr_packets(
    hr_bpm: int,
    rr_ms: Sequence[float] = (),
    *,
    contact: bool = True,
    max_rr_per_packet: int = 1,
) -> List[bytes]:
    """把 HR 与一批 RR 拆成若干个 0x2A37 负载。

    默认 ``max_rr_per_packet=1``：一拍一包，和真实心率带（Polar H10 等）一致，
    客户端兼容性最好。桥一般一次只传 1 个 RR，这个函数主要给"批量补发/回放"用。
    """
    m = max(1, int(max_rr_per_packet))
    rr = [float(v) for v in rr_ms]
    if not rr:
        return [build_hr_measurement(hr_bpm, (), contact=contact)]
    packets: List[bytes] = []
    for i in range(0, len(rr), m):
        packets.append(build_hr_measurement(hr_bpm, rr[i:i + m], contact=contact))
    return packets


def parse_hr_measurement(data: Sequence[int] | bytes) -> dict:
    """解开一个 0x2A37 负载（单测/验收脚本用，也可当客户端解码参考）。

    返回 ``{flags, hr_bpm, contact, contact_state, energy_expended_kj, rr_ms, raw_rr}``。
    """
    b = bytes(bytearray(data))
    if not b:
        raise ValueError("空的 0x2A37 负载")
    flags = b[0]
    pos = 1
    if flags & FLAG_HR_U16:
        if len(b) < pos + 2:
            raise ValueError(f"flags=0x{flags:02X} 声明 u16 HR，但只有 {len(b)} 字节")
        hr = int.from_bytes(b[pos:pos + 2], "little")
        pos += 2
    else:
        if len(b) < pos + 1:
            raise ValueError(f"flags=0x{flags:02X} 声明 u8 HR，但只有 {len(b)} 字节")
        hr = b[pos]
        pos += 1

    energy: Optional[int] = None
    if flags & FLAG_ENERGY_EXPENDED:
        if len(b) < pos + 2:
            raise ValueError("flags 声明 Energy Expended，但字节不够")
        energy = int.from_bytes(b[pos:pos + 2], "little")
        pos += 2

    raw_rr: List[int] = []
    if flags & FLAG_RR:
        if (len(b) - pos) % 2 != 0:
            raise ValueError(f"RR 段字节数 {len(b) - pos} 不是偶数")
        while pos + 1 < len(b) + 1 and pos < len(b):
            raw_rr.append(int.from_bytes(b[pos:pos + 2], "little"))
            pos += 2

    contact_bits = (flags >> 1) & 0x03
    return {
        "flags": flags,
        "hr_bpm": hr,
        "contact": contact_bits == 0x03,
        "contact_state": contact_bits,
        "energy_expended_kj": energy,
        "rr_ms": [rr_units_to_ms(u) for u in raw_rr],
        "raw_rr": raw_rr,
    }


# ---------------------------------------------------------------------------
# 一条要广播的样本
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class HrSample:
    """要 notify 给客户端的一次心率测量。"""

    hr_bpm: int
    rr_ms: Tuple[float, ...] = ()      #: 本次携带的 RR（默认 1 个；空 = 只有 HR）
    contact: bool = True
    energy_expended_kj: Optional[int] = None

    def packets(self, max_rr_per_packet: int = DEFAULT_MAX_RR_PER_PACKET) -> List[bytes]:
        return build_hr_packets(
            self.hr_bpm, self.rr_ms, contact=self.contact,
            max_rr_per_packet=max_rr_per_packet,
        )


@dataclass
class PeripheralStats:
    """外设累计统计。"""

    notifications: int = 0
    packets: int = 0
    errors: int = 0
    started: int = 0
    last_error: str = ""

    def as_dict(self) -> dict:
        return {
            "notifications": self.notifications,
            "packets": self.packets,
            "errors": self.errors,
            "started": self.started,
            "last_error": self.last_error,
        }


# ---------------------------------------------------------------------------
# 后端接口
# ---------------------------------------------------------------------------
class Peripheral(Protocol):
    """BLE peripheral 后端接口（真实现 = bless，测试 = Fake）。"""

    async def start(self) -> None:  # pragma: no cover - Protocol
        ...

    async def notify(self, sample: HrSample) -> None:  # pragma: no cover
        ...

    async def stop(self) -> None:  # pragma: no cover
        ...

    async def is_connected(self) -> bool:  # pragma: no cover
        ...


class NullPeripheral:
    """不广播（``--peripheral none``）：只跑上游流水线，用于定位问题。"""

    def __init__(self) -> None:
        self.stats = PeripheralStats()

    async def start(self) -> None:
        self.stats.started += 1
        LOG.info("NullPeripheral: 不广播（只跑流水线）")

    async def notify(self, sample: HrSample) -> None:
        self.stats.notifications += 1
        self.stats.packets += len(sample.packets(max_rr_per_packet=1))

    async def stop(self) -> None:
        return None

    async def is_connected(self) -> bool:
        return False


class FakePeripheral:
    """内存假外设：记录每次 notify 的样本与解码后的包（单测/``--dry-run`` 用）。"""

    def __init__(self, max_rr_per_packet: int = 1) -> None:
        self.max_rr_per_packet = int(max_rr_per_packet)
        self.samples: List[HrSample] = []
        self.packets: List[bytes] = []
        self.decoded: List[dict] = []
        self.stats = PeripheralStats()
        self._started = False

    async def start(self) -> None:
        self._started = True
        self.stats.started += 1

    async def notify(self, sample: HrSample) -> None:
        if not self._started:
            raise RuntimeError("FakePeripheral 未 start")
        self.samples.append(sample)
        for pkt in sample.packets(self.max_rr_per_packet):
            self.packets.append(pkt)
            self.decoded.append(parse_hr_measurement(pkt))
            self.stats.packets += 1
        self.stats.notifications += 1

    async def stop(self) -> None:
        self._started = False

    async def is_connected(self) -> bool:
        return self._started


# ---------------------------------------------------------------------------
# 真外设：bless（Linux / BlueZ）
# ---------------------------------------------------------------------------
def bless_available() -> bool:
    """当前环境能不能 import bless（Windows 上 bless 会因 WinRT 后端缺失而失败）。"""
    try:
        import bless  # noqa: F401
        return True
    except Exception:  # pragma: no cover - 取决于平台
        return False


class BlessPeripheral:
    """基于 ``bless``（BlueZ D-Bus）的 GATT 心率外设。

    只在 Linux/树莓派上可用（Windows 不能做 BLE GATT server）。依赖版本与
    部署步骤见 ``bridge/README.md``；``bless`` 的 import 是**延迟**的，
    所以在没装 bless / 非 Linux 的机器上本模块仍可 import、可单测其它部分。

    关键实现细节（对着 bless 0.2.6 的 BlueZ 后端源码核过）：

    * ``BlessServer.__init__`` 会立刻建一个 ``setup()`` task 连**系统 D-Bus**，
      因此必须在已运行的 asyncio loop 里创建、且在 pager 里设置权限；
    * 广告包只带**第一个** service UUID ⇒ 0x180D 先加；
    * ``update_value()`` 在 BlueZ 后端是**同步**方法（返回 bool），其它后端可能是协程，
      这里用 ``inspect.isawaitable`` 兼容两种；
    * Read 请求必须设置 ``read_request_func``，否则 bless 会对任何 Read 抛 BlessError。
    """

    def __init__(
        self,
        name: str = "ER1-RR-Bridge",
        *,
        adapter: Optional[str] = None,
        with_battery: bool = False,
        max_rr_per_packet: int = 1,
        logger: Optional[logging.Logger] = None,
    ) -> None:
        self.name = str(name)
        self.adapter = adapter
        self.with_battery = bool(with_battery)
        self.max_rr_per_packet = int(max_rr_per_packet)
        self.log = logger or LOG
        self.stats = PeripheralStats()
        self._server: Any = None
        self._battery: int = 100

    # -- 生命周期 ---------------------------------------------------------
    async def start(self) -> None:
        """注册 GATT 服务并开始广播。失败抛 :class:`PeripheralUnavailableError`。"""
        try:
            from bless import (  # type: ignore
                BlessServer,
                GATTAttributePermissions,
                GATTCharacteristicProperties,
            )
        except Exception as exc:  # pragma: no cover - 平台相关
            raise PeripheralUnavailableError(
                "无法 import bless（Windows 不支持做 BLE GATT server；"
                "Linux 上需要 BlueZ + dbus-next）。原始错误: %r" % (exc,)
            ) from exc

        loop = asyncio.get_running_loop()
        kwargs: dict = {}
        if self.adapter:
            kwargs["adapter"] = self.adapter
        self._server = BlessServer(self.name, loop=loop, **kwargs)
        # Read 回调：直接回当前 characteristic 值（0x2A38 用初始化值，0x2A37 用最近一次测量）
        self._server.read_request_func = lambda char: char.value
        self._server.write_request_func = self._on_write

        props_notify_read = (GATTCharacteristicProperties.notify
                             | GATTCharacteristicProperties.read)
        perms_read = GATTAttributePermissions.readable

        # ⚠ 0x180D 必须第一个注册：bless/BlueZ 只把第一个服务 UUID 放进广播包
        await self._server.add_new_service(HR_SERVICE_UUID)
        initial = build_hr_measurement(0, contact=False)   # flags=0x04：未接触
        await self._server.add_new_characteristic(
            HR_SERVICE_UUID, HR_MEASUREMENT_UUID,
            props_notify_read, bytearray(initial), perms_read,
        )
        await self._server.add_new_characteristic(
            HR_SERVICE_UUID, BODY_SENSOR_LOCATION_UUID,
            GATTCharacteristicProperties.read,
            bytearray([BODY_SENSOR_LOCATION_CHEST]), perms_read,
        )
        if self.with_battery:
            await self._server.add_new_service(BATTERY_SERVICE_UUID)
            await self._server.add_new_characteristic(
                BATTERY_SERVICE_UUID, BATTERY_LEVEL_UUID,
                props_notify_read, bytearray([self._battery]), perms_read,
            )

        await self._server.start()
        self.stats.started += 1
        self.log.info("peripheral 已启动：名字=%r, 广播 0x180D%s，RR 每包 %d 个",
                      self.name, " + battery 0x180F" if self.with_battery else "",
                      self.max_rr_per_packet)

    async def stop(self) -> None:
        if self._server is None:
            return
        try:
            await self._server.stop()
        except Exception:  # pragma: no cover - 关闭期异常不影响退出
            self.log.exception("peripheral stop 失败（忽略）")
        finally:
            self._server = None

    async def is_connected(self) -> bool:
        if self._server is None:
            return False
        try:
            res = self._server.is_connected()
            if inspect.isawaitable(res):
                res = await res
            return bool(res)
        except Exception:  # pragma: no cover
            return False

    # -- 发送 -------------------------------------------------------------
    async def notify(self, sample: HrSample) -> None:
        """把一次测量拆成 1..n 个 0x2A37 通知发出去（RR 单位已按规范换算）。"""
        if self._server is None:
            raise PeripheralUnavailableError("peripheral 未启动")
        char = self._server.get_characteristic(HR_MEASUREMENT_UUID)
        if char is None:  # pragma: no cover - 服务注册失败才会发生
            raise PeripheralUnavailableError("找不到 0x2A37 characteristic")
        for pkt in sample.packets(self.max_rr_per_packet):
            char.value = bytearray(pkt)
            try:
                res = self._server.update_value(HR_SERVICE_UUID, HR_MEASUREMENT_UUID)
                if inspect.isawaitable(res):
                    await res
                self.stats.notifications += 1
                self.stats.packets += 1
            except Exception as exc:  # pragma: no cover - D-Bus 偶发错误
                self.stats.errors += 1
                self.stats.last_error = repr(exc)
                self.log.warning("0x2A37 notify 失败: %r", exc)
                raise

    async def update_battery(self, percent: int) -> None:
        """更新可选的电量服务（0x180F/0x2A19）并通知。"""
        pct = max(0, min(100, int(percent)))
        if not self.with_battery or self._server is None or pct == self._battery:
            self._battery = pct
            return
        self._battery = pct
        char = self._server.get_characteristic(BATTERY_LEVEL_UUID)
        if char is None:  # pragma: no cover
            return
        char.value = bytearray([pct])
        try:
            res = self._server.update_value(BATTERY_SERVICE_UUID, BATTERY_LEVEL_UUID)
            if inspect.isawaitable(res):
                await res
        except Exception:  # pragma: no cover
            self.log.warning("电量 notify 失败（忽略）", exc_info=True)

    # -- 回调 -------------------------------------------------------------
    def _on_write(self, char: Any, value: Any) -> None:  # pragma: no cover - 需真机
        """Heart Rate Control Point(0x2A39) 之类的写入：只记日志，不做动作。"""
        self.log.info("收到客户端写入 %s: %s",
                      getattr(char, "uuid", "?"), bytes(value).hex())


if __name__ == "__main__":  # pragma: no cover - 手工自检
    pkt = build_hr_measurement(62, (1000.0,))
    print("1000ms RR 包:", pkt.hex(" ").upper(), "→", parse_hr_measurement(pkt))
    pkt = build_hr_measurement(60, (800.0, 600.0), contact=False)
    print("2 RR / 未接触:", pkt.hex(" ").upper(), "→", parse_hr_measurement(pkt))
