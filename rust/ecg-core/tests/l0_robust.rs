//! ECGL0 v2 健壮性测试（SPEC §7.7）：**截断 / 改字节 / 坏索引 / 畸形头 一律 `Err`，绝不 panic**。
//!
//! 手法：先造一个合法小文件，然后按可控方式破坏它（必要时重算头部 CRC32，
//! 让畸形文件"看起来合法"，确保测到的是**解析逻辑**而不是 CRC 兜底）。
//!
//! 注意：不是所有截断都必然 `Err` —— LZMA 的 5 字节 flush 尾巴可能不被读完，
//! 截掉尾部仍可能解出正确数据。所以对截断只断言"**不 panic** + 头部/索引区被截必须 Err"。

use std::panic;

use ecg_core::l0::{self, decode_l0, decode_l0_header, decode_l0_window, crc32, L0Config, L0Error};

fn ecg_like(n: usize) -> Vec<i16> {
    let mut s = 0x00C0_FFEEu32;
    (0..n)
        .map(|i| {
            s = s.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            let ph = i % 61;
            let spike = if ph < 4 { (ph as i16) * 400 } else { 0 };
            (50 + spike + ((s >> 16) % 5) as i16) as i16
        })
        .collect()
}

/// 一个合法的小文件（3 块 + 1 个 sync 点 + valid 位图）。
fn valid_file() -> Vec<u8> {
    let n = 500usize;
    let mut adc = ecg_like(n);
    let mut valid = vec![1u8; n];
    for i in 400..n {
        valid[i] = 0;
        adc[i] = 32767;
    }
    let mut anchors: Vec<u32> = Vec::new();
    for a in (20..380).step_by(61) {
        anchors.push(a);
    }
    let cfg = L0Config {
        block_samples: 128,
        sync_samples: 256,
        phase_bins: 16,
        model: ecg_core::l0::L0_MODEL_ID,
        ltp: false,
    };
    let (bytes, _) = l0::encode_l0_with_valid(&adc, Some(&valid), 0, 125, Some(&anchors), &cfg)
        .expect("构造合法文件");
    bytes
}

/// 改字节 + 重算头部 CRC（让文件"自洽但语义非法"）。
fn patch_and_fix_crc(buf: &mut [u8], off: usize, bytes: &[u8]) {
    buf[off..off + bytes.len()].copy_from_slice(bytes);
    let crc = crc32(&buf[0..64]);
    buf[64..68].copy_from_slice(&crc.to_le_bytes());
}


// ---------------------------------------------------------------------------
// 对抗审查回归（B1 = BLOCKER）
// ---------------------------------------------------------------------------

/// **B1（BLOCKER）：块内样本数 `n` 必须与 `n_samples`/`block_samples` 派生自洽。**
///
/// 审查员的 PoC：只改 8 字节索引（索引不在头部 CRC 覆盖范围内，CRC 都不用重算），
/// 把「倒数第二块 n-1、最后一块 n+1」（**总和不变**，因此旧代码的 `sum == n_samples`
/// 校验照样通过）⇒ 旧实现走到 `&mut adc[start..end]` 时 **panic（exit=101）**。
///
/// 这条测试就是你给的配方：先复现这个形状，再断言两个公开 API 都返回 `Err`。
#[test]
fn index_derived_n_mismatch_is_err_not_panic() {
    let good = valid_file();
    let h = decode_l0_header(&good).expect("头部");
    assert!(h.n_blocks >= 3, "需要 ≥3 块才能做 n-1/n+1 配方");

    // 索引项布局：<u32 n, u32 off, u32 len>，首项在 off 72
    let nb = h.n_blocks as usize;
    let idx = |j: usize| h.index_off as usize + j * 12;
    let read_n = |b: &[u8], j: usize| {
        let p = idx(j);
        u32::from_le_bytes([b[p], b[p + 1], b[p + 2], b[p + 3]])
    };

    let mut bad = good.clone();
    let n_prev = read_n(&good, nb - 2);
    let n_last = read_n(&good, nb - 1);
    // n-1 / n+1：总和不变
    let p = idx(nb - 2);
    bad[p..p + 4].copy_from_slice(&(n_prev - 1).to_le_bytes());
    let p = idx(nb - 1);
    bad[p..p + 4].copy_from_slice(&(n_last + 1).to_le_bytes());
    // 索引不在 CRC 覆盖范围（只覆盖 buf[0..64]），无需重算；保险起见仍重算一次
    let crc = crc32(&bad[0..64]);
    bad[64..68].copy_from_slice(&crc.to_le_bytes());

    // 1) 全量解码：必须 Err，且绝不能 panic
    let r = panic::catch_unwind(|| decode_l0(&bad));
    match r {
        Ok(v) => assert!(
            matches!(v, Err(L0Error::BadIndex)),
            "和不变但单块 n 错 ⇒ 必须 BadIndex，实际 {v:?}"
        ),
        Err(_) => panic!("全量解码在畸形索引上 panic 了（SPEC §7.7 违规）"),
    }

    // 2) 窗口解码：同一份坏文件必须给出**一致判定**（不能一个 Err 一个 Ok）
    let r = panic::catch_unwind(|| decode_l0_window(&bad, 0, h.n_samples));
    match r {
        Ok(v) => assert!(v.is_err(), "窗口解码不应接受坏索引"),
        Err(_) => panic!("窗口解码在畸形索引上 panic 了"),
    }

    // 3) 对照：未改动的文件必须成功（证明失败来自补丁而不是构造问题）
    assert_eq!(
        decode_l0(&good).expect("原文件应可解").adc.len() as u32,
        h.n_samples
    );
}

