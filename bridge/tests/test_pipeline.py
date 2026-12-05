"""端到端单测：mock 125 Hz 心电 → R 峰 → RR → 0x2A37 组包 → 假外设。

不连真机、不依赖 bless/BlueZ：用 :class:`bridge.hr_peripheral.FakePeripheral` 收包，
再把收到的每个 0x2A37 负载按规范解码回来断言。覆盖：

* RR 模式：flags=0x16、RR 值 ≈ 合成真值、HR ≈ 目标心率
* 拿不到波形 → HR-only 降级（flags=0x06 或 0x04，无 RR）
* 设备报信号差（sysFlag）→ 不发 RR，接触位=未接触
* 丢包/缺口 → 检测器重置，不产生跨缺口的 RR
* RrBridge.run() 完整生命周期（含 duration 自动退出、统计、notifier）
"""

from __future__ import annotations

import asyncio
import unittest

import numpy as np

from bridge.er1_central import MockCentral, RtChunk
from bridge.hr_peripheral import (
    FLAG_RR,
    BlessPeripheral,
    FakePeripheral,
    PeripheralUnavailableError,
    bless_available,
    build_hr_measurement,
    parse_hr_measurement,
)
from bridge.main import BridgeConfig, RrBridge, build_arg_parser, config_from_args


async def drive(
    cfg: BridgeConfig,
    source,
    peripheral: FakePeripheral,
    *,
    start_peripheral: bool = True,
):
    """不跑重连循环，直接把 source 的全部 chunk 喂给桥的处理逻辑。"""
    bridge = RrBridge(cfg, source=source, peripheral=peripheral)
    if start_peripheral:
        await peripheral.start()
    await bridge.notifier.start()
    try:
        await source.connect()
        async for chunk in source.stream():
            await bridge._handle_chunk(chunk)
        # 等 notifier 把队列排空
        for _ in range(100):
            if bridge.notifier._q.empty():
                break
            await asyncio.sleep(0.005)
        await asyncio.sleep(0.02)
    finally:
        await bridge.notifier.stop()
        await source.close()
    return bridge


class TestRrMode(unittest.TestCase):
    """有波形时：逐拍 RR 广播。"""

    def test_rr_packets_match_synthetic_truth(self):
        src = MockCentral(bpm=60.0, hrv_ms=40.0, duration_s=20.0, chunk_ms=1000.0,
                          realtime=False, seed=5)
        fake = FakePeripheral(max_rr_per_packet=1)
        cfg = BridgeConfig(hr_only_interval_s=0.0)
        bridge = asyncio.run(drive(cfg, src, fake))

        rr_packets = [d for d in fake.decoded if d["flags"] & FLAG_RR]
        self.assertGreaterEqual(len(rr_packets), 15,
                                f"20 s @60bpm 应有约 19 个 RR，实际 {len(rr_packets)}")
        # 每个 RR 包只带 1 个 RR、接触检测=已接触
        for d in rr_packets:
            self.assertEqual(len(d["rr_ms"]), 1)
            self.assertEqual(d["contact_state"], 0b11)
            self.assertEqual(d["flags"], 0x16)
        rrs = np.array([d["rr_ms"][0] for d in rr_packets])
        self.assertLess(abs(float(np.mean(rrs)) - 1000.0), 25.0,
                        f"平均 RR={np.mean(rrs):.1f} ms 偏离 1000 ms")
        hrs = np.array([d["hr_bpm"] for d in rr_packets])
        self.assertLess(abs(float(np.mean(hrs)) - 60.0), 2.0)

        # RR 的呼吸性波动应被保留（不是被平滑掉）
        self.assertGreater(float(np.std(rrs)), 5.0, "RR 变异被抹平了，HRV 客户端会拿不到信息")
        self.assertEqual(bridge.mode, "rr")
        self.assertGreater(bridge.stats.rr_notified, 15)
        # 第一拍 RR 出来之前可能先发过 1 条 HR-only（让客户端尽早显示心率），此后不再发
        self.assertLessEqual(bridge.stats.hr_only_notified, 1)

    def test_rr_roundtrip_through_gatt_packet(self):
        """桥 → 0x2A37 负载 → 客户端解码，RR 误差 < 0.5 ms（纯粹是 1/1024 s 量化）。"""
        for rr_ms in (612.3, 812.5, 1044.0):
            pkt = build_hr_measurement(60, (rr_ms,))
            got = parse_hr_measurement(pkt)["rr_ms"][0]
            self.assertLess(abs(got - rr_ms), 0.5)


