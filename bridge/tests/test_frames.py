"""帧解析 / RtData→RtChunk 单测。

数据来源：
* ``er1lib/samples/demo_capture.bin`` —— 仓库里已有的抓包（GET_INFO + RT_DATA + 文件列表）
* 用 ``er1lib.frame.encode`` 现场构造的 RT_DATA 帧（带 128 样本波形 / 0x7FFF 无效哨兵）

不连真机。
"""

from __future__ import annotations

import pathlib
import unittest

import numpy as np

import er1lib as E
from er1lib.frame import encode, iter_frames
from er1lib.protocol import CMD_GET_INFO, CMD_GET_RT_DATA, parse_rt_data, parse_response

from bridge.er1_central import (
    INVALID_SENTINEL,
    ReplayCentral,
    rt_data_to_chunk,
    sanitize_samples,
)
from bridge.synth_ecg import synth_ecg

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_CAPTURE = _REPO_ROOT / "er1lib" / "samples" / "demo_capture.bin"

#: ADC ↔ mV 换算（与 er1lib.ecg.adc_to_mv 一致）
MV_PER_LSB = 1806.3 / 732119.04


def adc_of_mv(mv: np.ndarray) -> np.ndarray:
    return np.round(np.asarray(mv, dtype=np.float64) / MV_PER_LSB).astype(np.int64)


def build_rt_frame(
    samples_adc,
    *,
    hr: int = 72,
    sys_flag: int = 0x05,
    battery: int = 94,
    run_status: int = 0x22,
    record_time: int = 3600,
    first_index: int = 1000,
    pkg_no: int = 1,
) -> bytes:
    """按 ``Er1BleResponse$RtData`` 布局构造一条 RT_DATA 响应帧。"""
    param = bytearray(20)
    param[0:2] = int(hr).to_bytes(2, "little")
    param[2] = sys_flag & 0xFF
    param[3] = battery & 0xFF
    param[4:8] = int(record_time).to_bytes(4, "little")
    param[8] = run_status & 0xFF
    param[9:13] = int(first_index).to_bytes(4, "little")
    wave = bytes([len(samples_adc) & 0xFF, (len(samples_adc) >> 8) & 0xFF])
    wave += b"".join(int(v).to_bytes(2, "little", signed=True) for v in samples_adc)
    return encode(CMD_GET_RT_DATA, bytes(param) + wave, pkg_type=1, pkg_no=pkg_no)


class TestFrameParserOnCapture(unittest.TestCase):
    """用仓库里的真实抓包验证拆帧 → 解析 → RtChunk 全链路。"""

    @classmethod
    def setUpClass(cls):
        if not _CAPTURE.exists():  # pragma: no cover
            raise unittest.SkipTest(f"缺少抓包样本 {_CAPTURE}")
        cls.raw = _CAPTURE.read_bytes()

    def test_three_frames_full_buffer(self):
        frames = E.FrameParser().feed(self.raw)
        self.assertEqual(len(frames), 3)
        self.assertEqual([f.cmd for f in frames], [CMD_GET_INFO, CMD_GET_RT_DATA, 0xF1])
        self.assertTrue(all(f.pkg_type == 1 for f in frames))

    def test_byte_by_byte_feed(self):
        """逐字节喂（最坏情况：每个 notify 只有 1 字节）也必须拼出同样的 3 帧。"""
        parser = E.FrameParser()
        out = []
        for i in range(len(self.raw)):
            out.extend(parser.feed(self.raw[i:i + 1]))
        self.assertEqual([f.cmd for f in out], [CMD_GET_INFO, CMD_GET_RT_DATA, 0xF1])
        self.assertEqual(parser.pending, b"")
        self.assertEqual(parser.errors, [])

    def test_get_info_parsed(self):
        dev = parse_response(E.FrameParser().feed(self.raw)[0])
        self.assertIsInstance(dev, E.LepuDevice)
        self.assertRegex(dev.fw_v, r"^\d+\.\d+\.\d+\.\d+$")
        self.assertTrue(dev.sn)

    def test_rt_data_parsed(self):
        frames = E.FrameParser().feed(self.raw)
        rt = parse_rt_data(frames[1].content)
        self.assertEqual(rt.wave.wave_short, [10, 20, 30])
        np.testing.assert_allclose(rt.wave.w_fs,
                                   [10 * MV_PER_LSB, 20 * MV_PER_LSB, 30 * MV_PER_LSB])
        chunk = rt_data_to_chunk(rt)
        self.assertEqual(chunk.n, 3)
        self.assertEqual(chunk.hr, 0)
        self.assertEqual(chunk.sample_rate, 125)
        self.assertFalse(chunk.r_flag)
        self.assertFalse(chunk.bad_signal)
        self.assertTrue(np.all(np.isfinite(chunk.samples)))

    def test_file_list_parsed(self):
        frames = E.FrameParser().feed(self.raw)
        files = parse_response(frames[2])
        self.assertIsInstance(files, E.Er1FileList)
        self.assertEqual(files.size, 1)
        self.assertEqual(files.names, ["R20261018103000"])

    def test_replay_central(self):
        import asyncio

        src = ReplayCentral(_CAPTURE, realtime=False)

        async def _collect():
            await src.connect()
            out = []
            async for ch in src.stream():
                out.append(ch)
            await src.close()
            return out

        chunks = asyncio.run(_collect())
        self.assertEqual(len(chunks), 1)
        self.assertEqual(chunks[0].n, 3)
        self.assertEqual(chunks[0].first_index, 0)


