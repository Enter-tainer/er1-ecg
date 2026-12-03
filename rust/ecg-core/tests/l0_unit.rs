//! ECGL0 v2 单元测试：合成数据的**无损往返**与边界行为。
//!
//! 判据：`decode(encode(x)) == x` 逐点相等；`decode_l0_window` 任意窗口 == 全量切片。
//! 这里只用合成序列（真数据在 `l0_golden.rs`，无 `data/` 时自动跳过）。

use ecg_core::l0::{
    self, check_regular_ts, crc32, decode_l0, decode_l0_header, decode_l0_window,
    encode_l0_with_valid, L0Config, L0Error,
};

/// 类 ECG 波形：基线 + 周期尖峰 + 小噪声（确定性，不引入 rand 依赖）。
fn ecg_like(n: usize) -> Vec<i16> {
    let mut s = 0x1234_5678u32;
    (0..n)
        .map(|i| {
            s = s.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            let noise = ((s >> 16) % 7) as i16 - 3;
            let ph = i % 61;
            let spike = if ph < 4 { (ph as i16) * 500 } else { 0 };
            (100 + spike + noise) as i16
        })
        .collect()
}

fn anchors_of(n: usize) -> Vec<u32> {
    (0..n as u32).step_by(61).collect()
}

fn roundtrip(adc: &[i16], valid: Option<&[u8]>, anchors: &[u32], cfg: &L0Config) {
    let (bytes, stats) = encode_l0_with_valid(adc, valid, 7, 125, Some(anchors), cfg)
        .unwrap_or_else(|e| panic!("编码失败: {e}"));
    let dec = decode_l0(&bytes).unwrap_or_else(|e| panic!("解码失败: {e}"));
    assert_eq!(dec.adc, adc, "无损性失败（cfg={cfg:?}）");
    assert_eq!(dec.t0_unix_ms, 7);
    assert_eq!(dec.fs_hz, 125);
    if let Some(v) = valid {
        assert_eq!(dec.valid.as_deref(), Some(v), "valid 位图不一致");
    }
    // 窗口必须与全量切片逐点相等（含跨块、跨 sync）
    let n = adc.len() as u32;
    assert_eq!(decode_l0_window(&bytes, 0, n).unwrap(), adc, "整段窗口");
    if n > 4 {
        assert_eq!(
            decode_l0_window(&bytes, 1, n - 1).unwrap(),
            &adc[1..],
            "去头窗口"
        );
        assert_eq!(
            decode_l0_window(&bytes, 3, 5).unwrap(),
            &adc[3..8],
            "小窗口"
        );
    }
    assert_eq!(decode_l0_window(&bytes, 0, 0).unwrap(), Vec::<i16>::new());
    // 越界窗口必须 Err
    assert!(decode_l0_window(&bytes, 0, n + 1).is_err());
    if n > 0 {
        assert!(decode_l0_window(&bytes, n, 1).is_err());
        assert!(decode_l0_window(&bytes, n - 1, 2).is_err());
    }
    let h = decode_l0_header(&bytes).unwrap();
    assert_eq!(h.n_blocks, stats.n_blocks);
    assert_eq!(h.n_samples, n);
}

#[test]
fn lengths_around_block_and_sync_boundaries() {
    let cfg = L0Config {
        block_samples: 4096,
        sync_samples: 8192,
        phase_bins: 16,
        model: ecg_core::l0::L0_MODEL_ID,
        ltp: false,
    };
    for n in [
        0usize, 1, 2, 3, 4, 61, 4095, 4096, 4097, 8191, 8192, 8193, 12_000,
    ] {
        let adc = ecg_like(n);
        let anchors = anchors_of(n);
        roundtrip(&adc, None, &anchors, &cfg);
    }
}

#[test]
fn block_sizes_and_sync_matrix() {
    // phase_bins 只对历史档（model=1）有效；发布档（model=2）用偏移 ctx，bins 由模型表定死
    for (model, bins) in [(1u8, 0u32), (1, 16), (1, 32), (3, 0)] {
        for &(block, sync) in &[
            (1u32, 0u32),
            (2, 0),
            (7, 7),
            (64, 128),
            (4096, 0),
            (4096, 4096),
            (65_536, 131_072),
        ] {
            let cfg = L0Config {
                block_samples: block,
                sync_samples: sync,
                phase_bins: bins,
                model,
                ltp: false,
            };
            let n = 900usize;
            let adc = ecg_like(n);
            let anchors = anchors_of(n);
            roundtrip(&adc, None, &anchors, &cfg);
        }
    }
}

