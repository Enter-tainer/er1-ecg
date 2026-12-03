//! 残差模型（ECGL0 §5）。编码器与解码器共用本文件的二值化，保证逐位对称。
//!
//! ### 槽位布局（`probs[N_CTX][n_slot]`）
//!
//! | 槽 | 用途 |
//! |---|---|
//! | 0 | zero 标志（`u != 0`） |
//! | 1..=18 | 阶数一元码：`t = 0..=17` 各用**独立**槽（**不截断**） |
//! | 19.. | mantissa 顶部 `adapt_mant` 位（`k < adapt_mant` 自适应；`k >= adapt_mant` 走 `encode_direct`） |
//!
//! `n_slot = 19 + adapt_mant`：
//! * `25`（`adapt_mant = 6`）= 冻结档（`model_id = 1`）
//! * `37`（`adapt_mant = 18`，mantissa 全自适应）= 宽槽档（实验：ctx 变少后稀疏问题缓解）
//!
//! ### 二值化（zigzag 先做，符号并入幅度）—— 规范级，逐字实现
//!
//! ```text
//! u = zigzag(e) = if e >= 0 { 2e } else { -2e-1 }        # |e| ≤ 131071 → m ≤ 17
//! bit0: (u != 0)                                          prob[ctx][0]
//! 若 u > 0:
//!   m = floor(log2 u)
//!   阶数：t = 0..=m 共 m+1 位，t<m 发 1、t==m 发 0        prob[ctx][1 + t]
//!   尾数：k = 0..m-1 共 m 位，从最高 mantissa 位起
//!         k < adapt_mant → prob[ctx][19 + k]；否则 encode_direct
//! ```
//!
//! 解码严格镜像：数 1 得 `m` → `u = (1<<m) | Σ bit_k << (m-1-k)` → unzigzag。
//!
//! ### 常量与 `model_id`
//!
//! `PROB_BITS` / `MOVE_BITS` / `n_slot` 是**版本内固定常量，不进头部字段**；
//! 头部只在 off 61 放一个 `model_id` 字节，标识"完整常量集 + ctx 方案"。
//! 解码端不认识就 `UnsupportedModel(id)`，**绝不"尽力解"**。常量变更 → `model_id += 1`。

use super::range::{RangeDecoder, RangeEncoder};
use super::L0Error;

/// 概率精度位数（定版 11）。
pub const PROB_BITS: u32 = 11;
/// 自适应速率（定版 5：4 条记录聚合最优）。
pub const MOVE_BITS: u32 = 5;

/// 概率表初值。
pub const PROB_INIT: u16 = 1 << (PROB_BITS - 1);
/// 概率上限（`PROB_BITS` 位的满量程）。
pub(crate) const PROB_ONE: u16 = 1 << PROB_BITS;
/// 先验表允许的最小/最大概率（避免 range coder 退化）。
pub const PRIOR_MIN: u16 = 31;
pub const PRIOR_MAX: u16 = PROB_ONE - 31;

/// 每上下文槽数（冻结档，`model_id=1..=5`）：1 zero + 18 unary + 6 mantissa。
pub const N_SLOT: usize = 25;
/// `model_id=3`：mantissa 槽**同时条件在阶数 `m` 上** → 1 + 18 + 18×18 = 343。
///
/// 槽位：`0` = zero 标志；`1 + t` = unary（`t = 0..=17`）；`19 + m*18 + k` = mantissa 第 k 位。
/// `m` 是解码端先从 unary 解出来的，所以完全因果、不需要额外旁信息。
pub const N_SLOT_M3: usize = 343;
/// `model_id=3` 的 mantissa 槽基址。
pub const MANT_M3_BASE: usize = 19;
/// `model_id=3` 的 mantissa 每个 `m` 占的槽数（= 18，覆盖 k = 0..17）。
pub const MANT_M3_STRIDE: usize = 18;
/// unary 槽起点（槽 1..=18 对应 t = 0..=17）。
const UNARY_SLOT0: usize = 1;
/// mantissa 槽起点。
pub const MANT_SLOT0: usize = 19;
/// `floor(log2 u)` 的合理上界（|e| ≤ 131071 → m ≤ 17）。超过即坏流。
const MAX_EXP: u32 = 17;

/// 由槽数推 mantissa 自适应位数（按"第几位 k"索引的档位用；`model_id=3` 见 [`mant_slot`]）。
#[inline]
pub const fn adapt_mant_of(n_slot: usize) -> u32 {
    (n_slot - MANT_SLOT0) as u32
}