class TestSyntheticRFrame(unittest.TestCase):
    """用真实 125 Hz 心电构造 RT_DATA 帧，验证 128 样本/块的解析。"""

    @classmethod
    def setUpClass(cls):
        cls.ecg = synth_ecg(duration_s=8.0, bpm=60.0, noise_mv=0.0, seed=1)
        cls.seg = cls.ecg.samples[:128]
        cls.adc = adc_of_mv(cls.seg)

    def test_parse_128_samples(self):
        frame_bytes = build_rt_frame(self.adc)
        frames = iter_frames(frame_bytes)
        self.assertEqual(len(frames), 1)
        self.assertEqual(frames[0].cmd, CMD_GET_RT_DATA)
        rt = parse_rt_data(frames[0].content)
        self.assertEqual(rt.wave.len_field, 128)
        self.assertEqual(len(rt.wave.wave_short), 128)
        chunk = rt_data_to_chunk(rt)
        self.assertEqual(chunk.n, 128)
        self.assertEqual(chunk.hr, 72)
        self.assertTrue(chunk.r_flag)       # sys_flag bit0 = 1
        self.assertFalse(chunk.bad_signal)  # bit1 = 0
        self.assertTrue(chunk.poor_signal)  # bit2 = 1 (0x05)
        self.assertEqual(chunk.battery, 94)
        self.assertEqual(chunk.record_time, 3600)
        self.assertEqual(chunk.first_index, 1000)
        self.assertEqual(chunk.cur_status, 0x22 & 0x0F)
        # 量化误差：ADC 取整 → mV 往返误差 < 0.5 LSB
        self.assertLess(float(np.max(np.abs(chunk.samples - self.seg))), MV_PER_LSB)

    def test_invalid_sentinel_becomes_nan(self):
        adc = self.adc.copy()
        adc[10:14] = INVALID_SENTINEL
        rt = parse_rt_data(iter_frames(build_rt_frame(adc))[0].content)
        chunk = rt_data_to_chunk(rt)
        self.assertTrue(np.all(np.isnan(chunk.samples[10:14])))
        self.assertAlmostEqual(chunk.nan_fraction, 4.0 / 128.0, places=6)
        clean, ok = sanitize_samples(chunk.samples, max_nan_fraction=0.2)
        self.assertTrue(ok)
        self.assertTrue(np.all(np.isfinite(clean)))
        self.assertEqual(clean.size, 128)

    def test_all_invalid_is_rejected(self):
        adc = np.full(128, INVALID_SENTINEL)
        rt = parse_rt_data(iter_frames(build_rt_frame(adc))[0].content)
        chunk = rt_data_to_chunk(rt)
        self.assertAlmostEqual(chunk.nan_fraction, 1.0)
        _, ok = sanitize_samples(chunk.samples, max_nan_fraction=0.2)
        self.assertFalse(ok, "全无效样本不应被当成可用波形")

    def test_empty_wave(self):
        rt = parse_rt_data(iter_frames(build_rt_frame([]))[0].content)
        chunk = rt_data_to_chunk(rt)
        self.assertEqual(chunk.n, 0)
        self.assertFalse(sanitize_samples(chunk.samples)[1])


class TestFrameResync(unittest.TestCase):
    """坏 CRC / 垃圾字节不应让后续好帧丢失（er1lib.FrameParser 的行为在这里钉住）。"""

    def test_garbage_and_bad_crc_recovery(self):
        good = build_rt_frame(adc_of_mv(np.zeros(8)))
        bad = bytearray(good)
        bad[10] ^= 0xFF                      # 破坏 content → CRC 不匹配
        stream = b"\x00\x11\x22" + bytes(bad) + b"\xa5\x03" + good
        parser = E.FrameParser()
        frames = parser.feed(stream)
        self.assertGreaterEqual(len(frames), 1)
        self.assertEqual(frames[-1].cmd, CMD_GET_RT_DATA)
        self.assertTrue(parser.errors, "坏 CRC 应被记录到 errors 而不是抛异常")


if __name__ == "__main__":  # pragma: no cover
    unittest.main(verbosity=2)
