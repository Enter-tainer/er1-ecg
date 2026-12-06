//! 共享类型与常量 —— Rust 侧的唯一真相。
//!
//! 约定：**不引入 chrono / anyhow / serde**。时间换算自己写（UTC+8，无夏令时），
//! 这样 wasm 产物体积可控，且行为完全确定、可单测。

/// ER1 采样率（Hz）。
pub const FS: u32 = 125;

/// 设备填充/无效点。官方解析为 0.0 mV（见 `nk2/SPEC.md` §0）。
pub const PAD_ADC: i16 = 32767;

/// ADC → mV 的缩放系数：`mv = adc * MV_PER_ADU`（= 1806.3 / 732119.04）。
pub const MV_PER_ADU: f64 = 1806.3 / 732119.04;

/// 记录开始时刻的时区偏移（Asia/Shanghai，UTC+8，历史与未来均无夏令时）。
pub const TZ_OFFSET_MS: i64 = 8 * 3600 * 1000;

/// 一天的毫秒数。
pub const DAY_MS: i64 = 86_400_000;

// ---------------------------------------------------------------------------
// 时间
// ---------------------------------------------------------------------------

/// 公历日期 → 1970-01-01 起的天数（Howard Hinnant 的 `days_from_civil`）。
///
/// 该算法对所有合法的 `y/m/d` 都成立，包括 1970 年以前的日期。
pub fn days_from_civil(y: i32, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y } as i64;
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400; // [0, 399]
    let mp = ((m as i64) + 9) % 12; // [0, 11], 3 月为 0
    let doy = (153 * mp + 2) / 5 + (d as i64) - 1; // [0, 365]
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy; // [0, 146096]
    era * 146_097 + doe - 719_468
}

/// 天数 → 公历日期（`civil_from_days`）。
pub fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let y = if m <= 2 { y + 1 } else { y };
    (y as i32, m as u32, d as u32)
}

/// `RYYYYMMDDHHMMSS` → Unix 毫秒（按 Asia/Shanghai 解释，见 `nk2/SPEC.md` §1.1 的时基决策）。
///
/// 解析失败返回 `None`。长度不符、月/日越界、小时越界都算失败。
pub fn rid_to_unix_ms(rid: &str) -> Option<i64> {
    let s = rid.strip_prefix('R').unwrap_or(rid);
    if s.len() != 14 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let num = |a: usize, b: usize| -> i32 { s[a..b].parse::<i32>().ok().unwrap_or(-1) };
    let (y, mo, d, h, mi, se) = (
        num(0, 4),
        num(4, 6),
        num(6, 8),
        num(8, 10),
        num(10, 12),
        num(12, 14),
    );
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || !(0..=23).contains(&h) || !(0..=59).contains(&mi) || !(0..=59).contains(&se) {
        return None;
    }
    let days = days_from_civil(y, mo as u32, d as u32);
    let local_ms = ((days * 86_400 + h as i64 * 3600 + mi as i64 * 60 + se as i64) * 1000) as i64;
    Some(local_ms - TZ_OFFSET_MS)
}

/// Unix 毫秒 → `RYYYYMMDDHHMMSS`（Asia/Shanghai）。
pub fn unix_ms_to_rid(ms: i64) -> String {
    let local = ms + TZ_OFFSET_MS;
    let days = local.div_euclid(DAY_MS);
    let rem = local.rem_euclid(DAY_MS);
    let (y, mo, d) = civil_from_days(days);
    let secs = rem / 1000;
    format!(
        "R{:04}{:02}{:02}{:02}{:02}{:02}",
        y,
        mo,
        d,
        secs / 3600,
        (secs / 60) % 60,
        secs % 60
    )
}

/// Unix 毫秒 → `YYYY-MM-DDTHH:MM:SS.mmmZ`（UTC，给 D1 用的 ISO 字符串）。
pub fn unix_ms_to_iso8601(ms: i64) -> String {
    let days = ms.div_euclid(DAY_MS);
    let rem = ms.rem_euclid(DAY_MS);
    let (y, mo, d) = civil_from_days(days);
    let secs = rem / 1000;
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        y,
        mo,
        d,
        secs / 3600,
        (secs / 60) % 60,
        secs % 60,
        rem % 1000
    )
}