/// mantissa 槽号。`model_id=3` 条件在阶数 `m` 上（`19 + m*18 + k`），其余档按 `k` 平铺。
#[inline(always)]
pub(crate) fn mant_slot(n_slot: usize, m: u32, k: u32) -> usize {
    if n_slot == N_SLOT_M3 {
        MANT_M3_BASE + (m as usize) * MANT_M3_STRIDE + k as usize
    } else {
        MANT_SLOT0 + k as usize
    }
}

/// mantissa 走自适应（而非 `encode_direct`）的位数。
///
/// `model_id=3` 的每个 `m` 都有自己的 18 个槽，而 `k < m ≤ 17` ⇒ **全部自适应**（无 direct 位）。
#[inline(always)]
pub(crate) fn adapt_mant_eff(n_slot: usize) -> u32 {
    if n_slot == N_SLOT_M3 {
        MANT_M3_STRIDE as u32
    } else {
        adapt_mant_of(n_slot)
    }
}

/// 概率表：`n_ctx × n_slot` 的扁平 `u16`。
///
/// 用 `Vec` 而不是栈数组：偏移上下文档的上下文可达 1e4 量级，栈上放不下。
/// 每条记录复用一份，sync 点 `reset()`。
#[derive(Clone)]
pub(crate) struct Probs {
    p: Vec<u16>,
    n_ctx: usize,
    n_slot: usize,
}

impl Probs {
    pub(crate) fn new(n_ctx: usize, n_slot: usize) -> Self {
        debug_assert!(n_slot > MANT_SLOT0 && n_slot <= N_SLOT_M3);
        Self {
            p: vec![PROB_INIT; n_ctx * n_slot],
            n_ctx,
            n_slot,
        }
    }

    /// 取某上下文的 `n_slot` 个槽。
    #[inline(always)]
    pub(crate) fn row(&mut self, ctx: usize) -> &mut [u16] {
        debug_assert!(ctx < self.n_ctx);
        let s = self.n_slot;
        &mut self.p[ctx * s..ctx * s + s]
    }

    /// 重新初始化（sync 点复用同一块内存）。
    ///
    /// 发布路径统一走 [`Probs::init_from`]（`None` 等价于重置为 `PROB_INIT`），
    /// 这里保留一份显式的"无先验重置"，供单测与自解释用。
    #[allow(dead_code)]
    pub(crate) fn reset(&mut self) {
        self.p.fill(PROB_INIT);
    }

    /// 用**先验表**初始化（`None`/长度不符 → 退回 `PROB_INIT`）。
    ///
    /// 先验表的元素会被 clamp 到 `[PRIOR_MIN, PRIOR_MAX]`：range coder 要求概率既不能
    /// 是 0（`bound` 会变 0 → 编不动）也不能到满量程（range 会塌），这两个边界是"硬伤"。
    pub(crate) fn init_from(&mut self, prior: Option<&[u16]>) {
        match prior {
            Some(p) if p.len() == self.p.len() => {
                for (d, &s) in self.p.iter_mut().zip(p.iter()) {
                    *d = s.clamp(PRIOR_MIN, PRIOR_MAX);
                }
            }
            _ => self.p.fill(PROB_INIT),
        }
    }

    /// 当前概率表快照（先验实验落盘用）。
    pub(crate) fn snapshot(&self) -> &[u16] {
        &self.p
    }

    /// `(n_ctx, n_slot)`：窗口解码复用时用来判断形状是否匹配。
    #[inline]
    pub(crate) fn shape(&self) -> (usize, usize) {
        (self.n_ctx, self.n_slot)
    }

    /// 概率表字节数（诊断用；model 2 = 49,062 B，model 3 = 455,358 B）。
    #[allow(dead_code)]
    pub(crate) fn bytes(&self) -> usize {
        self.p.len() * 2
    }
}

/// zigzag：`e >= 0 → 2e`，`e < 0 → -2e-1`。
#[inline(always)]
pub(crate) fn zigzag(e: i32) -> u32 {
    ((e << 1) ^ (e >> 31)) as u32
}

/// zigzag 逆变换。
#[inline(always)]
pub(crate) fn unzigzag(u: u32) -> i32 {
    ((u >> 1) as i32) ^ -((u & 1) as i32)
}

