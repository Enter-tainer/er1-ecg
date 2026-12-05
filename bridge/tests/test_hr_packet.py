"""0x2A37 组包 / 解包单测：flags 位、RR 的 1/1024 s 换算、u8/u16 HR、接触状态、边界。"""

from __future__ import annotations

import unittest

from bridge.hr_peripheral import (
    FLAG_CONTACT_DETECTED,
    FLAG_CONTACT_SUPPORTED,
    FLAG_ENERGY_EXPENDED,
    FLAG_HR_U16,
    FLAG_RR,
    HrSample,
    build_hr_measurement,
    build_hr_packets,
    parse_hr_measurement,
    rr_ms_to_units,
    rr_units_to_ms,
)


class TestRrEncoding(unittest.TestCase):
    def test_1024_units_per_second(self):
        # 规范：RR 单位 = 1/1024 s ⇒ 1000 ms → 1024
        self.assertEqual(rr_ms_to_units(1000.0), 1024)
        self.assertEqual(rr_ms_to_units(500.0), 512)
        self.assertEqual(rr_ms_to_units(2000.0), 2048)
        self.assertAlmostEqual(rr_units_to_ms(1024), 1000.0, places=9)

    def test_rounding_and_known_vectors(self):
        # 800 ms → 819.2 → round 819 = 0x0333
        self.assertEqual(rr_ms_to_units(800.0), 819)
        self.assertEqual(rr_ms_to_units(600.0), 614)     # 614.4 → 614
        self.assertEqual(rr_ms_to_units(750.0), 768)
        self.assertAlmostEqual(rr_units_to_ms(819), 799.8046875, places=6)

    def test_clamp(self):
        self.assertEqual(rr_ms_to_units(0.0), 0)
        self.assertEqual(rr_ms_to_units(-5.0), 0)
        self.assertEqual(rr_ms_to_units(10_000_000.0), 0xFFFF)

    def test_roundtrip_error_under_half_ms(self):
        for ms in (300.0, 356.7, 412.3, 666.6, 999.9, 1234.5, 2000.0):
            self.assertLess(abs(rr_units_to_ms(rr_ms_to_units(ms)) - ms), 0.5)


