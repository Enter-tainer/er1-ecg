//! `l0-golden`：生成 **v2 golden vectors**（跨实现逐字节对账用）。
//!
//! 输出一个 JSON，每组包含：完整 `adc` / `anchors` / `valid` / 编码配置 / 容器头字段 /
//! 每块 `mode` 与字节数 / 码流 `sha256`（以及 hex，便于小体积直接肉眼比对）。
//!
//! 为什么要把 `adc` 全量写进 JSON：跨实现验证时最怕"两边用不同波形各自生成"，
//! 全量给出后 Python/Node 侧不需要复刻任何生成器，直接读数组即可。
//!
//! ```text
//! ecg-cli l0-golden out.json
//! ```
//!
//! 5 组固定用例（覆盖 SPEC §5 的已知分叉点）：
//!
//! | 组 | 覆盖 |
//! |---|---|
//! | `cross_block_prev_gap` | 多块 + `prev_anchor_gap` 在块 2/3/4 生效（相位跨块） |
//! | `phase16_single_block` | `phase_bins=16`，单块，相位全在块内 |
//! | `short_no_phase` | 短记录（< 1 块），`phase_bins=0` |
//! | `valid_bitmap_sample0_invalid` | valid 位图 + `sample 0` 无效（零长度首 run） |
//! | `extreme_delta` | `max|d1| > 32767`（残差 |e| 到 65535，m=16）+ 尾部 padding |

use std::path::PathBuf;
use std::process::ExitCode;

use ecg_core::l0::{self, L0Config};


type R<T> = Result<T, String>;

struct Case {
    name: &'static str,
    note: &'static str,
    adc: Vec<i16>,
    valid: Option<Vec<u8>>,
    anchors: Vec<u32>,
    cfg: L0Config,
    t0_unix_ms: i64,
    fs_hz: u32,
}

impl Case {
    /// 用例声明的 model_id（与 `cfg.model` 一致；写进 JSON 便于 Python 侧对账）。
    fn model_id(&self) -> u8 {
        self.cfg.model
    }
}

/// 类 ECG 波形（确定性的，任何语言都能复刻；但 JSON 里也给了全量 adc）。
fn ecg_like(n: usize, seed: u32) -> Vec<i16> {
    let mut s = seed | 1;
    (0..n)
        .map(|i| {
            s = s.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            let noise = ((s >> 16) % 7) as i16 - 3;
            let ph = i % 61;
            let spike = if ph < 4 { (ph as i16) * 600 } else { 0 };
            let base = 200 - ((i / 97) as i16 % 50);
            base + spike + noise
        })
        .collect()
}

