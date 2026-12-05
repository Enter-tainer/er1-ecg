//! 把 `ecg-core::nn::filter_nn` 钉在 numpy 参考实现上。
//!
//! 阈值是在 Python 里扫真实数据定出来的（见 `设计记录（未公开）` §6.13）。
//! 移植到 Rust 时有几处很容易悄悄走样：偶数个取中位数、保留率的分母、
//! NN 是否保持原始顺序。这里用真实窗口做硬对账，而不是靠人工核对。
//!
//! fixture 由 `.tmp/make_nn_fixture.py` 生成；期望值在**量化后的输入**上算，
//! 所以两边喂给算法的数字逐个比特相同，可以要求 1e-9。

use ecg_core::nn::filter_nn;

#[test]
fn matches_numpy_reference_on_real_windows() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/nn_windows.csv");
    let txt = std::fs::read_to_string(path).expect("fixture 缺失");

    let mut checked = 0;
    let mut saw_usable = false;
    let mut saw_rejected = false;

    for (lineno, line) in txt.lines().enumerate() {
        if lineno < 2 || line.trim().is_empty() {
            continue; // 注释行 + 表头
        }
        let f: Vec<&str> = line.splitn(6, ',').collect();
        assert_eq!(f.len(), 6, "第 {lineno} 行列数不对");
        let name = f[0];
        let want_n_raw: usize = f[1].parse().unwrap();
        let want_usable: bool = f[2] == "1";
        let want_n_nn: usize = f[3].parse().unwrap();
        let want_sdnn: f64 = f[4].parse().unwrap();
        let rr: Vec<f64> = f[5].split(';').map(|v| v.parse().unwrap()).collect();

        assert_eq!(rr.len(), want_n_raw, "{name}: RR 条数");

        let w = filter_nn(&rr);
        assert_eq!(w.n_raw, want_n_raw, "{name}: n_raw");
        assert_eq!(w.usable(), want_usable, "{name}: usable");
        assert_eq!(w.n_nn, want_n_nn, "{name}: n_nn");

        // 无论最后是否采用这一窗，筛选出来的 NN 集合必须与 numpy 一致
        let got = w.time_domain().sdnn.unwrap();
        assert!(
            (got - want_sdnn).abs() < 1e-9,
            "{name}: SDNN Rust={got:.9} numpy={want_sdnn:.9}"
        );

        saw_usable |= want_usable;
        saw_rejected |= !want_usable;
        checked += 1;
    }

    assert!(checked >= 3, "只对账了 {checked} 个窗口，fixture 异常");
    assert!(saw_usable, "fixture 里必须有可用窗口");
    assert!(saw_rejected, "fixture 里必须有被拒窗口，否则测不到门控");
}
