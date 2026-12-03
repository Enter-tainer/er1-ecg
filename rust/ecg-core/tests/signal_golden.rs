//! Golden 对账：`ios/core/tests/golden/` 下的样本 → RR，必须与 C 核（`ios/core/rpeak.c`，
//! 已验证对 Python 参考实现 max|ΔRR| ≈ 1.2e-5 ms）一致。
//!
//! 判据（`docs/cloud-native-plan.md` §9.1）：**max|ΔRR| ≤ 1e-4 ms**，
//! 峰值样本位 |Δidx| ≤ 0.5 样本（C 侧 golden 里 index 是亚采样 double，这里另加严到 1e-3）。
//!
//! 三件事一起钉住：
//! 1. `detect_rpeaks_chunked` 的 RR 序列 = `*.rr.txt`；
//! 2. 能随分块大小不变（同一段真实数据 chunk=125/25/1 三个 golden 各自都要过）；
//! 3. `build_beats` 从同一批峰算出的 `rr_ms` 与 golden 一致（f32 存储精度内）。
//!
//! 运行：`cargo test --release`（golden 文件在仓库里，换机器也能跑）。

use std::path::{Path, PathBuf};

use ecg_core::rpeak::{detect_rpeaks_chunked, detect_rpeaks_with_rr};
use ecg_core::rr::build_beats;
use ecg_core::types::{Peaks, RecordMeta};

/// 每个 fixture 的 `(case 名, 样本文件, chunk)`，与 `golden/manifest.json` 一致。
const CASES: [(&str, &str, usize); 6] = [
    // 15 s 真实抓包（官方 AI 文本导出转 mV），三种分块验证块大小不变性
    ("real_ecgtext", "real_ecgtext.samples.txt", 125),
    ("real_ecgtext_chunk25", "real_ecgtext.samples.txt", 25),
    ("real_ecgtext_chunk1", "real_ecgtext.samples.txt", 1),
    // 合成 60 / 75 bpm，20 s
    ("synth_060", "synth_060.samples.txt", 125),
    ("synth_075", "synth_075.samples.txt", 125),
    // 纯高斯噪声：window 级噪声门控会时开时关，是边界行为的最好回归
    ("noise_pure", "noise_pure.samples.txt", 125),
];

/// RR 容差（ms）：契约要求 ≤ 1e-4。
const RR_TOL_MS: f64 = 1e-4;
/// 亚采样峰位容差（样本）。golden 的 index 是 double，本实现 frac 存 f32。
const IDX_TOL_SAMPLES: f64 = 1e-3;

fn golden_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../ios/core/tests/golden")
}

/// 读 `*.samples.txt`（每行一个 mV 值）。golden 是 `%.9g` 写出的双精度无损文本；
/// C 侧也是 double 读入后转 float，所以这里同样 f64 → f32。
fn read_samples(p: &Path) -> Vec<f32> {
    let txt = std::fs::read_to_string(p).unwrap_or_else(|e| panic!("读 {} 失败: {e}", p.display()));
    txt.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            l.trim()
                .parse::<f64>()
                .unwrap_or_else(|e| panic!("{} 里非法样本 {:?}: {e}", p.display(), l))
                as f32
        })
        .collect()
}

/// 读 `*.rr.txt`：每行 `<rr_ms> <peak_index>`。
fn read_rr(p: &Path) -> Vec<(f64, f64)> {
    let txt = std::fs::read_to_string(p).unwrap_or_else(|e| panic!("读 {} 失败: {e}", p.display()));
    txt.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            let mut it = l.split_whitespace();
            let rr: f64 = it.next().expect("rr 缺列").parse().expect("rr 非数");
            let idx: f64 = it.next().expect("index 缺列").parse().expect("index 非数");
            (rr, idx)
        })
        .collect()
}

fn peak_positions(peaks: &Peaks) -> Vec<f64> {
    (0..peaks.len())
        .map(|i| peaks.index[i] as f64 + peaks.frac[i] as f64)
        .collect()
}

/// 峰 → C 侧 `rpd_rr_cb` 的回调序列（`300 ≤ rr ≤ 2000`）。
fn rr_from_peaks(peaks: &Peaks, fs: f64) -> Vec<(f64, f64)> {
    let pos = peak_positions(peaks);
    let mut out = Vec::new();
    for k in 1..pos.len() {
        let r = (pos[k] - pos[k - 1]) / fs * 1000.0;
        if (300.0..=2000.0).contains(&r) {
            out.push((r, pos[k]));
        }
    }
    out
}

