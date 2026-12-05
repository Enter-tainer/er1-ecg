//! 真实 `.dat` 解码的端到端回归（文件不存在时自动跳过，便于在别的机器上跑测试）。
//!
//! 严格的"错误路径"测试（magic / CRC / 样本数不匹配）在 `src/decode.rs` 的单元测试里；
//! 这里只钉住真实文件的**逐点结果**与"完整网格"口径（含尾部 `0x7FFF` 填充点）。
//!
//! 已实测并作为验收基准（2026-10-29）：
//! * `R20210930114104.dat`（SDK 官方样本，421 KB）：352,500 点、尾部 6,579 个填充点，
//!   整段 sum / sum_sq / xor 与 Python `er1lib.decode_delta` 完全一致；
//! * `C:\Users\<you>\Downloads\R20261027223833`（24 h，11.5 MB）：10,758,750 点，
//!   与 `data/signal/record_id=R20261027223833` 的 L0 `adc` **逐点 0 差异**；
//! * Downloads 里全部 14 条真实记录：`样本数 == recordingTime × 125`、CRC 全通过。

use std::path::{Path, PathBuf};

use ecg_core::decode::decode_dat;
use ecg_core::types::PAD_ADC;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn read_dat(p: &Path) -> Option<Vec<u8>> {
    if !p.exists() {
        eprintln!("跳过：缺少 {}", p.display());
        return None;
    }
    Some(std::fs::read(p).unwrap_or_else(|e| panic!("读 {} 失败: {e}", p.display())))
}

