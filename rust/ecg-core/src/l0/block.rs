//! 块编解码（v2 布局）：块头 + 锚点阵列 + 该块的算术编码流。
//!
//! !!! 注意（v1.1 关键）：**块不再是概率重置边界**。
//! 概率表由调用方（`mod.rs`）持有并按 `sync_samples` 重置；块只负责"用当前概率表
//! 编码这一段"。所以随机访问要回到最近的 sync 点重放（见 `decode_l0_window`）。
//!
//! ### 块头（小端，9 B）
//!
//! ```text
//! off 0 : u8  mode             0 = DELTA, 1 = DELTA + LTP
//! off 1 : i32 first_adc        本块首点绝对值
//! off 5 : u16 n_anchors        块内 R 峰锚点个数（两种 mode 都写）
//! off 7 : u16 prev_anchor_gap  块首往回数到上一拍锚点的距离；无则 0xFFFF
//! off 9 : 锚点阵列（仅 n_anchors > 0 时存在）
//! ```
//!
//! ### 锚点阵列（u8 差分）
//!
//! ```text
//! u32 anchors[0]                 首个锚点绝对偏移
//! u8  gap_k  (k = 1..n-1)        gap = anchors[k] - anchors[k-1] ≥ 1
//! u8  0xFF + u32 anchors[k]      gap ≥ 255 时的逃逸（RR 异常/漏检才会用到）
//! ```
//!
//! ### 预测（mode 1，LTP；v2 默认不产）
//!
//! 锚点把块切成拍：第 k 拍 = `[anchors[k], anchors[k+1])`。对拍内样本 `i`：
//! `j = i - anchors[k]`，`src = anchors[k-1] + j`，若 `1 <= src < i`：
//! `base = b[i-1] + (b[src] - b[src-1])`，否则退化为 `b[i-1]`。
//!
//! ### 旁信息 token
//!
//! ctx 用到的 token（相位或绝对偏移）由 [`compute_tokens`] 按 [`ModelSpec`] 预计算，
//! 块内长度 = 样本数（1 B/样本），编解码两侧同一份整数运算。

use super::ctx::{compute_tokens, q1_of, q2_of, ModelSpec};
use super::model::{decode_residual, encode_residual, Probs};
use super::range::{RangeDecoder, RangeEncoder};
use super::L0Error;

/// 纯差分模式。
pub const MODE_DELTA: u8 = 0;
/// 差分 + 节拍长时预测。
pub const MODE_LTP: u8 = 1;

/// 块头固定字节数。
pub const BLOCK_HEAD: usize = 9;
/// 锚点 gap 的逃逸标记。
const GAP_ESCAPE: u8 = 0xFF;
/// `prev_anchor_gap` 的"无上一拍"标记。
pub const NO_PREV_GAP: u16 = 0xFFFF;

/// 锚点阵列字节数（与实际写入一致；用于预估块长）。
pub fn anchors_len(anchors: &[u32]) -> usize {
    if anchors.is_empty() {
        // 无锚点时锚点阵列**一个字节都不写**（不是 4 B 的"首个绝对偏移"）。
        // 曾经这里返回 4，导致块长估算比实际多 4 B/块 —— 对账时会算出"莫名其妙的偏差"。
        return 0;
    }
    let mut n = 4;
    for w in anchors.windows(2) {
        n += if w[1] - w[0] >= GAP_ESCAPE as u32 { 5 } else { 1 };
    }
    n
}

fn write_header(out: &mut Vec<u8>, first: i16, mode: u8, anchors: &[u32], prev_gap: u16) {
    out.push(mode);
    out.extend_from_slice(&(first as i32).to_le_bytes());
    out.extend_from_slice(&(anchors.len() as u16).to_le_bytes());
    out.extend_from_slice(&prev_gap.to_le_bytes());
    if let Some(&a0) = anchors.first() {
        out.extend_from_slice(&a0.to_le_bytes());
        for w in anchors.windows(2) {
            let gap = w[1] - w[0];
            if gap >= GAP_ESCAPE as u32 {
                out.push(GAP_ESCAPE);
                out.extend_from_slice(&w[1].to_le_bytes());
            } else {
                out.push(gap as u8);
            }
        }
    }
}