#[test]
fn golden_rr_matches_c_reference() {
    let dir = golden_dir();
    if !dir.exists() {
        panic!("找不到 golden 目录 {}", dir.display());
    }
    let mut worst_rr = 0.0_f64;
    let mut worst_idx = 0.0_f64;

    println!(
        "\n{:<24} {:>5} {:>5} {:>13} {:>11}",
        "case", "n_ref", "n_rs", "max|dRR|/ms", "max|dIdx|"
    );
    for (name, samples_file, chunk) in CASES {
        let samples = read_samples(&dir.join(samples_file));
        let expected = read_rr(&dir.join(format!("{name}.rr.txt")));

        // 直接比 C 的 RR 回调序列（比"峰位差分再过滤"更严格）
        let (peaks, rr) = detect_rpeaks_with_rr(&samples, 125, chunk);
        let pos = peak_positions(&peaks);

        assert_eq!(
            rr.len(),
            expected.len(),
            "{name}: RR 回调条数不同（Rust {} vs golden {}，检出峰 {}）",
            rr.len(),
            expected.len(),
            peaks.len()
        );
        // 第一拍没有 RR ⇒ 峰数 = RR 数 + 1（这些 fixture 没有 RR>2000 的漏拍）
        assert_eq!(
            peaks.len(),
            expected.len() + 1,
            "{name}: 检出峰数 {} != golden RR {} + 1",
            peaks.len(),
            expected.len()
        );

        let mut max_rr = 0.0_f64;
        let mut max_idx = 0.0_f64;
        for (i, exp) in expected.iter().enumerate() {
            let d_rr = (rr[i] - exp.0).abs();
            // 回调 i 对应第 i+1 个峰（下标 i 的首拍无 RR）
            let d_idx = (pos[i + 1] - exp.1).abs();
            max_rr = max_rr.max(d_rr);
            max_idx = max_idx.max(d_idx);
            assert!(
                d_rr <= RR_TOL_MS,
                "{name} 第 {i} 拍: RR {} vs golden {}，差 {d_rr} ms > {RR_TOL_MS}",
                rr[i],
                exp.0
            );
        }
        worst_rr = worst_rr.max(max_rr);
        worst_idx = worst_idx.max(max_idx);
        println!(
            "{name:<24} {:>5} {:>5} {max_rr:13.3e} {max_idx:11.3e}",
            expected.len(),
            rr.len()
        );
    }
    println!("worst: max|dRR| = {worst_rr:.3e} ms, max|dIdx| = {worst_idx:.3e} 样本");
    assert!(worst_rr <= RR_TOL_MS);
    assert!(worst_idx <= IDX_TOL_SAMPLES);
}

#[test]
fn golden_chunk_size_invariance() {
    // 同一段真实数据，chunk=125/25/1 的 golden 都来自同一个**流式**检测器。
    // 注意：分块边界会改变窗口内的滤波边缘与阈值统计，所以三个变体本身就有
    // ~0.04 ms 的差异（不是 bug）。能证明移植正确的是：本实现的分块差异
    // 必须与 golden 的分块差异**逐拍一致**。
    let dir = golden_dir();
    let samples = read_samples(&dir.join("real_ecgtext.samples.txt"));
    let exp125 = read_rr(&dir.join("real_ecgtext.rr.txt"));
    let got125 = rr_from_peaks(&detect_rpeaks_chunked(&samples, 125, 125), 125.0);
    assert_eq!(got125.len(), exp125.len());

    for (name, chunk) in [("real_ecgtext_chunk25", 25usize), ("real_ecgtext_chunk1", 1)] {
        let exp = read_rr(&dir.join(format!("{name}.rr.txt")));
        let got = rr_from_peaks(&detect_rpeaks_chunked(&samples, 125, chunk), 125.0);
        assert_eq!(got.len(), exp.len(), "{name}: RR 条数不同");

        let mut max_abs = 0.0_f64; // 与 chunk=125 的绝对差
        let mut max_delta_err = 0.0_f64; // 与 golden 分块差的偏差
        for i in 0..exp.len() {
            let d_got = got[i].0 - got125[i].0;
            let d_exp = exp[i].0 - exp125[i].0;
            max_abs = max_abs.max(d_got.abs());
            max_delta_err = max_delta_err.max((d_got - d_exp).abs());
        }
        assert!(
            max_abs <= 0.05,
            "{name}: 与 chunk=125 的 RR 最大差 {max_abs} ms 超过窗口效应量级 0.05 ms"
        );
        assert!(
            max_delta_err <= 1e-4,
            "{name}: 分块差异与 golden 不一致（{max_delta_err} ms > 1e-4）"
        );
        println!(
            "{name} vs chunk=125: max|dRR| = {max_abs:.6} ms（golden 同量级）；\
             分块差异对 golden 的偏差 = {max_delta_err:.3e} ms"
        );
    }
}