/// **M3：畸形 `n_samples` 必须被"斜率 + 绝对上限"双重挡住，且要快。**
///
/// 审查员实测：4.8 MB 文件声明 `n_samples≈6.17e8` 能穿过旧的 128× 斜率，
/// 随后按 run 写满 valid 位图把峰值 WS 推到 632 MB / 208 ms 才 Err。
#[test]
fn huge_n_samples_rejected_fast() {
    let good = valid_file();
    let h = decode_l0_header(&good).expect("头部");

    for claim in [h.n_samples.saturating_mul(1000), 0x2000_0000, 0x8000_0001] {
        let mut bad = good.clone();
        // n_samples 在 off 24
        bad[24..28].copy_from_slice(&claim.to_le_bytes());
        let crc = crc32(&bad[0..64]);
        bad[64..68].copy_from_slice(&crc.to_le_bytes());

        let t = std::time::Instant::now();
        let r = panic::catch_unwind(|| decode_l0(&bad));
        let dt = t.elapsed();
        match r {
            Ok(v) => assert!(
                matches!(v, Err(L0Error::BadHeader(_)) | Err(L0Error::BadIndex)),
                "n_samples={claim} 必须被头部挡下，实际 {v:?}"
            ),
            Err(_) => panic!("n_samples={claim} 触发 panic"),
        }
        assert!(
            dt.as_millis() < 100,
            "拒绝 n_samples={claim} 花了 {:?}（应立刻返回，不能先分配）",
            dt
        );
    }
}

/// 绝对上限本身：`MAX_N_SAMPLES` 之上无条件拒绝（即使文件足够大）。
#[test]
fn absolute_n_samples_cap() {
    let good = valid_file();
    let mut bad = good.clone();
    bad[24..28].copy_from_slice(&(ecg_core::l0::MAX_N_SAMPLES).to_le_bytes());
    let crc = crc32(&bad[0..64]);
    bad[64..68].copy_from_slice(&crc.to_le_bytes());
    assert!(matches!(
        decode_l0(&bad),
        Err(L0Error::BadHeader(_)) | Err(L0Error::BadIndex)
    ));
}

/// **模型 1 的 `bins` 只允许 0/16/32**（SPEC §11.0）；其它值必须 `BadHeader`。
#[test]
fn model1_bins_must_be_0_16_32() {
    let good = valid_file();
    let h = decode_l0_header(&good).expect("头部");
    assert_eq!(h.model_id, ecg_core::l0::L0_MODEL_ID);
    // 把 model 改成 1（历史相位档）再把 bins 打成非法值 7
    let mut bad = good.clone();
    bad[61] = 1;
    bad[60] = 7;
    let crc = crc32(&bad[0..64]);
    bad[64..68].copy_from_slice(&crc.to_le_bytes());
    let r = panic::catch_unwind(|| decode_l0(&bad));
    match r {
        Ok(v) => assert!(
            matches!(v, Err(L0Error::BadHeader(_))),
            "bins=7（model 1）必须 BadHeader，实际 {v:?}"
        ),
        Err(_) => panic!("bins=7 触发 panic"),
    }
}