#[test]
fn ltp_enabled_roundtrip() {
    let n = 20_000;
    let adc = ecg_like(n);
    let anchors = anchors_of(n);
    let cfg = L0Config {
        block_samples: 4096,
        sync_samples: 0,
        phase_bins: 16,
        model: ecg_core::l0::L0_MODEL_ID,
        ltp: true,
    };
    let (bytes, stats) = encode_l0_with_valid(&adc, None, 0, 125, Some(&anchors), &cfg).unwrap();
    assert_eq!(decode_l0(&bytes).unwrap().adc, adc);
    assert_eq!(stats.blocks_mode0 + stats.blocks_mode1, stats.n_blocks);
}

#[test]
fn all_equal_and_all_zero_and_alternating() {
    let cfg = L0Config::with_block_samples(4096);
    for adc in [
        vec![0i16; 5000],
        vec![-1234i16; 5000],
        vec![32767i16; 5000],
        (0..5000)
            .map(|i| if i % 2 == 0 { 1 } else { -1 })
            .collect::<Vec<i16>>(),
        (0..5000)
            .map(|i| if i % 3 == 0 { 32767 } else { -32768 })
            .collect::<Vec<i16>>(),
    ] {
        roundtrip(&adc, None, &[], &cfg);
    }
}

/// 残差极限：`|d1|` 最大 65535 → zigzag 到 131070，`m=16`。
#[test]
fn extreme_residuals() {
    let cfg = L0Config::with_block_samples(4096);
    let mut adc = Vec::new();
    for _ in 0..50 {
        adc.push(-32768i16);
        adc.push(32767);
    }
    adc.extend(ecg_like(400));
    roundtrip(&adc, None, &[30, 100], &cfg);
    roundtrip(&adc, None, &[30, 100], &L0Config { ltp: true, ..cfg });
}

#[test]
fn valid_bitmap_shapes() {
    let cfg = L0Config::with_block_samples(1024);
    let n = 3000usize;
    let shapes: Vec<(&str, Box<dyn Fn(usize) -> u8>)> = vec![
        ("尾部 padding", Box::new(|i| if i < 2500 { 1 } else { 0 })),
        ("首点无效", Box::new(|i| if i == 0 { 0 } else { 1 })),
        ("中段无效", Box::new(|i| if (1000..1100).contains(&i) { 0 } else { 1 })),
        ("交替无效", Box::new(|i| if i % 7 == 0 { 0 } else { 1 })),
        ("全无效", Box::new(|_: usize| 0u8)),
    ];
    for (name, f) in shapes {
        let mut adc = ecg_like(n);
        let mut valid = vec![1u8; n];
        for i in 0..n {
            valid[i] = f(i);
            if valid[i] == 0 {
                adc[i] = 32767;
            }
        }
        roundtrip(&adc, Some(&valid), &anchors_of(n), &cfg);
        let (bytes, _) =
            encode_l0_with_valid(&adc, Some(&valid), 0, 125, None, &cfg).unwrap();
        let dec = decode_l0(&bytes).unwrap();
        assert_eq!(dec.valid.as_deref(), Some(&valid[..]), "{name}");
    }
}

#[test]
fn invalid_derived_from_padding() {
    let mut adc = ecg_like(5000);
    for v in adc.iter_mut().skip(4000) {
        *v = 32767;
    }
    let bytes = l0::encode_l0(&adc, 0, 125, None, &L0Config::default()).unwrap();
    let dec = decode_l0(&bytes).unwrap();
    assert_eq!(dec.adc, adc);
    let v = dec.valid.expect("应推导出位图");
    assert!(v[..4000].iter().all(|&x| x == 1));
    assert!(v[4000..].iter().all(|&x| x == 0));
}

#[test]
fn anchors_out_of_range_ignored_and_unsorted_rejected() {
    let cfg = L0Config::with_block_samples(4096);
    let adc = ecg_like(1000);
    // 越界（>= n）的锚点应被忽略，不影响无损
    let bytes = l0::encode_l0(&adc, 0, 125, Some(&[0, 500, 999, 1000, 5000]), &cfg).unwrap();
    assert_eq!(decode_l0(&bytes).unwrap().adc, adc);
    // 非升序必须 Err
    assert!(matches!(
        l0::encode_l0(&adc, 0, 125, Some(&[10, 5]), &cfg),
        Err(L0Error::Corrupt(_))
    ));
}