// ---------------------------------------------------------------------------
// 数据
// ---------------------------------------------------------------------------

/// 一条 ER1 记录的元信息。
#[derive(Clone, Debug, Default)]
pub struct RecordMeta {
    /// `RYYYYMMDDHHMMSS`
    pub rid: String,
    /// 记录开始时刻（Unix 毫秒，UTC）。取**文件名**，不取头内 RTC。
    pub t0_unix_ms: i64,
    /// 采样率（Hz），ER1 恒为 125。
    pub fs: u32,
}

impl RecordMeta {
    pub fn new(rid: impl Into<String>) -> Self {
        let rid = rid.into();
        let t0 = rid_to_unix_ms(&rid).unwrap_or(0);
        Self { rid, t0_unix_ms: t0, fs: FS }
    }

    /// 第 `i` 个样本的绝对时间（Unix 毫秒）。
    #[inline]
    pub fn sample_ts_ms(&self, i: usize) -> i64 {
        self.t0_unix_ms + (i as i64 * 1000) / self.fs as i64
    }
}

/// 解码后的整条记录。
#[derive(Clone, Debug, Default)]
pub struct Record {
    pub meta: RecordMeta,
    /// 原始 ADC，含 `PAD_ADC` 填充点。
    pub adc: Vec<i16>,
}

impl Record {
    #[inline]
    pub fn len(&self) -> usize {
        self.adc.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.adc.is_empty()
    }

    /// 有效样本数（`adc != PAD_ADC`）。
    pub fn n_valid(&self) -> usize {
        self.adc.iter().filter(|&&v| v != PAD_ADC).count()
    }

    /// 转成 mV 浮点数组（填充点按 `nk2/SPEC.md` 的官方口径当 0.0 mV）。
    pub fn to_mv(&self) -> Vec<f32> {
        self.adc
            .iter()
            .map(|&a| {
                if a == PAD_ADC {
                    0.0
                } else {
                    (a as f64 * MV_PER_ADU) as f32
                }
            })
            .collect()
    }
}

/// 峰值检测结果。`index[i]` 是整数样本位，`frac[i]` 是亚采样偏移（±0.5 样本）。
///
/// **`frac` 为什么是 f32 而不是 f64**（别改，这是有意为之）：
/// * L1 `events.r_peak_frac` 在 Python 产出里的类型就是 **FLOAT**，
///   改 f64 会让 Rust 产出的 parquet schema 与 `data/` 不再逐列一致。
/// * f32 存 ±0.5 样本的小数，引入的 RR 误差实测 **4.1e-7 ~ 5.0e-5 ms**
///   （still ≤ 验收线 1e-4 ms）；5e-5 ms = 50 ns，对 HRV（RMSSD/SDNN 的量级是 ms）完全无意义。
/// * 峰值位置本身的对账精度是 **7.3e-7 ms**（比 C 核参照），瓶颈不在存储类型。
#[derive(Clone, Debug, Default)]
pub struct Peaks {
    pub index: Vec<u32>,
    pub frac: Vec<f32>,
}

impl Peaks {
    pub fn len(&self) -> usize {
        self.index.len()
    }

    pub fn is_empty(&self) -> bool {
        self.index.is_empty()
    }

    /// 亚采样位置（样本数为单位）。
    #[inline]
    pub fn pos(&self, i: usize) -> f64 {
        self.index[i] as f64 + self.frac[i] as f64
    }
}

/// 早搏形态学分类（L1 `events.ectopic_class`；TECH-114）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EctopicClass {
    PvcLike,
    PacLike,
}

impl EctopicClass {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PvcLike => "PVC_like",
            Self::PacLike => "PAC_like",
        }
    }

    pub const fn as_u8(self) -> u8 {
        match self {
            Self::PvcLike => 1,
            Self::PacLike => 2,
        }
    }
}

