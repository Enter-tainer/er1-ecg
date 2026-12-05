//! **发布档回归锚点**（`model_id = 3`，`sync_samples = 524288`）：14 条真实记录的**精确字节数**。
//!
//! 存在意义：这是"实现漂移"最快的探针 —— 极性反了、槽映射 `19+m*18+k` 错了、表换了版本、
//! 容器字段写法变了，任何一项都会让下面的数字整体偏移，立刻打红。
//!
//! # ⚠️ 口径（报告/PR 里必须原样保留）
//!
//! 内嵌的全局表 `model3_table.bin` 是**在全部 14 条记录上训练的（in-sample）**，
//! 所以这些数字是"**出厂表下的编码结果**"，**不是泛化指标**。
//! 泛化估计请看 model-lab 的**留一法**（训练 13 条 / 测第 14 条）：24 h = 5.481 bit/点、
//! 加权 5.430 bit/点、倍数 1.9301×。
//!
//! 巧的是 LOO 与 in-sample 几乎相同（1.9301× vs 1.9301×）⇒ **表没有过拟合**，
//! 但这是"两个数接近"这一事实，不是"数字本身可当泛化用"。
//!
//! 数据缺失时跳过（`ECGL0_DATA` 或向上找 `data/signal`），与 `l0_golden.rs` 一致。

use std::path::{Path, PathBuf};

use ecg_core::l0::{self, L0Config};

/// `(record_id, 期望字节数, n_samples)`
const EXPECTED: &[(&str, usize, u32)] = &[
    ("R20261017222040", 4_307_569, 6_738_750),
    ("R20261018132306", 2_989_702, 3_843_750),
    ("R20261018230251", 6_893_052, 10_800_000),
    ("R20261020001011", 5_829_668, 9_330_000),
    ("R20261020230021", 6_214_922, 9_892_500),
    ("R20261021210030", 6_598_014, 10_717_500),
    ("R20261022205116", 2_794_291, 4_721_250),
    ("R20261023112804", 3_209_506, 4_706_250),
    ("R20261026205148", 125_680, 191_250),
    ("R20261026212141", 3_375_445, 5_463_750),
    ("R20261027095459", 3_140_092, 4_556_250),
    ("R20261027200930", 635_506, 933_750),
    ("R20261027223833", 7_374_256, 10_758_750),
    ("R20261028230636", 6_794_058, 10_511_250),
];

/// 全 14 条合计（in-sample）。
const EXPECTED_TOTAL: usize = 60_281_761;

fn data_dir() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("ECGL0_DATA") {
        let p = PathBuf::from(p);
        if p.is_dir() {
            return Some(p);
        }
    }
    let mut cur = std::env::current_dir().ok()?;
    for _ in 0..6 {
        let cand = cur.join("data").join("signal");
        if cand.is_dir() {
            return Some(cand);
        }
        cur = cur.parent()?.to_path_buf();
    }
    None
}

fn sig_path(dir: &Path, rid: &str) -> PathBuf {
    dir.join(format!("record_id={rid}")).join("part-00000.parquet")
}

fn ev_path(dir: &Path, rid: &str) -> PathBuf {
    // events 与 signal 同级
    let root = dir.parent().unwrap_or(dir);
    root.join("events")
        .join(format!("record_id={rid}"))
        .join("part-00000.parquet")
}

#[test]
fn model3_exact_bytes_all_14() {
    let Some(sig_dir) = data_dir() else {
        eprintln!("跳过：找不到 data/signal（设置 ECGL0_DATA 或从仓库内运行）");
        return;
    };
    let mut total = 0usize;
    let mut checked = 0usize;
    for &(rid, want_bytes, want_n) in EXPECTED {
        let sp = sig_path(&sig_dir, rid);
        if !sp.is_file() {
            eprintln!("跳过 {rid}：{} 不存在", sp.display());
            continue;
        }
        let sig = l0::read_parquet_adc(&sp).expect("读 signal");
        let adc = sig.adc;
        let valid = sig.valid;
        let t0 = *sig.ts.first().expect("ts 非空");
        let fs = 125u32;
        assert_eq!(adc.len() as u32, want_n, "{rid}: 样本数与锚点不符");

        let anchors = {
            let ep = ev_path(&sig_dir, rid);
            if ep.is_file() {
                l0::read_parquet_peak_index(&ep).unwrap_or_default()
            } else {
                Vec::new()
            }
        };

        // 发布配置：model 3 + sync 524288（auto_for 的默认值）
        let cfg = L0Config::auto_for(want_n as u32);
        assert_eq!(cfg.model, 3, "{rid}: 发布档必须是 model 3");
        assert_eq!(cfg.sync_samples, 524_288, "{rid}: model 3 的 sync 默认值");

        let bytes = l0::encode_l0_with_valid(
            &adc,
            Some(valid.as_slice()),
            t0,
            fs,
            if anchors.is_empty() {
                None
            } else {
                Some(&anchors)
            },
            &cfg,
        )
        .expect("编码")
        .0;

        assert_eq!(
            bytes.len(),
            want_bytes,
            "{rid}: 字节数 {} != 锚点 {}（模型/表/容器漂移？）",
            bytes.len(),
            want_bytes
        );

        // 无损自检
        let dec = l0::decode_l0(&bytes).expect("解码");
        assert_eq!(dec.adc, adc, "{rid}: 无损性失败");

        total += bytes.len();
        checked += 1;
    }
    if checked == 0 {
        eprintln!("跳过：没有可用记录");
        return;
    }
    if checked == EXPECTED.len() {
        assert_eq!(total, EXPECTED_TOTAL, "14 条合计与锚点不符");
    }
}
