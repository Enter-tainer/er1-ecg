"""``IndexAligner`` 单测：firstIndex 连续 / 重叠 / 重复 / 跳号 / 自动降级。

真机上 ``RT_DATA`` 到底怎么下发波形尚未核实（见 设计记录（未公开）
"已知风险"），所以对齐器必须对四种情况都稳健；这组测试就是那四种情况的可执行规格。
"""

from __future__ import annotations

import unittest

import numpy as np

from bridge.er1_central import IndexAligner


def ramp(n: int, start: int = 0) -> np.ndarray:
    return np.arange(start, start + n, dtype=np.float64)


class TestIndexAligner(unittest.TestCase):
    def test_first_chunk_is_discontinuity(self):
        a = IndexAligner()
        out = a.feed(1000, ramp(128))
        self.assertTrue(out.discontinuity)
        self.assertEqual(out.first_index, 1000)
        self.assertEqual(out.samples.size, 128)
        self.assertEqual(out.mode, "index")
        self.assertEqual(a.mode, "index")

    def test_contiguous_chunks(self):
        a = IndexAligner()
        a.feed(0, ramp(128))
        outs = [a.feed(128, ramp(128)), a.feed(256, ramp(128))]
        for out in outs:
            self.assertFalse(out.discontinuity)
            self.assertEqual(out.gap_samples, 0)
            self.assertEqual(out.samples.size, 128)
        self.assertEqual([o.first_index for o in outs], [128, 256])
        self.assertEqual(a.stats["contiguous"], 2)

    def test_overlap_cuts_prefix(self):
        a = IndexAligner()
        a.feed(0, ramp(128))
        out = a.feed(100, ramp(128))        # 与上一块重叠 28 个样本
        self.assertFalse(out.discontinuity)
        self.assertEqual(out.samples.size, 100, "重叠的 28 个样本应被裁掉")
        # 保留部分的绝对首样本序号 = 旧块起点 100 + 裁掉的前缀 28 = 128
        self.assertEqual(out.first_index, 128)
        np.testing.assert_allclose(out.samples, ramp(128)[28:])
        self.assertEqual(a.stats["overlap"], 1)

    def test_duplicate_window_dropped(self):
        a = IndexAligner()
        a.feed(0, ramp(128))
        out = a.feed(0, ramp(128))          # 完全重复
        self.assertEqual(out.samples.size, 0)
        self.assertFalse(out.discontinuity)
        self.assertEqual(a.stats["duplicate"], 1)

    def test_gap_detected(self):
        a = IndexAligner()
        a.feed(0, ramp(128))
        out = a.feed(200, ramp(128))        # 缺了 72 个样本
        self.assertTrue(out.discontinuity)
        self.assertEqual(out.gap_samples, 72)
        self.assertEqual(out.first_index, 200)
        self.assertEqual(a.stats["gap"], 1)

    def test_negative_first_index_uses_count_mode(self):
        a = IndexAligner()
        out = a.feed(-1, ramp(128))
        self.assertEqual(out.mode, "count")
        self.assertTrue(out.discontinuity)
        self.assertEqual(out.first_index, 0)
        out2 = a.feed(-1, ramp(128))
        self.assertFalse(out2.discontinuity)
        self.assertEqual(out2.first_index, 128)
        self.assertEqual(a.stats["count_mode"], 1)

    def test_auto_downgrade_when_first_index_frozen(self):
        """设备不维护 firstIndex（连续 3 次同值）→ 自动改成累计计数模式。"""
        a = IndexAligner()
        a.feed(5000, ramp(128))
        a.feed(5128, ramp(128))             # 正常一次
        for _ in range(3):                  # 之后 firstIndex 卡住不动
            out = a.feed(5128, ramp(128))
        self.assertEqual(a.mode, "count")
        self.assertEqual(out.mode, "count")
        self.assertTrue(out.discontinuity, "切模式时应重置检测器基准")
        # 切换后按累计计数继续
        nxt = a.feed(5128, ramp(128))
        self.assertFalse(nxt.discontinuity)
        self.assertEqual(nxt.samples.size, 128)
        self.assertEqual(a.stats["count_mode"], 1)

    def test_reset(self):
        a = IndexAligner()
        a.feed(0, ramp(128))
        a.reset()
        out = a.feed(64, ramp(128))
        self.assertTrue(out.discontinuity)
        self.assertEqual(out.first_index, 64)

    def test_untrusted_from_start(self):
        a = IndexAligner(trust_first_index=False)
        out = a.feed(999, ramp(64))
        self.assertEqual(out.mode, "count")
        self.assertTrue(out.discontinuity)
        self.assertEqual(out.samples.size, 64)


if __name__ == "__main__":  # pragma: no cover
    unittest.main(verbosity=2)
