"""指标数值对账：Rust 侧公式 vs `nk2/pipeline/*.py`（口径唯一真值）。

输入：
* `rust/ecg-core/tests/fixtures/{rr_5min_raw,nn_5min,nn_hour}.txt` —— 从真实
  `data/events` 抽出的 RR 片段（见 `.tmp/mk_fixtures.py`）；
* `rust/ecg-core/target/metrics-rust.tsv` —— Rust 测试
  `cargo test -p ecg-core --test metrics_reconcile` 写出的同名指标。

判定：相对误差 < 1e-6 为过。任何一项超出 → exit 1。

跑法：
    cd rust
    cargo test --release -p ecg-core --test metrics_reconcile
    cd ..
    .venv\\Scripts\\python.exe rust\\ecg-core\\tests\\reconcile_metrics.py
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
import numpy as np

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "nk2" / "pipeline"))

import features as F  # noqa: E402
import metrics as M  # noqa: E402
import spectral as SP  # noqa: E402
from dc_hrt import ac_from_curve, dc_from_curve, prsa  # noqa: E402

FIX = ROOT / "rust" / "ecg-core" / "tests" / "fixtures"
RUST_TSV = ROOT / "rust" / "ecg-core" / "target" / "metrics-rust.tsv"
TOL = 1e-6


def load(name: str) -> np.ndarray:
    return np.loadtxt(FIX / name, dtype=float)


def expected() -> dict[str, float | None]:
    nn5 = load("nn_5min.txt")
    rr5 = load("rr_5min_raw.txt")
    nnh = load("nn_hour.txt")
    out: dict[str, float | None] = {}

    def put(prefix: str, d: dict, keys: list[str]) -> None:
        for k in keys:
            out[f"{prefix}.{k}"] = d.get(k)

    td = M.time_domain(nn5)
    # 注意：Python 侧键名是 mean_rr，Rust/parquet 列名是 mean_nn（同一个量）
    put("w5", td, ["sdnn", "rmssd", "pnn50", "mean_hr", "min_hr", "max_hr"])
    out["w5.mean_nn"] = td.get("mean_rr")
    out["w5.hti"] = M.hrv_triangular_index(nn5)
    out["w5.tinn"] = M.tinn(nn5)
    out["w5.sd1"] = M.poincare(nn5).get("sd1")
    out["w5.sd2"] = M.poincare(nn5).get("sd2")
    out["w5.sd1_sd2"] = M.poincare(nn5).get("sd1_sd2")
    out["w5.poincare_ellipse_area"] = M.poincare(nn5).get("poincare_ellipse_area")
    dfa5 = F.dfa(nn5)
    out["w5.dfa_a1"] = dfa5.get("dfa_a1")
    out["w5.dfa_a2"] = dfa5.get("dfa_a2")
    # DC/AC：build_hrv_5min 的调用方式（锚点用全部 RR、PRSA 窗内必须全 NN）
    valid = np.ones(rr5.size, dtype=bool)
    cd, _ = prsa(rr5, valid, anchor="decel")
    ca, _ = prsa(rr5, valid, anchor="accel")
    out["w5.dc_ms"] = dc_from_curve(cd) if cd is not None else None
    out["w5.ac_ms"] = ac_from_curve(ca) if ca is not None else None
    bp5 = SP.band_powers(nn5)
    for k in ("tp_ms2", "vlf_ms2", "lf_ms2", "hf_ms2", "lf_nu", "hf_nu", "lf_hf"):
        out[f"w5.{k}"] = bp5.get(k)

    tdh = M.time_domain(nnh)
    put("h", tdh, ["sdnn", "rmssd", "pnn50"])
    out["h.hti"] = M.hrv_triangular_index(nnh)
    out["h.tinn"] = M.tinn(nnh)
    dfa_h = F.dfa(nnh)
    out["h.dfa_a1"] = dfa_h.get("dfa_a1")
    out["h.dfa_a2"] = dfa_h.get("dfa_a2")
    bph = SP.band_powers(nnh)
    for k in ("tp_ms2", "vlf_ms2", "lf_ms2", "hf_ms2", "lf_nu", "hf_nu", "lf_hf"):
        out[f"h.{k}"] = bph.get(k)
    return out


def main() -> int:
    if not RUST_TSV.exists():
        print(f"缺 {RUST_TSV}：先跑 cargo test -p ecg-core --test metrics_reconcile")
        return 1
    rust: dict[str, float | None] = {}
    for line in RUST_TSV.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        k, v = line.split("\t")
        rust[k] = None if v == "NA" else float(v)
    exp = expected()

    worst = 0.0
    worst_key = ""
    bad: list[str] = []
    print(f"{'metric':28s} {'python':>18s} {'rust':>18s} {'rel_err':>10s}")
    for k in exp:
        if k not in rust:
            bad.append(f"{k}: Rust 没输出")
            continue
        a, b = rust[k], exp[k]
        if a is None or b is None:
            if (a is None) != (b is None):
                bad.append(f"{k}: 一侧为 NULL（rust={a} python={b}）")
            continue
        denom = max(abs(b), 1e-12)
        rel = abs(a - b) / denom
        flag = ""
        if rel > TOL:
            flag = "  <-- FAIL"
            bad.append(f"{k}: rel={rel:.3e} rust={a!r} python={b!r}")
        if rel > worst:
            worst, worst_key = rel, k
        print(f"{k:28s} {b:18.10g} {a:18.10g} {rel:10.2e}{flag}")

    print()
    print(f"最大相对误差: {worst:.3e} @ {worst_key}（阈值 {TOL:g}）")
    if bad:
        print(f"FAILED ({len(bad)}):")
        for b in bad:
            print(" -", b)
        return 1
    print("PASS: 全部指标相对误差 < 1e-6")
    return 0


if __name__ == "__main__":
    sys.exit(main())