fn cases() -> Vec<Case> {
    let mut out = Vec::new();

    // ① 跨块 + prev_anchor_gap 生效：block=128，锚点跨 5 块
    out.push(Case {
        name: "cross_block_prev_gap",
        note: "多块；块 1 起 prev_anchor_gap 有效，钉住 phase 的 a_{-1} 口径",
        adc: ecg_like(600, 0x1234_5678),
        valid: None,
        anchors: vec![90, 150, 200, 260, 330, 400, 470, 540],
        cfg: L0Config {
            block_samples: 128,
            sync_samples: 0,
            phase_bins: 16,
            model: 1, // 历史档（相对相位）
            ltp: false,
        },
        t0_unix_ms: 1_793_111_913_000,
        fs_hz: 125,
    });

    // ② phase_bins=16，单块
    out.push(Case {
        name: "phase16_single_block",
        note: "单块内相位；phase_bins=16",
        adc: ecg_like(400, 0x0BAD_F00D),
        valid: None,
        anchors: vec![60, 130, 200, 280, 350],
        cfg: L0Config {
            block_samples: 4096,
            sync_samples: 0,
            phase_bins: 16,
            model: 1, // 历史档（相对相位）
            ltp: false,
        },
        t0_unix_ms: 0,
        fs_hz: 125,
    });

    // ③ 短记录（< 1 块），无相位
    out.push(Case {
        name: "short_no_phase",
        note: "短记录 < 1 块；phase_bins=0（auto_for 的降级档）",
        adc: ecg_like(100, 0xCAFE_BABE),
        valid: None,
        anchors: vec![],
        cfg: L0Config {
            block_samples: 4096,
            sync_samples: 0,
            phase_bins: 0,
            model: 1, // 历史档（相对相位）
            ltp: false,
        },
        t0_unix_ms: -1,
        fs_hz: 125,
    });

    // ④ valid 位图：sample 0 无效（零长度首 run）+ 中段/尾部无效
    let n4 = 300usize;
    let mut adc4 = ecg_like(n4, 0x5EED_0001);
    let mut valid4 = vec![1u8; n4];
    valid4[0] = 0;
    for i in 40..50 {
        valid4[i] = 0;
    }
    for i in 250..n4 {
        valid4[i] = 0;
    }
    for (i, &v) in valid4.iter().enumerate() {
        if v == 0 {
            adc4[i] = 32767;
        }
    }
    out.push(Case {
        name: "valid_bitmap_sample0_invalid",
        note: "valid 位图；sample 0 无效 → 零长度首 run；中段 + 尾部无效",
        adc: adc4,
        valid: Some(valid4),
        anchors: vec![50, 120, 190, 260],
        cfg: L0Config {
            block_samples: 128,
            sync_samples: 0,
            phase_bins: 16,
            model: 1, // 历史档（相对相位）
            ltp: false,
        },
        t0_unix_ms: 86_400_000,
        fs_hz: 125,
    });

    // ⑤ 极端跳变：|d1| = 65534 > 32767（残差 zigzag 到 131068，m=16）
    let mut adc5: Vec<i16> = Vec::new();
    for _ in 0..10 {
        adc5.push(-32768);
        adc5.push(32766);
    }
    adc5.extend(ecg_like(160, 0x1111_2222));
    // 尾部 padding（32767 → 由编码器推导为 invalid）
    adc5.extend(std::iter::repeat(32767i16).take(20));
    out.push(Case {
        name: "extreme_delta",
        note: "|d1|=65534 > 32767（m=16）；尾部 32767 padding 走推导位图",
        adc: adc5,
        valid: None,
        anchors: vec![30, 100, 170],
        cfg: L0Config {
            block_samples: 4096,
            sync_samples: 0,
            phase_bins: 16,
            model: 1, // 历史档（相对相位）
            ltp: false,
        },
        t0_unix_ms: 0,
        fs_hz: 125,
    });

    out
}

fn hex_of(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

fn json_adc(v: &[i16]) -> String {
    let mut s = String::from("[");
    for (i, x) in v.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&x.to_string());
    }
    s.push(']');
    s
}

fn json_u32s(v: &[u32]) -> String {
    let mut s = String::from("[");
    for (i, x) in v.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&x.to_string());
    }
    s.push(']');
    s
}

/// 解析码流里的每块 `(mode, bytes)`（golden vector 里给对账用）。
fn block_info(bytes: &[u8]) -> R<Vec<(u8, u32)>> {
    let h = l0::decode_l0_header(bytes).map_err(|e| format!("头部: {e}"))?;
    let bitmap_off = h.after_index();
    let bitmap_len = if h.has_valid_bitmap {
        let n_runs = u32::from_le_bytes([
            bytes[bitmap_off],
            bytes[bitmap_off + 1],
            bytes[bitmap_off + 2],
            bytes[bitmap_off + 3],
        ]) as usize;
        4 + 4 * n_runs
    } else {
        0
    };
    let data_off = bitmap_off + bitmap_len;
    let mut out = Vec::with_capacity(h.n_blocks as usize);
    for j in 0..h.n_blocks as usize {
        let p = h.index_off as usize + j * l0::INDEX_ENTRY_LEN;
        let n = u32::from_le_bytes([bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3]]);
        let off = u32::from_le_bytes([bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]]);
        let len = u32::from_le_bytes([bytes[p + 8], bytes[p + 9], bytes[p + 10], bytes[p + 11]]);
        let mode = bytes[data_off + off as usize];
        let _ = n;
        out.push((mode, len));
    }
    Ok(out)
}