#[test]
fn config_and_header_validation() {
    let adc = ecg_like(100);
    let base = L0Config::default();
    // fs 必须整除 1000
    assert!(l0::encode_l0(&adc, 0, 0, None, &base).is_err());
    assert!(l0::encode_l0(&adc, 0, 128, None, &base).is_err());
    assert!(l0::encode_l0(&adc, 0, 250, None, &base).is_ok());
    // block_samples 范围
    assert!(l0::encode_l0(&adc, 0, 125, None, &L0Config::with_block_samples(0)).is_err());
    assert!(l0::encode_l0(
        &adc,
        0,
        125,
        None,
        &L0Config::with_block_samples(l0::MAX_BLOCK_SAMPLES + 1)
    )
    .is_err());
    // `sync` 不再要求是 block 的整数倍（只在块起点生效；`sync < block` ⇒ 每块重置）
    let ok = L0Config {
        block_samples: 4096,
        sync_samples: 1000,
        ..base
    };
    assert!(l0::encode_l0(&adc, 0, 125, None, &ok).is_ok());
    // phase_bins 上界：只有历史档（model=1）用这个字段
    assert!(l0::encode_l0(
        &adc,
        0,
        125,
        None,
        &L0Config {
            model: 1,
            phase_bins: 33,
            ..base
        }
    )
    .is_err());
    // 发布档（model=3）下 phase_bins 被忽略，头部 bins 写的是 phase_bins 原值（legacy 字段）
    let ok = l0::encode_l0(
        &adc,
        0,
        125,
        None,
        &L0Config {
            model: 3,
            phase_bins: 33,
            ..base
        },
    )
    .expect("model=3 时 phase_bins 不应参与校验");
    // 头部 bins 是 legacy 字段：写 phase_bins 原值（33 → 被 encode 拒？不会，id>=2 不校验）
    assert!(l0::decode_l0_header(&ok).is_ok());
    // valid 长度不符
    assert!(l0::encode_l0_with_valid(&adc, Some(&[1u8; 99]), 0, 125, None, &base).is_err());
}

#[test]
fn header_fields_roundtrip() {
    let adc = ecg_like(12_345);
    let anchors = vec![5u32, 66, 127, 400, 12_300];
    let cfg = L0Config {
        block_samples: 4096,
        sync_samples: 8192,
        phase_bins: 32,
        model: 1, // 专门验历史档（相位）的头部字段
        ltp: false,
    };
    let bytes = l0::encode_l0(&adc, -86_400_000, 125, Some(&anchors), &cfg).unwrap();
    let h = decode_l0_header(&bytes).unwrap();
    assert_eq!(h.version, l0::VERSION);
    assert_eq!(h.model_id, 1, "本用例用历史档 model=1");
    assert_eq!(h.fs_hz, 125);
    assert_eq!(h.t0_unix_ms, -86_400_000);
    assert_eq!(h.n_samples as usize, adc.len());
    assert_eq!(h.adc_min, *adc.iter().min().unwrap() as i32);
    assert_eq!(h.adc_max, *adc.iter().max().unwrap() as i32);
    assert_eq!(h.phase_bins, 32);
    assert_eq!(h.sync_samples, 8192);
    assert_eq!(h.block_samples, 4096);
    assert_eq!(h.index_off, l0::HEADER_LEN as u32);
    assert_eq!(h.index_len as usize, h.n_blocks as usize * l0::INDEX_ENTRY_LEN);
    assert_eq!(h.n_ctx(), l0::n_ctx(32));
    assert!(bytes.starts_with(b"ECGL0\0\0\0"));
}

#[test]
fn timestamp_helper() {
    let ts: Vec<i64> = (0..1000).map(|i| 1_000_000 + i * 8).collect();
    assert!(check_regular_ts(1_000_000, 125, &ts).is_ok());
    let mut bad = ts.clone();
    bad[500] += 1;
    assert_eq!(
        check_regular_ts(1_000_000, 125, &bad),
        Err(L0Error::IrregularTimestamps)
    );
    assert!(check_regular_ts(0, 128, &[]).is_err());
}