/// 不 panic 地跑一次全量解码 + 一次窗口解码，返回是否至少有一次成功。
fn try_decode_no_panic(buf: &[u8]) -> bool {
    let b = buf.to_vec();
    let r = panic::catch_unwind(move || {
        let a = decode_l0(&b).is_ok();
        let w = decode_l0_window(&b, 0, 1).is_ok();
        let h = decode_l0_header(&b).is_ok();
        (a, w, h)
    })
    .expect("解码路径 panic 了 —— SPEC §7.7 不允许");
    r.0 || r.1 || r.2
}

#[test]
fn magic_version_model_flags_reserved() {
    let good = valid_file();

    // 魔数
    let mut b = good.clone();
    b[0] = b'X';
    assert_eq!(decode_l0(&b).unwrap_err(), L0Error::BadMagic);

    // 版本
    let mut b = good.clone();
    patch_and_fix_crc(&mut b, 8, &99u16.to_le_bytes());
    assert_eq!(
        decode_l0(&b).unwrap_err(),
        L0Error::UnsupportedVersion(99)
    );

    // model_id
    let mut b = good.clone();
    patch_and_fix_crc(&mut b, 61, &[7]);
    assert_eq!(
        decode_l0(&b).unwrap_err(),
        L0Error::UnsupportedModel(7)
    );

    // flags 未定义位
    let mut b = good.clone();
    patch_and_fix_crc(&mut b, 10, &0x0004u16.to_le_bytes());
    assert!(matches!(decode_l0(&b), Err(L0Error::BadHeader(_))));

    // reserved1 / reserved2 非 0
    let mut b = good.clone();
    patch_and_fix_crc(&mut b, 62, &1u16.to_le_bytes());
    assert!(matches!(decode_l0(&b), Err(L0Error::BadHeader(_))));
    let mut b = good.clone();
    patch_and_fix_crc(&mut b, 68, &1u32.to_le_bytes());
    assert!(matches!(decode_l0(&b), Err(L0Error::BadHeader(_))));

    // `bins`（off 60）是 legacy `phase_bins`：`model_id >= 2` 时**语义无效、必须忽略**，
    // 所以改它不能报 BadHeader（曾经这里断言报错，那是 model>=2 也校验 bins 的旧行为）。
    let mut b = good.clone();
    patch_and_fix_crc(&mut b, 60, &[33]);
    assert!(
        !matches!(decode_l0(&b), Err(L0Error::BadHeader(_))),
        "model>=2 的 bins 字节必须被忽略"
    );

    // `sync` 允许不是 block 的整数倍（只在块起点生效）⇒ 改它不应报 BadHeader
    // （重置点变了，数据多半解不出来，但那属于 Corrupt/数据层，不是头部非法）
    let mut b = good.clone();
    patch_and_fix_crc(&mut b, 36, &200u32.to_le_bytes());
    assert!(
        !matches!(decode_l0(&b), Err(L0Error::BadHeader(_))),
        "sync 非 block 整数倍不应被当作头部非法"
    );

    // 头部 CRC 自身不符
    let mut b = good.clone();
    b[64] ^= 0xFF;
    assert_eq!(decode_l0(&b).unwrap_err(), L0Error::CrcMismatch);
}

/// DoS 面：头部声称巨大 `n_samples` 但文件很小（CRC 自洽）→ 必须 `BadHeader`，不能分配 11 GB。
#[test]
fn huge_n_samples_rejected_without_allocation() {
    let good = valid_file();
    let mut b = good.clone();
    let huge: u32 = 4_000_000_000;
    let bs: u32 = 65_536;
    let n_blocks = (huge - 1) / bs + 1;
    patch_and_fix_crc(&mut b, 24, &huge.to_le_bytes()); // n_samples
    patch_and_fix_crc(&mut b, 28, &bs.to_le_bytes()); // block_samples
    patch_and_fix_crc(&mut b, 32, &n_blocks.to_le_bytes()); // n_blocks
    patch_and_fix_crc(&mut b, 44, &(n_blocks * 12).to_le_bytes()); // index_len
    let err = decode_l0(&b).unwrap_err();
    assert!(
        matches!(err, L0Error::BadHeader(_) | L0Error::BadIndex),
        "应拒绝畸形 n_samples，实际 {err:?}"
    );
    // 窗口路径同样必须拒绝，且不能让 `with_capacity(len)` 失控
    assert!(decode_l0_window(&b, 0, 3_000_000_000).is_err());
}

