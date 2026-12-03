"""RR 增强桥主程序：central(ER1) → R 峰 → RR → peripheral(0x2A37) 的装配 + 重连 + 降级。

数据流
------

    数据源（ble / mock / replay）            本模块负责：
      └─ RtChunk(hr, 125 Hz 波形, sysFlag)      · IndexAligner 去重叠/识别缺口
           └─ sanitize_samples（0x7FFF→NaN）     · RPeakDetector → 逐拍 RR
                └─ HrSample(hr, rr)              · 质量门控 + 退化（无波形 → HR-only）
                     └─ Notifier（队列）         · 断线重连、peripheral 重启
                          └─ 0x2A37 notify       · 统计/日志/HRV 摘要

退化策略（关键）
----------------
两条独立的"降级/恢复"判据，都按**时间**而不是按块数，避免不同轮询周期下行为漂移：

1. ``wave_timeout_s``（默认 3 s）：连续这么久没拿到"可用波形"（块里没样本 / 样本几乎
   全是无效哨兵 / 设备报导联脱落）⇒ 进入 ``hr_only``：只广播设备自算 HR（flags=0x06，
   不带 RR），频率 ``hr_only_interval_s``（默认 1 Hz）。
2. ``no_peak_timeout_s``（默认 5 s）：波形在但在这么久内一个 R 峰都没检出（阈值/噪声问题）
   ⇒ 同样进入 ``hr_only`` 兜底，同时继续尝试检测；一旦重新检出 R 峰立刻回到 ``rr``。

波形恢复判定：只要有一块"可用波形"就刷新 ``last_good_wave``，下一块即可回到 ``rr``。
这样设备短暂抖动（1–2 块）不会让客户端反复切换 RR/无 RR。

为什么按时间：真机实测一次 RT_DATA ≈ 1 s 的 128 样本，但轮询周期可能被改成 200 ms
（App 是 200 ms），块数完全不可比；按秒判定才稳。

背压
----
采集（central 轮询）与广播（bless/D-Bus）解耦：``Notifier`` 内部一个
``asyncio.Queue(maxsize=64)``，采集侧只做 ``put_nowait``，满了就丢最旧的 **HR-only**
样本并计数（RR 样本优先保留）。D-Bus 偶发卡顿不会反压到 ER1 轮询上。
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import pathlib
import signal
import sys
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Deque, Optional, Sequence

# 允许 `python bridge/main.py` 直接跑（把它当脚本时 __package__ 为空）
if __package__ in (None, ""):  # pragma: no cover - 直接执行路径
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
    from bridge import __version__
    from bridge.er1_central import (
        CentralUnavailableError,
        IndexAligner,
        MockCentral,
        ReplayCentral,
        RtChunk,
        sanitize_samples,
    )
    from bridge.hr_peripheral import (
        BlessPeripheral,
        FakePeripheral,
        HrSample,
        NullPeripheral,
        Peripheral,
        PeripheralUnavailableError,
        parse_hr_measurement,
    )
    from bridge.rpeak import RPeakDetector, hrv_metrics
else:
    from . import __version__
    from .er1_central import (
        CentralUnavailableError,
        IndexAligner,
        MockCentral,
        ReplayCentral,
        RtChunk,
        sanitize_samples,
    )
    from .hr_peripheral import (
        BlessPeripheral,
        FakePeripheral,
        HrSample,
        NullPeripheral,
        Peripheral,
        PeripheralUnavailableError,
        parse_hr_measurement,
    )
    from .rpeak import RPeakDetector, hrv_metrics

LOG = logging.getLogger("bridge.main")

__all__ = ["BridgeConfig", "BridgeStats", "Notifier", "RrBridge", "main"]


# ---------------------------------------------------------------------------
# 配置 / 统计
# ---------------------------------------------------------------------------
@dataclass
class BridgeConfig:
    """桥的全部可调参数（CLI 一一对应）。"""

    # 数据源
    source: str = "ble"                     #: ble / mock / replay
    address: Optional[str] = None
    name: Optional[str] = "ER1"
    poll_interval: float = 0.2
    connect_timeout: float = 5.0
    scan_timeout: float = 10.0
    replay_path: Optional[str] = None
    replay_loop: bool = False
    replay_realtime: bool = False
    # mock
    mock_bpm: float = 60.0
    mock_hrv_ms: float = 40.0
    mock_chunk_ms: float = 1000.0
    mock_duration_s: float = 60.0
    mock_wave_off: bool = False
    mock_bad_signal: bool = False
    mock_gap_after_s: Optional[float] = None
    # R 峰 / RR
    min_rr_ms: float = 300.0
    max_rr_ms: float = 2000.0
    max_nan_fraction: float = 0.2
    noise_gate_ratio: float = 4.5          #: 包络 p99/median 低于此值判"不可用"（宁可不发 RR）
    disable_rr: bool = False               #: 强制 HR-only（对比/排障）
    # 退化
    wave_timeout_s: float = 3.0
    no_peak_timeout_s: float = 5.0
    hr_only_interval_s: float = 1.0
    # 外设
    peripheral: str = "bless"               #: bless / fake / none
    server_name: str = "ER1-RR-Bridge"
    adapter: Optional[str] = None
    with_battery: bool = False
    rr_per_packet: int = 1
    # 运行
    stats_interval_s: float = 10.0
    reconnect_min_s: float = 1.0
    reconnect_max_s: float = 30.0
    duration_s: Optional[float] = None      #: 到点自动退出（演示/验收用）
    dump_packets: bool = False              #: 把每个 0x2A37 负载打日志（验收用）
    log_level: str = "INFO"

    def as_dict(self) -> dict:
        return dict(self.__dict__)


@dataclass
class BridgeStats:
    """桥的累计统计（日志/退出摘要/报告用）。"""

    chunks: int = 0
    wave_samples: int = 0
    wave_gaps: int = 0
    peaks: int = 0
    rr_notified: int = 0
    hr_only_notified: int = 0
    degraded_events: int = 0
    reconnects: int = 0
    dropped_notifications: int = 0
    notify_errors: int = 0
    last_hr: int = 0
    last_rr_ms: float = 0.0
    last_mode: str = "hr_only"     #: 最近一次生效的广播模式（退出摘要用；session 结束时 mode 会归零）
    started_at: float = field(default_factory=time.monotonic)

    @property
    def uptime_s(self) -> float:
        return time.monotonic() - self.started_at

    def as_dict(self) -> dict:
        d = dict(self.__dict__)
        d.pop("started_at", None)
        d["uptime_s"] = round(self.uptime_s, 1)
        return d


# ---------------------------------------------------------------------------
# 广播队列（背压）
# ---------------------------------------------------------------------------
class Notifier:
    """把 :class:`HrSample` 异步送给 peripheral，采集侧不阻塞。

    * 队列满：优先丢 **HR-only**（``rr_ms`` 为空）样本；全是 RR 时丢最旧的一条并计数。
    * 发送异常：记 ``errors``；连续 ``max_consecutive_errors`` 次后置 ``failed=True``，
      由 :class:`RrBridge` 的 supervisor 重启 peripheral。
    """

    def __init__(
        self,
        peripheral: Peripheral,
        *,
        maxsize: int = 64,
        max_consecutive_errors: int = 5,
        logger: Optional[logging.Logger] = None,
    ) -> None:
        self.peripheral = peripheral
        self.log = logger or LOG
        self._q: asyncio.Queue = asyncio.Queue(maxsize=maxsize)
        self._task: Optional[asyncio.Task] = None
        self._max_consec = int(max_consecutive_errors)
        self.dropped = 0
        self.sent = 0
        self.errors = 0
        self._consec_errors = 0
        self.failed = False

    def reset_failure(self) -> None:
        self.failed = False
        self.errors = 0
        self._consec_errors = 0

    async def start(self) -> None:
        self._task = asyncio.create_task(self._run(), name="bridge-notifier")

    async def stop(self) -> None:
        if self._task is None:
            return
        self._task.cancel()
        try:
            await self._task
        except (asyncio.CancelledError, Exception):  # pragma: no cover - 退出路径
            pass
        self._task = None

    def send_nowait(self, sample: HrSample) -> None:
        """非阻塞入队（采集侧调用）。"""
        try:
            self._q.put_nowait(sample)
        except asyncio.QueueFull:
            self.dropped += 1
            # 丢最旧的一条 HR-only，给新的让位；如果全是 RR 也丢最旧（极端情况）
            try:
                old = self._q.get_nowait()
                if old.rr_ms:
                    self.log.warning("广播队列满，丢弃一条 RR 样本（客户端会看到一个 RR 缺失）")
                self._q.put_nowait(sample)
            except (asyncio.QueueEmpty, asyncio.QueueFull):  # pragma: no cover
                pass

    async def _run(self) -> None:
        while True:
            sample = await self._q.get()
            try:
                await self.peripheral.notify(sample)
                self.sent += 1
                self._consec_errors = 0
            except asyncio.CancelledError:  # pragma: no cover
                raise
            except Exception as exc:
                self.errors += 1
                self._consec_errors += 1
                self.log.warning("peripheral.notify 失败(#%d): %r", self.errors, exc)
                if self._consec_errors >= self._max_consec:
                    self.failed = True
                    self.log.error("peripheral 连续 %d 次发送失败，等待 supervisor 重启",
                                   self._consec_errors)


# ---------------------------------------------------------------------------
# 桥
# ---------------------------------------------------------------------------
class RrBridge:
    """装配 + 重连 + 退化。一次 :meth:`run` 管到进程退出。"""

    def __init__(
        self,
        cfg: BridgeConfig,
        source=None,
        peripheral: Optional[Peripheral] = None,
    ) -> None:
        self.cfg = cfg
        self.source = source if source is not None else build_source(cfg)
        self.peripheral: Peripheral = (peripheral if peripheral is not None
                                       else build_peripheral(cfg))
        self.stats = BridgeStats()
        self.detector = RPeakDetector(
            fs=125.0,
            min_rr_ms=cfg.min_rr_ms,
            max_rr_ms=cfg.max_rr_ms,
            noise_gate_ratio=cfg.noise_gate_ratio,
        )
        self.aligner = IndexAligner()
        self.notifier = Notifier(self.peripheral)

        self._stop = asyncio.Event()
        self._mode = "hr_only"
        self._last_good_wave_t: Optional[float] = None
        self._last_peak_t: Optional[float] = None
        self._last_hr_only_t: float = 0.0
        self._hr_ema: Optional[float] = None
        self._rr_hist: Deque[float] = deque(maxlen=300)
        self._peripheral_started = False

    # -- 对外控制 ---------------------------------------------------------
    def request_stop(self) -> None:
        self._stop.set()

    @property
    def mode(self) -> str:
        return self._mode

    def summary(self) -> dict:
        """退出摘要（JSON 友好：NaN/inf 转 None，方便 systemd/journal 里解析）。"""
        m = hrv_metrics(list(self._rr_hist))

        def _safe(v):
            if isinstance(v, float) and (v != v or v in (float("inf"), float("-inf"))):
                return None
            return round(v, 2) if isinstance(v, float) else v

        return {
            "stats": self.stats.as_dict(),
            "detector": self.detector.stats.as_dict(),
            "aligner": dict(self.aligner.stats),
            "notifier": {"sent": self.notifier.sent, "dropped": self.notifier.dropped,
                         "errors": self.notifier.errors},
            "mode": self._mode,
            "last_mode": self.stats.last_mode,
            "hrv": {k: _safe(v) for k, v in m.items()},
            "last_hr": self.stats.last_hr,
            "last_rr_ms": round(self.stats.last_rr_ms, 2),
        }

    # -- 生命周期 ---------------------------------------------------------
    async def run(self) -> None:
        """启动 peripheral + 后台任务，进入 central 重连循环，直到 :meth:`request_stop`。"""
        await self._start_peripheral_with_retry()
        await self.notifier.start()
        tasks = [
            asyncio.create_task(self._stats_loop(), name="bridge-stats"),
            asyncio.create_task(self._peripheral_supervisor(), name="bridge-periph-sup"),
        ]
        if self.cfg.duration_s:
            tasks.append(asyncio.create_task(self._duration_loop(self.cfg.duration_s),
                                             name="bridge-duration"))
        try:
            await self._reconnect_loop()
        finally:
            self._stop.set()
            for t in tasks:
                t.cancel()
            for t in tasks:
                try:
                    await t
                except (asyncio.CancelledError, Exception):  # pragma: no cover
                    pass
            await self.notifier.stop()
            await self._stop_peripheral()

    async def _duration_loop(self, seconds: float) -> None:
        await asyncio.sleep(float(seconds))
        LOG.info("已到 --duration %.1fs，停止桥", seconds)
        self.request_stop()

    # -- peripheral -------------------------------------------------------
    async def _start_peripheral_with_retry(self, retries: int = 3) -> None:
        delay = 1.0
        last_exc: Optional[Exception] = None
        for attempt in range(1, retries + 1):
            try:
                await self.peripheral.start()
                self._peripheral_started = True
                return
            except PeripheralUnavailableError:
                raise
            except Exception as exc:  # pragma: no cover - 需要真机/BlueZ 才会走到
                last_exc = exc
                LOG.error("peripheral 启动失败(%d/%d): %r", attempt, retries, exc)
                await asyncio.sleep(delay)
                delay = min(10.0, delay * 2)
        raise RuntimeError(f"peripheral 启动失败: {last_exc!r}")

    async def _stop_peripheral(self) -> None:
        if not self._peripheral_started:
            return
        try:
            await self.peripheral.stop()
        except Exception:  # pragma: no cover
            LOG.exception("peripheral 停止失败（忽略）")
        self._peripheral_started = False

    async def _peripheral_supervisor(self) -> None:
        """watchdog：notify 连续失败就重启 peripheral（BlueZ 偶发 D-Bus 抖动）。"""
        while not self._stop.is_set():
            await asyncio.sleep(2.0)
            if not self.notifier.failed:
                continue
            LOG.warning("重启 peripheral（发送连续失败）")
            try:
                await self._stop_peripheral()
                await asyncio.sleep(1.0)
                await self.peripheral.start()
                self._peripheral_started = True
                self.notifier.reset_failure()
                LOG.info("peripheral 重启成功")
            except Exception:  # pragma: no cover
                LOG.exception("peripheral 重启失败，稍后重试")

    # -- central 重连循环 --------------------------------------------------
    async def _reconnect_loop(self) -> None:
        backoff = float(self.cfg.reconnect_min_s)
        while not self._stop.is_set():
            addr = None
            try:
                addr = await self.source.connect()
            except asyncio.CancelledError:  # pragma: no cover
                raise
            except CentralUnavailableError:
                # bleak 没装/平台不支持：重试没有意义，直接交给 main() 报错退出
                raise
            except Exception as exc:
                LOG.error("central 连接失败: %r（%.1fs 后重试）", exc, backoff)
                await asyncio.sleep(backoff)
                backoff = min(float(self.cfg.reconnect_max_s), backoff * 2.0)
                continue

            LOG.info("central 已连接：%s", addr)
            backoff = float(self.cfg.reconnect_min_s)
            ended_normally = False
            try:
                await self._run_session()
                ended_normally = True
            except asyncio.CancelledError:  # pragma: no cover
                raise
            except Exception as exc:
                self.stats.reconnects += 1
                LOG.warning("central 会话结束: %r（清理后重连）", exc)
            finally:
                try:
                    await self.source.close()
                except Exception:  # pragma: no cover
                    LOG.exception("central close 失败（忽略）")
                self._mode = "hr_only"
                self._last_good_wave_t = None
                self._last_peak_t = None
                self.detector.reset()
                self.aligner.reset()

            if self._stop.is_set():
                break
            # mock/replay 这类有限数据源：播完就退出，不要无限重连重播
            if ended_normally and getattr(self.source, "is_finite", False):
                LOG.info("数据源已结束（有限数据源），退出")
                self.request_stop()
                break
            await asyncio.sleep(backoff)
            backoff = min(float(self.cfg.reconnect_max_s), backoff * 2.0)

    async def _run_session(self) -> None:
        """一次连接的生命周期：消费 chunk 直到流结束/停止。"""
        async for chunk in self.source.stream():
            if self._stop.is_set():
                return
            await self._handle_chunk(chunk)

    # -- 单块处理 ---------------------------------------------------------
    async def _handle_chunk(self, chunk: RtChunk) -> None:
        now = time.monotonic()
        self.stats.chunks += 1
        if chunk.hr > 0:
            self.stats.last_hr = int(chunk.hr)

        wave_ok = False
        clean = None
        if chunk.n > 0:
            aligned = self.aligner.feed(chunk.first_index, chunk.samples)
            if aligned.discontinuity:
                self.detector.reset()
                if aligned.gap_samples > 0:
                    self.stats.wave_gaps += 1
                    LOG.info("波形缺口 %d 样本（%.0f ms），重置 R 峰基准",
                             aligned.gap_samples, aligned.gap_samples * 1000.0 / chunk.sample_rate)
            if aligned.samples.size:
                clean, ok = sanitize_samples(aligned.samples, self.cfg.max_nan_fraction)
                wave_ok = bool(ok and chunk.contact_ok)
                if not ok:
                    LOG.debug("样本无效比例过高（chunk=%d），本块按无波形处理", chunk.chunk_no)
                elif not chunk.contact_ok:
                    LOG.debug("设备报信号差/导联脱落（curStatus=%d），本块不用于 RR",
                              chunk.cur_status)

        if wave_ok and not self.cfg.disable_rr:
            self._last_good_wave_t = now
            self.stats.wave_samples += int(clean.size)
            peaks = self.detector.push(clean)
            for p in peaks:
                if p.rr_ms is None or p.hr_bpm is None:
                    continue
                if not (self.cfg.min_rr_ms <= p.rr_ms <= self.cfg.max_rr_ms):
                    continue
                hr = int(round(p.hr_bpm))
                hr = max(20, min(250, hr))
                self.notifier.send_nowait(HrSample(
                    hr_bpm=hr, rr_ms=(float(p.rr_ms),), contact=True,
                ))
                self.stats.peaks += 1
                self.stats.rr_notified += 1
                self.stats.last_rr_ms = float(p.rr_ms)
                self._last_peak_t = now
                self._rr_hist.append(float(p.rr_ms))
                self._log_packet(HrSample(hr_bpm=hr, rr_ms=(float(p.rr_ms),)))
        elif wave_ok and self.cfg.disable_rr:
            # --no-rr：有波形也不用，只走 HR-only（用于 A/B 对比）
            self._last_good_wave_t = now

        self._update_mode(now)
        if self._mode == "hr_only":
            await self._maybe_send_hr_only(chunk, now)

    def _update_mode(self, now: float) -> None:
        wave_age = (now - self._last_good_wave_t) if self._last_good_wave_t else float("inf")
        peak_age = (now - self._last_peak_t) if self._last_peak_t else float("inf")
        degraded = (wave_age > self.cfg.wave_timeout_s
                    or peak_age > self.cfg.no_peak_timeout_s
                    or self.cfg.disable_rr)
        new_mode = "hr_only" if degraded else "rr"
        if new_mode != self._mode:
            self._mode = new_mode
            self.stats.last_mode = new_mode
            self.stats.degraded_events += 1
            if new_mode == "hr_only":
                LOG.warning("进入 HR-only 降级（wave_age=%.1fs, peak_age=%.1fs）",
                            wave_age if wave_age != float("inf") else -1,
                            peak_age if peak_age != float("inf") else -1)
            else:
                LOG.info("恢复 RR 广播")

    async def _maybe_send_hr_only(self, chunk: RtChunk, now: float) -> None:
        if now - self._last_hr_only_t < float(self.cfg.hr_only_interval_s):
            return
        hr = self._smooth_hr(chunk.hr)
        if hr <= 0:
            return
        self._last_hr_only_t = now
        sample = HrSample(hr_bpm=hr, rr_ms=(), contact=chunk.contact_ok)
        self.notifier.send_nowait(sample)
        self.stats.hr_only_notified += 1
        self._log_packet(sample)

    def _smooth_hr(self, hr: int) -> int:
        """设备自算 HR 的 EMA 平滑（只为显示稳定；RR 包里的 HR 始终是逐拍瞬时值）。"""
        h = float(hr)
        if h <= 0:
            return int(round(self._hr_ema)) if self._hr_ema else 0
        self._hr_ema = h if self._hr_ema is None else (0.4 * h + 0.6 * self._hr_ema)
        return int(round(self._hr_ema))

    def _log_packet(self, sample: HrSample) -> None:
        """``--dump-packets``：把每条 0x2A37 负载和解码结果打到 stdout（与日志级别无关）。

        验收时可直接与 nRF Connect 里看到的值逐字节对照。
        """
        if not self.cfg.dump_packets:
            return
        for pkt in sample.packets(1):
            try:
                d = parse_hr_measurement(pkt)
                rr = " ".join(f"{v:.1f}" for v in d["rr_ms"]) or "-"
                print(f"0x2A37  {pkt.hex(' ').upper():20s}  flags=0x{d['flags']:02X}  "
                      f"HR={d['hr_bpm']:3d}  contact={'Y' if d['contact'] else 'N'}  RR(ms)={rr}",
                      flush=True)
            except Exception:  # pragma: no cover - 不应该发生
                print(f"0x2A37  {pkt.hex(' ').upper()}", flush=True)

    async def _stats_loop(self) -> None:
        interval = max(1.0, float(self.cfg.stats_interval_s))
        while not self._stop.is_set():
            await asyncio.sleep(interval)
            if self._stop.is_set():
                return
            try:
                connected = await self.peripheral.is_connected()
            except Exception:  # pragma: no cover
                connected = False
            s = self.stats
            m = hrv_metrics(list(self._rr_hist))
            LOG.info(
                "统计 模式=%s 客户端=%s chunks=%d 波形=%d 峰=%d RR=%d HRonly=%d 缺口=%d "
                "重连=%d 丢弃=%d | HR=%s RR=%.0fms 近 %d 拍: HR=%.1f RMSSD=%s SDNN=%s",
                self._mode, "有" if connected else "无", s.chunks, s.wave_samples,
                s.peaks, s.rr_notified, s.hr_only_notified, s.wave_gaps, s.reconnects,
                self.notifier.dropped, s.last_hr or "-", s.last_rr_ms, m["n"],
                m["mean_hr_bpm"] if m["n"] else float("nan"),
                f"{m['rmssd_ms']:.1f}" if m["n"] > 1 else "-",
                f"{m['sdnn_ms']:.1f}" if m["n"] > 1 else "-",
            )


# ---------------------------------------------------------------------------
# 构造数据源 / 外设
# ---------------------------------------------------------------------------
def build_source(cfg: BridgeConfig):
    """按配置构造 central 数据源。"""
    if cfg.source == "ble":
        from .er1_central import Er1Central

        return Er1Central(
            address=cfg.address,
            name=cfg.name,
            poll_interval=cfg.poll_interval,
            timeout=cfg.connect_timeout,
            scan_timeout=cfg.scan_timeout,
        )
    if cfg.source == "mock":
        return MockCentral(
            bpm=cfg.mock_bpm,
            hrv_ms=cfg.mock_hrv_ms,
            duration_s=cfg.mock_duration_s,
            chunk_ms=cfg.mock_chunk_ms,
            wave_off=cfg.mock_wave_off,
            bad_signal=cfg.mock_bad_signal,
            gap_after_s=cfg.mock_gap_after_s,
            realtime=True,
            seed=0,
        )
    if cfg.source == "replay":
        if not cfg.replay_path:
            raise SystemExit("--source replay 需要 --replay <抓包 .bin 路径>")
        return ReplayCentral(cfg.replay_path, loop=cfg.replay_loop,
                             realtime=cfg.replay_realtime)
    raise SystemExit(f"未知 --source {cfg.source!r}（可选 ble/mock/replay）")


def build_peripheral(cfg: BridgeConfig) -> Peripheral:
    """按配置构造 peripheral 后端。"""
    if cfg.peripheral == "bless":
        return BlessPeripheral(
            name=cfg.server_name,
            adapter=cfg.adapter,
            with_battery=cfg.with_battery,
            max_rr_per_packet=cfg.rr_per_packet,
        )
    if cfg.peripheral == "fake":
        return FakePeripheral(max_rr_per_packet=cfg.rr_per_packet)
    if cfg.peripheral == "none":
        return NullPeripheral()
    raise SystemExit(f"未知 --peripheral {cfg.peripheral!r}（可选 bless/fake/none）")


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="python -m bridge.main",
        description="ER1 RR 增强桥：私有 125 Hz 波形 → 逐拍 RR → 标准 0x2A37 广播",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    p.add_argument("--version", action="version", version=f"ER1 RR bridge {__version__}")

    g = p.add_argument_group("数据源（central）")
    g.add_argument("--source", choices=("ble", "mock", "replay"), default="ble")
    g.add_argument("--address", default=None, help="ER1 的 MAC/地址（不给就按 --name 扫描）")
    g.add_argument("--name", default="ER1", help="ER1 广播名（前缀匹配）")
    g.add_argument("--poll-interval", type=float, default=0.2,
                   help="GET_RT_DATA 轮询周期（秒），App 默认 200 ms")
    g.add_argument("--connect-timeout", type=float, default=5.0)
    g.add_argument("--scan-timeout", type=float, default=10.0)
    g.add_argument("--replay", default=None, help="回放抓包 .bin（--source replay）")
    g.add_argument("--replay-loop", action="store_true", help="回放到尾后循环")
    g.add_argument("--replay-realtime", action="store_true", help="回放按真实节奏 sleep")

    m = p.add_argument_group("mock 数据源")
    m.add_argument("--mock-bpm", type=float, default=60.0)
    m.add_argument("--mock-hrv-ms", type=float, default=40.0, help="模拟 RSA：RR 摆动幅度(ms)")
    m.add_argument("--mock-chunk-ms", type=float, default=1000.0, help="每块时长(ms)")
    m.add_argument("--mock-duration-s", type=float, default=60.0)
    m.add_argument("--mock-wave-off", action="store_true", help="模拟拿不到波形（验证 HR-only）")
    m.add_argument("--mock-bad-signal", action="store_true", help="模拟 sysFlag 报信号差")
    m.add_argument("--mock-gap-after", type=float, default=None, help="从第 N 秒起制造一次丢包")

    r = p.add_argument_group("RR / R 峰")
    r.add_argument("--min-rr-ms", type=float, default=300.0)
    r.add_argument("--max-rr-ms", type=float, default=2000.0)
    r.add_argument("--noise-gate-ratio", type=float, default=4.5,
                   help="包络 p99/median 噪声门控阈值；越大小心漏检、越小容易把噪声当 R 峰 "
                        "(真 ECG≈10、纯噪声≈4)", )
    r.add_argument("--disable-rr", action="store_true", help="强制 HR-only（A/B 对比/排障）")

    d = p.add_argument_group("降级")
    d.add_argument("--wave-timeout-s", type=float, default=3.0)
    d.add_argument("--no-peak-timeout-s", type=float, default=5.0)
    d.add_argument("--hr-only-interval-s", type=float, default=1.0)

    q = p.add_argument_group("外设（peripheral）")
    q.add_argument("--peripheral", choices=("bless", "fake", "none"), default="bless")
    q.add_argument("--server-name", default="ER1-RR-Bridge",
                   help="广播名（BlueZ 会写入 adapter Alias；只能用 ASCII）")
    q.add_argument("--adapter", default=None, help="指定 hci 适配器（例如 hci1）")
    q.add_argument("--with-battery", action="store_true", help="附加 0x180F 电量服务")
    q.add_argument("--rr-per-packet", type=int, default=1, help="每个 0x2A37 包携带几个 RR")

    x = p.add_argument_group("运行")
    x.add_argument("--stats-interval-s", type=float, default=10.0)
    x.add_argument("--reconnect-min-s", type=float, default=1.0)
    x.add_argument("--reconnect-max-s", type=float, default=30.0)
    x.add_argument("--duration-s", type=float, default=None, help="运行 N 秒后自动退出")
    x.add_argument("--dump-packets", action="store_true", help="打印每个 0x2A37 负载 hex")
    x.add_argument("--log-level", default="INFO",
                   choices=("DEBUG", "INFO", "WARNING", "ERROR"))
    return p


def config_from_args(args: argparse.Namespace) -> BridgeConfig:
    return BridgeConfig(
        source=args.source,
        address=args.address,
        name=args.name,
        poll_interval=args.poll_interval,
        connect_timeout=args.connect_timeout,
        scan_timeout=args.scan_timeout,
        replay_path=args.replay,
        replay_loop=args.replay_loop,
        replay_realtime=args.replay_realtime,
        mock_bpm=args.mock_bpm,
        mock_hrv_ms=args.mock_hrv_ms,
        mock_chunk_ms=args.mock_chunk_ms,
        mock_duration_s=args.mock_duration_s,
        mock_wave_off=args.mock_wave_off,
        mock_bad_signal=args.mock_bad_signal,
        mock_gap_after_s=args.mock_gap_after,
        min_rr_ms=args.min_rr_ms,
        max_rr_ms=args.max_rr_ms,
        noise_gate_ratio=args.noise_gate_ratio,
        disable_rr=args.disable_rr,
        wave_timeout_s=args.wave_timeout_s,
        no_peak_timeout_s=args.no_peak_timeout_s,
        hr_only_interval_s=args.hr_only_interval_s,
        peripheral=args.peripheral,
        server_name=args.server_name,
        adapter=args.adapter,
        with_battery=args.with_battery,
        rr_per_packet=args.rr_per_packet,
        stats_interval_s=args.stats_interval_s,
        reconnect_min_s=args.reconnect_min_s,
        reconnect_max_s=args.reconnect_max_s,
        duration_s=args.duration_s,
        dump_packets=args.dump_packets,
        log_level=args.log_level,
    )


def main(argv: Optional[Sequence[str]] = None) -> int:
    """CLI 入口。返回进程退出码。"""
    args = build_arg_parser().parse_args(argv)
    logging.basicConfig(
        level=getattr(logging, args.log_level, logging.INFO),
        format="%(asctime)s %(levelname)-7s %(name)-18s %(message)s",
        datefmt="%H:%M:%S",
    )
    cfg = config_from_args(args)
    LOG.info("启动 ER1 RR 桥 v%s：%s", __version__, cfg.as_dict())

    bridge = RrBridge(cfg)

    async def _runner() -> None:
        loop = asyncio.get_running_loop()
        for sig in (getattr(signal, "SIGINT", None), getattr(signal, "SIGTERM", None)):
            if sig is None:
                continue
            try:  # Windows 的 ProactorEventLoop 不支持 add_signal_handler
                loop.add_signal_handler(sig, bridge.request_stop)
            except (NotImplementedError, RuntimeError, ValueError):
                pass
        await bridge.run()

    try:
        asyncio.run(_runner())
    except KeyboardInterrupt:  # pragma: no cover - Ctrl-C 正常退出
        LOG.info("收到 KeyboardInterrupt，退出")
    except PeripheralUnavailableError as exc:  # pragma: no cover - 平台限制
        LOG.error("peripheral 不可用：%s", exc)
        return 2
    except CentralUnavailableError as exc:  # pragma: no cover - 平台限制
        LOG.error("central 不可用：%s", exc)
        return 2
    summary = bridge.summary()
    LOG.info("退出摘要：%s", summary)
    print(summary)
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