#[test]
fn crc32_is_zlib() {
    assert_eq!(crc32(b""), 0);
    assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
    assert_eq!(
        crc32(b"The quick brown fox jumps over the lazy dog"),
        0x414F_A339
    );
}


/// **M2：`L0Config::default()` 的 `sync` 必须与 `model_id` 分档默认值一致。**
///
/// 曾经的 bug：`default()` 硬写 `DEFAULT_SYNC_SAMPLES`(2M)，而 `auto_for` 走
/// `default_sync_for(model)`（model 3 = 512K）。`wasm::encodeL0` 用的正是 `default()`，
/// 于是浏览器编码与 CLI **产出不同字节**、窗口耗时劣化 3~4 倍。
#[test]
fn default_sync_matches_model_tier() {
    let d = L0Config::default();
    assert_eq!(
        d.sync_samples,
        ecg_core::l0::default_sync_for(d.model),
        "default() 的 sync 必须与 default_sync_for(model) 一致"
    );
    assert_eq!(d.model, ecg_core::l0::L0_MODEL_ID);
    assert_eq!(d.sync_samples, 524_288, "发布档(model 3)的默认 sync 是 512K");
    // auto_for 与 default 在 sync 上必须一致（除了短记录的 phase_bins 降级）
    assert_eq!(L0Config::auto_for(10_758_750).sync_samples, d.sync_samples);
    assert_eq!(L0Config::auto_for(191_250).sync_samples, d.sync_samples);
}

/// **M4：`decode_l0_valid_only` 必须与全量解码的位图一致，且不解波形。**
#[test]
fn valid_only_matches_full_decode() {
    let n = 600usize;
    let mut adc = ecg_like(n);
    let mut valid = vec![1u8; n];
    for i in [0usize, 1, 2, 300, 301, n - 1] {
        valid[i] = 0;
        adc[i] = 32767;
    }
    let anchors = anchors_of(n);
    let cfg = L0Config {
        block_samples: 128,
        sync_samples: 0,
        phase_bins: 0,
        model: 3,
        ltp: false,
    };
    let (bytes, _) = l0::encode_l0_with_valid(&adc, Some(&valid), 0, 125, Some(&anchors), &cfg)
        .expect("编码");

    let full = l0::decode_l0(&bytes).expect("全量解码");
    let only = l0::decode_l0_valid_only(&bytes).expect("valid-only");
    assert_eq!(
        only,
        full.valid.clone().unwrap_or_default(),
        "valid-only 必须与全量解码的位图逐字节相同"
    );
    assert_eq!(only, valid, "位图内容必须等于输入 valid");

    // 没有位图的流 ⇒ 空数组（语义 = 全部有效）
    let adc2 = ecg_like(200);
    let (b2, _) = l0::encode_l0_with_valid(&adc2, None, 0, 125, None, &cfg).expect("编码2");
    assert!(
        l0::decode_l0_valid_only(&b2).expect("valid-only2").is_empty(),
        "无位图时必须返回空（= 全部有效）"
    );
    assert!(l0::decode_l0(&b2).expect("全量2").valid.is_none());
}

/// `auto_for` 的策略（短记录降级），是"每条 ≥1.55×"门槛的关键。
#[test]
fn auto_for_policy() {
    assert_eq!(L0Config::auto_for(191_250).phase_bins, 0);
    assert_eq!(L0Config::auto_for(999_999).phase_bins, 0);
    assert_eq!(L0Config::auto_for(1_000_000).phase_bins, 16);
    assert_eq!(L0Config::auto_for(10_758_750).phase_bins, 16);

    assert_eq!(L0Config::auto_for(0).phase_bins, 0);
    // 发布档：默认 model_id = 3（偏移 ctx + mantissa 条件在 m 上）
    assert_eq!(L0Config::auto_for(191_250).model, 3);
    assert_eq!(L0Config::auto_for(10_758_750).model, 3);
    let sp = L0Config::auto_for(10_758_750).model_spec().unwrap();
    assert_eq!((sp.id, sp.n_ctx(), sp.n_slot), (3, 663, 343));
    // sync 默认值随 model 分档：model 3 用 524288（455 KB 概率表会把 L2 挤掉，2M 档窗口超预算）
    assert_eq!(L0Config::auto_for(10_758_750).sync_samples, 524_288);
    assert_eq!(ecg_core::l0::default_sync_for(1), 2_097_152);
    assert_eq!(ecg_core::l0::default_sync_for(3), 524_288);
}