#[test]
fn index_corruption_with_valid_crc() {
    let good = valid_file();
    let h = decode_l0_header(&good).unwrap();
    let idx = h.index_off as usize;
    assert!(h.n_blocks >= 2);

    // n_samples_in_block = 0
    let mut b = good.clone();
    b[idx..idx + 4].copy_from_slice(&0u32.to_le_bytes());
    assert!(matches!(
        decode_l0(&b),
        Err(L0Error::BadIndex) | Err(L0Error::Corrupt(_))
    ));

    // byte_len 越界
    let mut b = good.clone();
    b[idx + 8..idx + 12].copy_from_slice(&u32::MAX.to_le_bytes());
    assert!(matches!(decode_l0(&b), Err(L0Error::Truncated)));

    // byte_off 越界
    let mut b = good.clone();
    b[idx + 4..idx + 8].copy_from_slice(&(good.len() as u32).to_le_bytes());
    assert!(matches!(decode_l0(&b), Err(L0Error::Truncated)));

    // 索引项之和 != n_samples
    let mut b = good.clone();
    b[idx..idx + 4].copy_from_slice(&(h.n_samples + 1).to_le_bytes());
    assert!(matches!(decode_l0(&b), Err(L0Error::BadIndex)));
}

#[test]
fn truncated_files_never_panic() {
    let good = valid_file();
    // 头部没读全 → 必须 Err
    for n in 0..l0::HEADER_LEN {
        let b = &good[..n];
        assert!(
            matches!(decode_l0(b), Err(L0Error::Truncated)),
            "{n} 字节时应当 Truncated"
        );
        assert!(!try_decode_no_panic(b));
    }
    // 任意截断：不 panic；未截到数据区前必须 Err
    for n in l0::HEADER_LEN..good.len() {
        try_decode_no_panic(&good[..n]);
    }
    // 索引未读全 → Err
    let h = decode_l0_header(&good).unwrap();
    let idx_end = h.index_off as usize + h.index_len as usize;
    for n in (l0::HEADER_LEN..idx_end).step_by(7) {
        assert!(
            decode_l0(&good[..n]).is_err(),
            "{n} 字节（索引未完整）应 Err"
        );
    }
}

#[test]
fn bit_flips_never_panic() {
    let good = valid_file();
    for off in 0..good.len() {
        let mut b = good.clone();
        b[off] ^= 0xFF;
        try_decode_no_panic(&b);
    }
    // 双字节翻转（更容易击穿算术编码的局部自检）
    for off in (0..good.len() - 1).step_by(3) {
        let mut b = good.clone();
        b[off] ^= 0x5A;
        b[off + 1] ^= 0xA5;
        try_decode_no_panic(&b);
    }
}

/// 块头被改坏（mode / first_adc / n_anchors / 锚点越界）也必须 Err 而不是 panic。
#[test]
fn corrupt_block_headers() {
    let good = valid_file();
    let h = decode_l0_header(&good).unwrap();
    let bitmap_off = h.after_index();
    let bitmap_len = if h.has_valid_bitmap {
        let n_runs = u32::from_le_bytes([
            good[bitmap_off],
            good[bitmap_off + 1],
            good[bitmap_off + 2],
            good[bitmap_off + 3],
        ]) as usize;
        4 + 4 * n_runs
    } else {
        0
    };
    let data_off = bitmap_off + bitmap_len;
    let first_len = u32::from_le_bytes([
        good[h.index_off as usize + 8],
        good[h.index_off as usize + 9],
        good[h.index_off as usize + 10],
        good[h.index_off as usize + 11],
    ]) as usize;

    // mode = 9（未知）
    let mut b = good.clone();
    b[data_off] = 9;
    assert!(matches!(decode_l0(&b), Err(L0Error::Corrupt(_))));

    // first_adc 超出 i16
    let mut b = good.clone();
    b[data_off + 1..data_off + 5].copy_from_slice(&100_000i32.to_le_bytes());
    assert!(matches!(decode_l0(&b), Err(L0Error::Corrupt(_))));

    // n_anchors 大到超过块样本数
    let mut b = good.clone();
    b[data_off + 5..data_off + 7].copy_from_slice(&65535u16.to_le_bytes());
    assert!(matches!(
        decode_l0(&b),
        Err(L0Error::Corrupt(_)) | Err(L0Error::Truncated)
    ));

    // 首个锚点越界
    let mut b = good.clone();
    b[data_off + 9..data_off + 13].copy_from_slice(&u32::MAX.to_le_bytes());
    assert!(matches!(decode_l0(&b), Err(L0Error::Corrupt(_))));
    // 上面这些改动不应让任何块地址越界（块长度没变）
    assert!(first_len > 0);
}
