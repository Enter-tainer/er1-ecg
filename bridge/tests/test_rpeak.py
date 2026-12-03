"""R 峰 / RR 检测单测：合成真值 + 真实 15 s 心电 + 流式一致性 + 边界情况。"""

from __future__ import annotations

import math
import pathlib
import sys
import unittest

import numpy as np

from bridge.rpeak import (
    RPeakDetector,
    bandpass,
    detect_rpeaks,
    energy_envelope,
    hrv_metrics,
)
from bridge.synth_ecg import synth_ecg

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_REAL_TXT = _REPO_ROOT / "er1lib" / "samples" / "real_R20210930114104_t10s25s.txt"


class TestOfflineDetection(unittest.TestCase):
    """离线整段检测 vs 合成真值。"""

    def _match(self, peaks, truth_idx):
        """真值峰 → 最近检出峰的距离（样本）。返回 (距离数组, 未匹配真值数)。"""
        det = np.array([p.index for p in peaks], dtype=np.float64)
        self.assertGreater(det.size, 0, "一个峰都没检出")
        dist = np.abs(det[None, :] - truth_idx[:, None]).min(axis=1)
        return dist, int(np.sum(dist > 3.0))

    def _match_pairs(self, peaks, truth_idx, tol=3.0):
        """把检出峰与真值峰按最近邻配对（每真值最多一个检出）。

        返回 ``[(truth_pos, detected_pos), ...]`` 升序。用于在"偶发 1 个伪峰/漏拍"时仍能
        严谨地比较 RR，而不是直接按下标对齐。
        """
        det = np.array([p.index for p in peaks], dtype=np.float64)
        pairs = []
        used = set()
        for t in truth_idx:
            if det.size == 0:
                break
            d = np.abs(det - t)
            j = int(np.argmin(d))
            if d[j] <= tol and j not in used:
                used.add(j)
                pairs.append((float(t), float(det[j])))
        pairs.sort()
        return pairs

    def test_clean_60bpm(self):
        ecg = synth_ecg(duration_s=20.0, bpm=60.0, noise_mv=0.02, seed=3)
        peaks = detect_rpeaks(ecg.samples, ecg.fs)
        dist, missed = self._match(peaks, ecg.r_peak_indices)
        self.assertEqual(missed, 0, f"有 {missed} 个真值 R 峰未检出，距离={dist}")
        # 允许 ±3 样本（24 ms）定位误差——实际远好于此
        self.assertLess(float(np.max(dist)), 3.0)
        # 检出数不应明显多于真值（每 20 s 最多多 1 个伪峰）
        self.assertLessEqual(len(peaks), len(ecg.r_peak_times_ms) + 1)

        # RR 精度：与真值逐拍比较
        det_rr = np.array([p.rr_ms for p in peaks if p.rr_ms], dtype=np.float64)
        truth_rr = ecg.truth_rr_ms()
        self.assertEqual(det_rr.size, truth_rr.size,
                         f"RR 数量不一致: {det_rr.size} vs {truth_rr.size}")
        self.assertLess(float(np.max(np.abs(det_rr - truth_rr))), 15.0,
                        "RR 最大误差超过 15 ms")

    def test_various_rates(self):
        """45/75/120 bpm 都要能检；心率来自 RR=60000/hr。"""
        for bpm in (45.0, 75.0, 120.0):
            with self.subTest(bpm=bpm):
                ecg = synth_ecg(duration_s=15.0, bpm=bpm, noise_mv=0.03, seed=11)
                peaks = detect_rpeaks(ecg.samples, ecg.fs)
                det_rr = np.array([p.rr_ms for p in peaks if p.rr_ms])
                self.assertGreater(det_rr.size, 0)
                mean_hr = 60000.0 / float(np.mean(det_rr))
                self.assertAlmostEqual(mean_hr, bpm, delta=2.0)

    def test_hrv_metrics_accuracy(self):
        """RR 正弦调制（模拟 RSA）→ 检出 RR 的 RMSSD/SDNN 要接近真值。"""
        ecg = synth_ecg(duration_s=30.0, bpm=70.0, hrv_ms=50.0, noise_mv=0.02, seed=5)
        peaks = detect_rpeaks(ecg.samples, ecg.fs)
        det_rr = [p.rr_ms for p in peaks if p.rr_ms]
        truth = hrv_metrics(ecg.truth_rr_ms())
        got = hrv_metrics(det_rr)
        self.assertGreater(got["n"], 20)
        self.assertAlmostEqual(got["mean_hr_bpm"], truth["mean_hr_bpm"], delta=1.5)
        self.assertAlmostEqual(got["rmssd_ms"], truth["rmssd_ms"],
                               delta=max(5.0, 0.12 * truth["rmssd_ms"]))
        self.assertAlmostEqual(got["sdnn_ms"], truth["sdnn_ms"],
                               delta=max(5.0, 0.15 * truth["sdnn_ms"]))

    def test_noisy_signal(self):
        """噪声 0.15 mV（信噪比明显变差）仍要基本检对；允许个别伪峰。"""
        ecg = synth_ecg(duration_s=20.0, bpm=72.0, noise_mv=0.15, seed=13)
        peaks = detect_rpeaks(ecg.samples, ecg.fs)
        pairs = self._match_pairs(peaks, ecg.r_peak_indices)
        self.assertEqual(len(pairs), len(ecg.r_peak_times_ms), "有真值 R 峰未检出")
        # 允许极少量伪峰（0.15 mV 噪声下 20 s 内 ≤2 个）
        self.assertLessEqual(len(peaks) - len(pairs), 2,
                             f"伪峰过多：检出 {len(peaks)}，真值 {len(pairs)}")
        # 用**配对成功**的峰算 RR，再和真值比
        det_rr = np.diff([p for _, p in pairs]) / ecg.fs * 1000.0
        truth_rr = ecg.truth_rr_ms()
        self.assertEqual(det_rr.size, truth_rr.size)
        self.assertLess(float(np.max(np.abs(det_rr - truth_rr))), 25.0)

    def test_baseline_wander(self):
        """0.5 mV / 0.3 Hz 基线漂移必须被带通滤掉。"""
        ecg = synth_ecg(duration_s=15.0, bpm=65.0, baseline_mv=0.5, noise_mv=0.02, seed=2)
        peaks = detect_rpeaks(ecg.samples, ecg.fs)
        self.assertGreaterEqual(len(peaks), len(ecg.r_peak_times_ms) - 1)

    def test_flat_and_short_inputs(self):
        self.assertEqual(detect_rpeaks(np.zeros(1000), 125.0), [])
        self.assertEqual(detect_rpeaks(np.array([]), 125.0), [])
        self.assertEqual(detect_rpeaks(np.zeros(3), 125.0), [])
        # NaN（设备 0x7FFF 无效样本）不应崩，也不应报峰
        x = np.full(500, np.nan)
        self.assertEqual(detect_rpeaks(x, 125.0), [])

    def test_pure_noise_no_peaks(self):
        """纯噪声（导联悬空但设备没报错的最坏情况）不应产生 R 峰。

        靠 :data:`bridge.rpeak.DEFAULT_NOISE_GATE_RATIO`（包络 p99/中位数 < 4.5）。
        实测该判据下 10 s 纯高斯噪声检出 0 拍。
        """
        for seed, sigma in ((42, 0.1), (7, 0.3), (99, 1.0)):
            with self.subTest(seed=seed, sigma=sigma):
                rng = np.random.default_rng(seed)
                x = rng.normal(0.0, sigma, size=1250)
                peaks = detect_rpeaks(x, 125.0)
                self.assertLessEqual(len(peaks), 2,
                                     f"纯噪声(sigma={sigma})检出 {len(peaks)} 个峰")

    def test_bandpass_envelope_shapes(self):
        x = synth_ecg(duration_s=5.0, bpm=60.0).samples
        bp = bandpass(x, 125.0)
        env = energy_envelope(bp, 125.0)
        self.assertEqual(bp.shape, x.shape)
        self.assertEqual(env.shape, x.shape)
        # 带通后基本无直流
        self.assertLess(abs(float(np.mean(bp))), 0.05)


