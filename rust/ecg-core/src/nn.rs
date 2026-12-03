//! NN（正常窦性 RR）筛选与窗口可用性门控。
//!
//! # 为什么需要单独一层
//!
//! `metrics::time_domain` 的文档写着「`nn` 必须已按 NN 过滤」，但那一步原先只存在于
//! 离线管线（`is_nn` 标记，范围 + 滚动中位数）。iOS 实时路径只有**范围门控**
//! （`BridgeController.handleRr:` 里丢掉 300–2000 ms 之外的），其余一概没有：
//! 没有中位数准则、没有保留率/平稳性判定、最少只要 10 拍就敢报 SDNN，而且窗口是
//! 「最近 300 拍」（≈5 分钟）而非 1 分钟。
//!
//! 代价是实测出来的（2026-10-17 → 10-28，14 条记录 / 42,146 个 300 拍窗口）：
//! 写进 HealthKit 的 SDNN 里 **7.53% 超过 150 ms**，p95 = 161 ms，最大 258 ms。
//! 而同一批数据按本模块的规则筛完（1 分钟窗口）后：p50 65.7 ms、p95 99.2 ms、
//! **最大 135 ms、>150 ms 归零**。
//!
//! # 顺带值得记一笔
//!
//! 检测器输出里确实存在 45 个跨缺口合并的间期（最大 **50136 ms**）。这些目前是被
//! `handleRr:` 的范围门控挡掉的，没有真的污染过 SDNN —— 但它们说明「过滤」这件事
//! 必须放在核里由两个宿主共用，而不是每个宿各自重写一遍、各自漏一处。
//!
//! # 阈值怎么来的
//!
//! 不是拍的。在同一份真实数据上扫 1 分钟窗口（见 `设计记录（未公开）` §6.13）：
//! 下面这组常量保留 **87.8%** 的窗口。放宽任何一项，尾部都会重新抬头。
//!
//! # 顺序
//!
//! 范围门控 → 中位数（Malik）→ 保留率/趋势检查。中位数必须在**范围门控之后**算，
//! 否则被超范围值污染的窗口连中位数都是错的。

use crate::metrics::{time_domain, TimeDomain};

/// NN 下界：300 ms（HR 200）。
pub const NN_MIN_MS: f64 = 300.0;
/// NN 上界：2000 ms（HR 30）。跨缺口合并的间期基本都在这之上。
pub const NN_MAX_MS: f64 = 2_000.0;
/// Malik 准则：与窗口内中位数偏离超过 20% 就不是 NN。
pub const MEDIAN_TOL: f64 = 0.20;
/// 1 分钟窗口至少要这么多 NN 才认（≈45 s @60 bpm）。
pub const MIN_NN: usize = 45;
/// 范围门控之后还要保留的比例（剔除太多说明这一分钟全是伪迹）。
pub const MIN_RETENTION: f64 = 0.80;
/// 范围门控本身不能砍掉太多（砍太多说明心率超出 NN 定义域，如运动）。
pub const MIN_RANGE_KEEP: f64 = 0.70;
/// 半窗中位数漂移上限：超过就是非平稳（心率在走趋势），SDNN 会被趋势污染。
pub const MAX_TREND_FRAC: f64 = 0.12;
/// 少于这么多 NN 时不做趋势判定（样本太少，中位数本身不可信）。
const MIN_NN_FOR_TREND: usize = 10;

/// 一次 NN 筛选的结果，同时携带「为什么不可用」的诊断量。
#[derive(Clone, Debug, Default, PartialEq)]
pub struct NnWindow {
    /// 通过全部筛选的 NN 间期，**保持原始顺序**（RMSSD 依赖相邻关系）。
    pub nn: Vec<f64>,
    /// 进窗口的原始 RR 条数（含非有限值）。
    pub n_raw: usize,
    /// 通过范围门控的条数。
    pub n_range: usize,
    /// 通过 Malik 筛选的条数。
    pub n_nn: usize,
    /// `n_nn / n_range`
    pub retention: f64,
    /// `n_range / n_raw`
    pub range_keep: f64,
    /// 半窗中位数相对漂移（0 = 完全平稳）。
    pub trend_frac: f64,
    /// 范围门控之后的中位数（诊断用）。
    pub median_ms: f64,
}

impl NnWindow {
    /// 这一窗能否用来报 SDNN。
    pub fn usable(&self) -> bool {
        self.n_nn >= MIN_NN
            && self.retention >= MIN_RETENTION
            && self.range_keep >= MIN_RANGE_KEEP
            && (self.n_nn < MIN_NN_FOR_TREND || self.trend_frac <= MAX_TREND_FRAC)
    }

    /// 用筛选后的 NN 算时域指标（`nn` 已满足 `time_domain` 的前置条件）。
    pub fn time_domain(&self) -> TimeDomain {
        time_domain(&self.nn)
    }
}

/// 中位数（偶数个取中间两个的均值，与 numpy 一致）。
fn median(x: &[f64]) -> f64 {
    if x.is_empty() {
        return f64::NAN;
    }
    let mut v = x.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = v.len();
    if n % 2 == 1 {
        v[n / 2]
    } else {
        0.5 * (v[n / 2 - 1] + v[n / 2])
    }
}

/// 默认阈值筛 NN。
pub fn filter_nn(rr: &[f64]) -> NnWindow {
    filter_nn_with(rr, NN_MIN_MS, NN_MAX_MS, MEDIAN_TOL)
}