#[test]
fn build_beats_rr_matches_golden() {
    // 解出的峰 → 逐拍 RR，必须与 golden 的 RR 一致（Beat.rr_ms 是 f32，容差 1e-4 ms）。
    let dir = golden_dir();
    let meta = RecordMeta::new("R20261017222040");
    println!("\n{:<24} {:>5} {:>13} {:>8}", "case", "n_rr", "max|dRR_beats|", "n_nn");
    for (name, samples_file, chunk) in CASES {
        let samples = read_samples(&dir.join(samples_file));
        let expected = read_rr(&dir.join(format!("{name}.rr.txt")));
        let peaks = detect_rpeaks_chunked(&samples, 125, chunk);
        let beats = build_beats(&meta, &peaks);

        assert_eq!(beats.len(), peaks.len(), "{name}: Beat 数应等于峰数");
        // 末拍：无后继 RR（契约）
        assert!(
            beats.beats.last().unwrap().rr_ms.is_nan(),
            "{name}: 末拍 rr_ms 应为 NaN"
        );

        let mut max_d = 0.0_f64;
        for (i, exp) in expected.iter().enumerate() {
            let b = &beats.beats[i];
            assert!(b.rr_ms.is_finite(), "{name}: 第 {i} 拍 rr_ms 应有限");
            max_d = max_d.max((b.rr_ms as f64 - exp.0).abs());
            // golden 的 index 是"该 RR 终点峰"的亚采样位置；
            // 对应 Beat i+1 的 r_peak_ts_ms = t0 + round(pos * 8 ms)
            let want_ts = meta.t0_unix_ms + (exp.1 * 1000.0 / 125.0).round_ties_even() as i64;
            let got_ts = beats.beats[i + 1].r_peak_ts_ms;
            assert!(
                (got_ts - want_ts).abs() <= 1,
                "{name} 第 {} 拍峰时间 {got_ts} vs {want_ts}",
                i + 1
            );
        }
        assert!(
            max_d <= RR_TOL_MS,
            "{name}: build_beats 的 RR 与 golden 最大差 {max_d} ms > {RR_TOL_MS}"
        );
        let n_nn = beats.beats.iter().filter(|b| b.is_nn).count();
        println!("{name:<24} {:>5} {max_d:13.3e} {n_nn:>8}", expected.len());
    }
}

#[test]
fn build_beats_flags_are_consistent() {
    // 结构性不变量（与 golden 数值无关）：NN ⇒ rr 有限且 quality/ratio 有限；
    // artifact_suspect 恒 false（波形侧 prominence 不在本模块输入里，维护者裁决）；
    // 末拍除 rr 外不参与任何标记。
    let dir = golden_dir();
    let samples = read_samples(&dir.join("real_ecgtext.samples.txt"));
    let peaks = detect_rpeaks_chunked(&samples, 125, 125);
    let beats = build_beats(&RecordMeta::new("R20261017222040"), &peaks);
    for b in &beats.beats {
        assert!(
            !b.artifact_suspect,
            "artifact_suspect 必须恒为 false（不拿 RR 代理冒充波形口径）"
        );
        if b.rr_ms.is_nan() {
            assert!(!b.is_nn);
            assert!(!b.missed_beat_suspect);
            continue;
        }
        if b.is_nn {
            assert!((250.0..=2500.0).contains(&(b.rr_ms as f64)));
            assert!(b.quality.is_finite() && (0.0..=1.0).contains(&b.quality));
            assert!(b.rr_ratio_local.is_finite());
            assert!(b.rr_local_median_ms.is_finite());
        }
    }
}
