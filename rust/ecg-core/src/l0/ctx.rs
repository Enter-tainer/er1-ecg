//! 上下文与 token（相位 / 绝对偏移）—— **可替换的模型层**（SPEC §5）。
//!
//! 两种"旁信息 token"，都由块内 anchors + `prev_anchor_gap` 推出，解码端不需要 events 表：
//!
//! | `CtxKind` | token | 说明 |
//! |---|---|---|
//! | `Phase` | `0..=phase_bins`（末档是哨兵） | 相对相位 `min(bins-1, pos*bins/beat_len)` |
//! | `Offset` | `0..offset_bins` | **距最近 R 峰的有符号偏移**的分桶（跨拍对齐） |
//!
//! 为什么偏移可能比相位好：RR 在 100–150 样本间波动，而 QRS 宽度固定约 ±8 样本，
//! 同一段波形在不同拍会落进不同**相对相位**桶；**绝对偏移**能跨拍对齐同一个波形成分。
//! （实测：24h oracle 5.519 → 5.282 bit，但真实码流要看学习成本，见 README。）
//!
//! # ctx 公式（逐位一致，**禁止 round/浮点**）
//!
//! ```text
//! q1 = clamp((e[i-1] + 4) >> 3, -8, 8) + 8        # 17 值，>> 是有符号算术右移 = floor
//! q2 = clamp((e[i-2] + 8) >> 4, -6, 6) + 6        # 13 值
//! use_q2: ctx = (tok * 17 + q1) * 13 + q2 ;  N_CTX = tokens * 17 * 13
//! 否则:   ctx =  tok * 17 + q1            ;  N_CTX = tokens * 17
//! ```
//!
//! # 相位（`CtxKind::Phase`，`model_id = 1`）
//!
//! ```text
//! a_k   = 块内 <= i 的最近 anchor；k == 0 时 a_{-1} = -prev_anchor_gap（**从块首往回数**）
//! i < a_0，或 (k == 0 且 prev_anchor_gap == 0xFFFF) → phase = phase_bins（哨兵）
//! 否则 beat_len = a_k - a_{k-1}（必须 > 0）
//!      pos = i - a_k; inv = (phase_bins << 16) / beat_len
//!      phase = min(phase_bins - 1, (pos * inv) >> 16)
//! ```
//!
//! # 绝对偏移（`CtxKind::Offset`，`model_id = 3`）—— SPEC §5.1b 五条规则
//!
//! ```text
//! prev_off = i - a_k        （a_k = 块内 <= i 的最近 anchor）
//! next_off = i - a_{k+1}    （块内下一个 anchor；不存在则无）
//!
//! (i)   两边都有：off = if prev_off <= -next_off { prev_off } else { next_off }（平手取 prev）
//! (ii)  i < a_0 且 prev_anchor_gap 有效：虚拟锚点 a_{-1} = -prev_anchor_gap（**从块首往回数**）
//! (iii) i < a_0 且 gap == 0xFFFF：没有上一锚点 ⇒ **只能取 next_off = i - a_0**
//! (iv)  块内最后一个 anchor 之后：off = i - a_last（正偏移）
//! (v)   完全没有 anchors：off = 0 ⇒ 全部落"峰上"桶 8
//! ```
//!
//! ⚠️ (iii)(v) 曾经写成"落远正桶"，与参考实现不一致 —— 这是跨实现对账时
//! +1..+4 B/条的根因（详见 README §6）。

/// q1 取值数。
pub const Q1_LEVELS: usize = 17;
/// q2 取值数。
pub const Q2_LEVELS: usize = 13;
/// `phase_bins` 的合法上界（SPEC §5：0 / 16 / 32）。
pub const MAX_PHASE_BINS: u32 = 32;


// ---------------------------------------------------------------------------
// 基础分桶
// ---------------------------------------------------------------------------

/// `clamp(x, lo, hi)`。
#[inline(always)]
pub fn clamp_i32(x: i32, lo: i32, hi: i32) -> i32 {
    if x < lo {
        lo
    } else if x > hi {
        hi
    } else {
        x
    }
}