/// 编码一个残差。`p` 是该上下文的槽数组（长度 = `n_slot`）。
#[inline(always)]
pub(crate) fn encode_residual(enc: &mut RangeEncoder<'_>, p: &mut [u16], e: i32, n_slot: usize) {
    let adapt_mant = adapt_mant_eff(n_slot);
    let u = zigzag(e);
    if u == 0 {
        enc.encode_bit(&mut p[0], 0);
        return;
    }
    enc.encode_bit(&mut p[0], 1);

    let m = 31 - u.leading_zeros(); // floor(log2 u)，u > 0；m ≤ 17

    // (a) 阶数：m 个 1 + 1 个 0，t = 0..=m，各用独立槽（不截断）
    let mut t = 0u32;
    while t <= m {
        let bit = if t < m { 1 } else { 0 };
        enc.encode_bit(&mut p[UNARY_SLOT0 + t as usize], bit);
        t += 1;
    }

    // (b) 尾数：m 位，从最高位起；顶部 adapt_mant 位自适应，其余等概率
    let mut k = 0u32;
    while k < m {
        let bit = (u >> (m - 1 - k)) & 1;
        if k < adapt_mant {
            enc.encode_bit(&mut p[mant_slot(n_slot, m, k)], bit);
        } else {
            enc.encode_direct(bit);
        }
        k += 1;
    }
}

