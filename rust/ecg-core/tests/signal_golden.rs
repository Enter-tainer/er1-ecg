//! Golden 对账与契约测试（`rus2.0`，TECH-113）：
//! 基于仓库内置的 `ios/core/tests/golden/*.samples.txt` 固定输入（CI 无需真实记录即可运行）。
//!
//! 校验四件事：
//! 1. `noise_pure`：离线 `detect_rpeaks` 与流式 `StreamDetector` 均为 **0** 误峰，且 `signal_usable() == false`；
//! 2. `synth_060` / `synth_075`：离线与流式均完整检出 60/75 bpm 节拍，中位 RR 偏差 ≤ 1.0 ms、SDNN < 2.0 ms；
//! 3. `real_ecgtext`：15 s 真实样本在离线与流式均完整匹配全部参考峰（±4 样本内 100% 命中，中位 |ΔRR| < 3 ms），
//!    且 `StreamDetector` 在 `chunk = 125 / 25 / 1` 下峰数相同、max|ΔRR| ≤ 2.0 ms；
//! 4. `build_beats` 从检出峰算出的逐拍 RR 与结构性不变量保持自洽。

use std::path::{Path, PathBuf};

use ecg_core::rpeak::{detect_rpeaks, detect_rpeaks_chunked, detect_rpeaks_with_rr, StreamDetector};
use ecg_core::rr::build_beats;
use ecg_core::types::{Peaks, RecordMeta};

fn golden_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../ios/core/tests/golden")
}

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

fn median_f64(xs: &[f64]) -> f64 {
    assert!(!xs.is_empty());
    let mut v = xs.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = v.len();
    if n % 2 == 1 {
        v[n / 2]
    } else {
        0.5 * (v[n / 2 - 1] + v[n / 2])
    }
}

fn sdnn_f64(xs: &[f64]) -> f64 {
    let m = xs.iter().sum::<f64>() / xs.len() as f64;
    let var = xs.iter().map(|x| (x - m) * (x - m)).sum::<f64>() / (xs.len() - 1) as f64;
    var.sqrt()
}

fn peak_positions(peaks: &Peaks) -> Vec<f64> {
    (0..peaks.len())
        .map(|i| peaks.index[i] as f64 + peaks.frac[i] as f64)
        .collect()
}

fn rrs_ms(pos: &[f64], fs: f64) -> Vec<f64> {
    pos.windows(2).map(|w| (w[1] - w[0]) / fs * 1000.0).collect()
}

#[test]
fn golden_noise_pure_has_zero_false_positives() {
    let dir = golden_dir();
    let samples = read_samples(&dir.join("noise_pure.samples.txt"));

    let offline = detect_rpeaks(&samples, 125);
    assert_eq!(
        offline.len(),
        0,
        "noise_pure 离线应为 0 误峰，实际 {}",
        offline.len()
    );

    let stream = detect_rpeaks_chunked(&samples, 125, 125);
    assert_eq!(
        stream.len(),
        0,
        "noise_pure 流式应为 0 误峰，实际 {} {:?}",
        stream.len(),
        stream.index
    );

    let mut det = StreamDetector::new(125);
    for c in samples.chunks(125) {
        det.push(c);
    }
    assert!(!det.signal_usable(), "noise_pure 最后窗口 signal_usable 应为 false");
    assert_eq!(det.peak_count(), 0);
}

#[test]
fn golden_synthetic_rhythms_precision() {
    let dir = golden_dir();
    for (name, target_rr_ms) in [("synth_060", 1000.0_f64), ("synth_075", 800.0_f64)] {
        let samples = read_samples(&dir.join(format!("{name}.samples.txt")));
        let expected = read_rr(&dir.join(format!("{name}.rr.txt")));
        let expected_peaks = expected.len() + 1;

        for (mode, peaks) in [
            ("offline", detect_rpeaks(&samples, 125)),
            ("stream", detect_rpeaks_chunked(&samples, 125, 125)),
        ] {
            let pos = peak_positions(&peaks);
            let rr = rrs_ms(&pos, 125.0);
            assert!(
                peaks.len() >= expected_peaks - 1 && peaks.len() <= expected_peaks + 1,
                "{name} ({mode}): 检出 {} 峰，期望约 {expected_peaks}",
                peaks.len()
            );
            let med = median_f64(&rr);
            let sd = sdnn_f64(&rr);
            assert!(
                (med - target_rr_ms).abs() <= 1.0,
                "{name} ({mode}): 中位 RR {med:.3} ms 偏离 {target_rr_ms} 超过 1 ms"
            );
            assert!(
                sd < 2.0,
                "{name} ({mode}): SDNN {sd:.3} ms 应 < 2.0 ms"
            );
        }
    }
}