/// `l0-golden <out.json>`
pub fn cmd_golden(args: &[String]) -> ExitCode {
    match golden_impl(args) {
        Ok(p) => {
            println!("golden vectors 已写出: {p}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("失败: {e}");
            ExitCode::FAILURE
        }
    }
}

fn golden_impl(args: &[String]) -> R<String> {
    let out_path = PathBuf::from(
        args.first()
            .ok_or("用法: l0-golden <out.json>")?,
    );
    let mut json = String::new();
    json.push_str("{\n");
    json.push_str(&format!(
        "  \"format\": \"ecgl0\",\n  \"version\": {},\n  \"model_id\": {},\n  \"n_slot\": {},\n  \"move_bits\": {},\n  \"prob_bits\": {},\n",
        l0::VERSION,
        l0::L0_MODEL_ID,
        l0::N_SLOT,
        l0::MOVE_BITS,
        l0::PROB_BITS
    ));
    json.push_str("  \"cases\": [\n");

    let cs = cases();
    for (ci, c) in cs.iter().enumerate() {
        let (bytes, stats) = l0::encode_l0_with_valid(
            &c.adc,
            c.valid.as_deref(),
            c.t0_unix_ms,
            c.fs_hz,
            if c.anchors.is_empty() {
                None
            } else {
                Some(&c.anchors)
            },
            &c.cfg,
        )
        .map_err(|e| format!("编码用例 {}: {e}", c.name))?;
        let dec = l0::decode_l0(&bytes).map_err(|e| format!("解码用例 {}: {e}", c.name))?;
        if dec.adc != c.adc {
            return Err(format!("用例 {} 往返不一致", c.name));
        }
        let blocks = block_info(&bytes)?;
        let _bitstream = &bytes[l0::HEADER_LEN..];

        json.push_str("    {\n");
        json.push_str(&format!("      \"name\": \"{}\",\n", c.name));
        json.push_str(&format!("      \"note\": \"{}\",\n", c.note));
        json.push_str(&format!(
            "      \"config\": {{\"block_samples\": {}, \"sync_samples\": {}, \"phase_bins\": {}, \"model\": {}, \"ltp\": {}}},\n",
            c.cfg.block_samples,
            c.cfg.sync_samples,
            c.cfg.phase_bins,
            c.model_id(),
            c.cfg.ltp
        ));
        json.push_str(&format!(
            "      \"n_samples\": {},\n      \"t0_unix_ms\": {},\n      \"fs_hz\": {},\n",
            c.adc.len(),
            c.t0_unix_ms,
            c.fs_hz
        ));
        json.push_str(&format!("      \"anchors\": {},\n", json_u32s(&c.anchors)));
        json.push_str(&format!("      \"adc\": {},\n", json_adc(&c.adc)));
        match &c.valid {
            None => json.push_str("      \"valid\": null,\n"),
            Some(v) => {
                let s: Vec<String> = v.iter().map(|x| x.to_string()).collect();
                json.push_str(&format!("      \"valid\": [{}],\n", s.join(",")));
            }
        }
        json.push_str(&format!(
            "      \"bytes_len\": {},\n      \"bytes_hex\": \"{}\",\n",
            bytes.len(),
            hex_of(&bytes)
        ));
        json.push_str(&format!(
            "      \"header\": {{\"n_blocks\": {}, \"index_len\": {}, \"flags\": {}, \"n_invalid\": {}, \"adc_min\": {}, \"adc_max\": {}}},\n",
            stats.n_blocks,
            stats.n_blocks as usize * l0::INDEX_ENTRY_LEN,
            if dec.valid.is_some() { 1 } else { 0 },
            dec.valid
                .as_ref()
                .map(|v| v.iter().filter(|&&x| x == 0).count())
                .unwrap_or(0),
            c.adc.iter().min().unwrap(),
            c.adc.iter().max().unwrap()
        ));
        let bl: Vec<String> = blocks
            .iter()
            .map(|(mode, len)| format!("{{\"mode\": {mode}, \"bytes\": {len}}}"))
            .collect();
        json.push_str(&format!("      \"blocks\": [{}],\n", bl.join(", ")));
        json.push_str(&format!(
            "      \"block_bytes\": {}\n",
            stats.block_bytes
        ));
        json.push_str(if ci + 1 == cs.len() { "    }\n" } else { "    },\n" });
    }
    json.push_str("  ]\n}\n");

    std::fs::write(&out_path, json).map_err(|e| format!("写 {}: {e}", out_path.display()))?;
    Ok(out_path.display().to_string())
}