/// 解析块头 + 锚点。返回 `(mode, first_adc, prev_gap, 码流起点)`。
fn parse_header(
    buf: &[u8],
    m: usize,
    anchors: &mut Vec<u32>,
) -> Result<(u8, i16, u16, usize), L0Error> {
    if buf.len() < BLOCK_HEAD {
        return Err(L0Error::Truncated);
    }
    let mode = buf[0];
    if mode != MODE_DELTA && mode != MODE_LTP {
        return Err(L0Error::Corrupt("unknown block mode"));
    }
    let first = i32::from_le_bytes([buf[1], buf[2], buf[3], buf[4]]);
    if first < i16::MIN as i32 || first > i16::MAX as i32 {
        return Err(L0Error::Corrupt("first_adc out of i16 range"));
    }
    let n_anchors = u16::from_le_bytes([buf[5], buf[6]]) as usize;
    let prev_gap = u16::from_le_bytes([buf[7], buf[8]]);

    anchors.clear();
    let mut pos = BLOCK_HEAD;
    if n_anchors > 0 {
        if n_anchors > m {
            return Err(L0Error::Corrupt("too many anchors"));
        }
        anchors.reserve(n_anchors);
        let raw = buf.get(pos..pos + 4).ok_or(L0Error::Truncated)?;
        let mut a = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
        pos += 4;
        if a as usize >= m {
            return Err(L0Error::Corrupt("anchor out of block"));
        }
        anchors.push(a);
        for _ in 1..n_anchors {
            let tag = *buf.get(pos).ok_or(L0Error::Truncated)?;
            pos += 1;
            if tag == GAP_ESCAPE {
                let raw = buf.get(pos..pos + 4).ok_or(L0Error::Truncated)?;
                a = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
                pos += 4;
            } else {
                if tag == 0 {
                    return Err(L0Error::Corrupt("anchor gap == 0"));
                }
                a += tag as u32;
            }
            if a as usize >= m {
                return Err(L0Error::Corrupt("anchor out of block"));
            }
            // **必须严格升序**：escape 分支写的是绝对偏移，恶意文件可以让它"回跳"。
            // 不校验的话下游 `a_k - a_{k-1}` 会 usize 下溢（ctx/相位计算直接炸）。
            let prev = *anchors.last().unwrap();
            if a <= prev {
                return Err(L0Error::Corrupt("anchor not strictly increasing"));
            }
            anchors.push(a);
        }
    }
    Ok((mode, first as i16, prev_gap, pos))
}

/// 编码一块（块头 + 码流）并**追加**到 `out`。
///
/// `probs` / `tokens` 由调用方持有并复用；本函数**不重置** probs（warm start）。
pub(crate) fn encode_block(
    out: &mut Vec<u8>,
    adc: &[i16],
    mode: u8,
    anchors: &[u32],
    prev_gap: u16,
    spec: &ModelSpec,
    tokens: &mut Vec<u8>,
    probs: &mut Probs,
) {
    debug_assert!(!adc.is_empty());
    debug_assert!(anchors.windows(2).all(|w| w[0] < w[1]));
    let m = adc.len();
    write_header(out, adc[0], mode, anchors, prev_gap);

    compute_tokens(m, anchors, prev_gap, spec, tokens);
    let mut enc = RangeEncoder::new(out);
    let (mut e1, mut e2) = (0i32, 0i32);
    let mut k = 0usize;

    for i in 1..m {
        while k + 1 < anchors.len() && anchors[k + 1] as usize <= i {
            k += 1;
        }
        let base = if mode == MODE_LTP && k >= 1 {
            let a = anchors[k] as usize;
            let src = anchors[k - 1] as usize + (i - a);
            if src >= 1 && src < i {
                adc[i - 1] as i32 + (adc[src] as i32 - adc[src - 1] as i32)
            } else {
                adc[i - 1] as i32
            }
        } else {
            adc[i - 1] as i32
        };
        let e = adc[i] as i32 - base;
        let c = spec.ctx(q1_of(e1), q2_of(e2), tokens[i]);
        encode_residual(&mut enc, probs.row(c), e, spec.n_slot);
        e2 = e1;
        e1 = e;
    }
    enc.finish();
}

