//! LZMA 风格二进制算术编码器（ECGL0 §4 的**规范级**实现）。
//!
//! 逐位定义与 LZMA 的 `RangeEncoder`/`RangeDecoder` 完全一致，因此任何一份
//! 照抄 LZMA 的 Python 参考实现都能与本实现互相解码（跨实现验证的基础）。
//!
//! ### 状态机
//!
//! ```text
//! 编码器：low(u64) / range(u32) / cache(u8) / cache_size(u32)
//! 解码器：code(u32) / range(u32) / 输入游标
//! ```
//!
//! `shift_low` 是 LZMA 的进位处理：只有 `low` 的低 32 位 < 0xFF000000 **或**
//! 高 32 位非 0 时才把 cache 冲刷出去，否则把 cache 记成"待定"并累加 cache_size
//! （这样连续的 0xFF 字节可以靠进位一次性翻掉）。
//!
//! ### 与"直觉实现"的两处差别（**码流兼容性关键**）
//!
//! 1. `cache/cache_size` 的初值是 `(0, 1)` —— 不是 `(0, 0)`。LZMA 用 `cache_size=1`
//!    预热，代价是**每个字节流开头恒有一个 `0x00` 字节**。解码器必须读 5 字节、
//!    丢弃首字节再把后 4 字节装进 `code`（等价于 LZMA 的 `for i in 0..5`）。
//!    本实现照抄这一约定：跨实现不可能因为"要不要跳首字节"而错位。
//! 2. `flush()` = 5 次 `shift_low()`（LZMA 同款），保证尾部进位全部落地。
//!
//! 因此每个块的码流**至少 5 字节**（少于 5 字节必然是坏流 → `Truncated`）。
//!
//! 禁止浮点：全部 `u32`/`u64` 整数运算，跨平台逐位一致。

use super::model::{MOVE_BITS, PROB_BITS, PROB_ONE};
use crate::l0::L0Error;

/// 归一化阈值：`range` 低于它就左移 8 位并吐出一个字节。
pub(crate) const TOP: u32 = 1 << 24;

/// 编码器。直接写进调用方给的 `Vec<u8>`（避免每块再拷一次）。
pub(crate) struct RangeEncoder<'a> {
    low: u64,
    range: u32,
    cache: u8,
    cache_size: u32,
    out: &'a mut Vec<u8>,
    /// `true` = **不更新概率**（等价于 `MOVE_BITS = ∞`）。
    ///
    /// 只用于"静态表代价 == 自适应码流代价"的对账单测：把更新冻掉之后，
    /// 编码长度必须与用同一张表算出的静态熵几乎逐位相等 —— 这是抓"表极性反了"的闸门。
    /// 正常编解码路径恒为 `false`。
    frozen: bool,
}

impl<'a> RangeEncoder<'a> {
    /// `out` 的当前长度即为本流起点（块头由调用方先写）。
    pub(crate) fn new(out: &'a mut Vec<u8>) -> Self {
        Self {
            low: 0,
            range: u32::MAX,
            // LZMA 的预热约定：见模块文档第 1 条。
            cache: 0,
            cache_size: 1,
            frozen: false,
            out,
        }
    }

    /// LZMA 的进位冲刷。语义：若 `low` 的低 32 位 < 0xFF000000（可以安全进位）
    /// 或 `low` 已溢出到高 32 位（必须进位），就把累计的 cache 全部冲刷出去。
    #[inline(always)]
    fn shift_low(&mut self) {
        if (self.low as u32) < 0xFF00_0000 || (self.low >> 32) != 0 {
            let carry = (self.low >> 32) as u8;
            let mut temp = self.cache;
            loop {
                self.out.push(temp.wrapping_add(carry));
                temp = 0xFF;
                self.cache_size -= 1;
                if self.cache_size == 0 {
                    break;
                }
            }
            self.cache = ((self.low as u32) >> 24) as u8;
        }
        self.cache_size += 1;
        self.low = ((self.low as u32) << 8) as u64;
    }

    /// 按概率 `p`（0..2048，越大越可能出 0）编码一位。
    #[inline(always)]
    /// 冻结概率更新（**仅测试用**，等价 `MOVE_BITS = ∞`）。
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn set_frozen(&mut self, frozen: bool) {
        self.frozen = frozen;
    }

    pub(crate) fn encode_bit(&mut self, p: &mut u16, bit: u32) {
        let bound = (self.range >> PROB_BITS) * (*p as u32);
        if bit == 0 {
            self.range = bound;
            if !self.frozen {
                *p += (PROB_ONE - *p) >> MOVE_BITS;
            }
        } else {
            self.low += bound as u64;
            self.range -= bound;
            if !self.frozen {
                *p -= *p >> MOVE_BITS;
            }
        }
        while self.range < TOP {
            self.range <<= 8;
            self.shift_low();
        }
    }

    /// 等概率位（残差低位）。
    #[inline(always)]
    pub(crate) fn encode_direct(&mut self, bit: u32) {
        self.range >>= 1;
        if bit != 0 {
            self.low += self.range as u64;
        }
        while self.range < TOP {
            self.range <<= 8;
            self.shift_low();
        }
    }

    /// 收尾：5 次 `shift_low`（LZMA 同款）。
    #[inline]
    pub(crate) fn finish(mut self) {
        for _ in 0..5 {
            self.shift_low();
        }
    }
}

/// 解码器。`buf` 必须**恰好**是这一块自己的码流（块间不共享状态）。
pub(crate) struct RangeDecoder<'a> {
    code: u32,
    range: u32,
    buf: &'a [u8],
    pos: usize,
}