/// `q1 = clamp((e1 + 4) >> 3, -8, 8) + 8` → 0..=16。
#[inline(always)]
pub fn q1_of(e1: i32) -> usize {
    (clamp_i32((e1 + 4) >> 3, -8, 8) + 8) as usize
}

/// `q2 = clamp((e2 + 8) >> 4, -6, 6) + 6` → 0..=12。
#[inline(always)]
pub fn q2_of(e2: i32) -> usize {
    (clamp_i32((e2 + 8) >> 4, -6, 6) + 6) as usize
}

/// 相位上下文编号（`phase_bins` 版；发布档 `model_id = 2` 走通用的 [`ModelSpec::ctx`]）。
///
/// 保留它是为了 `model_id = 1` 的历史兼容与单测锚点，正式编码路径不再调用。
#[allow(dead_code)]
#[inline(always)]
pub fn ctx_of(q1: usize, q2: usize, phase: u8) -> usize {
    (phase as usize * Q1_LEVELS + q1) * Q2_LEVELS + q2
}

/// 相位模型的上下文总数。
#[inline]
pub fn n_ctx(phase_bins: u32) -> usize {
    (phase_bins as usize + 1) * Q1_LEVELS * Q2_LEVELS
}

/// 相位值总数（真实相位 + 1 个哨兵；`phase_bins == 0` 时只有 1 个 0 值）。
#[inline]
pub fn phase_levels(phase_bins: u32) -> usize {
    phase_bins as usize + 1
}

// ---------------------------------------------------------------------------
// token 种类与模型表
// ---------------------------------------------------------------------------

/// 旁信息 token 的种类。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CtxKind {
    /// 相对相位（SPEC §5.1；`model_id = 1`）。
    Phase,
    /// 距最近 R 峰的绝对有符号偏移（`model_id >= 2`）。
    Offset,
}

/// 一套完整的模型常量 + ctx 方案（由头部 `model_id` 唯一确定）。
///
/// **这是跨实现的唯一模型表**：改动必须同步 `SPEC.md` / README / Python 参考实现。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ModelSpec {
    pub id: u8,
    pub kind: CtxKind,
    /// `Phase` 用相位桶数；`Offset` 用偏移桶数。
    pub bins: u32,
    /// ctx 是否包含 `q2`（13 档）。
    pub use_q2: bool,
    /// 每上下文槽数（25 或 37）。
    pub n_slot: usize,
}

impl ModelSpec {
    /// `model_id`（+ 头部 bins 字节，仅 `Phase` 用）→ 规格。未知 id 返回 `None`。
    pub fn from_id(id: u8, header_bins: u32) -> Option<Self> {
        // 编号 → (kind, bins, use_q2, n_slot)
        //
        // **只认 1 和 2**：开发期试过的其它组合（偏移25/45、带 q2、窄槽…）已作废，
        // 不在解码器里留死分支（"不认识的 model_id 绝不尽力解"）。需要跑对照实验时，
        // 直接构造 `ModelSpec` 结构体（字段是 pub 的），不必占用 model_id。
        //   1 = 历史档：相对相位（bins 由头部给 0/16/32）× q1 × q2，N_SLOT=25 —— **只解不产**
        //   3 = 发布档：偏移 39 桶 × q1 + **mantissa 按阶数 m 条件化**（N_SLOT=343），
        //       初值来自随代码内嵌的全局表 `model3_table.bin`（见 `mod.rs::model3_table`）
        //
        // 历史上短暂存在过 `model_id=2`（偏移 ctx + 37 槽，无全局表），**从未发布**，已删除：
        // 解码器不认它（`UnsupportedModel`），避免永久背一个死分支。
        let (kind, bins, use_q2, n_slot) = match id {
            1 => (CtxKind::Phase, header_bins, true, super::model::N_SLOT),
            3 => (CtxKind::Offset, 39, false, super::model::N_SLOT_M3),
            _ => return None,
        };
        if kind == CtxKind::Phase && bins > MAX_PHASE_BINS {
            return None;
        }
        Some(Self {
            id,
            kind,
            bins,
            use_q2,
            n_slot,
        })
    }

