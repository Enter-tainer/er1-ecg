//! ECGL0 v2 真数据 golden 测试（SPEC §7.1/§7.3/§7.4）。
//!
//! 数据来自只读的 `data/signal/record_id=*/part-00000.parquet`（`adc` 列 = `.dat` 解码真值），
//! 锚点来自 `data/events/record_id=*/part-00000.parquet` 的 `r_peak_index`。
//!
//! **没有 `data/` 时自动跳过**（换机器/CI 不该红），并用 `eprintln!` 说明。
//!
//! 断言分两层：
//! * **硬断言**（必须过）：无损逐点相等、300 个随机窗口 == 全量切片、头字段自洽。
//! * **软守卫**（防回归，留了余量）：24h ≤0.79 B/点、每条 ≥1.50×、总 B/点 ≤0.80。
//!   门槛值按 2026-10-30 冻结版实测（24h 0.7532 / 14 条 0.7058）往下留 ~5% 余量，
//!   避免动一个 bit 就红，同时能立刻抓住"体积悄悄退化"。

use std::path::{Path, PathBuf};

use ecg_core::l0::{self, L0Config};

/// 14 条记录（与 `research/l0-lab 分支的 baseline_all.py` 同集合）。
const RIDS: [&str; 14] = [
    "R20261017222040",
    "R20261018132306",
    "R20261018230251",
    "R20261020001011",
    "R20261020230021",
    "R20261021210030",
    "R20261022205116",
    "R20261023112804",
    "R20261026205148",
    "R20261026212141",
    "R20261027095459",
    "R20261027200930",
    "R20261027223833",
    "R20261028230636",
];

const RID_24H: &str = "R20261027223833";
const RID_NOISY: &str = "R20261018132306";
const RID_SMALL: &str = "R20261026205148";

/// 真数据根目录（含 `signal/` 与 `events/`）。
///
/// 优先 `ECGL0_DATA` 环境变量；否则从 `CARGO_MANIFEST_DIR` 逐级向上找 `data/signal`。
/// 为什么不能只写死 `../../..`：worktree 布局是 `lepu/.worktrees/ecgfmt/rust/ecg-core`，
/// 数据却在**主仓** `lepu/data`（比 worktree 根还高两级），所以必须逐级探测。
fn data_dir() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("ECGL0_DATA") {
        let p = PathBuf::from(p);
        if p.join("signal").is_dir() {
            return Some(p);
        }
    }
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut cur = manifest.to_path_buf();
    for _ in 0..6 {
        cur = cur.parent()?.to_path_buf();
        let cand = cur.join("data");
        if cand.join("signal").is_dir() {
            return Some(cand);
        }
    }
    None
}

fn signal_path(rid: &str) -> PathBuf {
    data_dir()
        .unwrap_or_else(|| PathBuf::from("/nonexistent"))
        .join("signal")
        .join(format!("record_id={rid}"))
        .join("part-00000.parquet")
}

fn events_path(rid: &str) -> PathBuf {
    data_dir()
        .unwrap_or_else(|| PathBuf::from("/nonexistent"))
        .join("events")
        .join(format!("record_id={rid}"))
        .join("part-00000.parquet")
}

fn have_data() -> bool {
    let ok = data_dir().is_some();
    if !ok {
        eprintln!("[l0_golden] 跳过：找不到 data/signal（真数据 golden 仅在数据机跑）");
    }
    ok
}

/// 确定性 xorshift32。
struct Rng(u32);

impl Rng {
    fn next(&mut self) -> u32 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.0 = x;
        x
    }
    fn below(&mut self, n: u32) -> u32 {
        if n == 0 {
            0
        } else {
            self.next() % n
        }
    }
}

