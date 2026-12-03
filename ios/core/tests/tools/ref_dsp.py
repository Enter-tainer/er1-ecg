"""DSP 参考实现（纯 numpy 手写，不调用 scipy 的滤波/找峰）——用于验证我对
scipy.signal 内部算法的理解，之后逐行移植到 C。

目的：bridge/rpeak.py 依赖 scipy.signal.butter / sosfiltfilt / find_peaks，
C 版没有 scipy，必须**自己实现同样的数值**。这个脚本把每个环节与 scipy 逐值比对，
确认全部一致（bit-exact 或 ~1e-16）后，再把数学搬到 C。

用法：
    python ios/core/tests/tools/ref_dsp.py
"""

from __future__ import annotations

import math
import sys

import numpy as np
from scipy import signal as sig


# ---------------------------------------------------------------------------
# 1. butter(3, [lo, hi], 'bandpass', output='sos') 的设计流程
# ---------------------------------------------------------------------------
def _buttap(N: int):
    """模拟低通原型（scipy buttap）：p = -exp(1j*pi*m/(2N))，k=1。"""
    z = np.array([], dtype=np.float64)
    m = np.arange(-N + 1, N, 2, dtype=np.float64)
    p = -np.exp(1j * np.pi * m / (2 * N))
    return z, p, 1.0


def _lp2bp_zpk(z, p, k, wo, bw):
    """scipy lp2bp_zpk。"""
    degree = p.shape[0] - z.shape[0]
    z_lp = z * bw / 2
    p_lp = p * bw / 2
    z_lp = z_lp.astype(np.complex128)
    p_lp = p_lp.astype(np.complex128)
    z_bp = np.concatenate((z_lp + np.sqrt(z_lp ** 2 - wo ** 2),
                           z_lp - np.sqrt(z_lp ** 2 - wo ** 2)))
    p_bp = np.concatenate((p_lp + np.sqrt(p_lp ** 2 - wo ** 2),
                           p_lp - np.sqrt(p_lp ** 2 - wo ** 2)))
    z_bp = np.concatenate((z_bp, np.zeros(degree)))
    k_bp = k * bw ** degree
    return z_bp, p_bp, k_bp


def _bilinear_zpk(z, p, k, fs):
    """scipy bilinear_zpk（fs=2.0 → fs2=4.0）。"""
    degree = p.shape[0] - z.shape[0]
    fs2 = 2.0 * fs
    z_z = (fs2 + z) / (fs2 - z)
    p_z = (fs2 + p) / (fs2 - p)
    z_z = np.concatenate((z_z, -np.ones(degree)))
    k_z = k * np.real(np.prod(fs2 - z) / np.prod(fs2 - p))
    return z_z, p_z, k_z


def _single_zpksos(z, p, k):
    """scipy _single_zpksos：复数根对 → 实数二阶节系数 b/a。"""
    b = np.real(k * np.poly(z)) if len(z) else np.array([k], dtype=np.float64)
    a = np.real(np.poly(p)) if len(p) else np.array([1.0])
    sos = np.zeros(6)
    sos[3 - len(b):3] = b
    sos[6 - len(a):6] = a
    return sos


def my_butter_bandpass_sos(order: int, wn) -> np.ndarray:
    """butter(order, wn, btype='bandpass', output='sos')，fs 默认 2（归一化）。"""
    wn = np.asarray(wn, dtype=np.float64)
    z, p, k = _buttap(order)
    # prewarp（digital, fs=2.0）
    warped = 4.0 * np.tan(np.pi * wn / 2.0)
    bw = warped[1] - warped[0]
    wo = math.sqrt(warped[0] * warped[1])
    z, p, k = _lp2bp_zpk(z, p, k, wo, bw)
    z, p, k = _bilinear_zpk(z, p, k, 2.0)
    # zpk2sos：这里只处理 order=3 bandpass 这一种结构（6 极点 / 6 零点）
    return _zpk2sos_nearest(z, p, k)