/// 解码一块。`buf` 恰好是本块字节，`out.len()` = 该块样本数。
pub(crate) fn decode_block(
    buf: &[u8],
    out: &mut [i16],
    anchors: &mut Vec<u32>,
    spec: &ModelSpec,
    tokens: &mut Vec<u8>,
    probs: &mut Probs,
) -> Result<(), L0Error> {
    let m = out.len();
    if m == 0 {
        return Err(L0Error::BadIndex);
    }
    let (mode, first, prev_gap, stream_off) = parse_header(buf, m, anchors)?;
    out[0] = first;

    compute_tokens(m, anchors, prev_gap, spec, tokens);
    let mut dec = RangeDecoder::new(&buf[stream_off..])?;
    let (mut e1, mut e2) = (0i32, 0i32);
    let mut k = 0usize;

    for i in 1..m {
        while k + 1 < anchors.len() && anchors[k + 1] as usize <= i {
            k += 1;
        }
        let base = if mode == MODE_LTP && k >= 1 {
            let a = anchors[k] as usize;
            let src = anchors[k - 1] as usize + (i - a);
            if src >= 1 && src < i {
                out[i - 1] as i32 + (out[src] as i32 - out[src - 1] as i32)
            } else {
                out[i - 1] as i32
            }
        } else {
            out[i - 1] as i32
        };
        let c = spec.ctx(q1_of(e1), q2_of(e2), tokens[i]);
        let e = decode_residual(&mut dec, probs.row(c), spec.n_slot)?;
        let v = base + e;
        if v < i16::MIN as i32 || v > i16::MAX as i32 {
            return Err(L0Error::Corrupt("adc out of i16 range"));
        }
        out[i] = v as i16;
        e2 = e1;
        e1 = e;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::l0::ctx::{CtxKind, ModelSpec};

    fn spec_phase(bins: u32) -> ModelSpec {
        ModelSpec {
            id: 1,
            kind: CtxKind::Phase,
            bins,
            use_q2: true,
            n_slot: crate::l0::model::N_SLOT,
        }
    }

    fn spec_off(bins: u32, use_q2: bool) -> ModelSpec {
        ModelSpec {
            id: 2,
            kind: CtxKind::Offset,
            bins,
            use_q2,
            n_slot: crate::l0::model::N_SLOT,
        }
    }

    fn rt(spec: &ModelSpec, adc: &[i16], mode: u8, anchors: &[u32], prev_gap: u16) {
        let mut buf = Vec::new();
        let mut tokens = Vec::new();
        let mut probs = Probs::new(spec.n_ctx(), spec.n_slot);
        probs.reset();
        encode_block(
            &mut buf,
            adc,
            mode,
            anchors,
            prev_gap,
            spec,
            &mut tokens,
            &mut probs,
        );
        let mut out = vec![0i16; adc.len()];
        let mut a2 = Vec::new();
        let mut tk2 = Vec::new();
        let mut p2 = Probs::new(spec.n_ctx(), spec.n_slot);
        p2.reset();
        decode_block(&buf, &mut out, &mut a2, spec, &mut tk2, &mut p2).expect("解码应成功");
        assert_eq!(out, adc, "spec={} mode={mode}", spec.name());
        assert_eq!(a2, anchors);
    }

    fn wave(n: usize) -> Vec<i16> {
        (0..n)
            .map(|i| {
                let phase = i % 61;
                let spike = if phase < 4 { (phase as i16) * 400 } else { 0 };
                (100 + spike + ((i * 7) % 11) as i16 - 5) as i16
            })
            .collect()
    }

    #[test]
    fn roundtrip_phase_models_both_modes() {
        let adc = wave(4096);
        let anchors: Vec<u32> = (0..4096).step_by(61).map(|i| i as u32).collect();
        for bins in [0u32, 16, 32] {
            for mode in [MODE_DELTA, MODE_LTP] {
                rt(&spec_phase(bins), &adc, mode, &anchors, 30);
            }
        }
    }

    #[test]
    fn roundtrip_offset_models() {
        let adc = wave(4096);
        let anchors: Vec<u32> = (0..4096).step_by(61).map(|i| i as u32).collect();
        for bins in [25u32, 39, 45] {
            for use_q2 in [false, true] {
                for mode in [MODE_DELTA, MODE_LTP] {
                    rt(&spec_off(bins, use_q2), &adc, mode, &anchors, 30);
                }
            }
        }
    }

    #[test]
    fn roundtrip_no_anchors_and_extremes() {
        let specs = [spec_phase(0), spec_phase(16), spec_off(39, false), spec_off(39, true)];
        for s in specs {
            rt(&s, &[0], MODE_DELTA, &[], NO_PREV_GAP);
            rt(&s, &[32767, -32768, 32767, -32768], MODE_DELTA, &[], NO_PREV_GAP);
            rt(&s, &[32767, -32768, 32767, -32768], MODE_LTP, &[0, 2], 1);
            rt(&s, &vec![1234i16; 4096], MODE_DELTA, &[0, 1000, 2000, 3000], 5);
        }
    }

    #[test]
    fn anchor_gap_escape() {
        let adc = wave(4000);
        let anchors = vec![10u32, 20, 1000, 1001];
        rt(&spec_off(39, true), &adc, MODE_DELTA, &anchors, 10);
        assert_eq!(anchors_len(&anchors), 4 + 1 + 5 + 1);
    }


    /// **锚点必须严格升序**：escape 分支写的是绝对偏移，恶意文件可以让它回跳到前一个锚点之前。
    /// 不校验会让下游 `a_k - a_{k-1}` 下溢（相位/偏移计算直接炸）。
    #[test]
    fn anchor_escape_backwards_rejected() {
        let spec = spec_off(39, false);
        let mut buf: Vec<u8> = Vec::new();
        buf.push(MODE_DELTA);
        buf.extend_from_slice(&0i32.to_le_bytes()); // first_adc
        buf.extend_from_slice(&2u16.to_le_bytes()); // n_anchors = 2
        buf.extend_from_slice(&NO_PREV_GAP.to_le_bytes());
        buf.extend_from_slice(&100u32.to_le_bytes()); // a[0] = 100
        buf.push(0xFF); // escape
        buf.extend_from_slice(&50u32.to_le_bytes()); // a[1] = 50 ← 回跳！
        let mut out = vec![0i16; 200];
        let mut anchors = Vec::new();
        let mut tokens = Vec::new();
        let mut probs = Probs::new(spec.n_ctx(), spec.n_slot);
        let r = decode_block(&buf, &mut out, &mut anchors, &spec, &mut tokens, &mut probs);
        assert!(
            matches!(r, Err(L0Error::Corrupt(_))),
            "回跳锚点必须 Corrupt，实际 {r:?}"
        );
    }

    #[test]
    fn rejects_bad_block() {
        let spec = spec_off(39, true);
        let adc = wave(100);
        let mut buf = Vec::new();
        let mut tokens = Vec::new();
        let mut probs = Probs::new(spec.n_ctx(), spec.n_slot);
        encode_block(
            &mut buf,
            &adc,
            MODE_LTP,
            &[10, 40, 70],
            5,
            &spec,
            &mut tokens,
            &mut probs,
        );
        let mut out = vec![0i16; adc.len()];
        let mut a = Vec::new();
        let mut tk = Vec::new();
        let mut p = Probs::new(spec.n_ctx(), spec.n_slot);
        assert!(decode_block(&[], &mut out, &mut a, &spec, &mut tk, &mut p).is_err());
        assert!(decode_block(&buf[..3], &mut out, &mut a, &spec, &mut tk, &mut p).is_err());

        let mut bad = buf.clone();
        bad[0] = 9;
        assert!(decode_block(&bad, &mut out, &mut a, &spec, &mut tk, &mut p).is_err());

        let mut bad = buf.clone();
        bad[1..5].copy_from_slice(&100_000i32.to_le_bytes());
        assert!(decode_block(&bad, &mut out, &mut a, &spec, &mut tk, &mut p).is_err());

        let mut bad = buf.clone();
        bad[5..7].copy_from_slice(&200u16.to_le_bytes());
        assert!(decode_block(&bad, &mut out, &mut a, &spec, &mut tk, &mut p).is_err());

        let mut bad = buf.clone();
        bad[9..13].copy_from_slice(&500u32.to_le_bytes());
        assert!(decode_block(&bad, &mut out, &mut a, &spec, &mut tk, &mut p).is_err());

        for cut in 1..buf.len().min(24) {
            let _ = decode_block(
                &buf[..buf.len() - cut],
                &mut out,
                &mut a,
                &spec,
                &mut tk,
                &mut p,
            );
        }
    }
}
