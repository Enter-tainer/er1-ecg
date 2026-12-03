//! 指标数值对账：把真实 RR 片段喂给本 crate 的公式，落 `target/metrics-rust.tsv`，
//! 由 `tests/reconcile_metrics.py` 用 `nk2/pipeline/*.py` 的同口径函数逐项比对
//! （要求相对误差 < 1e-6）。
//!
//! 跑法：
//! ```powershell
//! cd rust; cargo test --release -p ecg-core --test metrics_reconcile -- --nocapture
//! cd ..;  .venv\Scripts\python.exe rust\ecg-core\tests\reconcile_metrics.py
//! ```

use std::fs;
use std::path::{Path, PathBuf};

use ecg_core::metrics::{
    ac_from_curve, band_powers, dc_from_curve, dfa, hrv_triangular_index, poincare, prsa,
    time_domain, tinn,
};

fn fixtures_dir() -> PathBuf {
    PathBuf::from("tests/fixtures")
}

fn read_values(name: &str) -> Option<Vec<f64>> {
    let p = fixtures_dir().join(name);
    if !p.exists() {
        return None;
    }
    let s = fs::read_to_string(p).ok()?;
    let v: Vec<f64> = s
        .lines()
        .filter_map(|l| l.trim().parse::<f64>().ok())
        .collect();
    if v.is_empty() {
        None
    } else {
        Some(v)
    }
}

fn push(out: &mut String, key: &str, v: Option<f64>) {
    match v {
        Some(x) if x.is_finite() => out.push_str(&format!("{key}\t{x:.17e}\n")),
        _ => out.push_str(&format!("{key}\tNA\n")),
    }
}

#[test]
fn dump_metrics_for_python_reconciliation() {
    let nn5 = match read_values("nn_5min.txt") {
        Some(v) => v,
        None => {
            eprintln!("跳过：缺 tests/fixtures/nn_5min.txt");
            return;
        }
    };
    let nnh = read_values("nn_hour.txt").expect("nn_hour.txt");
    let rr5 = read_values("rr_5min_raw.txt").expect("rr_5min_raw.txt");

    let mut out = String::new();
    // ---- 5 分钟窗：时域 / 几何法 / Poincaré / DFA / 频域 / DC-AC ----
    let td = time_domain(&nn5);
    push(&mut out, "w5.mean_nn", td.mean_rr);
    push(&mut out, "w5.sdnn", td.sdnn);
    push(&mut out, "w5.rmssd", td.rmssd);
    push(&mut out, "w5.pnn50", td.pnn50);
    push(&mut out, "w5.mean_hr", td.mean_hr);
    push(&mut out, "w5.min_hr", td.min_hr);
    push(&mut out, "w5.max_hr", td.max_hr);
    push(&mut out, "w5.hti", hrv_triangular_index(&nn5));
    push(&mut out, "w5.tinn", tinn(&nn5));
    let pc = poincare(&nn5);
    push(&mut out, "w5.sd1", pc.sd1);
    push(&mut out, "w5.sd2", pc.sd2);
    push(&mut out, "w5.sd1_sd2", pc.sd1_sd2);
    push(&mut out, "w5.poincare_ellipse_area", pc.area);
    let (a1, a2) = dfa(&nn5);
    push(&mut out, "w5.dfa_a1", a1);
    push(&mut out, "w5.dfa_a2", a2);
    // DC/AC：本窗 290 拍全部是 NN，valid 全 true
    let valid = vec![true; rr5.len()];
    let (cd, _) = prsa(&rr5, &valid, true);
    let (ca, _) = prsa(&rr5, &valid, false);
    push(
        &mut out,
        "w5.dc_ms",
        cd.as_ref().map(|c| dc_from_curve(c)),
    );
    push(
        &mut out,
        "w5.ac_ms",
        ca.as_ref().map(|c| ac_from_curve(c)),
    );
    if let Some(bp) = band_powers(&nn5) {
        push(&mut out, "w5.tp_ms2", Some(bp.tp));
        push(&mut out, "w5.vlf_ms2", Some(bp.vlf));
        push(&mut out, "w5.lf_ms2", Some(bp.lf));
        push(&mut out, "w5.hf_ms2", Some(bp.hf));
        push(&mut out, "w5.lf_nu", bp.lf_nu);
        push(&mut out, "w5.hf_nu", bp.hf_nu);
        push(&mut out, "w5.lf_hf", bp.lf_hf);
    } else {
        for k in [
            "w5.tp_ms2",
            "w5.vlf_ms2",
            "w5.lf_ms2",
            "w5.hf_ms2",
            "w5.lf_nu",
            "w5.hf_nu",
            "w5.lf_hf",
        ] {
            push(&mut out, k, None);
        }
    }

    // ---- 1 小时：HTI / TINN / DFA（长窗口）----
    let td = time_domain(&nnh);
    push(&mut out, "h.sdnn", td.sdnn);
    push(&mut out, "h.rmssd", td.rmssd);
    push(&mut out, "h.pnn50", td.pnn50);
    push(&mut out, "h.hti", hrv_triangular_index(&nnh));
    push(&mut out, "h.tinn", tinn(&nnh));
    let (a1, a2) = dfa(&nnh);
    push(&mut out, "h.dfa_a1", a1);
    push(&mut out, "h.dfa_a2", a2);
    if let Some(bp) = band_powers(&nnh) {
        push(&mut out, "h.tp_ms2", Some(bp.tp));
        push(&mut out, "h.lf_ms2", Some(bp.lf));
        push(&mut out, "h.hf_ms2", Some(bp.hf));
        push(&mut out, "h.vlf_ms2", Some(bp.vlf));
        push(&mut out, "h.lf_nu", bp.lf_nu);
        push(&mut out, "h.hf_nu", bp.hf_nu);
        push(&mut out, "h.lf_hf", bp.lf_hf);
    }

    let dir = Path::new("target");
    fs::create_dir_all(dir).unwrap();
    let path = dir.join("metrics-rust.tsv");
    fs::write(&path, &out).unwrap();
    println!("写出 {} 项 → {}", out.lines().count(), path.display());

    // 自身合理性（Python 对账在 reconcile_metrics.py）
    assert!(td.sdnn.unwrap() > 0.0);
    assert!(td.rmssd.unwrap() > 0.0);
}