def _cplxreal(z, tol=None):
    """scipy _cplxreal：拆出复共轭对（返回正虚部那半）与实数部分。"""
    z = np.atleast_1d(np.asarray(z, dtype=np.complex128))
    if z.size == 0:
        return np.array([], dtype=np.complex128), np.array([], dtype=np.float64)
    if tol is None:
        tol = 100 * np.finfo(np.float64).eps
    z = z[np.lexsort((np.abs(z.imag), z.real))]
    real_indices = np.abs(z.imag) <= tol * np.abs(z)
    zr = z[real_indices].real
    if len(zr) == len(z):
        return np.array([], dtype=np.complex128), zr
    z = z[~real_indices]
    zp = z[z.imag > 0]
    zn = z[z.imag < 0]
    assert len(zp) == len(zn), "no matching conjugate"
    same_real = np.diff(zp.real) <= tol * np.abs(zp[:-1])
    diffs = np.diff(np.concatenate(([0], same_real, [0])))
    run_starts = np.nonzero(diffs > 0)[0]
    run_stops = np.nonzero(diffs < 0)[0]
    for i in range(len(run_starts)):
        start, stop = run_starts[i], run_stops[i] + 1
        for chunk in (zp[start:stop], zn[start:stop]):
            chunk[...] = chunk[np.lexsort([np.abs(chunk.imag)])]
    assert not np.any(np.abs(zp - zn.conj()) > tol * np.abs(zn)), "bad conjugate"
    zc = (zp + zn.conj()) / 2
    return zc, zr


def _nearest_real_complex_idx(fro, to, which):
    order = np.argsort(np.abs(fro - to))
    if which == "any":
        return order[0]
    mask = np.isreal(fro[order])
    if which == "complex":
        mask = ~mask
    return order[np.nonzero(mask)[0][0]]


def _zpk2sos_nearest(z, p, k):
    """scipy zpk2sos(pairing='nearest') 的逐行翻译。"""
    z, p = np.asarray(z), np.asarray(p)
    k = np.asarray(k)
    pairing = "nearest"
    p = np.concatenate((p, np.zeros(max(len(z) - len(p), 0))))
    z = np.concatenate((z, np.zeros(max(len(p) - len(z), 0))))
    n_sections = (max(len(p), len(z)) + 1) // 2
    if len(p) % 2 == 1:
        p = np.concatenate((p, [0.0]))
        z = np.concatenate((z, [0.0]))
    assert len(p) == len(z)
    zc, zr = _cplxreal(z)
    pc, pr = _cplxreal(p)
    z = np.concatenate((zc, zr)) if len(zc) else zr.copy()
    p = np.concatenate((pc, pr)) if len(pc) else pr.copy()
    k = float(np.real(k))

    def idx_worst(p):
        return int(np.argmin(np.abs(1 - np.abs(p))))

    sos = np.zeros((n_sections, 6))
    for si in range(n_sections - 1, -1, -1):
        p1_idx = idx_worst(p)
        p1 = p[p1_idx]
        p = np.delete(p, p1_idx)
        if np.isreal(p1) and np.isreal(p).sum() == 0:
            # 特殊情形 1：最后一个实极点
            if len(z) > 0:
                z1_idx = _nearest_real_complex_idx(z, p1, "real")
                z1 = z[z1_idx]
                z = np.delete(z, z1_idx)
                sos[si] = _single_zpksos([z1], [p1], 1)
            else:
                sos[si] = _single_zpksos([], [p1], 1)
        elif (len(p) + 1 == len(z) and not np.isreal(p1)
              and np.isreal(p).sum() == 1 and np.isreal(z).sum() == 1):
            z1_idx = _nearest_real_complex_idx(z, p1, "complex")
            z1 = z[z1_idx]
            z = np.delete(z, z1_idx)
            sos[si] = _single_zpksos([z1, z1.conj()], [p1, p1.conj()], 1)
        else:
            if np.isreal(p1):
                prealidx = np.flatnonzero(np.isreal(p))
                p2_idx = prealidx[idx_worst(p[prealidx])]
                p2 = p[p2_idx]
                p = np.delete(p, p2_idx)
            else:
                p2 = p1.conj()
            if len(z) > 0:
                z1_idx = _nearest_real_complex_idx(z, p1, "any")
                z1 = z[z1_idx]
                z = np.delete(z, z1_idx)
                if not np.isreal(z1):
                    sos[si] = _single_zpksos([z1, z1.conj()], [p1, p2], 1)
                else:
                    if len(z) > 0:
                        z2_idx = _nearest_real_complex_idx(z, p1, "real")
                        z2 = z[z2_idx]
                        z = np.delete(z, z2_idx)
                        sos[si] = _single_zpksos([z1, z2], [p1, p2], 1)
                    else:
                        sos[si] = _single_zpksos([z1], [p1, p2], 1)
            else:
                sos[si] = _single_zpksos([], [p1, p2], 1)
    sos[0][:3] *= k
    return sos