class TestBuildMeasurement(unittest.TestCase):
    def test_hr_only_contact_detected(self):
        # flags bit1+2 = 0b11 ⇒ 0x06；无 RR
        pkt = build_hr_measurement(62)
        self.assertEqual(pkt, bytes([0x06, 62]))
        d = parse_hr_measurement(pkt)
        self.assertEqual(d["flags"], 0x06)
        self.assertEqual(d["hr_bpm"], 62)
        self.assertTrue(d["contact"])
        self.assertEqual(d["rr_ms"], [])

    def test_hr_only_not_contacted(self):
        pkt = build_hr_measurement(62, contact=False)
        self.assertEqual(pkt, bytes([0x04, 62]))
        d = parse_hr_measurement(pkt)
        self.assertEqual(d["contact_state"], 0b10)
        self.assertFalse(d["contact"])

    def test_single_rr_1000ms(self):
        # flags 0x16 = 0x06 | 0x10(RR)；RR=1024 → 00 04
        pkt = build_hr_measurement(60, (1000.0,))
        self.assertEqual(pkt, bytes([0x16, 60, 0x00, 0x04]))
        d = parse_hr_measurement(pkt)
        self.assertEqual(d["raw_rr"], [1024])
        self.assertEqual(d["rr_ms"], [1000.0])

    def test_single_rr_800ms(self):
        pkt = build_hr_measurement(75, (800.0,))
        self.assertEqual(pkt, bytes([0x16, 75, 0x33, 0x03]))
        self.assertAlmostEqual(parse_hr_measurement(pkt)["rr_ms"][0], 799.8046875, places=6)

    def test_multiple_rr(self):
        pkt = build_hr_measurement(60, (1000.0, 800.0))
        self.assertEqual(len(pkt), 1 + 1 + 4)
        d = parse_hr_measurement(pkt)
        self.assertEqual(d["raw_rr"], [1024, 819])
        self.assertEqual(len(d["rr_ms"]), 2)

    def test_hr_uint16(self):
        # HR>255 ⇒ flags bit0=1；300 = 0x012C
        pkt = build_hr_measurement(300)
        self.assertEqual(pkt, bytes([0x07, 0x2C, 0x01]))
        d = parse_hr_measurement(pkt)
        self.assertTrue(d["flags"] & FLAG_HR_U16)
        self.assertEqual(d["hr_bpm"], 300)

    def test_hr_255_stays_uint8(self):
        self.assertEqual(build_hr_measurement(255)[0] & FLAG_HR_U16, 0)

    def test_invalid_rr_values_filtered(self):
        pkt = build_hr_measurement(60, (0.0, -10.0, float("nan"), float("inf"), None))  # type: ignore[arg-type]
        self.assertEqual(pkt, bytes([0x06, 60]))  # 没有合法 RR ⇒ 不带 RR 位

    def test_none_rr_is_hr_only(self):
        self.assertEqual(build_hr_measurement(60, None), bytes([0x06, 60]))  # type: ignore[arg-type]

    def test_energy_expended(self):
        pkt = build_hr_measurement(60, (), energy_expended_kj=123)
        self.assertEqual(pkt, bytes([0x0E, 60, 123, 0x00]))
        d = parse_hr_measurement(pkt)
        self.assertEqual(d["energy_expended_kj"], 123)
        self.assertTrue(d["flags"] & FLAG_ENERGY_EXPENDED)

    def test_energy_and_rr_order(self):
        # 规范顺序：Flags, HR, Energy, RR
        pkt = build_hr_measurement(60, (1000.0,), energy_expended_kj=7)
        self.assertEqual(pkt, bytes([0x1E, 60, 7, 0x00, 0x00, 0x04]))
        d = parse_hr_measurement(pkt)
        self.assertEqual(d["energy_expended_kj"], 7)
        self.assertEqual(d["raw_rr"], [1024])

    def test_flags_constants(self):
        pkt = build_hr_measurement(60, (900.0,))
        self.assertTrue(pkt[0] & FLAG_RR)
        self.assertEqual(pkt[0] & 0x06, FLAG_CONTACT_DETECTED)
        pkt2 = build_hr_measurement(60, (900.0,), contact=False)
        self.assertEqual(pkt2[0] & 0x06, FLAG_CONTACT_SUPPORTED)

    def test_parse_rejects_truncated(self):
        with self.assertRaises(ValueError):
            parse_hr_measurement(b"")
        with self.assertRaises(ValueError):
            parse_hr_measurement(bytes([0x07, 0x2C]))     # 声明 u16 但只有 1 字节
        with self.assertRaises(ValueError):
            parse_hr_measurement(bytes([0x16, 60, 0x00]))  # RR 段奇数长度


class TestPacketsAndSample(unittest.TestCase):
    def test_split_packets_one_rr_each(self):
        pkts = build_hr_packets(60, (1000.0, 900.0, 800.0), max_rr_per_packet=1)
        self.assertEqual(len(pkts), 3)
        for p, want in zip(pkts, (1024, 922, 819)):
            d = parse_hr_measurement(p)
            self.assertEqual(d["raw_rr"], [want])

    def test_split_packets_batched(self):
        pkts = build_hr_packets(60, (1000.0, 900.0, 800.0), max_rr_per_packet=2)
        self.assertEqual(len(pkts), 2)
        self.assertEqual(len(parse_hr_measurement(pkts[0])["raw_rr"]), 2)
        self.assertEqual(len(parse_hr_measurement(pkts[1])["raw_rr"]), 1)

    def test_hr_sample_default_single_packet(self):
        s = HrSample(hr_bpm=58, rr_ms=(1033.98,))
        pkts = s.packets()
        self.assertEqual(len(pkts), 1)
        d = parse_hr_measurement(pkts[0])
        self.assertEqual(d["hr_bpm"], 58)
        self.assertAlmostEqual(d["rr_ms"][0], 1033.98, delta=0.5)
        self.assertEqual(d["flags"], 0x16)


if __name__ == "__main__":  # pragma: no cover
    unittest.main(verbosity=2)