    /// token 取值个数（`Phase` 含哨兵）。
    #[inline]
    pub fn n_tokens(&self) -> usize {
        match self.kind {
            CtxKind::Phase => self.bins as usize + 1,
            CtxKind::Offset => self.bins as usize,
        }
    }

    /// 每个 token 下的 ctx 数。
    #[inline]
    pub fn per_token(&self) -> usize {
        if self.use_q2 {
            Q1_LEVELS * Q2_LEVELS
        } else {
            Q1_LEVELS
        }
    }

    /// 上下文总数。
    #[inline]
    pub fn n_ctx(&self) -> usize {
        self.n_tokens() * self.per_token()
    }

    /// ctx 编号。
    #[inline(always)]
    pub fn ctx(&self, q1: usize, q2: usize, tok: u8) -> usize {
        if self.use_q2 {
            (tok as usize * Q1_LEVELS + q1) * Q2_LEVELS + q2
        } else {
            tok as usize * Q1_LEVELS + q1
        }
    }

    /// mantissa 自适应位数。
    #[inline]
    pub fn adapt_mant(&self) -> u32 {
        super::model::adapt_mant_of(self.n_slot)
    }

    /// 人读名字（日志/报告用）。
    pub fn name(&self) -> &'static str {
        match self.id {
            1 => "phase(相对相位,历史)",
            3 => "off39×q1+条件在m(发布)",
            _ => "unknown",
        }
    }
}

// ---------------------------------------------------------------------------
// 偏移分桶
// ---------------------------------------------------------------------------

/// 偏移 → 桶编号。`bins ∈ {25, 39, 45}`，其它值按 39 处理。
#[inline(always)]
pub fn offset_bucket(off: i32, bins: u32) -> usize {
    match bins {
        25 => bucket25(off),
        45 => bucket45(off),
        _ => bucket39(off),
    }
}

/// 39 桶（**SPEC 定版**）：
///
/// ```text
/// a=|off|, s=off<0
/// a<=8      → (s? -a : a) + 8            # 0..16（R 峰 ±8 内一样本一桶）
/// 9<=a<=16  → 17 + (s?4:0) + (a-9)/2     # 17..24
/// 17<=a<=40 → 25 + (s?6:0) + (a-17)/4    # 25..36
/// a>40      → 37 + (s?1:0)               # 37..38
/// ```
#[inline]
fn bucket39(off: i32) -> usize {
    let a = off.unsigned_abs().min(i32::MAX as u32) as i32;
    let neg = off < 0;
    if a <= 8 {
        if neg {
            (8 - a) as usize
        } else {
            (8 + a) as usize
        }
    } else if a <= 16 {
        (17 + if neg { 4 } else { 0 } + (a - 9) / 2) as usize
    } else if a <= 40 {
        (25 + if neg { 6 } else { 0 } + (a - 17) / 4) as usize
    } else {
        (37 + if neg { 1 } else { 0 }) as usize
    }
}

/// 25 桶（敏感性测试用；lead 未给公式，本实现定义）：±8 细（17）+ 两侧各 4 个 4-宽粗桶。
///
/// ```text
/// a<=8 → (s? -a : a) + 8                 # 0..16
/// a>8  → (s?21:17) + min((a-9)/4, 3)     # 17..20 / 21..24（更远并入最外桶）
/// ```
#[inline]
fn bucket25(off: i32) -> usize {
    let a = off.unsigned_abs().min(i32::MAX as u32) as i32;
    let neg = off < 0;
    if a <= 8 {
        if neg {
            (8 - a) as usize
        } else {
            (8 + a) as usize
        }
    } else {
        let idx = ((a - 9) / 4).min(3);
        (if neg { 21 } else { 17 } + idx) as usize
    }
}