impl<'a> RangeDecoder<'a> {
    /// 初始化：读 5 字节，丢首字节（LZMA 预热），后 4 字节装 `code`。
    pub(crate) fn new(buf: &'a [u8]) -> Result<Self, L0Error> {
        if buf.len() < 5 {
            return Err(L0Error::Truncated);
        }
        // 首字节必须是 0x00（编码器 cache 预热的产物）。不校验会掩盖"非本格式"
        // 的输入，但有 CRC 与 magic 兜底，这里只做便宜的一致性检查。
        if buf[0] != 0 {
            return Err(L0Error::Corrupt("range coder leading byte"));
        }
        let mut code = 0u32;
        for &b in &buf[1..5] {
            code = (code << 8) | b as u32;
        }
        Ok(Self {
            code,
            range: u32::MAX,
            buf,
            pos: 5,
        })
    }

    /// 取下一个字节。越界 = 码流被截断（**不 panic**）。
    #[inline(always)]
    fn next_byte(&mut self) -> Result<u8, L0Error> {
        let b = *self.buf.get(self.pos).ok_or(L0Error::Truncated)?;
        self.pos += 1;
        Ok(b)
    }

    #[inline(always)]
    fn normalize(&mut self) -> Result<(), L0Error> {
        while self.range < TOP {
            self.range <<= 8;
            self.code = (self.code << 8) | self.next_byte()? as u32;
        }
        Ok(())
    }

    #[inline(always)]
    pub(crate) fn decode_bit(&mut self, p: &mut u16) -> Result<u32, L0Error> {
        let bound = (self.range >> PROB_BITS) * (*p as u32);
        let bit = if self.code < bound {
            self.range = bound;
            *p += (PROB_ONE - *p) >> MOVE_BITS;
            0
        } else {
            self.code -= bound;
            self.range -= bound;
            *p -= *p >> MOVE_BITS;
            1
        };
        self.normalize()?;
        Ok(bit)
    }

    #[inline(always)]
    pub(crate) fn decode_direct(&mut self) -> Result<u32, L0Error> {
        self.range >>= 1;
        let bit = if self.code >= self.range {
            self.code -= self.range;
            1
        } else {
            0
        };
        self.normalize()?;
        Ok(bit)
    }

    /// 已消费的字节数（诊断用；正常解码不会用到）。
    #[cfg(test)]
    pub(crate) fn consumed(&self) -> usize {
        self.pos
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::l0::model::PROB_INIT;

    /// 编码 → 解码 的逐位往返：覆盖 0/极小/极大概率与长短流。
    #[test]
    fn roundtrip_bits() {
        let mut bits: Vec<(u32, bool)> = Vec::new();
        // 确定性的伪随机位串（不引入 rand 依赖）
        let mut s = 0x1234_5678u32;
        for _ in 0..20_000 {
            s = s.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            bits.push(((s >> 28) & 1, (s >> 20) & 1 == 1));
        }
        // 极端段：全 0、全 1、交替
        bits.extend(std::iter::repeat((0u32, true)).take(1000));
        bits.extend(std::iter::repeat((1u32, true)).take(1000));
        bits.extend((0..1000).map(|i| ((i % 2) as u32, i % 3 == 0)));

        let mut out: Vec<u8> = Vec::new();
        let mut probs = [[PROB_INIT; 2]; 3];
        {
            let mut enc = RangeEncoder::new(&mut out);
            for &(slot, bit) in &bits {
                enc.encode_bit(&mut probs[slot as usize][bit as usize], bit as u32);
            }
            enc.finish();
        }

        let mut dprobs = [[PROB_INIT; 2]; 3];
        let mut dec = RangeDecoder::new(&out).expect("合法码流");
        for &(slot, bit) in &bits {
            let got = dec.decode_bit(&mut dprobs[slot as usize][bit as usize]).unwrap();
            assert_eq!(got as u8, bit as u8);
        }
        assert!(dec.consumed() <= out.len());
    }

    /// direct 位（不进概率表）必须也能往返。
    #[test]
    fn roundtrip_direct() {
        let mut out: Vec<u8> = Vec::new();
        {
            let mut enc = RangeEncoder::new(&mut out);
            for i in 0..5_000u32 {
                enc.encode_direct(i & 1);
                enc.encode_direct((i >> 1) & 1);
            }
            enc.finish();
        }
        let mut dec = RangeDecoder::new(&out).unwrap();
        for i in 0..5_000u32 {
            assert_eq!(dec.decode_direct().unwrap(), i & 1);
            assert_eq!(dec.decode_direct().unwrap(), (i >> 1) & 1);
        }
    }

    /// 码流必然以 0x00 开头（LZMA 预热），且不足 5 字节一定报 Truncated。
    #[test]
    fn leading_zero_and_truncation() {
        let mut out: Vec<u8> = Vec::new();
        let mut p = PROB_INIT;
        {
            let mut enc = RangeEncoder::new(&mut out);
            enc.encode_bit(&mut p, 1);
            enc.finish();
        }
        assert_eq!(out[0], 0, "LZMA 预热字节");
        assert!(out.len() >= 5);
        for n in 0..5 {
            assert!(matches!(
                RangeDecoder::new(&out[..n]),
                Err(L0Error::Truncated)
            ));
        }
        // 首字节非 0 → 明确报错而不是静默错位
        let mut bad = out.clone();
        bad[0] = 1;
        assert!(RangeDecoder::new(&bad).is_err());
    }
}