class TestDegradation(unittest.TestCase):
    """拿不到波形 / 信号差 / 禁用 RR 时的降级行为。"""

    def test_wave_off_falls_back_to_hr_only(self):
        src = MockCentral(bpm=72.0, duration_s=10.0, chunk_ms=1000.0,
                          wave_off=True, realtime=False, seed=3)
        fake = FakePeripheral()
        cfg = BridgeConfig(hr_only_interval_s=0.0)
        bridge = asyncio.run(drive(cfg, src, fake))

        self.assertTrue(fake.decoded, "降级模式下也必须继续广播 HR")
        for d in fake.decoded:
            self.assertEqual(d["flags"] & FLAG_RR, 0, "没有波形时不应带 RR")
            self.assertEqual(d["flags"], 0x06)
            self.assertEqual(len(d["rr_ms"]), 0)
        hrs = [d["hr_bpm"] for d in fake.decoded if d["hr_bpm"] > 0]
        self.assertTrue(hrs)
        self.assertLess(abs(float(np.mean(hrs)) - 72.0), 3.0)
        self.assertEqual(bridge.mode, "hr_only")
        self.assertEqual(bridge.stats.rr_notified, 0)
        self.assertGreater(bridge.stats.hr_only_notified, 0)

    def test_bad_signal_suppresses_rr_and_reports_no_contact(self):
        src = MockCentral(bpm=66.0, duration_s=8.0, chunk_ms=1000.0,
                          bad_signal=True, realtime=False, seed=4)
        fake = FakePeripheral()
        cfg = BridgeConfig(hr_only_interval_s=0.0)
        bridge = asyncio.run(drive(cfg, src, fake))

        for d in fake.decoded:
            self.assertEqual(d["flags"] & FLAG_RR, 0, "信号差时不应广播 RR")
            self.assertFalse(d["contact"], "信号差应映射成「未接触」")
            self.assertEqual(d["contact_state"], 0b10)
        self.assertEqual(bridge.stats.rr_notified, 0)

    def test_disable_rr(self):
        src = MockCentral(bpm=60.0, duration_s=6.0, realtime=False, seed=8)
        fake = FakePeripheral()
        cfg = BridgeConfig(disable_rr=True, hr_only_interval_s=0.0)
        bridge = asyncio.run(drive(cfg, src, fake))
        self.assertTrue(fake.decoded)
        for d in fake.decoded:
            self.assertEqual(d["flags"] & FLAG_RR, 0)
        self.assertEqual(bridge.stats.rr_notified, 0)

    def test_no_hr_available_means_no_notifications(self):
        """设备 hr=0 且无波形：什么都不发，但也不崩。"""
        fake = FakePeripheral()
        cfg = BridgeConfig(hr_only_interval_s=0.0)

        class _Silent:
            async def connect(self):
                return "silent://"

            async def stream(self):
                for i in range(3):
                    yield RtChunk(t_rx=0.0, samples=np.empty(0), hr=0,
                                  first_index=i * 125, chunk_no=i + 1)

            async def close(self):
                return None

        asyncio.run(drive(cfg, _Silent(), fake))
        self.assertEqual(fake.decoded, [])


class TestGapHandling(unittest.TestCase):
    def test_gap_resets_detector_and_no_rr_across_gap(self):
        src = MockCentral(bpm=60.0, duration_s=20.0, chunk_ms=1000.0,
                          gap_after_s=6.0, gap_ms=800.0, realtime=False, seed=6)
        fake = FakePeripheral()
        cfg = BridgeConfig(hr_only_interval_s=0.0)
        bridge = asyncio.run(drive(cfg, src, fake))

        self.assertGreaterEqual(bridge.stats.wave_gaps, 1, "应识别到波形缺口")
        self.assertGreater(bridge.aligner.stats["gap"], 0)
        rrs = np.array([d["rr_ms"][0] for d in fake.decoded if d["flags"] & FLAG_RR])
        self.assertGreater(rrs.size, 5)
        # 缺口两侧的 RR 仍应是生理值（不能出现"跨缺口"的 1.8 s+ 伪 RR）
        self.assertLess(float(np.max(rrs)), 1200.0,
                        f"出现跨缺口的伪 RR：max={np.max(rrs)}")