/// 自定义阈值的 NN 筛选。
pub fn filter_nn_with(rr: &[f64], min_ms: f64, max_ms: f64, median_tol: f64) -> NnWindow {
    let n_raw = rr.len();
    let range: Vec<f64> = rr
        .iter()
        .copied()
        .filter(|v| v.is_finite() && *v >= min_ms && *v <= max_ms)
        .collect();
    let n_range = range.len();
    if n_range < 2 {
        return NnWindow {
            n_raw,
            n_range,
            ..Default::default()
        };
    }

    let med = median(&range);
    let nn: Vec<f64> = if med > 0.0 {
        range
            .iter()
            .copied()
            .filter(|v| ((v - med) / med).abs() <= median_tol)
            .collect()
    } else {
        Vec::new()
    };
    let n_nn = nn.len();

    let trend_frac = if n_nn >= MIN_NN_FOR_TREND {
        let h = n_nn / 2;
        let base = median(&nn);
        if base > 0.0 {
            ((median(&nn[h..]) - median(&nn[..h])) / base).abs()
        } else {
            0.0
        }
    } else {
        0.0
    };

    NnWindow {
        nn,
        n_raw,
        n_range,
        n_nn,
        retention: n_nn as f64 / n_range as f64,
        range_keep: n_range as f64 / n_raw as f64,
        trend_frac,
        median_ms: med,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sdnn(v: &[f64]) -> f64 {
        let m = v.iter().sum::<f64>() / v.len() as f64;
        (v.iter().map(|x| (x - m) * (x - m)).sum::<f64>() / (v.len() as f64 - 1.0)).sqrt()
    }

    /// 干净的窦性心律：全部保留，SDNN 就是输入的标准差。
    #[test]
    fn clean_sinus_all_kept() {
        let mut rr = Vec::new();
        for i in 0..60 {
            rr.push(900.0 + 20.0 * (i as f64 * 0.4).sin());
        }
        let w = filter_nn(&rr);
        assert_eq!(w.n_raw, 60);
        assert_eq!(w.n_nn, 60, "干净序列不该被剔");
        assert!(w.usable());
        assert!((w.time_domain().sdnn.unwrap() - sdnn(&w.nn)).abs() < 1e-9);
    }

    /// 回归用例：一个跨缺口合并的 50 s 间期不能毁掉整窗 SDNN。
    ///
    /// 直接把检测器输出喂给 `time_domain`（不经筛选）时，这个窗口的 SDNN 是 2835 ms。
    #[test]
    fn merged_gap_interval_gated_out() {
        let mut rr = vec![880.0; 59];
        rr.push(50_136.0);
        let w = filter_nn(&rr);
        assert_eq!(w.n_range, 59, "50 s 必须被范围门控掉");
        assert!(!w.nn.contains(&50_136.0));
        assert!(w.usable(), "剔掉 1 个伪迹后仍是可用的干净窗口");
        let td = w.time_domain();
        assert!(
            td.sdnn.unwrap() < 1.0,
            "SDNN 应回到接近 0，实际 {}",
            td.sdnn.unwrap()
        );
    }

    /// 极端值必须被挡在 `usable()` 之外，而不是算出一个荒谬的 SDNN。
    #[test]
    fn mostly_garbage_window_rejected() {
        // 一半是 15 s 的缺口合并值
        let mut rr = vec![880.0; 30];
        rr.extend(std::iter::repeat(15_000.0).take(30));
        let w = filter_nn(&rr);
        assert!(!w.usable(), "range_keep={} 应当被拒", w.range_keep);
        assert!(w.range_keep < MIN_RANGE_KEEP);
    }

    /// 样本数不够不报。
    #[test]
    fn too_few_beats_rejected() {
        let w = filter_nn(&vec![880.0; 20]);
        assert_eq!(w.n_nn, 20);
        assert!(!w.usable(), "20 拍不足 {} 拍", MIN_NN);
    }

    /// 心率在窗口里走 30% 趋势 = 非平稳，SDNN 会被趋势污染，不报。
    #[test]
    fn nonstationary_trend_rejected() {
        let rr: Vec<f64> = (0..80).map(|i| 700.0 + 6.0 * i as f64).collect(); // 700→1174
        let w = filter_nn(&rr);
        assert!(w.trend_frac > MAX_TREND_FRAC, "trend={}", w.trend_frac);
        assert!(!w.usable());
    }

    /// 漏拍（RR 翻倍）落在 2000 ms 门内时，靠 Malik 的中位数准则剔除。
    #[test]
    fn missed_beat_caught_by_median_rule() {
        let mut rr = vec![880.0; 60];
        rr[30] = 1_800.0; // 漏一拍，但仍在 NN 上界之内
        let w = filter_nn(&rr);
        assert!(w.n_nn < w.n_range, "1800 偏离中位数 105%，应被 Malik 剔掉");
        assert!(!w.nn.contains(&1_800.0));
        assert!(w.usable());
    }

    /// NN 顺序必须保持，否则 RMSSD 会算在错误的相邻对上。
    #[test]
    fn order_preserved() {
        let rr: Vec<f64> = (0..50).map(|i| 800.0 + (i % 7) as f64 * 10.0).collect();
        let w = filter_nn(&rr);
        assert_eq!(w.nn, rr);
    }
}
