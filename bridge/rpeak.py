"""125 Hz 心电波形 → R 峰 → 逐拍 RR 间期。

为什么不用设备给的 ``r_flag``
----------------------------
``RT_DATA`` 里的 ``sysFlag`` bit0 是"本窗口检出 R 波/结果有效"之类的**每秒 1 个**布尔位
（语义仍待 apk-static 确认），它的时间分辨率就是轮询窗口（≥200 ms，实测按 1 s 下发），
拿来算 RR 只能得到 1 s 级精度 ⇒ 对 HRV **完全不可用**。所以 RR 必须从 125 Hz 波形里自己算。
``r_flag``/``bad_signal``/``poor_signal`` 只用来做**质量门控与降级**。

算法（Pan–Tompkins 变体，只用 numpy + scipy）
--------------------------------------------
1. **5–25 Hz 带通**：Butterworth 3 阶、零相位 ``sosfiltfilt``。去掉基线漂移（<0.5 Hz）、
   T/P 波能量（<5 Hz）和工频干扰（>25 Hz 相对少，但带宽收窄后噪声更小）。
2. **微分 → 平方 → 120 ms 滑动平均**：得到 QRS 能量包络（Pan–Tompkins 的
   derivative-squared-integration 步）。
3. **包络上的局部极大**，最小间距 = ``min_rr_ms``（生理下限，默认 300 ms ⇒ 200 bpm）。
4. **自适应阈值**：``spki = percentile(env, 92)``、``npki = median(env)``，
   ``thr = npki + 0.25 * (spki - npki)``。这是 Pan–Tompkins 阈值公式
   ``THR = NPKI + 0.25*(SPKI-NPKI)`` 的**统计化改写**：不依赖"逐拍迭代历史"，
   因此同一段信号重复计算结果**完全一致**（可复现、好写单测），流式与离线走同一条代码路径。
5. **回查带通信号的局部极大**（±100 ms），再做**抛物线插值**得到亚采样 R 峰位置。
6. **RR 生理范围过滤**：``rr < min_rr_ms`` ⇒ 伪峰丢弃；``rr > max_rr_ms`` ⇒ 漏拍，
   该拍不输出 RR（但把基准峰推进过去，避免误差累积）。

精度与延迟（125 Hz 下）
-----------------------
* 采样间隔 **8 ms**；抛物线插值后 R 峰定位抖动典型 < 2 ms（合成数据实测）。
* RR 的主要误差来源是 8 ms 采样网格带来的量化；见 ``设计记录（未公开）``
  对 HRV（RMSSD）的影响估算。
* 流式检测延迟 ≈ ``post_context_ms``（默认 200 ms，等待 QRS 结束+阈值上下文）
  + 一个数据块到达时间（ER1 实测约 1 s/块）。

对外 API
--------
* :func:`detect_rpeaks` —— 离线整段检测（单测/回放/C 侧验收脚本用）
* :class:`RPeakDetector` —— 流式增量检测（``push`` 一块 125 Hz 样本，返回新 R 峰）
* :class:`RPeak` —— 单个 R 峰 + 它对应的 RR/瞬时心率
* :func:`hrv_metrics` —— RR 序列 → HRV 指标（验收时用来看桥的输出是否合理）
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from functools import lru_cache
from typing import List, Optional, Sequence, Tuple

import numpy as np

try:  # scipy 是硬依赖（滤波/找峰）；单独给出可读的报错，别让 import 栈看不懂
    from scipy import signal as _sig
except ImportError as exc:  # pragma: no cover - 环境问题
    raise ImportError(
        "bridge.rpeak 需要 scipy（带通滤波 + 找峰）。"
        "树莓派上 `pip install scipy`，本仓库里 `uv run python ...` 自带。"
    ) from exc

__all__ = [
    "DEFAULT_FS",
    "DEFAULT_NOISE_GATE_RATIO",
    "RPeak",
    "RPeakDetector",
    "DetectorStats",
    "detect_rpeaks",
    "signal_usable",
    "hrv_metrics",
    "rr_to_hr",
]

#: ER1 实时流采样率
DEFAULT_FS = 125.0

#: 带通下限/上限（Hz）
DEFAULT_BAND_LO = 5.0
DEFAULT_BAND_HI = 25.0

#: 带通阶数
DEFAULT_ORDER = 3

#: 微分平方后的滑动平均窗口（ms）
DEFAULT_INTEGRATION_MS = 120.0

#: 信号质量门：包络 99 分位 / 中位数 < 该比值 ⇒ 认为窗口里没有周期性 QRS（纯噪声/导联悬空），
#: 直接不产生任何 R 峰。实测：真实 ER1 心电 ≈10.2、合成干净心电 ≈460、0.15 mV 噪声下 ≈12.8；
#: 纯高斯噪声 ≈4.0–4.2。取 4.5 作为分界（与幅度尺度无关，ADC 或 mV 都成立）。
#: 门限触发时桥会自然退化到 HR-only（见 main.py 的 no_peak_timeout）。
DEFAULT_NOISE_GATE_RATIO = 4.5

#: 单测里的浮点容差（样本）
_EPS = 1e-9


# ---------------------------------------------------------------------------
# 数据结构
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class RPeak:
    """一个 R 峰（含它相对上一个 R 峰的 RR）。"""

    index: float                 #: 亚采样样本位置（相对所在信号/流起点）
    rr_ms: Optional[float] = None    #: 相对上一拍 RR（ms）；第一拍或漏拍时为 None
    hr_bpm: Optional[float] = None   #: 瞬时心率 = 60000/rr
    amp: float = 0.0             #: 带通信号在该点的幅度（信噪参考，非物理 mV）
    quality: float = 0.0         #: 0..1 质量分（包络峰相对噪声底的比值，仅用于日志/统计）

    @property
    def index_int(self) -> int:
        return int(round(self.index))

    def as_dict(self) -> dict:
        d = {"index": round(self.index, 3), "amp": round(self.amp, 4),
             "quality": round(self.quality, 3)}
        if self.rr_ms is not None:
            d["rr_ms"] = round(self.rr_ms, 2)
        if self.hr_bpm is not None:
            d["hr_bpm"] = round(self.hr_bpm, 1)
        return d


@dataclass
class DetectorStats:
    """流式检测器的累计统计（给日志/``--stats`` 用）。"""

    chunks: int = 0
    samples: int = 0
    peaks: int = 0
    rejected_short: int = 0      # RR 过短（伪峰）
    rejected_long: int = 0       # RR 过长（漏拍，未输出 RR）
    gaps: int = 0                # 数据不连续次数（重置检测器）
    resets: int = 0

    def as_dict(self) -> dict:
        return {
            "chunks": self.chunks,
            "samples": self.samples,
            "peaks": self.peaks,
            "rejected_short": self.rejected_short,
            "rejected_long": self.rejected_long,
            "gaps": self.gaps,
            "resets": self.resets,
        }


# ---------------------------------------------------------------------------
# 基础信号处理
# ---------------------------------------------------------------------------
@lru_cache(maxsize=8)
def _bandpass_sos(fs: float, lo: float, hi: float, order: int) -> np.ndarray:
    """缓存 Butterworth 带通 SOS 系数（流式每块都重建会白费 CPU）。"""
    nyq = fs / 2.0
    lo_n = max(1e-4, min(lo / nyq, 0.999))
    hi_n = max(lo_n + 1e-4, min(hi / nyq, 0.999))
    return np.asarray(_sig.butter(order, [lo_n, hi_n], btype="bandpass", output="sos"))


def bandpass(
    x: Sequence[float] | np.ndarray,
    fs: float = DEFAULT_FS,
    lo: float = DEFAULT_BAND_LO,
    hi: float = DEFAULT_BAND_HI,
    order: int = DEFAULT_ORDER,
) -> np.ndarray:
    """5–25 Hz 零相位带通。信号过短时原样返回（保持长度）。"""
    arr = np.asarray(x, dtype=np.float64)
    sos = _bandpass_sos(float(fs), float(lo), float(hi), int(order))
    # sosfiltfilt 的默认 padlen ≈ 3*(2*len(sos)+1) ≈ 39 样本；不够长就跳过滤波
    if arr.size < 3 * (2 * sos.shape[0] + 1):
        return arr.copy()
    return np.asarray(_sig.sosfiltfilt(sos, arr), dtype=np.float64)


def energy_envelope(
    bp: np.ndarray,
    fs: float = DEFAULT_FS,
    integration_ms: float = DEFAULT_INTEGRATION_MS,
) -> np.ndarray:
    """QRS 能量包络：微分 → 平方 → 滑动平均（长度不变）。"""
    bp = np.asarray(bp, dtype=np.float64)
    if bp.size == 0:
        return bp.copy()
    d = np.diff(bp, prepend=bp[:1])
    sq = d * d
    w = max(1, int(round(float(integration_ms) * fs / 1000.0)))
    if w <= 1 or sq.size < w:
        return sq
    kernel = np.ones(w, dtype=np.float64) / float(w)
    return np.convolve(sq, kernel, mode="same")


def adaptive_threshold(env: np.ndarray) -> float:
    """Pan–Tompkins 阈值的统计化实现（无状态、可复现）。"""
    env = np.asarray(env, dtype=np.float64)
    if env.size == 0:
        return 0.0
    med = float(np.median(env))
    spki = float(np.percentile(env, 92))
    npki = med
    thr = npki + 0.25 * (spki - npki)
    # 绝对下限：防止平坦/纯噪声段出现"相对阈值"过低导致的随机检出
    floor = max(float(np.percentile(env, 99)) * 0.02, 1e-12)
    return max(thr, floor)


def _parabolic_offset(y0: float, y1: float, y2: float) -> float:
    """三点抛物线顶点相对中点的偏移（样本，clamp 到 ±0.5）。"""
    den = y0 - 2.0 * y1 + y2
    if abs(den) < _EPS:
        return 0.0
    off = 0.5 * (y0 - y2) / den
    if not math.isfinite(off):
        return 0.0
    return float(max(-0.5, min(0.5, off)))


def signal_usable(env: np.ndarray, noise_gate_ratio: float = DEFAULT_NOISE_GATE_RATIO) -> bool:
    """包络的"峰/噪"分离度是否足够——不够就认为没有可用的周期性 QRS。

    这是纯噪声（导联悬空/电极脱落但设备没报错）下避免广播伪 RR 的关键一道门；
    它只看分布形状、与信号幅度无关，所以 mV 和 ADC 原始值都适用。
    """
    env = np.asarray(env, dtype=np.float64)
    if env.size < 16:
        return False
    med = float(np.median(env))
    p99 = float(np.percentile(env, 99))
    if med <= 0.0:
        return p99 > 0.0
    return (p99 / med) >= float(noise_gate_ratio)


def _find_peaks_core(
    bp: np.ndarray,
    env: np.ndarray,
    fs: float,
    min_rr_ms: float,
    search_ms: float = 100.0,
    noise_gate_ratio: float = DEFAULT_NOISE_GATE_RATIO,
) -> List[Tuple[float, float, float]]:
    """在窗口内找 R 峰。返回 ``[(亚采样 index, 带通幅度, 包络峰高), ...]``（按 index 升序）。"""
    if bp.size < 8 or env.size < 8:
        return []
    if not signal_usable(env, noise_gate_ratio):
        return []
    min_dist = max(1, int(round(float(min_rr_ms) * fs / 1000.0)))
    thr = adaptive_threshold(env)
    cand = _sig.find_peaks(env, distance=min_dist)[0]
    if cand.size == 0:
        return []
    heights = env[cand]

    # 1) 阈值筛选
    keep: List[Tuple[int, float]] = [
        (int(c), float(h)) for c, h in zip(cand, heights) if h > thr
    ]
    if not keep:
        return []
    # 2) 迭代去重：find_peaks(distance=) 已保证间距，这里兜底并保留幅值大的
    dedup: List[Tuple[int, float]] = []
    for c, h in keep:
        if dedup and (c - dedup[-1][0]) < min_dist:
            if h > dedup[-1][1]:
                dedup[-1] = (c, h)
        else:
            dedup.append((c, h))

    # 3) 回查带通信号局部极大 + 抛物线插值
    half = max(1, int(round(float(search_ms) * fs / 1000.0)))
    spki = float(np.percentile(env, 92)) or 1.0
    floor = float(np.median(env))
    out: List[Tuple[float, float, float]] = []
    for c, h in dedup:
        lo = max(0, c - half)
        hi = min(bp.size, c + half + 1)
        if hi <= lo:
            continue
        seg = bp[lo:hi]
        j = int(np.argmax(seg))
        idx = lo + j
        off = 0.0
        if 0 < idx < bp.size - 1:
            off = _parabolic_offset(float(bp[idx - 1]), float(bp[idx]), float(bp[idx + 1]))
        out.append((float(idx) + off, float(bp[idx]), float(h)))
    del floor, spki
    out.sort(key=lambda t: t[0])
    return out


# ---------------------------------------------------------------------------
# 离线检测
# ---------------------------------------------------------------------------
def detect_rpeaks(
    samples: Sequence[float] | np.ndarray,
    fs: float = DEFAULT_FS,
    *,
    min_rr_ms: float = 300.0,
    max_rr_ms: float = 2000.0,
    band_lo: float = DEFAULT_BAND_LO,
    band_hi: float = DEFAULT_BAND_HI,
    order: int = DEFAULT_ORDER,
    integration_ms: float = DEFAULT_INTEGRATION_MS,
    noise_gate_ratio: float = DEFAULT_NOISE_GATE_RATIO,
) -> List[RPeak]:
    """对一整段 125 Hz 心电做 R 峰检测，返回带 RR/瞬时心率的峰序列。

    :param samples: mV（或 ADC 原始值，算法对幅度尺度不敏感）
    :param fs: 采样率
    :param min_rr_ms: 生理最短 RR（更近的两个峰只留一个）
    :param max_rr_ms: 生理最长 RR（超过视为漏拍：该拍 ``rr_ms=None``）
    :param noise_gate_ratio: 信号质量门（见 :data:`DEFAULT_NOISE_GATE_RATIO`）
    """
    x = np.asarray(samples, dtype=np.float64)
    if x.size < 8:
        return []
    if not np.all(np.isfinite(x)):
        return []
    bp = bandpass(x, fs, band_lo, band_hi, order)
    env = energy_envelope(bp, fs, integration_ms)
    raw = _find_peaks_core(bp, env, fs, min_rr_ms, noise_gate_ratio=noise_gate_ratio)

    peaks: List[RPeak] = []
    prev_idx: Optional[float] = None
    spki = float(np.percentile(env, 92)) or 1.0
    for idx, amp, height in raw:
        quality = 0.0
        if spki > 0:
            quality = float(max(0.0, min(1.0, height / spki)))
        rr: Optional[float] = None
        hr: Optional[float] = None
        if prev_idx is not None:
            rr = (idx - prev_idx) / fs * 1000.0
            if rr < min_rr_ms:
                continue  # 伪峰：丢弃，不推进基准
            if rr > max_rr_ms:
                rr, hr = None, None  # 漏拍：保留峰但不输出 RR
            else:
                hr = rr_to_hr(rr)
        peaks.append(RPeak(index=idx, rr_ms=rr, hr_bpm=hr, amp=amp, quality=quality))
        prev_idx = idx
    return peaks


def rr_to_hr(rr_ms: float) -> float:
    """RR(ms) → 瞬时心率(bpm)。"""
    if rr_ms <= 0:
        return float("nan")
    return 60000.0 / float(rr_ms)


# ---------------------------------------------------------------------------
# 流式检测
# ---------------------------------------------------------------------------
class RPeakDetector:
    """流式 R 峰检测器：喂 125 Hz 样本块，吐出**新** R 峰（含 RR）。

    设计要点：

    * 内部保留最近 ``buffer_ms``（默认 6 s）的原始样本，每来一块就**在窗口上重算**一遍检测。
      ER1 只会以 1 s/块（或 200 ms/块）的节奏喂数据，重算 1–6 s 的 125 Hz 信号代价可忽略
      （几百个点），换来"滤波无边缘伪影、流式与离线结果一致"。
    * 只输出**绝对位置 > 上一个已输出峰 + min_rr** 的峰 ⇒ 不会重复输出。
    * 只输出**末尾已有 ``post_context_ms``（默认 200 ms）上下文**的峰 ⇒ 避免 QRS 还没结束就下结论；
      代价是每拍固定 +200 ms 延迟。
    * ``mark_gap()``：数据断流/样本序号跳变时调用，清空状态（重连/设备丢包后不会用错基准算 RR）。
    * 无效样本（``0x7FFF`` 哨兵被调用方转成 NaN）也会触发一次重置。
    """

    def __init__(
        self,
        fs: float = DEFAULT_FS,
        *,
        min_rr_ms: float = 300.0,
        max_rr_ms: float = 2000.0,
        band_lo: float = DEFAULT_BAND_LO,
        band_hi: float = DEFAULT_BAND_HI,
        order: int = DEFAULT_ORDER,
        integration_ms: float = DEFAULT_INTEGRATION_MS,
        post_context_ms: float = 200.0,
        pre_context_ms: float = 600.0,
        buffer_ms: float = 6000.0,
        min_window_ms: float = 400.0,
        noise_gate_ratio: float = DEFAULT_NOISE_GATE_RATIO,
    ) -> None:
        self.fs = float(fs)
        self.min_rr_ms = float(min_rr_ms)
        self.max_rr_ms = float(max_rr_ms)
        self.band_lo = float(band_lo)
        self.band_hi = float(band_hi)
        self.order = int(order)
        self.integration_ms = float(integration_ms)
        self.noise_gate_ratio = float(noise_gate_ratio)
        self.post_ctx = int(round(post_context_ms * self.fs / 1000.0))
        self.pre_ctx = int(round(pre_context_ms * self.fs / 1000.0))
        self.buffer_samples = max(self.pre_ctx + self.post_ctx,
                                  int(round(buffer_ms * self.fs / 1000.0)))
        self.min_window = max(8, int(round(min_window_ms * self.fs / 1000.0)))
        self.min_dist = max(1, int(round(self.min_rr_ms * self.fs / 1000.0)))
        self.stats = DetectorStats()
        self._buf = np.empty(0, dtype=np.float64)
        self._buf_start = 0            #: _buf[0] 的绝对样本序号
        self._last_emit: Optional[float] = None   #: 上一个已输出峰（绝对亚采样序号）
        self._spki: Optional[float] = None

    # -- 状态 -------------------------------------------------------------
    @property
    def abs_next_index(self) -> int:
        """下一个将被喂入的样本的绝对序号。"""
        return self._buf_start + self._buf.size

    def reset(self) -> None:
        """清空全部状态（断线/序号跳变/无效样本后调用）。"""
        self._buf = np.empty(0, dtype=np.float64)
        self._buf_start = 0
        self._last_emit = None
        self._spki = None
        self.stats.resets += 1

    def mark_gap(self, reason: str = "") -> None:
        """标记数据不连续（参数会记录到统计里）。"""
        del reason
        self.stats.gaps += 1
        self.reset()

    # -- 主入口 -----------------------------------------------------------
    def push(self, samples: Sequence[float] | np.ndarray) -> List[RPeak]:
        """喂一块 125 Hz 样本（mV/ADC 均可），返回这一块新检测到的 R 峰。"""
        x = np.asarray(samples, dtype=np.float64).reshape(-1)
        self.stats.chunks += 1
        self.stats.samples += int(x.size)
        if x.size == 0:
            return []
        if not np.all(np.isfinite(x)):
            # 设备用 0x7FFF 表示无效/间隙（见 er1_central 的转换），整块作废并重置
            self.reset()
            return []

        self._buf = np.concatenate([self._buf, x])
        abs_end = self._buf_start + self._buf.size      # 下一个样本序号
        now_abs = abs_end - 1

        # 搜索窗口：从 last_emit 前 pre_ctx 开始（给滤波和阈值留上下文）
        if self._last_emit is None:
            w0_abs = self._buf_start
        else:
            w0_abs = max(self._buf_start, int(math.floor(self._last_emit)) - self.pre_ctx)
        window = self._buf[w0_abs - self._buf_start:]
        if window.size < self.min_window:
            self._trim()
            return []

        bp = bandpass(window, self.fs, self.band_lo, self.band_hi, self.order)
        env = energy_envelope(bp, self.fs, self.integration_ms)
        raw = _find_peaks_core(bp, env, self.fs, self.min_rr_ms,
                               noise_gate_ratio=self.noise_gate_ratio)
        if raw and self._spki is None:
            self._spki = float(np.percentile(env, 92)) or None

        peaks: List[RPeak] = []
        for win_idx, amp, height in raw:
            abs_idx = float(w0_abs) + win_idx
            # 1) 必须晚于上一个已输出峰至少 min_rr（生理下限；同时天然去重）
            if self._last_emit is not None:
                if abs_idx < self._last_emit + self.min_dist:
                    continue
            # 2) 必须已经有 post_context 的后续样本（否则等下一块再判）
            if abs_idx > now_abs - self.post_ctx:
                continue

            rr: Optional[float] = None
            hr: Optional[float] = None
            if self._last_emit is not None:
                rr = (abs_idx - self._last_emit) / self.fs * 1000.0
                if rr < self.min_rr_ms:
                    self.stats.rejected_short += 1
                    continue
                if rr > self.max_rr_ms:
                    self.stats.rejected_long += 1
                    rr, hr = None, None
                else:
                    hr = rr_to_hr(rr)

            quality = 0.0
            if self._spki:
                quality = float(max(0.0, min(1.0, height / self._spki)))
            peaks.append(RPeak(index=abs_idx, rr_ms=rr, hr_bpm=hr, amp=amp, quality=quality))
            self._last_emit = abs_idx
            self.stats.peaks += 1

        self._trim()
        return peaks

    # -- 内部 -------------------------------------------------------------
    def _trim(self) -> None:
        """裁剪缓冲区，只保留 ``buffer_samples``，并保证 last_emit 前的上下文还在。"""
        abs_end = self._buf_start + self._buf.size
        keep_from = max(self._buf_start, abs_end - self.buffer_samples)
        if self._last_emit is not None:
            ctx_from = int(math.floor(self._last_emit)) - self.pre_ctx
            # 上下文比 buffer 还早时以 buffer 为界（极端情况下接受一次重建）
            keep_from = max(self._buf_start, min(keep_from, ctx_from))
        if keep_from <= self._buf_start:
            return
        cut = keep_from - self._buf_start
        self._buf = self._buf[cut:]
        self._buf_start = keep_from


# ---------------------------------------------------------------------------
# HRV 指标（验收/日志用）
# ---------------------------------------------------------------------------
def hrv_metrics(rr_ms: Sequence[float] | np.ndarray) -> dict:
    """RR 序列 → 常用 HRV 指标。

    这里只实现**时域**指标（不依赖 R 峰精确形态、对 125 Hz 量化最不敏感）：
    ``mean_hr_bpm / mean_rr_ms / sdnn_ms / rmssd_ms / pnn50 / n``。
    频域（LF/HF）需要 ≥2 min 且 RR 间隔均匀，桥刚跑起来时无意义，不在这里做。
    """
    rr = np.asarray([r for r in rr_ms if r is not None and math.isfinite(r)],
                    dtype=np.float64)
    n = int(rr.size)
    if n == 0:
        return {"n": 0, "mean_hr_bpm": float("nan"), "mean_rr_ms": float("nan"),
                "sdnn_ms": float("nan"), "rmssd_ms": float("nan"), "pnn50": float("nan")}
    mean_rr = float(np.mean(rr))
    out = {
        "n": n,
        "mean_hr_bpm": 60000.0 / mean_rr if mean_rr > 0 else float("nan"),
        "mean_rr_ms": mean_rr,
        "sdnn_ms": float(np.std(rr, ddof=1)) if n > 1 else float("nan"),
        "rmssd_ms": float("nan"),
        "pnn50": float("nan"),
    }
    if n > 1:
        diff = np.diff(rr)
        out["rmssd_ms"] = float(np.sqrt(np.mean(diff * diff)))
        out["pnn50"] = float(np.mean(np.abs(diff) > 50.0)) if n > 1 else float("nan")
    return out


if __name__ == "__main__":  # pragma: no cover - 手工自检
    from .synth_ecg import synth_ecg

    for bpm, hrv in ((60.0, 0.0), (85.0, 40.0)):
        ecg = synth_ecg(duration_s=20.0, bpm=bpm, hrv_ms=hrv, seed=1)
        peaks = detect_rpeaks(ecg.samples, ecg.fs)
        rr = [p.rr_ms for p in peaks if p.rr_ms]
        print(f"bpm={bpm} hrv={hrv}  真值拍数={len(ecg.r_peak_times_ms)} 检出={len(peaks)}")
        print("  hrv_metrics:", {k: (round(v, 2) if isinstance(v, float) else v)
                                  for k, v in hrv_metrics(rr).items()})
        print("  真值 RR 均值:", round(float(np.mean(ecg.truth_rr_ms())), 2))