class TestBridgeRunLifecycle(unittest.TestCase):
    """``RrBridge.run()``：peripheral + notifier + 后台任务 + duration 退出。"""

    def test_run_with_mock_source(self):
        cfg = BridgeConfig(
            source="mock",
            peripheral="fake",
            mock_bpm=60.0,
            mock_duration_s=5.0,
            mock_chunk_ms=200.0,          # 200 ms/块，和 App 的轮询周期一致
            stats_interval_s=60.0,        # 测试里不要刷统计日志
            duration_s=3.0,               # 60 bpm 下第一个 RR 约需 2 s 数据（两拍 + 后置上下文）
            reconnect_min_s=0.2,
        )
        bridge = RrBridge(cfg)

        async def _go():
            await asyncio.wait_for(bridge.run(), timeout=20.0)

        asyncio.run(_go())
        summary = bridge.summary()
        self.assertGreaterEqual(summary["stats"]["chunks"], 8,
                                "2 s / 200 ms 应至少有 8 块（首块前有启动开销）")
        self.assertGreaterEqual(summary["stats"]["rr_notified"], 1)
        # session 结束时 mode 会被重置成 hr_only，所以看 last_mode（最近生效的模式）
        self.assertEqual(summary["last_mode"], "rr")
        self.assertGreater(summary["notifier"]["sent"], 0)
        self.assertEqual(summary["notifier"]["errors"], 0)
        self.assertGreater(summary["hrv"]["n"], 1)

    def test_run_wave_off_lifecycle(self):
        cfg = BridgeConfig(
            source="mock", peripheral="fake",
            mock_bpm=70.0, mock_duration_s=4.0, mock_chunk_ms=500.0,
            mock_wave_off=True, stats_interval_s=60.0, duration_s=1.6,
            reconnect_min_s=0.2,
        )
        bridge = RrBridge(cfg)

        async def _go():
            await asyncio.wait_for(bridge.run(), timeout=20.0)

        asyncio.run(_go())
        s = bridge.summary()
        self.assertEqual(s["last_mode"], "hr_only")
        self.assertGreater(s["stats"]["hr_only_notified"], 0)
        self.assertEqual(s["stats"]["rr_notified"], 0)


class TestDumpPackets(unittest.TestCase):
    """``--dump-packets`` 输出的可解析性（验收时要和 nRF Connect 逐字节对照）。"""

    def test_dump_lines_are_decodable(self):
        import contextlib
        import io

        src = MockCentral(bpm=60.0, duration_s=6.0, chunk_ms=1000.0, realtime=False, seed=11)
        fake = FakePeripheral()
        cfg = BridgeConfig(dump_packets=True, hr_only_interval_s=0.0)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            asyncio.run(drive(cfg, src, fake))
        lines = [x for x in buf.getvalue().splitlines() if x.startswith("0x2A37")]
        self.assertTrue(lines, "--dump-packets 应至少打印一行")
        # 每行: "0x2A37  <hex>  flags=0x16  HR= 60  contact=Y  RR(ms)=1000.0"
        rr_lines = [x for x in lines if "flags=0x16" in x]
        self.assertTrue(rr_lines, "应有带 RR 的包")
        for line in rr_lines:
            self.assertIn("contact=Y", line)
            hexpart = line.split("0x2A37")[1].split("flags=")[0].strip()
            raw = bytes.fromhex(hexpart)
            d = parse_hr_measurement(raw)
            self.assertEqual(d["flags"], 0x16)
            self.assertEqual(len(d["rr_ms"]), 1)


class TestCliAndPlatform(unittest.TestCase):
    def test_arg_parser_and_config(self):
        args = build_arg_parser().parse_args([
            "--source", "mock", "--peripheral", "fake",
            "--mock-bpm", "88", "--min-rr-ms", "250", "--dump-packets",
            "--noise-gate-ratio", "6.5",
        ])
        cfg = config_from_args(args)
        self.assertEqual(cfg.source, "mock")
        self.assertEqual(cfg.peripheral, "fake")
        self.assertAlmostEqual(cfg.mock_bpm, 88.0)
        self.assertAlmostEqual(cfg.min_rr_ms, 250.0)
        self.assertAlmostEqual(cfg.noise_gate_ratio, 6.5)
        self.assertTrue(cfg.dump_packets)
        # 门控参数要真的传进检测器（否则 CLI 只是摆设）
        bridge = RrBridge(cfg)
        self.assertAlmostEqual(bridge.detector.noise_gate_ratio, 6.5)

    def test_bless_import_is_optional(self):
        """Windows 上 bless import 会失败（缺 WinRT 后端），但模块必须还能 import。"""
        self.assertIsInstance(bless_available(), bool)

    @unittest.skipIf(bless_available(), "本平台 bless 可用，跳过'不可用'路径")
    def test_bless_peripheral_reports_unavailable_cleanly(self):
        periph = BlessPeripheral(name="test-bridge")

        async def _go():
            await periph.start()

        with self.assertRaises(PeripheralUnavailableError):
            asyncio.run(_go())


if __name__ == "__main__":  # pragma: no cover
    unittest.main(verbosity=2)