/// 解码一个残差。任何越界/非法都返回 `Err`（**不 panic**）。
#[inline(always)]
pub(crate) fn decode_residual(
    dec: &mut RangeDecoder<'_>,
    p: &mut [u16],
    n_slot: usize,
) -> Result<i32, L0Error> {
    let adapt_mant = adapt_mant_eff(n_slot);
    if dec.decode_bit(&mut p[0])? == 0 {
        return Ok(0);
    }
    let mut m = 0u32;
    loop {
        if m > MAX_EXP {
            return Err(L0Error::Corrupt("residual exponent out of range"));
        }
        let bit = dec.decode_bit(&mut p[UNARY_SLOT0 + m as usize])?;
        if bit == 0 {
            break;
        }
        m += 1;
    }
    let mut u = 1u32 << m;
    let mut k = 0u32;
    while k < m {
        let bit = if k < adapt_mant {
            dec.decode_bit(&mut p[mant_slot(n_slot, m, k)])?
        } else {
            dec.decode_direct()?
        };
        u |= bit << (m - 1 - k);
        k += 1;
    }
    Ok(unzigzag(u))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slots_layout_fits() {
        assert!(UNARY_SLOT0 + MAX_EXP as usize <= 18);
        assert_eq!(adapt_mant_of(N_SLOT), 6);
        assert_eq!(N_SLOT_M3, 343);
        assert_eq!(adapt_mant_eff(N_SLOT_M3), 18);
        // m 最大 17、k 最大 16 ⇒ 最大槽号 19 + 17*18 + 16 = 341 < 343
        assert!(mant_slot(N_SLOT_M3, 17, 16) < N_SLOT_M3);
        assert_eq!(mant_slot(N_SLOT_M3, 0, 0), 19);
        assert_eq!(mant_slot(N_SLOT_M3, 1, 0), 37);
        assert_eq!(mant_slot(N_SLOT_M3, 2, 1), 56);
        assert_eq!(mant_slot(N_SLOT, 0, 0), MANT_SLOT0);
        assert_eq!(N_SLOT, 25, "冻结档槽数");
        assert_eq!(MOVE_BITS, 5);
        assert_eq!(PROB_BITS, 11);
    }

    #[test]
    fn zigzag_roundtrip_and_extremes() {
        for e in [
            0i32, 1, -1, 2, -2, 7, -7, 32767, -32768, 65535, -65535, 131_071, -131_071,
        ] {
            assert_eq!(unzigzag(zigzag(e)), e, "e={e}");
        }
        assert_eq!(zigzag(0), 0);
        assert_eq!(zigzag(1), 2);
        assert_eq!(zigzag(-1), 1);
        assert_eq!(31 - zigzag(131_071).leading_zeros(), 17);
        assert_eq!(31 - zigzag(-131_071).leading_zeros(), MAX_EXP);
    }

    /// 所有量级 × 两种槽数都能无损往返。
    ///
    /// 上界 `|e| ≤ 131071`：`|e| = 2^17` 会让 zigzag 到 262144 → `m = 18` 越界，
    /// 解码端按坏流处理，所以不能拿 2^17 当输入。
    #[test]
    fn residual_roundtrip_all_magnitudes() {
        let mut cases: Vec<i32> = Vec::new();
        for k in 0..=16u32 {
            let v = 1i32 << k;
            cases.extend([v, -v, v - 1, -(v - 1), v + 1, -(v + 1)]);
        }
        cases.extend([0, 1, -1, 131_071, -131_071, 65_535, -65_535, 131_070, -131_070]);
        for &e in &cases {
            assert!(e.abs() <= 131_071, "测试输入越界: {e}");
        }
        for n_slot in [N_SLOT, N_SLOT_M3] {
            for &e in &cases {
                let mut probs = Probs::new(1, n_slot);
                probs.reset();
                let mut out: Vec<u8> = Vec::new();
                {
                    let mut enc = RangeEncoder::new(&mut out);
                    encode_residual(&mut enc, probs.row(0), e, n_slot);
                    enc.finish();
                }
                let mut dprobs = Probs::new(1, n_slot);
                let mut dec = RangeDecoder::new(&out).unwrap();
                let got = decode_residual(&mut dec, dprobs.row(0), n_slot).unwrap();
                assert_eq!(got, e, "n_slot={n_slot}");
            }
        }
    }

    /// 自适应序列：编解码双方的上下文与概率表必须同步（错一位立刻爆炸）。
    #[test]
    fn residual_sequence_roundtrip() {
        let mut s = 0xDEAD_BEEFu32;
        let mut es = Vec::new();
        for i in 0..8_000 {
            s = s.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            let amp = 1i32 << ((i / 1000) % 8);
            es.push(((s >> 16) as i32 % (2 * amp + 1)) - amp);
        }
        let nc = crate::l0::ctx::n_ctx(16);
        for n_slot in [N_SLOT, N_SLOT_M3] {
            let mut probs = Probs::new(nc, n_slot);
            let mut out: Vec<u8> = Vec::new();
            {
                let mut enc = RangeEncoder::new(&mut out);
                let (mut p1, mut p2) = (0i32, 0i32);
                for &e in &es {
                    let c = crate::l0::ctx::ctx_of(
                        crate::l0::ctx::q1_of(p1),
                        crate::l0::ctx::q2_of(p2),
                        0,
                    );
                    encode_residual(&mut enc, probs.row(c), e, n_slot);
                    p2 = p1;
                    p1 = e;
                }
                enc.finish();
            }
            let mut dprobs = Probs::new(nc, n_slot);
            let mut dec = RangeDecoder::new(&out).unwrap();
            let (mut p1, mut p2) = (0i32, 0i32);
            for &e in &es {
                let c =
                    crate::l0::ctx::ctx_of(crate::l0::ctx::q1_of(p1), crate::l0::ctx::q2_of(p2), 0);
                let got = decode_residual(&mut dec, dprobs.row(c), n_slot).unwrap();
                assert_eq!(got, e);
                p2 = p1;
                p1 = got;
            }
        }
    }

    // ---------------- model_id = 3（全局静态表 + mantissa 按 m 条件化） ----------------

    /// 表的形状、值域与抽样锚点（sha256 见 `mod.rs::model3_table`）。
    #[test]
    fn model3_table_shape_and_anchors() {
        let t = crate::l0::model3_table();
        assert_eq!(t.len(), 663 * N_SLOT_M3, "表必须是 663 × 343");
        assert_eq!(t.len(), 227_409);
        assert_eq!(t.iter().copied().min(), Some(31));
        assert_eq!(t.iter().copied().max(), Some(2017));
        // 抽样锚点（来自 `probs0_u16le.bin`；表变了这些断言必须一起改，并 bump model_id）
        assert_eq!(t[0], 31);
        assert_eq!(t[1], 31);
        assert_eq!(t[3], 35);
        assert_eq!(t[4], 79);
        assert_eq!(t[5], 171);
        assert_eq!(t[19], 1024);
        assert_eq!(t[66_500], 1024);
        assert_eq!(t[227_198], 1668);
        assert_eq!(t[227_283], 2014);
        assert_eq!(t[227_408], 1024);
        // 表里大量槽是"中性"的 1024（未见过的 (ctx, m, k) 组合）—— 这是正常现象
        let neutral = t.iter().filter(|&&v| v == 1024).count();
        assert!(neutral > 100_000, "neutral={neutral}");
    }

    /// 把残差按 `model_id=3` 的二值化拆成 `(slot, bit)` 序列（测试用独立实现）。
    fn binarize_m3(e: i32, n_slot: usize, out: &mut Vec<(usize, u32)>) {
        let u = zigzag(e);
        if u == 0 {
            out.push((0, 0));
            return;
        }
        out.push((0, 1));
        let m = 31 - u.leading_zeros();
        let mut t = 0u32;
        while t <= m {
            out.push((1 + t as usize, if t < m { 1 } else { 0 }));
            t += 1;
        }
        let mut k = 0u32;
        while k < m {
            out.push((mant_slot(n_slot, m, k), (u >> (m - 1 - k)) & 1));
            k += 1;
        }
    }

    /// **极性闸门**：冻结概率更新（等价 `MOVE_BITS = ∞`）时，自适应码流长度必须等于
    /// 用同一张表算出的静态熵。
    ///
    /// 这条测试存在的唯一目的：**抓"表极性反了"**（把表当 `P(bit=1)` 用）这个 bug ——
    /// 那种 bug 能跑、不 panic、只是码率悄悄变差。如果把表反着用，`cost_flipped` 会远大于
    /// 实际码流代价，下面的 `assert` 立刻打红。
    #[test]
    fn model3_frozen_equals_static_cost() {
        let n_slot = N_SLOT_M3;
        let table = crate::l0::model3_table();
        let ctx = 0usize; // 表第一行（偏离均匀最远，最容易暴露极性错误）

        // 造一段有结构的残差（幅度按段变化，近似真实 2 阶差分）
        let mut es: Vec<i32> = Vec::new();
        let mut st = 0x1234_5678u32;
        for i in 0..20_000u32 {
            st = st.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            let amp = 1i32 << (1 + (i / 2_000) % 6);
            es.push(((st >> 16) as i32 % (2 * amp + 1)) - amp);
        }

        // (a) 静态代价：表值 = P(bit == 0) × 2048
        let row = &table[ctx * n_slot..(ctx + 1) * n_slot];
        let mut bits: Vec<(usize, u32)> = Vec::new();
        for &e in &es {
            binarize_m3(e, n_slot, &mut bits);
        }
        let cost_of = |flip: bool| -> f64 {
            let mut c = 0f64;
            for &(slot, bit) in &bits {
                let p0 = row[slot] as f64;
                let p0 = if flip { PROB_ONE as f64 - p0 } else { p0 };
                let p = if bit == 0 { p0 } else { PROB_ONE as f64 - p0 };
                c -= (p / PROB_ONE as f64).log2();
            }
            c
        };
        let static_cost = cost_of(false);
        let flipped_cost = cost_of(true);

        // (b) 冻结更新后编码
        let mut probs = Probs::new(663, n_slot);
        probs.init_from(Some(table));
        let mut out: Vec<u8> = Vec::new();
        {
            let mut enc = RangeEncoder::new(&mut out);
            enc.set_frozen(true);
            for &e in &es {
                encode_residual(&mut enc, probs.row(ctx), e, n_slot);
            }
            enc.finish();
        }
        let actual = out.len() as f64 * 8.0;

        // 允许 ≤8 字节的收尾/进整误差（`finish()` 会冲 5 字节）
        assert!(
            (actual - static_cost).abs() <= 64.0,
            "冻结更新后码流 {actual:.0} bit 必须≈静态熵 {static_cost:.0} bit"
        );
        // 极性反了会显著更贵 —— 这是"表被反着用"的直接证据
        assert!(
            flipped_cost > static_cost + 500.0,
            "反极性代价 {flipped_cost:.0} 应远大于 {static_cost:.0}"
        );

        // (c) 正常自适应（MOVE_BITS=5）应贴近静态表代价：差太多说明表与流不匹配/槽映射错
        let mut probs2 = Probs::new(663, n_slot);
        probs2.init_from(Some(table));
        let mut out2: Vec<u8> = Vec::new();
        {
            let mut enc = RangeEncoder::new(&mut out2);
            for &e in &es {
                encode_residual(&mut enc, probs2.row(ctx), e, n_slot);
            }
            enc.finish();
        }
        let adaptive = out2.len() as f64 * 8.0;
        // 自适应只会更便宜或持平（表与流不匹配时学得更快）；"明显更贵"说明槽映射或表用法错了
        assert!(
            adaptive <= static_cost * 1.02 + 64.0,
            "自适应 {adaptive:.0} bit 不应明显贵于静态 {static_cost:.0} bit"
        );
    }

    /// `probs` 必须是**堆上的 `Vec<u16>`**：`model_id=3` 是 455 KB，绝不能内联到栈
    /// （wasm 栈只有 1 MB）。
    #[test]
    fn probs_m3_is_heap_backed() {
        assert!(
            std::mem::size_of::<Probs>() <= 64,
            "Probs 本体只有指针/长度，表在堆上；实际 {}",
            std::mem::size_of::<Probs>()
        );
        let p = Probs::new(663, N_SLOT_M3);
        assert_eq!(p.shape(), (663, N_SLOT_M3));
        assert_eq!(p.bytes(), 663 * 343 * 2);
        assert_eq!(p.bytes(), 454_818);
    }

    #[test]
    fn probs_reset_and_size() {
        let mut p = Probs::new(10, N_SLOT);
        assert_eq!(p.bytes(), 10 * N_SLOT * 2);
        p.row(3)[0] = 7;
        p.reset();
        assert_eq!(p.row(3)[0], PROB_INIT);
    }
}