/// 逐拍信息 = L1 `events` 表的一行。
#[derive(Clone, Debug, Default)]
pub struct Beat {
    /// R 峰整数样本位。
    pub peak_index: u32,
    /// 亚采样小数。
    pub peak_frac: f32,
    /// 绝对时间（Unix 毫秒）。
    pub r_peak_ts_ms: i64,
    /// 到下一拍的间期（ms）。**末拍无后继，存 NaN。**
    pub rr_ms: f32,
    /// 是否通过 NN 滤波（250–2500 ms + 31 拍滑动中位数 ±50%）。
    pub is_nn: bool,
    /// `1 - |rr - local_median| / local_median`，clamp 到 [0,1]。
    pub quality: f32,
    /// `rr_ms / local_median`（诊断漏检/早搏的基本量）。
    pub rr_ratio_local: f32,
    /// 该拍邻域 31 拍滑动中位数（ms），供指标复用，避免重复计算。
    pub rr_local_median_ms: f32,
    /// 噪声尖峰/体动伪差嫌疑（行级属性）。
    pub artifact_suspect: bool,
    /// `rr_ratio_local > 1.8 && !is_nn`（疑似漏检 R 峰，**不等于停搏**）。
    pub missed_beat_suspect: bool,
    /// 与局部正常模板的相关系数（lag-invariant `d ∈ {-2..=2}`；未算或跳过则为 None）。
    pub morph_corr: Option<f32>,
    /// R 峰相对邻域正常拍峰峰值的突出度比例（未算或跳过则为 None）。
    pub prominence_ratio: Option<f32>,
    /// 20% 峰值宽度粗测 QRS 宽度（ms，仅作参考）。
    pub qrs_width_ms: Option<f32>,
    /// 早搏推断类别（`PVC_like` / `PAC_like`；非早搏为 `None`）。
    pub ectopic_class: Option<EctopicClass>,
    /// 早搏判别规则来源（如 `ectopy_nn_v3` / `ectopy_nn_v3_run`）。
    pub ectopic_rule: Option<&'static str>,
    /// 早搏裁决是否可信（非噪声伪差）。
    pub ectopic_reliable: Option<bool>,
    /// 是否已执行过 L0 波形侧早搏/伪差评估（区分 `build_beats` 纯 RR 单元测试与完整流水线）。
    pub artifact_evaluated: bool,
}

/// 逐拍序列。
#[derive(Clone, Debug, Default)]
pub struct Beats {
    pub beats: Vec<Beat>,
}

impl Beats {
    pub fn len(&self) -> usize {
        self.beats.len()
    }

    pub fn is_empty(&self) -> bool {
        self.beats.is_empty()
    }

    /// 所有有限 RR（排除 NaN）。
    pub fn rr_ms(&self) -> Vec<f32> {
        self.beats.iter().map(|b| b.rr_ms).filter(|v| v.is_finite()).collect()
    }

    /// 只保留 NN（`is_nn && rr 有限`）的 RR。
    pub fn nn_ms(&self) -> Vec<f64> {
        self.beats
            .iter()
            .filter(|b| b.is_nn && b.rr_ms.is_finite())
            .map(|b| b.rr_ms as f64)
            .collect()
    }

    /// NN 的绝对时间（Unix 毫秒），与 `nn_ms()` 一一对应。
    pub fn nn_ts_ms(&self) -> Vec<i64> {
        self.beats
            .iter()
            .filter(|b| b.is_nn && b.rr_ms.is_finite())
            .map(|b| b.r_peak_ts_ms)
            .collect()
    }
}

/// 一批 parquet 产物：表名 → 文件字节。
#[derive(Clone, Debug, Default)]
pub struct ParquetBundle {
    pub tables: Vec<(String, Vec<u8>)>,
}

impl ParquetBundle {
    pub fn push(&mut self, name: &str, bytes: Vec<u8>) {
        self.tables.push((name.to_string(), bytes));
    }