/// 45 桶（敏感性测试用；本实现定义）：±8 细（17）+ /2 的 8+8 + /8 的 6+6。
///
/// ```text
/// a<=8      → (s? -a : a) + 8               # 0..16
/// 9<=a<=24  → (s?25:17) + (a-9)/2           # 17..24 / 25..32
/// a>=25     → (s?39:33) + min((a-25)/8, 5)  # 33..38 / 39..44
/// ```
#[inline]
fn bucket45(off: i32) -> usize {
    let a = off.unsigned_abs().min(i32::MAX as u32) as i32;
    let neg = off < 0;
    if a <= 8 {
        if neg {
            (8 - a) as usize
        } else {
            (8 + a) as usize
        }
    } else if a <= 24 {
        ((if neg { 25 } else { 17 }) + (a - 9) / 2) as usize
    } else {
        ((if neg { 39 } else { 33 }) + ((a - 25) / 8).min(5)) as usize
    }
}

/// `i64` 偏移 → 桶（内部饱和到 `i32`）。
#[inline(always)]
fn bucket_of_i64(off: i64, bins: u32) -> u8 {
    let o = if off > i32::MAX as i64 {
        i32::MAX
    } else if off < i32::MIN as i64 {
        i32::MIN
    } else {
        off as i32
    };
    offset_bucket(o, bins) as u8
}

// ---------------------------------------------------------------------------
// 逐块 token 预计算（1 B/样本）
// ---------------------------------------------------------------------------

/// 按模型种类计算整块 token。
pub fn compute_tokens(
    m: usize,
    anchors: &[u32],
    prev_gap: u16,
    spec: &ModelSpec,
    out: &mut Vec<u8>,
) {
    match spec.kind {
        CtxKind::Phase => compute_phases(m, anchors, prev_gap, spec.bins, out),
        CtxKind::Offset => compute_offsets(m, anchors, prev_gap, spec.bins, out),
    }
}

/// 相位 token（SPEC §5.1）。
pub fn compute_phases(m: usize, anchors: &[u32], prev_gap: u16, bins: u32, out: &mut Vec<u8>) {
    out.clear();
    if bins == 0 {
        out.resize(m, 0);
        return;
    }
    let sentinel = bins as u8;
    out.resize(m, sentinel);
    if anchors.is_empty() {
        return;
    }
    let n = anchors.len();
    for k in 0..n {
        let a_k = anchors[k] as usize;
        if a_k >= m {
            break;
        }
        let end = if k + 1 < n {
            (anchors[k + 1] as usize).min(m)
        } else {
            m
        };
        // k > 0 → a_k - a_{k-1}；k == 0 且 gap 有效 → a_k + prev_gap
        // （`prev_anchor_gap` 从**块首**往回数，a_{-1} = -gap ⇒ beat_len = a_k + gap）
        // `saturating_sub` 是纵深防御：锚点已由 `block.rs` 校验为严格升序，
        // 但这两个函数也是公开 API，不能假设调用方一定喂了合法 anchors。
        let beat_len = if k > 0 {
            a_k.saturating_sub(anchors[k - 1] as usize)
        } else if prev_gap != 0xFFFF && prev_gap != 0 {
            a_k + prev_gap as usize
        } else {
            continue;
        };
        if beat_len == 0 {
            continue;
        }
        let inv = ((bins as u64) << 16) / beat_len as u64;
        for i in a_k..end {
            let pos = (i - a_k) as u64;
            let ph = ((pos * inv) >> 16).min((bins - 1) as u64);
            out[i] = ph as u8;
        }
    }
}

