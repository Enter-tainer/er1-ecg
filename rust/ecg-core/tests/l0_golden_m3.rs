//! **跨实现回归**：`research/l0-lab 分支的 nn/ref_codec_m3.py` 产出的 golden 向量（`model_id = 3`）。
//!
//! 数据来源：`research/l0-lab 分支的 nn/out/golden_vectors_m3.json`（`nn/gen_vectors_m3.py` 生成）。
//! 每组固化：全量 `adc` / `anchors` / `valid` / `block_samples` / `sync_samples` / 期望码流。
//!
//! 校验三件事：
//! 1. **长度**必须与参考实现一致（`n_bytes`）；
//! 2. `exact` 的向量（参考端内联了 hex）：我们的编码结果**逐字节相同**，
//!    且参考流必须能被我们的解码器**逐点无损**解开（双向互操作）；
//! 3. 我们自己编出来的流自解码无损。
//!
//! 失败时会打印首个不同字节的 offset 与前后 8 字节 hex —— 用来区分"容器写法差异"
//! （通常差 1–4 字节且集中在尾部）与"算术流/模型分歧"（会差几百上千字节、很早就分叉）。
//!
//! ⚠️ 口径：这些 `adc` 是合成/派生序列，与 14 条真数据的 in-sample 数字无关。

use ecg_core::l0::{decode_l0, encode_l0_with_valid, L0Config};

struct V {
    name: &'static str,
    adc: &'static [u8],
    anchors: &'static [u8],
    valid: Option<&'static [u8]>,
    expected: &'static [u8],
    block_samples: u32,
    sync_samples: u32,
    t0_unix_ms: i64,
    fs_hz: u32,
    /// 参考实现给出的码流长度（硬指标）
    n_bytes: usize,
    /// `false` ⇒ 参考端未内联 hex（向量太大），只校验长度与自解码
    exact: bool,
}

fn i16s(b: &[u8]) -> Vec<i16> {
    b.chunks_exact(2)
        .map(|c| i16::from_le_bytes([c[0], c[1]]))
        .collect()
}

fn u32s(b: &[u8]) -> Vec<u32> {
    b.chunks_exact(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect()
}

fn hex(b: &[u8]) -> String {
    let mut s = String::with_capacity(b.len() * 2);
    for x in b {
        s.push_str(&format!("{x:02x}"));
    }
    s
}

fn cases() -> Vec<V> {
    vec![
    V {
        name: "baseline_beats",
        adc: include_bytes!("fixtures/m3/baseline_beats.adc.bin"),
        anchors: include_bytes!("fixtures/m3/baseline_beats.anchors.bin"),
        valid: None,
        expected: include_bytes!("fixtures/m3/baseline_beats.ecgl0"),
        block_samples: 65536,
        sync_samples: 2097152,
        t0_unix_ms: 1733000000000,
        fs_hz: 125,
        n_bytes: 2491,
        exact: true,
    },
    V {
        name: "short_valid_bitmap",
        adc: include_bytes!("fixtures/m3/short_valid_bitmap.adc.bin"),
        anchors: include_bytes!("fixtures/m3/short_valid_bitmap.anchors.bin"),
        valid: Some(include_bytes!("fixtures/m3/short_valid_bitmap.valid.bin")),
        expected: include_bytes!("fixtures/m3/short_valid_bitmap.ecgl0"),
        block_samples: 512,
        sync_samples: 1024,
        t0_unix_ms: 1733000000000,
        fs_hz: 125,
        n_bytes: 827,
        exact: true,
    },
    V {
        name: "extremes",
        adc: include_bytes!("fixtures/m3/extremes.adc.bin"),
        anchors: include_bytes!("fixtures/m3/extremes.anchors.bin"),
        valid: None,
        expected: include_bytes!("fixtures/m3/extremes.ecgl0"),
        block_samples: 256,
        sync_samples: 512,
        t0_unix_ms: 1733000000000,
        fs_hz: 125,
        n_bytes: 2680,
        exact: true,
    },
    V {
        name: "cross_block",
        adc: include_bytes!("fixtures/m3/cross_block.adc.bin"),
        anchors: include_bytes!("fixtures/m3/cross_block.anchors.bin"),
        valid: None,
        expected: include_bytes!("fixtures/m3/cross_block.ecgl0"),
        block_samples: 65536,
        sync_samples: 2097152,
        t0_unix_ms: 1733000000000,
        fs_hz: 125,
        n_bytes: 36003,
        exact: true,
    },
    V {
        name: "multi_sync",
        adc: include_bytes!("fixtures/m3/multi_sync.adc.bin"),
        anchors: include_bytes!("fixtures/m3/multi_sync.anchors.bin"),
        valid: None,
        expected: b"",  // ref 未内联 hex，只给 sha256；exact=false 时仅断言长度
        block_samples: 65536,
        sync_samples: 32768,
        t0_unix_ms: 1733000000000,
        fs_hz: 125,
        n_bytes: 48270,
        exact: false,
    },
    ]
}

#[test]
fn cross_impl_m3() {
    for c in cases() {
        let adc = i16s(c.adc);
        let anchors = u32s(c.anchors);
        let valid = c.valid.map(|v| v.to_vec());
        let cfg = L0Config {
            block_samples: c.block_samples,
            sync_samples: c.sync_samples,
            phase_bins: 0,
            model: 3,
            ltp: false,
        };
        let (bytes, _st) = encode_l0_with_valid(
            &adc,
            valid.as_deref(),
            c.t0_unix_ms,
            c.fs_hz,
            if anchors.is_empty() {
                None
            } else {
                Some(&anchors)
            },
            &cfg,
        )
        .unwrap_or_else(|e| panic!("{}: 编码失败 {e}", c.name));

        assert_eq!(
            bytes.len(),
            c.n_bytes,
            "{}: 码流长度 {} != 参考 {}",
            c.name,
            bytes.len(),
            c.n_bytes
        );

        if c.exact {
            // 【互操作 A】参考流必须能被我们解开
            match decode_l0(c.expected) {
                Ok(d) => assert_eq!(d.adc, adc, "{}: 参考流可解但与输入不一致", c.name),
                Err(e) => panic!("{}: 参考流解不开: {e}（模型/表用法不同）", c.name),
            }
            // 【互操作 B】我们编的必须与参考逐字节相同
            if bytes != c.expected {
                let n = bytes.len().min(c.expected.len());
                let first = (0..n).find(|&i| bytes[i] != c.expected[i]);
                match first {
                    Some(k) => {
                        let lo = k.saturating_sub(8);
                        let hi_r = (k + 8).min(n);
                        panic!(
                            "{}: 码流不一致！长度 {} vs {}；首个不同 offset={}\n  rust:     {}\n  modellab: {}",
                            c.name,
                            bytes.len(),
                            c.expected.len(),
                            k,
                            hex(&bytes[lo..hi_r]),
                            hex(&c.expected[lo..hi_r]),
                        );
                    }
                    None => panic!(
                        "{}: 前缀一致但长度不同（{} vs {}）",
                        c.name,
                        bytes.len(),
                        c.expected.len()
                    ),
                }
            }
        }

        // 【互操作 C】自解码无损
        let dec = decode_l0(&bytes).unwrap_or_else(|e| panic!("{}: 自解码失败 {e}", c.name));
        assert_eq!(dec.adc, adc, "{}: 自解码不一致", c.name);
    }
}