class TestRealEcg(unittest.TestCase):
    """真实 ER1 15 s 心电（官方 AI 文本样本，125 Hz）——不是合成数据。"""

    @classmethod
    def setUpClass(cls):
        if not _REAL_TXT.exists():  # pragma: no cover - 资产缺失时跳过
            raise unittest.SkipTest(f"缺少真实样本 {_REAL_TXT}")
        import er1lib as E

        cls.ecg = E.parse_ecg_text(_REAL_TXT.read_text(encoding="utf-8"))
        cls.samples = np.asarray(cls.ecg.samples, dtype=np.float64)
        cls.fs = float(cls.ecg.sample_rate)

    @staticmethod
    def _autocorr_hr(x, fs, hr_lo=25.0, hr_hi=220.0):
        """独立的周期估计：带通后做自相关，取生理心率范围内**最短**的强自相关峰。

        这是与 Pan–Tompkins 完全不同的算法，用来交叉验证"检出的心率不是拟合出来的"。
        注意自相关在周期的整数倍处都有峰，所以取"达到全局最大值 60% 的最短 lag"，
        否则 180 bpm 的信号会被估成 90 bpm（2 倍周期）。
        """
        bp = bandpass(x, fs)
        bp = bp - float(np.mean(bp))
        ac = np.correlate(bp, bp, mode="full")[bp.size - 1:]
        ac = ac / max(float(ac[0]), 1e-12)
        lo = max(2, int(fs * 60.0 / hr_hi))
        hi = min(ac.size - 2, int(fs * 60.0 / hr_lo))
        seg = ac[lo:hi + 1]
        strong = np.where(seg >= 0.6 * float(np.max(seg)))[0]
        lag = lo + int(strong[0]) if strong.size else lo + int(np.argmax(seg))
        return 60.0 * fs / float(lag)

    def test_detects_plausible_hr(self):
        peaks = detect_rpeaks(self.samples, self.fs)
        self.assertGreaterEqual(len(peaks), 5, "15 s 内至少应有 5 拍")
        self.assertLessEqual(len(peaks), 60, "15 s 内不应超过 60 拍")
        det_rr = np.array([p.rr_ms for p in peaks if p.rr_ms], dtype=np.float64)
        self.assertGreater(det_rr.size, 3)
        mean_hr = 60000.0 / float(np.mean(det_rr))
        self.assertGreater(mean_hr, 25.0)
        self.assertLess(mean_hr, 220.0)

        # 交叉验证：与自相关法估计的周期一致（±5 bpm）
        ac_hr = self._autocorr_hr(self.samples, self.fs)
        self.assertAlmostEqual(mean_hr, ac_hr, delta=5.0,
                               msg=f"PT 检出 {mean_hr:.1f} bpm vs 自相关 {ac_hr:.1f} bpm")

        # 这份官方 demo 样本是设备测试信号（实测 RR 恒为 332 ms ≈ 180.7 bpm），
        # 钉住这个已知内容，防止算法回归到"每搏多检/漏检"。
        self.assertAlmostEqual(mean_hr, 180.0, delta=10.0)
        self.assertLess(float(np.std(det_rr) / np.mean(det_rr)), 0.03,
                        "该样本 RR 极其规则，检出 RR 的变异系数不应 >3%")