    pub fn get(&self, name: &str) -> Option<&[u8]> {
        self.tables
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, b)| b.as_slice())
    }
}

// ---------------------------------------------------------------------------
// R2 对象键
// ---------------------------------------------------------------------------

/// 表名 → R2 键。**云端布局的唯一真相**（`docs/cloud-native-plan.md` §3）。
///
/// ```text
/// data/signal/record_id=R.../data.ecgl0     ← 自研 ECGL0 码流，不是 parquet
/// data/events/record_id=R.../data.parquet
/// data/metrics/hr_1min/record_id=R.../data.parquet
/// ```
///
/// `signal` 是唯一的例外：L0 波形用 ECGL0 容器（1.93× 压缩、支持窗口随机访问），
/// parquet 只承载 events / metrics 5 张表。
///
/// 注意：文件名固定，**不要**沿用本地 pyarrow 的 `part-00000`——那只是 pyarrow 的
/// 常量分片名，不是真分片。
pub fn r2_key(table: &str, rid: &str) -> String {
    match table {
        "signal" => format!("data/signal/record_id={rid}/data.ecgl0"),
        "events" => format!("data/events/record_id={rid}/data.parquet"),
        _ => format!("data/metrics/{table}/record_id={rid}/data.parquet"),
    }
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rid_roundtrip() {
        for rid in ["R20261017222040", "R20261027223833", "R19700101080000"] {
            let ms = rid_to_unix_ms(rid).expect(rid);
            assert_eq!(unix_ms_to_rid(ms), rid, "rid={rid} ms={ms}");
        }
    }

    #[test]
    fn rid_epoch_anchor() {
        // Asia/Shanghai 1970-01-01 08:00:00 == Unix 0
        assert_eq!(rid_to_unix_ms("R19700101080000"), Some(0));
        // 2026-10-17 22:20:40 +08:00（与 Python datetime 核对一致）
        let ms = rid_to_unix_ms("R20261017222040").unwrap();
        assert_eq!(ms, 1_792_246_840_000);
    }

    #[test]
    fn rid_rejects_garbage() {
        assert!(rid_to_unix_ms("R20261301000000").is_none()); // 13 月
        assert!(rid_to_unix_ms("20261017222040x").is_none());
        assert!(rid_to_unix_ms("R2026101722204").is_none()); // 长度不足
    }

    #[test]
    fn mv_scale() {
        // 32767 是填充点 → 0.0 mV
        let rec = Record {
            meta: RecordMeta::new("R20261017222040"),
            adc: vec![0, 1, 409, PAD_ADC],
        };
        let mv = rec.to_mv();
        assert_eq!(mv[0], 0.0);
        assert!((mv[1] - MV_PER_ADU as f32).abs() < 1e-9);
        assert!((mv[2] - 409.0 * MV_PER_ADU as f32).abs() < 1e-6);
        assert_eq!(mv[3], 0.0);
        assert_eq!(rec.n_valid(), 3);
    }

    #[test]
    fn iso8601_format() {
        assert_eq!(unix_ms_to_iso8601(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            unix_ms_to_iso8601(1_792_246_840_000),
            "2026-10-17T14:20:40.000Z"
        );
        // 毫秒不被吞掉
        assert_eq!(
            unix_ms_to_iso8601(1_792_246_840_007),
            "2026-10-17T14:20:40.007Z"
        );
    }

    #[test]
    fn r2_key_layout() {
        // signal 是唯一的非 parquet 层
        assert_eq!(
            r2_key("signal", "R20261027223833"),
            "data/signal/record_id=R20261027223833/data.ecgl0"
        );
        assert_eq!(
            r2_key("events", "R20261027223833"),
            "data/events/record_id=R20261027223833/data.parquet"
        );
        assert_eq!(
            r2_key("hrv_5min", "R20261027223833"),
            "data/metrics/hrv_5min/record_id=R20261027223833/data.parquet"
        );
    }
}