# ---------------------------------------------------------------------------
# 2. sosfilt / sosfilt_zi / sosfiltfilt
# ---------------------------------------------------------------------------
def my_sosfilt_zi(sos):
    n_sections = sos.shape[0]
    zi = np.empty((n_sections, 2))
    scale = 1.0
    for section in range(n_sections):
        b = sos[section, :3]
        a = sos[section, 3:]
        # lfilter_zi
        y_inf = np.sum(b) / np.sum(a)
        z = np.flip(np.cumsum(np.flip(b - y_inf * a)))[1:]
        zi[section] = scale * z
        scale *= np.sum(b) / np.sum(a)
    return zi


def my_sosfilt(sos, x, zi):
    """直接 II 转置（DF2T），逐样本逐节——与 scipy 的 C 循环同序。"""
    n_sections = sos.shape[0]
    x = np.asarray(x, dtype=np.float64)
    z = np.array(zi, dtype=np.float64, copy=True)
    y = np.empty_like(x)
    for i in range(x.size):
        v = x[i]
        for s in range(n_sections):
            b0, b1, b2, _a0, a1, a2 = sos[s]
            z0, z1 = z[s, 0], z[s, 1]
            out = b0 * v + z0
            z[s, 0] = b1 * v - a1 * out + z1
            z[s, 1] = b2 * v - a2 * out
            v = out
        y[i] = v
    return y, z


def my_sosfiltfilt(sos, x):
    """scipy sosfiltfilt(padtype='odd', padlen=None) 的逐行翻译。"""
    x = np.asarray(x, dtype=np.float64)
    n_sections = sos.shape[0]
    ntaps = 2 * n_sections + 1
    ntaps -= min(int((sos[:, 2] == 0).sum()), int((sos[:, 5] == 0).sum()))
    edge = ntaps * 3
    if x.size <= edge:
        raise ValueError("x too short for sosfiltfilt")
    # odd_ext
    n = edge
    left_end = x[0:1]
    left_ext = x[n:0:-1]
    right_end = x[-1:]
    right_ext = x[-2:-(n + 2):-1]
    ext = np.concatenate((2 * left_end - left_ext, x, 2 * right_end - right_ext))
    zi = my_sosfilt_zi(sos)
    y, _ = my_sosfilt(sos, ext, zi * ext[0])
    y, _ = my_sosfilt(sos, y[::-1], zi * y[-1])
    y = y[::-1]
    return y[edge:-edge]


# ---------------------------------------------------------------------------
# 3. numpy 语义：convolve(same) / percentile(linear) / median
# ---------------------------------------------------------------------------
def my_convolve_same_box(sq, w):
    """np.convolve(sq, ones(w)/w, mode='same')，w 为奇数（居中窗口）。"""
    n = sq.size
    out = np.empty(n)
    half = (w - 1) // 2
    for i in range(n):
        acc = 0.0
        for j in range(w):
            k = i + half - j          # 与 numpy full 卷积的求和顺序一致（j 递增）
            if 0 <= k < n:
                acc += sq[k]
        out[i] = acc / w
    return out


def _lerp(a, b, t):
    """numpy _lerp：t>=0.5 时用 b-(b-a)*(1-t)，否则 a+(b-a)*t。"""
    diff = b - a
    return b - diff * (1.0 - t) if t >= 0.5 else a + diff * t


def my_percentile(x, q):
    """np.percentile(x, q, method='linear')。"""
    a = np.sort(np.asarray(x, dtype=np.float64), kind="stable")
    n = a.size
    if n == 0:
        return float("nan")
    idx = q / 100.0 * (n - 1)
    lo = int(math.floor(idx))
    hi = min(lo + 1, n - 1)
    w = idx - lo
    if lo == hi:
        return float(a[lo])
    return float(_lerp(a[lo], a[hi], w))