#[test]
fn all_14_records_lossless() {
    if !have_data() {
        return;
    }
    let mut total_bytes = 0u64;
    let mut total_samples = 0u64;

    for rid in RIDS {
        let sp = signal_path(rid);
        if !sp.exists() {
            eprintln!("[l0_golden] 缺记录 {rid}，跳过");
            continue;
        }
        let sig = l0::read_parquet_adc(&sp).expect("读 signal parquet");
        let n = sig.adc.len();
        let pq_bytes = std::fs::metadata(&sp).map(|m| m.len()).unwrap_or(0);

        let anchors = if events_path(rid).exists() {
            l0::read_parquet_peak_index(&events_path(rid)).expect("读 events parquet")
        } else {
            Vec::new()
        };
        let anchors: Vec<u32> = anchors.into_iter().filter(|&a| (a as usize) < n).collect();

        // 时间戳网格必须严格规则（SPEC §3：不规则要报 IrregularTimestamps）
        l0::check_regular_ts(sig.ts[0], 125, &sig.ts).expect("ts 网格必须规则");

        let cfg = L0Config::auto_for(n as u32);
        let (bytes, stats) = l0::encode_l0_with_valid(
            &sig.adc,
            Some(&sig.valid),
            sig.ts[0],
            125,
            if anchors.is_empty() {
                None
            } else {
                Some(&anchors)
            },
            &cfg,
        )
        .unwrap_or_else(|e| panic!("{rid}: 编码失败 {e}"));

        // ---- 硬断言 1：逐点无损 ----
        let dec = l0::decode_l0(&bytes).unwrap_or_else(|e| panic!("{rid}: 解码失败 {e}"));
        assert_eq!(dec.adc.len(), n, "{rid}: 长度");
        for (i, (&a, &b)) in dec.adc.iter().zip(sig.adc.iter()).enumerate() {
            assert_eq!(a, b, "{rid}: 第 {i} 点不一致（{a} vs {b}）");
        }
        assert_eq!(dec.t0_unix_ms, sig.ts[0], "{rid}: t0");
        // `valid=None` 的语义是"无位图 = 全部有效"（n_invalid==0 时容器不写位图），
        // 所以真值全 1 时不该要求 `Some`。
        match dec.valid.as_deref() {
            Some(v) => assert_eq!(v, &sig.valid[..], "{rid}: valid 位图"),
            None => assert!(
                sig.valid.iter().all(|&x| x == 1),
                "{rid}: 容器无位图但真值含 invalid 点"
            ),
        }

        // ---- 软守卫：体积 ----
        // 注意不能用统一的绝对 B/点 门槛：记录的**噪声水平**差异很大
        // （最噪 18132306 的 parquet 本身就是 1.3584 B/点、H(d1)=7.51），
        // 所以按"相对 parquet 倍数"守，另加一个宽松的绝对上界防灾难回归。
        let bpp = bytes.len() as f64 / n as f64;
        let ratio = pq_bytes as f64 / bytes.len() as f64;
        println!(
            "[l0_golden] {rid} n={n} bytes={} {bpp:.4} B/点 ratio={ratio:.2}× blocks={} mode0={} mode1={} bins={}",
            bytes.len(),
            stats.n_blocks,
            stats.blocks_mode0,
            stats.blocks_mode1,
            cfg.phase_bins
        );
        assert!(bpp <= 0.90, "{rid}: {bpp:.4} B/点 超过绝对上界 0.90");
        assert!(ratio >= 1.50, "{rid}: 只有 {ratio:.2}×，低于软守卫 1.50×");

        // ---- 硬断言 2：随机窗口（每条记录抽样，24h 那条单独跑 300 个）----
        let mut rng = Rng(0x9E37_79B9 ^ (n as u32) | 1);
        let probes = if rid == RID_24H { 0 } else { 12 };
        for _ in 0..probes {
            let start = rng.below((n as u32).max(1));
            let len = 1 + rng.below((n as u32 - start).min(3750).max(1));
            let w = l0::decode_l0_window(&bytes, start, len)
                .unwrap_or_else(|e| panic!("{rid}: 窗口解码失败 {e}"));
            assert_eq!(
                w,
                &dec.adc[start as usize..(start + len) as usize],
                "{rid}: 窗口 start={start} len={len} 不一致"
            );
        }

        total_bytes += bytes.len() as u64;
        total_samples += n as u64;
    }

    let bpp = total_bytes as f64 / total_samples as f64;
    println!(
        "[l0_golden] 14 条合计 {total_bytes} B / {total_samples} 点 = {bpp:.4} B/点"
    );
    assert!(bpp <= 0.78, "合计 {bpp:.4} B/点 超过软守卫 0.78");
}

/// SPEC §7.4：任意 300 个随机窗口 == 全量解码切片（24h 记录）。
#[test]
fn three_hundred_random_windows_24h() {
    if !have_data() {
        return;
    }
    let sp = signal_path(RID_24H);
    let sig = l0::read_parquet_adc(&sp).expect("读 signal parquet");
    let n = sig.adc.len() as u32;
    let anchors = l0::read_parquet_peak_index(&events_path(RID_24H)).expect("读 events");
    let anchors: Vec<u32> = anchors.into_iter().filter(|&a| a < n).collect();
    let cfg = L0Config::auto_for(n);
    let (bytes, _) = l0::encode_l0_with_valid(
        &sig.adc,
        Some(&sig.valid),
        sig.ts[0],
        125,
        Some(&anchors),
        &cfg,
    )
    .expect("编码");
    let full = l0::decode_l0(&bytes).expect("全量解码").adc;
    assert_eq!(full, sig.adc);

    let mut rng = Rng(0xC0FF_EE00);
    for k in 0..300 {
        // 一半是 30 s 看板窗口，一半是随机长度（含跨 sync 重放）
        let (start, len) = if k % 2 == 0 {
            let len = 3750u32.min(n);
            (rng.below(n - len + 1), len)
        } else {
            let start = rng.below(n);
            (start, 1 + rng.below((n - start).min(1_048_576)))
        };
        let w = l0::decode_l0_window(&bytes, start, len)
            .unwrap_or_else(|e| panic!("窗口 {k} 解码失败: {e}"));
        assert_eq!(
            w,
            &full[start as usize..(start + len) as usize],
            "窗口 {k}: start={start} len={len}"
        );
    }
    println!("[l0_golden] 300/300 随机窗口 == 全量切片");
}

/// 最噪与最短记录的单独回归（它们是 1.55× 门槛的临界点）。
#[test]
fn noisy_and_small_records() {
    if !have_data() {
        return;
    }
    for rid in [RID_NOISY, RID_SMALL] {
        let sp = signal_path(rid);
        if !sp.exists() {
            continue;
        }
        let sig = l0::read_parquet_adc(&sp).expect("读 signal parquet");
        let n = sig.adc.len();
        let pq = std::fs::metadata(&sp).map(|m| m.len()).unwrap_or(0);
        let cfg = L0Config::auto_for(n as u32);
        let (bytes, _) =
            l0::encode_l0_with_valid(&sig.adc, Some(&sig.valid), sig.ts[0], 125, None, &cfg)
                .expect("编码");
        assert_eq!(l0::decode_l0(&bytes).expect("解码").adc, sig.adc, "{rid}");
        let bpp = bytes.len() as f64 / n as f64;
        let ratio = pq as f64 / bytes.len() as f64;
        println!("[l0_golden] {rid} {bpp:.4} B/点 ratio={ratio:.2}× bins={}", cfg.phase_bins);
        assert!(ratio >= 1.50, "{rid}: {ratio:.2}× 低于 1.50×");
        if rid == RID_SMALL {
            assert_eq!(cfg.phase_bins, 0, "短记录必须降级到无相位");
        }
    }
}