#[test]
fn golden_real_ecgtext_sensitivity_and_chunk_invariance() {
    let dir = golden_dir();
    let samples = read_samples(&dir.join("real_ecgtext.samples.txt"));
    let exp = read_rr(&dir.join("real_ecgtext.rr.txt"));
    // real_ecgtext.rr.txt 每行是相邻两峰构成的 (rr_ms, end_peak_index)
    let mut ref_pos: Vec<f64> = Vec::with_capacity(exp.len() + 1);
    ref_pos.push(exp[0].1 - exp[0].0 * 125.0 / 1000.0);
    for &(_, idx) in &exp {
        ref_pos.push(idx);
    }

    for (mode, peaks) in [
        ("offline", detect_rpeaks(&samples, 125)),
        ("stream125", detect_rpeaks_chunked(&samples, 125, 125)),
    ] {
        let pos = peak_positions(&peaks);
        let mut matched: Vec<f64> = Vec::with_capacity(ref_pos.len());
        for &rp in &ref_pos {
            let best = pos
                .iter()
                .copied()
                .min_by(|a, b| (a - rp).abs().partial_cmp(&(b - rp).abs()).unwrap())
                .expect("空峰");
            assert!(
                (best - rp).abs() <= 4.0,
                "{mode}: 参考峰 {rp:.2} 未匹配，最近峰 {best:.2}"
            );
            matched.push(best);
        }
        let mut drrs: Vec<f64> = Vec::with_capacity(exp.len());
        for i in 0..exp.len() {
            let got_rr = (matched[i + 1] - matched[i]) * 8.0;
            drrs.push((got_rr - exp[i].0).abs());
        }
        let med_drr = median_f64(&drrs);
        assert!(
            med_drr < 3.0,
            "{mode}: real_ecgtext 中位 |dRR| = {med_drr:.3} ms >= 3.0 ms"
        );
    }

    // 流式分块不变性：chunk = 125 / 25 / 1
    let (pk125, rr125) = detect_rpeaks_with_rr(&samples, 125, 125);
    for chunk in [25usize, 1] {
        let (pk, rr) = detect_rpeaks_with_rr(&samples, 125, chunk);
        assert_eq!(
            pk.len(),
            pk125.len(),
            "chunk={chunk}: 峰数 {} != chunk125 {}",
            pk.len(),
            pk125.len()
        );
        assert_eq!(
            rr.len(),
            rr125.len(),
            "chunk={chunk}: RR 数 {} != chunk125 {}",
            rr.len(),
            rr125.len()
        );
        let max_drr = rr
            .iter()
            .zip(&rr125)
            .map(|(a, b)| (a - b).abs())
            .fold(0.0_f64, f64::max);
        println!("real_ecgtext chunk={chunk} vs 125: peaks={} max|dRR|={max_drr:.4} ms", pk.len());
        assert!(
            max_drr <= 2.0,
            "chunk={chunk}: max|dRR| = {max_drr:.4} ms > 2.0 ms"
        );
    }
}

#[test]
fn build_beats_rr_and_flags_are_consistent() {
    let dir = golden_dir();
    let samples = read_samples(&dir.join("real_ecgtext.samples.txt"));
    let peaks = detect_rpeaks(&samples, 125);
    let meta = RecordMeta::new("R20261017222040");
    let beats = build_beats(&meta, &peaks);
    assert_eq!(beats.len(), peaks.len());
    assert!(beats.beats.len() >= 40);

    let pos = peak_positions(&peaks);
    for (i, b) in beats.beats.iter().enumerate() {
        assert!(
            !b.artifact_suspect,
            "artifact_suspect 必须恒为 false（不拿 RR 代理冒充波形口径）"
        );
        if i + 1 == beats.len() {
            assert!(b.rr_ms.is_nan());
            assert!(!b.is_nn);
            assert!(!b.missed_beat_suspect);
            continue;
        }
        let want_rr = (pos[i + 1] - pos[i]) * 8.0;
        assert!((b.rr_ms as f64 - want_rr).abs() <= 1e-3);
        if b.is_nn {
            assert!((250.0..=2500.0).contains(&(b.rr_ms as f64)));
            assert!(b.quality.is_finite() && (0.0..=1.0).contains(&b.quality));
            assert!(b.rr_ratio_local.is_finite());
            assert!(b.rr_local_median_ms.is_finite());
        }
    }
}