/// 有符号偏移 token（距最近 R 峰，按 `bins` 桶化）。
pub fn compute_offsets(m: usize, anchors: &[u32], prev_gap: u16, bins: u32, out: &mut Vec<u8>) {
    out.clear();
    if anchors.is_empty() {
        // 没有任何锚点：`off` 恒为 0 ⇒ 全部落在"峰上"桶 8（确定性退化，仍可编解）
        out.resize(m, offset_bucket(0, bins) as u8);
        return;
    }
    out.resize(m, 0);
    let n = anchors.len();
    let a0 = anchors[0] as usize;

    // ---- a_0 之前：prev 是虚拟锚点 a_{-1} = -prev_gap；gap 不可用时用 -10^6（大到必然取 next）----
    let head_end = a0.min(m);
    let prev_anchor = if prev_gap != 0xFFFF {
        -(prev_gap as i64)
    } else {
        -1_000_000
    };
    for (i, slot) in out.iter_mut().enumerate().take(head_end) {
        let prev_off = i as i64 - prev_anchor;
        let next_off = i as i64 - a0 as i64; // <= 0
        let off = if prev_off <= -next_off {
            prev_off
        } else {
            next_off
        };
        *slot = bucket_of_i64(off, bins);
    }

    // ---- 每个 anchor 拍：i ∈ [a_k, a_{k+1})；最后一拍延伸到块尾 ----
    for k in 0..n {
        let a_k = anchors[k] as usize;
        if a_k >= m {
            break;
        }
        let end = if k + 1 < n {
            (anchors[k + 1] as usize).min(m)
        } else {
            m
        };
        if k + 1 < n {
            let a_next = anchors[k + 1] as i64;
            let a_cur = a_k as i64;
            for i in a_k..end {
                let prev_off = i as i64 - a_cur; // >= 0
                let next_off = i as i64 - a_next; // <= 0
                let off = if prev_off <= -next_off {
                    prev_off
                } else {
                    next_off
                };
                out[i] = bucket_of_i64(off, bins);
            }
        } else {
            // 块内最后一个 anchor：没有 next → 正偏移（尾部落"远正"桶，确定性）
            let a_cur = a_k as i64;
            for i in a_k..end {
                out[i] = bucket_of_i64(i as i64 - a_cur, bins);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn q_buckets_match_spec() {
        let cases = [
            (0i32, 8usize),
            (3, 8),
            (4, 9),
            (11, 9),
            (12, 10),
            (-1, 8),
            (-4, 8),
            (-5, 7),
            (-12, 7),
            (-13, 6),
            (1000, 16),
            (-1000, 0),
        ];
        for (e, want) in cases {
            assert_eq!(q1_of(e), want, "q1(e={e})");
        }
        assert_eq!(q2_of(0), 6);
        assert_eq!(q2_of(7), 6);
        assert_eq!(q2_of(8), 7);
        assert_eq!(q2_of(-1), 6);
        assert_eq!(q2_of(-9), 5);
        assert_eq!(q2_of(1000), 12);
        assert_eq!(q2_of(-1000), 0);
        // 期望值也必须先 clamp 再转 usize（直接 `as usize` 会变成 usize::MAX 导致单测溢出）
        assert_eq!(q2_of(-17), clamp_i32((-17 + 8) >> 4, -6, 6) as usize + 6);
        assert_eq!(q2_of(-17), 5);
        assert_eq!(q2_of(-200), 0);
        assert_eq!(q2_of(200), 12);
        assert_eq!(q1_of(-200), 0);
        assert_eq!(q1_of(0), 8);
        assert_eq!(q1_of(200), 16);
    }

    #[test]
    fn phase_ctx_sizes() {
        assert_eq!(n_ctx(0), 221);
        assert_eq!(n_ctx(16), 17 * 17 * 13);
        assert_eq!(n_ctx(32), 33 * 17 * 13);
        assert_eq!(n_ctx(16), 3757);
        assert_eq!(n_ctx(32), 7293);
        assert_eq!(phase_levels(0), 1);
        assert_eq!(phase_levels(32), 33);
    }

    /// 偏移桶：39 桶版必须与 SPEC 公式每个边界一致，且全值域 < 39。
    #[test]
    fn offset_bucket_39_spec() {
        let b = |o: i32| offset_bucket(o, 39);
        assert_eq!(b(0), 8);
        assert_eq!(b(8), 16);
        assert_eq!(b(-8), 0);
        assert_eq!(b(-1), 7);
        assert_eq!(b(9), 17);
        assert_eq!(b(10), 17);
        assert_eq!(b(11), 18);
        assert_eq!(b(16), 20);
        assert_eq!(b(-9), 21);
        assert_eq!(b(-16), 24);
        assert_eq!(b(17), 25);
        assert_eq!(b(20), 25);
        assert_eq!(b(21), 26);
        assert_eq!(b(40), 30);
        assert_eq!(b(-17), 31);
        assert_eq!(b(-40), 36);
        assert_eq!(b(41), 37);
        assert_eq!(b(-41), 38);
        assert_eq!(b(1_000_000), 37);
        for o in -1000..=1000 {
            assert!(b(o) < 39, "off={o} → {}", b(o));
        }
    }

    #[test]
    fn offset_bucket_other_granularities() {
        for bins in [25u32, 45] {
            for o in -1000..=1000 {
                assert!(
                    offset_bucket(o, bins) < bins as usize,
                    "bins={bins} off={o}"
                );
            }
        }
        assert_eq!(offset_bucket(0, 25), 8);
        assert_eq!(offset_bucket(8, 25), 16);
        assert_eq!(offset_bucket(9, 25), 17);
        assert_eq!(offset_bucket(-1000, 25), 24);
        assert_eq!(offset_bucket(-1000, 45), 44);
    }

    /// 偏移 token：最近 R 峰、跨拍对齐、边界规则。
    #[test]
    fn offset_tokens_semantics() {
        let mut out = Vec::new();
        // anchors: 100, 200；prev_gap=50 → 虚拟锚点 -50
        compute_offsets(300, &[100, 200], 50, 39, &mut out);
        assert_eq!(out[0], 37); // prev=50, |next|=100 → +50 → 远正
        assert_eq!(out[30], 38); // prev=80, |next|=70 → -70 → 远负
        assert_eq!(out[100], 8); // 峰上：prev_off=0
        assert_eq!(out[120], 25); // prev=20 更近 → a=20 → 25+ (20-17)/4 = 25
        assert_eq!(out[150], 37); // 平手取 prev(+50) → 远正
        assert_eq!(out[170], 34); // 取 next(-30) → 31+3
        assert_eq!(out[200], 8);
        assert_eq!(out[250], 37); // 最后一个 anchor 之后 → 正偏移 50 → 远正
        assert!(out.iter().all(|&t| (t as u32) < 39));
    }

    /// SPEC 规则 (iii)：`i < a_0` 且 `prev_anchor_gap == 0xFFFF` ⇒ 没有上一锚点，
    /// 只能取 `next_off = i - a_0`（**不是**"远正桶"）。
    #[test]
    fn offset_tokens_without_prev_gap() {
        let mut out = Vec::new();
        compute_offsets(300, &[100, 200], 0xFFFF, 39, &mut out);
        // i=0 → next_off = -100 → 负远桶 38；i=99 → next_off = -1 → 桶 7
        assert_eq!(out[0], 38);
        assert_eq!(out[99], 7);
        assert_eq!(out[50], offset_bucket(-50, 39) as u8);
        assert_eq!(out[100], 8);
        assert_eq!(out[200], 8);
    }

    /// SPEC 规则 (v)：**没有 anchors ⇒ off 恒为 0 ⇒ 全部落"峰上"桶 8**。
    #[test]
    fn offset_tokens_without_anchors() {
        let mut out = Vec::new();
        compute_offsets(50, &[], 0xFFFF, 39, &mut out);
        assert_eq!(offset_bucket(0, 39), 8);
        assert!(out.iter().all(|&t| t == 8), "无锚点应全部落桶 8");
    }

    #[test]
    fn phase_of_beats() {
        let mut out = Vec::new();
        compute_phases(40, &[10, 30], 10, 16, &mut out);
        assert!(out[..10].iter().all(|&p| p == 16));
        assert_eq!(out[10], 0);
        assert_eq!(out[15], 3);
        assert_eq!(out[20], 7);
        assert_eq!(out[30], 0);
        assert_eq!(out[35], 3);
        compute_phases(40, &[10, 30], 10, 32, &mut out);
        assert_eq!(out[15], 7);
        assert_eq!(out[20], 15);
    }

    #[test]
    fn phase_sentinel_without_prev_gap() {
        let mut out = Vec::new();
        compute_phases(40, &[10, 30], 0xFFFF, 32, &mut out);
        assert!(out[10..30].iter().all(|&p| p == 32));
        assert_eq!(out[30], 0);
        assert_eq!(out[35], 7);
    }

    #[test]
    fn phase_bins_zero_means_no_phase() {
        let mut out = Vec::new();
        compute_phases(40, &[10, 30], 10, 0, &mut out);
        assert!(out.iter().all(|&p| p == 0));
    }

    /// **SPEC §5.1 数值例子**（跨实现对账锚点）。
    #[test]
    fn phase_spec_numeric_example() {
        let mut out = Vec::new();
        compute_phases(400, &[42, 167], 83, 16, &mut out);
        assert!(out[..42].iter().all(|&p| p == 16));
        assert_eq!(out[42], 0, "i=42");
        assert_eq!(out[104], 7, "i=104");
        assert_eq!(out[167], 0, "i=167");
        assert_eq!(out[166], 15, "i=166 clamp");
        let wrong = {
            let inv = ((16u64) << 16) / 83u64;
            ((62 * inv) >> 16).min(15) as u8
        };
        assert_ne!(out[104], wrong, "必须区别于'从 a_0 回数'的错解");
    }

    #[test]
    fn model_spec_table() {
        let m1 = ModelSpec::from_id(1, 16).unwrap();
        assert_eq!(m1.kind, CtxKind::Phase);
        assert_eq!(m1.n_ctx(), 3757);
        assert_eq!((m1.n_slot, m1.adapt_mant()), (25, 6));
        assert_eq!(ModelSpec::from_id(1, 0).unwrap().n_ctx(), 221);
        assert_eq!(ModelSpec::from_id(1, 32).unwrap().n_ctx(), 7293);
        assert!(ModelSpec::from_id(1, 33).is_none());

        // 3 = 发布档：偏移 ctx + mantissa 按 m 条件化
        let w = ModelSpec::from_id(3, 39).unwrap();
        assert_eq!(
            (w.kind, w.bins, w.use_q2, w.n_slot),
            (CtxKind::Offset, 39, false, 343)
        );
        assert_eq!(w.n_ctx(), 663);
        assert_eq!(w.adapt_mant(), 324); // 阈值式解释：全部 mantissa 自适应
        // 头部 bins 不影响偏移档的桶数（legacy 字段，解码端忽略）
        assert_eq!(ModelSpec::from_id(3, 16).unwrap().bins, 39);

        // 其它值一律拒绝（含历史短暂存在的 2；不认识的 model_id 绝不尽力解）
        for id in [0u8, 2, 4, 5, 6, 7, 8, 255] {
            assert!(ModelSpec::from_id(id, 16).is_none(), "id={id}");
        }
        for id in [1u8, 3] {
            let s = ModelSpec::from_id(id, 16).unwrap();
            assert!(s.n_ctx() > 0 && s.n_slot >= 25);
            assert!(!s.name().is_empty());
            assert_eq!(s.n_tokens() * s.per_token(), s.n_ctx());
        }
    }

    /// ctx 必须严格落在 0..n_ctx（否则概率表越界 = 内存安全问题）。
    #[test]
    fn ctx_in_range_all_models() {
        for id in 1..=2u8 {
            for header_bins in [0u32, 16, 32] {
                let Some(s) = ModelSpec::from_id(id, header_bins) else {
                    continue;
                };
                let nc = s.n_ctx();
                for tok in 0..s.n_tokens() as u8 {
                    for e1 in [-1_000_000i32, -20, -1, 0, 1, 20, 1_000_000] {
                        for e2 in [-1_000_000i32, -20, -1, 0, 1, 20, 1_000_000] {
                            let c = s.ctx(q1_of(e1), q2_of(e2), tok);
                            assert!(c < nc, "id={id} tok={tok} c={c} nc={nc}");
                        }
                    }
                }
            }
        }
    }
}