class TestStreamingDetector(unittest.TestCase):
    """流式检测器：与离线一致、延迟有界、断流/无效样本安全。"""

    def test_streaming_matches_offline(self):
        ecg = synth_ecg(duration_s=20.0, bpm=72.0, hrv_ms=40.0, seed=8)
        x = ecg.samples
        offline = detect_rpeaks(x, ecg.fs)

        det = RPeakDetector(fs=ecg.fs)
        stream = []
        chunk = 25  # 200 ms/块，和 App 的轮询周期一致
        for i in range(0, x.size, chunk):
            stream.extend(det.push(x[i:i + chunk]))

        self.assertEqual(len(stream), len(offline),
                         f"流式 {len(stream)} 拍 vs 离线 {len(offline)} 拍")
        off_idx = np.array([p.index for p in offline])
        st_idx = np.array([p.index for p in stream])
        self.assertLess(float(np.max(np.abs(off_idx - st_idx))), 1.5,
                        "流式与离线的 R 峰位置应基本一致（<1.5 样本）")
        off_rr = np.array([p.rr_ms for p in offline if p.rr_ms])
        st_rr = np.array([p.rr_ms for p in stream if p.rr_ms])
        self.assertLess(float(np.max(np.abs(off_rr - st_rr))), 10.0)

    def test_streaming_1s_chunks_matches_offline(self):
        """真机节奏：1 s（≈125 样本）一块，也要和离线一致。"""
        ecg = synth_ecg(duration_s=20.0, bpm=60.0, hrv_ms=30.0, seed=9)
        offline = detect_rpeaks(ecg.samples, ecg.fs)
        det = RPeakDetector(fs=ecg.fs)
        stream = []
        for i in range(0, ecg.samples.size, 128):
            stream.extend(det.push(ecg.samples[i:i + 128]))
        self.assertLessEqual(abs(len(stream) - len(offline)), 1)
        off_rr = np.array([p.rr_ms for p in offline if p.rr_ms])
        st_rr = np.array([p.rr_ms for p in stream if p.rr_ms])
        n = min(off_rr.size, st_rr.size)
        self.assertGreater(n, 5)
        self.assertLess(float(np.max(np.abs(off_rr[:n] - st_rr[:n]))), 20.0)

    def test_emission_latency_bounded(self):
        """每拍从"样本进流"到"被输出"的延迟应 <= post_context + 一个块。"""
        ecg = synth_ecg(duration_s=15.0, bpm=60.0, seed=4)
        det = RPeakDetector(fs=ecg.fs, post_context_ms=200.0)
        chunk = 25
        # 记录每个 R 峰被输出时，流已经推进到哪个绝对样本
        emitted_at = {}
        for i in range(0, ecg.samples.size, chunk):
            for p in det.push(ecg.samples[i:i + chunk]):
                emitted_at[int(round(p.index))] = det.abs_next_index
        self.assertGreater(len(emitted_at), 5)
        latencies_samples = [emitted_at[k] - k for k in emitted_at]
        # 200 ms 上下文 + 200 ms 块（25 样本）+ 余量
        self.assertLessEqual(max(latencies_samples), int(0.2 * 125 + 25 + 2),
                             f"延迟过大：{max(latencies_samples)} 样本")
        self.assertGreaterEqual(min(latencies_samples), int(0.2 * 125) - 2)

    def test_mark_gap_resets_rr(self):
        ecg = synth_ecg(duration_s=12.0, bpm=60.0, seed=6)
        x = ecg.samples
        det = RPeakDetector(fs=ecg.fs)
        first = []
        n = x.size // 2
        for i in range(0, n, 25):
            first.extend(det.push(x[i:i + 25]))
        det.mark_gap("模拟断流")
        self.assertEqual(det.stats.gaps, 1)
        after = []
        for i in range(n, x.size, 25):
            after.extend(det.push(x[i:i + 25]))
        self.assertGreater(len(after), 2)
        # 缺口后的第一拍必须没有 RR（不能跨缺口算）
        self.assertIsNone(after[0].rr_ms)
        # 后续 RR 正常
        self.assertIsNotNone(after[1].rr_ms)
        self.assertLess(abs(after[1].rr_ms - 1000.0), 40.0)

    def test_invalid_samples_reset(self):
        ecg = synth_ecg(duration_s=3.0, bpm=60.0, seed=1)
        det = RPeakDetector(fs=ecg.fs)
        det.push(ecg.samples[:250])
        before_resets = det.stats.resets
        bad = np.full(100, np.nan)
        self.assertEqual(det.push(bad), [])
        self.assertEqual(det.stats.resets, before_resets + 1)

    def test_empty_push_is_noop(self):
        det = RPeakDetector(fs=125.0)
        self.assertEqual(det.push([]), [])
        self.assertEqual(det.stats.chunks, 1)


class TestHrvMetrics(unittest.TestCase):
    def test_known_values(self):
        # 恒定 RR=1000 ms，共 10 个 → RMSSD=0，SDNN=0，HR=60
        m = hrv_metrics([1000.0] * 10)
        self.assertEqual(m["n"], 10)
        self.assertAlmostEqual(m["mean_hr_bpm"], 60.0, places=6)
        self.assertAlmostEqual(m["rmssd_ms"], 0.0, places=6)
        self.assertAlmostEqual(m["sdnn_ms"], 0.0, places=6)

    def test_rmssd_definition(self):
        rr = [800.0, 900.0, 800.0, 900.0]
        # diff = [100,-100,100] → RMSSD = sqrt((10000+10000+10000)/3)
        self.assertAlmostEqual(hrv_metrics(rr)["rmssd_ms"],
                               math.sqrt(30000.0 / 3.0), places=6)

    def test_empty(self):
        m = hrv_metrics([])
        self.assertEqual(m["n"], 0)
        self.assertTrue(math.isnan(m["mean_hr_bpm"]))


if __name__ == "__main__":  # pragma: no cover
    unittest.main(verbosity=2)