def my_median(x):
    a = np.sort(np.asarray(x, dtype=np.float64), kind="stable")
    n = a.size
    if n == 0:
        return float("nan")
    if n % 2 == 1:
        return float(a[(n - 1) // 2])
    i = n // 2
    return float((a[i - 1] + a[i]) / 2.0)


# ---------------------------------------------------------------------------
# 4. find_peaks(x, distance) —— _local_maxima_1d + _select_by_peak_distance
# ---------------------------------------------------------------------------
def my_local_maxima_1d(x):
    """scipy _local_maxima_1d：严格局部极大，平台取中点。"""
    x = np.asarray(x, dtype=np.float64)
    n = x.size
    mids = []
    if n < 3:
        return np.array([], dtype=np.intp)
    i = 1
    i_max = n - 1
    while i < i_max:
        if x[i - 1] < x[i]:
            i_ahead = i + 1
            while i_ahead < i_max and x[i_ahead] == x[i]:
                i_ahead += 1
            if x[i_ahead] < x[i]:
                mids.append((i + i_ahead - 1) // 2)
                i = i_ahead
            # 注意：非极大值（还在上升沿）时**不能**跳 i_ahead，只能 +1；
            # 否则会按奇偶跳过紧随其后的真峰（这是 C 版漏检 20% 的根因）。
        i += 1
    return np.array(mids, dtype=np.intp)


def my_select_by_peak_distance(peaks, priority, distance):
    """scipy _select_by_peak_distance：按优先级从高到低，去掉距离内的低优先峰。"""
    peaks = np.asarray(peaks, dtype=np.intp)
    priority = np.asarray(priority, dtype=np.float64)
    n = peaks.size
    keep = np.ones(n, dtype=bool)
    mindist = int(math.ceil(distance))
    order = np.argsort(priority, kind="mergesort")
    for i in range(n - 1, -1, -1):
        k = order[i]
        if not keep[k]:
            continue
        j = k - 1
        while j >= 0 and (peaks[k] - peaks[j]) < mindist:
            keep[j] = False
            j -= 1
        j = k + 1
        while j < n and (peaks[j] - peaks[k]) < mindist:
            keep[j] = False
            j += 1
    return keep


def my_find_peaks(x, distance=None):
    x = np.asarray(x, dtype=np.float64)
    peaks = my_local_maxima_1d(x)
    if distance is not None:
        keep = my_select_by_peak_distance(peaks, x[peaks], distance)
        peaks = peaks[keep]
    return peaks


# ---------------------------------------------------------------------------
# 5. bridge/rpeak.py 各步骤的等价实现
# ---------------------------------------------------------------------------
def my_bandpass(x, fs=125.0, lo=5.0, hi=25.0, order=3):
    nyq = fs / 2.0
    lo_n = max(1e-4, min(lo / nyq, 0.999))
    hi_n = max(lo_n + 1e-4, min(hi / nyq, 0.999))
    sos = my_butter_bandpass_sos(order, [lo_n, hi_n])
    arr = np.asarray(x, dtype=np.float64)
    if arr.size < 3 * (2 * sos.shape[0] + 1):
        return arr.copy()
    return my_sosfiltfilt(sos, arr)


def my_energy_envelope(bp, fs=125.0, integration_ms=120.0):
    bp = np.asarray(bp, dtype=np.float64)
    if bp.size == 0:
        return bp.copy()
    d = np.diff(bp, prepend=bp[:1])
    sq = d * d
    w = max(1, int(round(integration_ms * fs / 1000.0)))
    if w <= 1 or sq.size < w:
        return sq
    return my_convolve_same_box(sq, w)


def my_adaptive_threshold(env):
    env = np.asarray(env, dtype=np.float64)
    if env.size == 0:
        return 0.0
    med = my_median(env)
    spki = my_percentile(env, 92)
    npki = med
    thr = npki + 0.25 * (spki - npki)
    floor = max(my_percentile(env, 99) * 0.02, 1e-12)
    return max(thr, floor)


def my_signal_usable(env, ratio=4.5):
    env = np.asarray(env, dtype=np.float64)
    if env.size < 16:
        return False
    med = my_median(env)
    p99 = my_percentile(env, 99)
    if med <= 0.0:
        return p99 > 0.0
    return (p99 / med) >= ratio


def my_parabolic_offset(y0, y1, y2):
    den = y0 - 2.0 * y1 + y2
    if abs(den) < 1e-9:
        return 0.0
    off = 0.5 * (y0 - y2) / den
    if not math.isfinite(off):
        return 0.0
    return float(max(-0.5, min(0.5, off)))


def my_find_peaks_core(bp, env, fs, min_rr_ms, search_ms=100.0, ratio=4.5):
    if bp.size < 8 or env.size < 8:
        return []
    if not my_signal_usable(env, ratio):
        return []
    min_dist = max(1, int(round(min_rr_ms * fs / 1000.0)))
    thr = my_adaptive_threshold(env)
    cand = my_find_peaks(env, distance=min_dist)
    if cand.size == 0:
        return []
    heights = env[cand]
    keep = [(int(c), float(h)) for c, h in zip(cand, heights) if h > thr]
    if not keep:
        return []
    dedup = []
    for c, h in keep:
        if dedup and (c - dedup[-1][0]) < min_dist:
            if h > dedup[-1][1]:
                dedup[-1] = (c, h)
        else:
            dedup.append((c, h))
    half = max(1, int(round(search_ms * fs / 1000.0)))
    out = []
    for c, _h in dedup:
        lo = max(0, c - half)
        hi = min(bp.size, c + half + 1)
        if hi <= lo:
            continue
        seg = bp[lo:hi]
        j = int(np.argmax(seg))
        idx = lo + j
        off = 0.0
        if 0 < idx < bp.size - 1:
            off = my_parabolic_offset(float(bp[idx - 1]), float(bp[idx]), float(bp[idx + 1]))
        out.append((float(idx) + off, float(bp[idx]), float(env[c]) if False else 0.0))
    # height 不重要（只用于 quality），这里返回 (idx, amp)
    out.sort(key=lambda t: t[0])
    return out


# ---------------------------------------------------------------------------
# 自检：每步与 scipy / bridge.rpeak 对比
# ---------------------------------------------------------------------------
def _maxdiff(a, b):
    a = np.asarray(a, dtype=np.float64)
    b = np.asarray(b, dtype=np.float64)
    if a.shape != b.shape:
        return float("inf"), f"shape {a.shape} != {b.shape}"
    if a.size == 0:
        return 0.0, "empty"
    d = np.max(np.abs(a - b))
    return float(d), f"maxdiff={d:.3e} n={a.size}"


def main() -> int:
    rng = np.random.default_rng(0)
    fails = 0

    # (1) SOS 系数
    sos_scipy = sig.butter(3, [5 / 62.5, 25 / 62.5], btype="bandpass", output="sos")
    sos_mine = my_butter_bandpass_sos(3, [5 / 62.5, 25 / 62.5])
    d, msg = _maxdiff(sos_scipy, sos_mine)
    print(f"[1] butter SOS          {msg}   {'OK' if d < 1e-15 else 'FAIL'}")
    fails += d >= 1e-15

    # (2) sosfilt_zi
    zi_s = sig.sosfilt_zi(sos_scipy)
    zi_m = my_sosfilt_zi(sos_mine)
    d, msg = _maxdiff(zi_s, zi_m)
    print(f"[2] sosfilt_zi          {msg}   {'OK' if d < 1e-15 else 'FAIL'}")
    fails += d >= 1e-15

    # (3) sosfilt（带 zi）
    x = rng.normal(0, 1, 500)
    y_s = sig.sosfilt(sos_scipy, x, zi=zi_s * x[0])[0]
    y_m, _ = my_sosfilt(sos_mine, x, zi_m * x[0])
    d, msg = _maxdiff(y_s, y_m)
    print(f"[3] sosfilt             {msg}   {'OK' if d < 1e-15 else 'FAIL'}")
    fails += d >= 1e-15

    # (4) sosfiltfilt（真实/随机/合成多种长度）
    from bridge.synth_ecg import synth_ecg
    import er1lib as E
    real = np.asarray(E.parse_ecg_text(
        open("er1lib/samples/real_R20210930114104_t10s25s.txt", encoding="utf-8").read()
    ).samples, dtype=np.float64)
    cases = {
        "synth60": synth_ecg(duration_s=20.0, bpm=60.0, seed=3).samples,
        "real": real,
        "noise": rng.normal(0, 0.3, 1250),
        "short50": rng.normal(0, 1, 50),
    }
    for name, xx in cases.items():
        ys = sig.sosfiltfilt(sos_scipy, xx)
        ym = my_sosfiltfilt(sos_mine, xx)
        d, msg = _maxdiff(ys, ym)
        print(f"[4] sosfiltfilt {name:8s} {msg}   {'OK' if d < 1e-14 else 'FAIL'}")
        fails += d >= 1e-14

    # (5) convolve(same) 与 percentile/median
    sq = rng.random(200)
    for w in (3, 15, 31):
        a = np.convolve(sq, np.ones(w) / w, mode="same")
        b = my_convolve_same_box(sq, w)
        d, msg = _maxdiff(a, b)
        print(f"[5] convolve same w={w:<3d} {msg}   {'OK' if d < 1e-16 else 'FAIL'}")
        fails += d >= 1e-16
    for q in (50, 92, 99):
        a = np.percentile(sq, q)
        b = my_percentile(sq, q)
        rel = abs(a - b) / max(abs(a), 1e-300)
        print(f"[5] percentile {q:<3d}     absdiff={abs(a-b):.3e} rel={rel:.3e} "
              f"  {'OK' if rel < 1e-15 else 'FAIL'}")
        fails += rel >= 1e-15
    a = np.median(sq)
    b = my_median(sq)
    print(f"[5] median             absdiff={abs(a-b):.3e}   {'OK' if abs(a-b) < 1e-16 else 'FAIL'}")
    fails += abs(a - b) >= 1e-16

    # (6) find_peaks(x, distance) —— 随机 + 平台 + 并列值
    tests = []
    for _ in range(30):
        n = int(rng.integers(8, 300))
        tests.append(rng.normal(0, 1, n))
        tests.append(rng.integers(0, 4, n).astype(float))          # 大量平台/并列
        tests.append(np.round(rng.normal(0, 2, n) * 2) / 2)        # 半整数并列
    bad = 0
    total = 0
    for xx in tests:
        for dist in (1, 2, 5, 38):
            pa = sig.find_peaks(xx, distance=dist)[0]
            pb = my_find_peaks(xx, distance=dist)
            total += 1
            if not np.array_equal(pa, pb):
                bad += 1
                if bad <= 3:
                    print(f"    find_peaks MISMATCH n={xx.size} dist={dist}: "
                          f"scipy={pa[:12]} mine={pb[:12]}")
    print(f"[6] find_peaks         {total - bad}/{total} 完全一致   "
          f"{'OK' if bad == 0 else 'FAIL'}")
    fails += bad != 0

    # (7) 完整链路：bridge.rpeak 的 bandpass/envelope/threshold/usable/core
    from bridge import rpeak as R
    for name, xx in cases.items():
        if xx.size < 22:
            continue
        bp_s = R.bandpass(xx, 125.0)
        bp_m = my_bandpass(xx, 125.0)
        d1, m1 = _maxdiff(bp_s, bp_m)
        env_s = R.energy_envelope(bp_s, 125.0)
        env_m = my_energy_envelope(bp_m, 125.0)
        d2, m2 = _maxdiff(env_s, env_m)
        t_s = R.adaptive_threshold(env_s)
        t_m = my_adaptive_threshold(env_m)
        u_s = R.signal_usable(env_s)
        u_m = my_signal_usable(env_m)
        print(f"[7] {name:8s} bp {d1:.2e} env {d2:.2e} thr {t_s:.9g}/{t_m:.9g} "
              f"usable {u_s}/{u_m}")
        fails += (d1 >= 1e-14) + (d2 >= 1e-13) + (abs(t_s - t_m) > 1e-12 * max(abs(t_s), 1)) + (u_s != u_m)

    # (8) 峰值集合（含亚采样插值）对比
    for name, xx in cases.items():
        if xx.size < 22:
            continue
        bp = R.bandpass(xx, 125.0)
        env = R.energy_envelope(bp, 125.0)
        ra = R._find_peaks_core(bp, env, 125.0, 300.0)
        mine = my_find_peaks_core(bp, env, 125.0, 300.0)
        ok = len(ra) == len(mine) and all(
            abs(a[0] - b[0]) < 1e-9 and abs(a[1] - b[1]) < 1e-9 for a, b in zip(ra, mine))
        print(f"[8] peaks {name:8s} scipy={len(ra)} mine={len(mine)}   "
              f"{'OK' if ok else 'FAIL'}")
        fails += not ok

    print()
    print("RESULT:", "ALL OK" if fails == 0 else f"{fails} FAILURES")
    return 0 if fails == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