/// 真机 `.dat` 所在目录：默认 `$HOME/Downloads`，可用 `ECG_DAT_DIR` 覆盖。
///
/// 这些记录**不进版本库**（心电数据），所以 CI 里这组用例会自动跳过——
/// 它们是"本地强校验"，不是 CI 门禁。不要把"跳过"写成 panic，
/// 否则 CI 必红（踩过：`three_real_records_match_l0_fingerprint` 就因为这个红过）。
fn dat_dir() -> PathBuf {
    if let Ok(d) = std::env::var("ECG_DAT_DIR") {
        if !d.is_empty() {
            return PathBuf::from(d);
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    PathBuf::from(home).join("Downloads")
}

#[test]
fn official_sdk_sample_matches_python_decode() {
    let p = repo_root().join("webble/samples/R20210930114104.dat");
    let Some(bytes) = read_dat(&p) else { return };
    let rec = decode_dat(&bytes, "R20210930114104").expect("官方样本必须解码成功");

    // recordingTime = 2820 s → 2820 × 125
    assert_eq!(rec.len(), 352_500);
    assert_eq!(rec.meta.fs, 125);
    // 完整网格口径：尾部 6579 个 0x7FFF 填充点保留在 adc 里（valid=false）
    let pad = rec.adc.iter().rev().take_while(|&&v| v == PAD_ADC).count();
    assert_eq!(pad, 6579);
    assert_eq!(rec.n_valid(), 352_500 - 6579);

    // 与 Python `er1lib.ecg.decode_delta` 的整段统计逐位一致
    assert_eq!(
        &rec.adc[..16],
        &[-94, -128, -161, -97, 202, 516, 550, -66, -563, -390, -124, -98, -74, -21, 25, 73]
    );
    let sum: i64 = rec.adc.iter().map(|&v| v as i64).sum();
    assert_eq!(sum, 218_098_131);
    let sum_sq: i64 = rec.adc.iter().map(|&v| v as i64 * v as i64).sum();
    assert_eq!(sum_sq, 7_076_013_004_487);
    let xor = rec.adc.iter().fold(0u16, |a, &v| a ^ (v as u16));
    assert_eq!(xor, 33137);
}

#[test]
fn demo_fixture_with_fake_crc_is_rejected() {
    // `er1lib/samples/demo_er1.dat` 是 `build_dat(data_crc=0x1234)` 造的测试夹具，
    // CRC 字段是**故意**写错的；严格解码必须拒绝（否则 CRC 校验形同虚设）。
    let p = repo_root().join("er1lib/samples/demo_er1.dat");
    let Some(bytes) = read_dat(&p) else { return };
    let err = decode_dat(&bytes, "R20261017222040").unwrap_err();
    assert!(err.contains("dataCrc"), "{err}");
}

/// 本机 Downloads 下的真实记录（不存在则跳过；debug 构建下跳过以免太慢）。
#[test]
fn downloads_real_records_decode_with_full_grid() {
    if cfg!(debug_assertions) {
        eprintln!("跳过：debug 构建（请用 cargo test --release）");
        return;
    }
    let dir = dat_dir();
    if !dir.exists() {
        eprintln!("跳过：没有 {}", dir.display());
        return;
    }
    let mut n_checked = 0usize;
    for ent in std::fs::read_dir(dir).unwrap().flatten() {
        let name = ent.file_name().to_string_lossy().to_string();
        // 文件名没有扩展名，用 R + 14 位数字匹配（不要用 *.dat）
        if name.len() != 15 || !name.starts_with('R') || !name[1..].bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let bytes = std::fs::read(ent.path()).unwrap();
        let rec = decode_dat(&bytes, &name).unwrap_or_else(|e| panic!("{name}: {e}"));
        let rt = u32::from_le_bytes([
            bytes[bytes.len() - 20],
            bytes[bytes.len() - 19],
            bytes[bytes.len() - 18],
            bytes[bytes.len() - 17],
        ]);
        assert_eq!(
            rec.len() as u64,
            rt as u64 * 125,
            "{name}: 样本数 != recordingTime*125"
        );
        assert_eq!(rec.len() % 125, 0);
        n_checked += 1;
    }
    println!("真实记录解码校验：{n_checked} 条");
    assert!(n_checked >= 1, "Downloads 下没找到 R* 真实记录");
}

/// 逐点敏感的整段指纹：`(n, sum, sum_sq, xor, sum(adc*(i+1)))`。
///
/// 不是为了"证明"逐点相等（那需要读 parquet），而是把 L0 真值的**指纹**钉死：
/// 任何单点偏差都会改变 weighted/xor。三条记录已用 Python 对 L0 逐点核对
/// （`n_diff == 0`），下表即 L0 的指纹。
fn fingerprint(adc: &[i16]) -> (usize, i64, i64, u16, i64) {
    let mut sum = 0i64;
    let mut sum_sq = 0i64;
    let mut xor = 0u16;
    let mut weighted = 0i64;
    for (i, &v) in adc.iter().enumerate() {
        let x = v as i64;
        sum += x;
        sum_sq += x * x;
        xor ^= v as u16;
        weighted += x * (i as i64 + 1);
    }
    (adc.len(), sum, sum_sq, xor, weighted)
}

#[test]
fn three_real_records_match_l0_fingerprint() {
    // 期望值来自 data/signal 的 L0 parquet（Python 解码产物），
    // Rust 解码与它逐点 0 差异（2026-10-29 实测），因此指纹必须完全相等。
    let cases: [(&str, usize, i64, i64, u16, i64); 3] = [
        (
            "R20261027223833",
            10_758_750,
            -47_624_290,
            607_203_557_590,
            64_308,
            -787_055_439_484_281,
        ),
        (
            "R20261026205148",
            191_250,
            603_837_566,
            19_894_451_866_020,
            35_922,
            83_479_049_336_894,
        ),
        (
            "R20261027200930",
            933_750,
            -2_104_821,
            52_886_844_173,
            62_547,
            -1_085_506_333_412,
        ),
    ];
    if cfg!(debug_assertions) {
        eprintln!("跳过：debug 构建（请用 cargo test --release）");
        return;
    }
    // 数据不在版本库里（心电原始记录）：目录不存在就直接跳过，这是 CI 的正常状态。
    if !dat_dir().exists() {
        eprintln!("跳过：{} 不存在（CI 正常；本地用 ECG_DAT_DIR 指定）", dat_dir().display());
        return;
    }
    let mut checked = 0usize;
    for (rid, n, sum, sum_sq, xor, weighted) in cases {
        let p = dat_dir().join(rid);
        let Some(bytes) = read_dat(&p) else { continue };
        let rec = decode_dat(&bytes, rid).unwrap_or_else(|e| panic!("{rid}: {e}"));
        assert_eq!(
            fingerprint(&rec.adc),
            (n, sum, sum_sq, xor, weighted),
            "{rid}: 解码指纹与 L0 真值不一致"
        );
        checked += 1;
    }
    // 目录在、却一条都没读到，说明路径或文件名写错了 —— 这时必须报错，不能静默通过。
    assert!(
        checked >= 1,
        "{} 存在但没找到任何一条指纹记录",
        dat_dir().display()
    );
    println!("L0 指纹校验：{checked}/3 条");
}

/// 24 h 记录的检测耗时（release 下 < 2 s）——防止后续改动把检测拖慢一个量级。
#[test]
fn detect_24h_under_2s() {
    if cfg!(debug_assertions) {
        eprintln!("跳过：debug 构建（请用 cargo test --release）");
        return;
    }
    let p = dat_dir().join("R20261027223833");
    let Some(bytes) = read_dat(&p) else { return };
    let rec = decode_dat(&bytes, "R20261027223833").unwrap();
    let mv = rec.to_mv();
    let t = std::time::Instant::now();
    let peaks = ecg_core::rpeak::detect_rpeaks(&mv, rec.meta.fs);
    let dt = t.elapsed();
    println!(
        "24h detect: {} 样本 / {} 峰 / {:.3} s（{:.1} Msample/s）",
        mv.len(),
        peaks.len(),
        dt.as_secs_f64(),
        mv.len() as f64 / dt.as_secs_f64() / 1e6
    );
    assert!(dt.as_secs_f64() < 2.0, "24 h 检测耗时 {dt:?} 超过 2 s");
    // 峰值数回归（同一条记录、rus2.0 确定结果；旧 rus1.0 为 109_268，漏掉 48 拍运动段）
    assert_eq!(peaks.len(), 109_340);
}

