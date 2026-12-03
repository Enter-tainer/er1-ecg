//! ER1 `.dat` 文件解码。
//!
//! 格式（见 `nk2/SPEC.md` §0 与 `er1lib/`）：
//! ```text
//! [10 B 头][DataConvert 差分压缩样本区][20 B 尾]
//! 头：01 EA07 0A 11 16 14 23 00 00  →  末尾含头内 RTC
//! 尾：recordingTime u32 / dataCrc u16 / reserved 10 / magic 0xA55A0438
//! ```
//! 参考实现：`er1lib/ecg.py`（Python，已与官方样本逐点核对）、
//! `webble/er1core.js`（JS）。
//!
//! **硬校验（缺一不可，绝不静默截断/补零）**：
//! 1. 长度 ≥ 30、尾部 magic `0xA55A0438`；
//! 2. `dataCrc`（u16 LE @ L-16）= CRC-16/CCITT-FALSE（poly 0x1021、init 0xFFFF、
//!    无反射、xorout 0）覆盖 `file[0:L-20)`；
//! 3. 解码样本数（**含尾部 `0x7FFF` 填充点**）`== recordingTime * 125`。
//!
//! 三条都已用 14 条真实记录（`C:\Users\<you>\Downloads\R2026*`）+ 3 个官方 SDK 样本验证。
//!
//! ## 两个容易搞错的口径
//!
//! * **保留填充点**：L0 是"完整网格"，`count(*) == recordingTime × 125` 恒成立，
//!   `adc` 列**含**设备 `0x7FFF` 填充点（`valid=false`）。所以本模块**不**剥掉尾部
//!   padding，也不修正 `recordingTime`——那是 `er1lib.parse_dat()` 的"仅有效样本"视图
//!   （WFDB 导出用），不是 L0 口径。实测 `R20261027223833` 的解码结果与
//!   `data/signal/record_id=R20261027223833/part-00000.parquet` 的 `adc` **逐点相等**。
//! * **`-32768` 占位**：DataConvert 状态机在控制字节（`0x80`/`0x7F`/`0x81`）产生的
//!   `Short.MIN_VALUE` 不是样本，Python `decode_delta()` 会把它过滤掉；为了逐点一致，
//!   本实现同样丢弃**解码后等于 -32768 的值**（正常 ADC 不会出现该值）。

use crate::types::{Record, RecordMeta, FS};

/// `.dat` 头长度。
pub const DAT_HEADER_LEN: usize = 10;
/// `.dat` 尾长度（recTime 4 + dataCrc 2 + reserved 10 + magic 4）。
pub const DAT_TAIL_LEN: usize = 20;
/// `Record.parse` 的最小长度检查。
pub const DAT_MIN_LEN: usize = 30;
/// 尾部 magic（`0xA55A0438`，小端写在文件最后 4 字节）。
pub const DAT_MAGIC: u32 = 0xA55A_0438;
/// 每字节差分状态机控制字：绝对重同步。
const CTL_ABS: u8 = 0x80;
/// 每字节差分状态机控制字：正跳变。
const CTL_UP: u8 = 0x7F;
/// 每字节差分状态机控制字：负跳变。
const CTL_DOWN: u8 = 0x81;

#[inline]
fn u16le(b: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([b[off], b[off + 1]])
}

#[inline]
fn u32le(b: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}

#[inline]
fn s8(b: u8) -> i32 {
    b as i8 as i32
}

#[inline]
fn s16(v: i32) -> i32 {
    v as i16 as i32
}

/// CRC-16/CCITT-FALSE：poly 0x1021、init 0xFFFF、refin/refout=False、xorout=0。
///
/// 即官方 `.dat` 尾部的 `dataCrc`（覆盖 `file[0:L-20)`）；3 份官方样本 + 14 条真机
/// 记录均已核对。等价于 Python `binascii.crc_hqx(data, 0xFFFF)`。
pub fn crc16_ccitt_false(data: &[u8]) -> u16 {
    const POLY: u16 = 0x1021;
    // 256 项查表（与逐位实现等价；`nk2/verify/verify_raw.py` 已双向核对）
    let mut tbl = [0u16; 256];
    for (i, slot) in tbl.iter_mut().enumerate() {
        let mut c = (i as u16) << 8;
        for _ in 0..8 {
            c = if c & 0x8000 != 0 {
                (c << 1) ^ POLY
            } else {
                c << 1
            };
        }
        *slot = c;
    }
    let mut crc: u16 = 0xFFFF;
    for &b in data {
        let idx = ((crc >> 8) as u8 ^ b) as usize;
        crc = (crc << 8) ^ tbl[idx];
    }
    crc
}

/// DataConvert 差分状态机（`com/viatom/lib/duoek/utils/DataConvert.h(byte)` 的逐字节复刻）。
///
/// 控制字产生的 `-32768` 占位不产出样本；解码结果等于 `-32768` 的值也按 Python
/// `decode_delta()` 口径丢弃。
fn decode_delta(payload: &[u8]) -> Vec<i16> {
    let mut out: Vec<i16> = Vec::with_capacity(payload.len());
    let mut state: u8 = 0;
    let mut value: i32 = 0;
    let mut low: u8 = 0;
    for &b in payload {
        match state {
            0 => match b {
                CTL_ABS => state = 1,
                CTL_UP => state = 3,
                CTL_DOWN => state = 4,
                _ => {
                    value = s16(value + s8(b));
                    push_sample(&mut out, value);
                }
            },
            1 => {
                low = b;
                state = 2;
            }
            2 => {
                value = s16((s8(b) << 8) + low as i32);
                state = 0;
                push_sample(&mut out, value);
            }
            3 => {
                value = s16(value + b as i32 + 127);
                state = 0;
                push_sample(&mut out, value);
            }
            _ => {
                // state == 4
                value = s16(value - b as i32 - 127);
                state = 0;
                push_sample(&mut out, value);
            }
        }
    }
    out
}

#[inline]
fn push_sample(out: &mut Vec<i16>, v: i32) {
    if v != i16::MIN as i32 {
        out.push(v as i16);
    }
}

/// 解码一条 ER1 `.dat`。
///
/// * `bytes`：完整文件内容。
/// * `rid`：`RYYYYMMDDHHMMSS`，用于决定 `t0`（取文件名，不取头内 RTC）。
///
/// 返回的 `Record.adc` 是**完整网格**（含 `PAD_ADC` 填充点），长度恒等于
/// `recordingTime * 125`，与 `data/signal` 的 L0 口径一致。
pub fn decode_dat(bytes: &[u8], rid: &str) -> Result<Record, String> {
    let len = bytes.len();
    if len < DAT_MIN_LEN {
        return Err(format!(
            "长度 {len} < {DAT_MIN_LEN}，不是合法的 ER1 .dat"
        ));
    }
    let magic = u32le(bytes, len - 4);
    if magic != DAT_MAGIC {
        return Err(format!(
            "尾部 magic 错误: 0x{magic:08X}（期望 0x{DAT_MAGIC:08X}）"
        ));
    }
    let recording_time = u32le(bytes, len - 20);
    let stored_crc = u16le(bytes, len - 16);
    let crc = crc16_ccitt_false(&bytes[..len - 20]);
    if crc != stored_crc {
        return Err(format!(
            "dataCrc 不匹配: 文件 0x{stored_crc:04X} / 计算 0x{crc:04X}（文件损坏或被截断）"
        ));
    }

    let payload = &bytes[DAT_HEADER_LEN..len - DAT_TAIL_LEN];
    let adc = decode_delta(payload);

    let expected = recording_time as u64 * FS as u64;
    if adc.len() as u64 != expected {
        return Err(format!(
            "样本数 {} != recordingTime({}) * {} = {}（拒绝截断/补零，文件可能被截断或编码异常）",
            adc.len(),
            recording_time,
            FS,
            expected
        ));
    }

    Ok(Record {
        meta: RecordMeta::new(rid),
        adc,
    })
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::PAD_ADC;

    /// `er1lib.ecg.encode_delta` 的等价实现（测试构造合法 `.dat` 用）。
    fn encode_delta(samples: &[i16]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut value: i32 = 0;
        for &t in samples {
            let target = t as i32;
            let d = target - value;
            if (-126..=126).contains(&d) {
                out.push((d & 0xFF) as u8);
            } else if (127..=382).contains(&d) {
                out.push(0x7F);
                out.push((d - 127) as u8);
            } else if (-382..=-127).contains(&d) {
                out.push(0x81);
                out.push((-d - 127) as u8);
            } else {
                out.push(0x80);
                out.push((target & 0xFF) as u8);
                out.push(((target >> 8) & 0xFF) as u8);
            }
            value = target;
        }
        out
    }

    /// 构造一条结构合法的 `.dat`（`er1lib.build_dat` 的等价实现）。
    fn build_dat(samples: &[i16], recording_time: u32) -> Vec<u8> {
        let mut body = Vec::new();
        // 10 字节头：[0]=Version 1, [1]=fileType, [2..8] reserved, [8..10] deviceModel
        body.extend_from_slice(&[0x01, 0xE4, 0x0A, 0x11, 0x16, 0x14, 0x23, 0x00, 0x00, 0x00]);
        body.extend_from_slice(&encode_delta(samples));
        let crc = crc16_ccitt_false(&body);
        let mut out = body;
        out.extend_from_slice(&recording_time.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&[0u8; 10]);
        out.extend_from_slice(&DAT_MAGIC.to_le_bytes());
        out
    }

    fn sample_stream(n: usize) -> Vec<i16> {
        // 覆盖 1 字节差分、正/负跳变、绝对重同步各种分支
        let mut v = Vec::with_capacity(n);
        let mut x: i32 = 0;
        for i in 0..n {
            let step = match i % 11 {
                0 => 0,
                1 => 60,
                2 => -60,
                3 => 200,
                4 => -200,
                5 => 500,
                6 => -500,
                7 => 1200,
                8 => -1200,
                9 => 127,
                _ => -127,
            };
            x = (x + step).clamp(-30000, 30000);
            v.push(x as i16);
        }
        v
    }

    #[test]
    fn crc_matches_known_vector() {
        // CRC-16/CCITT-FALSE("123456789") = 0x29B1（标准校验向量）
        assert_eq!(crc16_ccitt_false(b"123456789"), 0x29B1);
    }

    #[test]
    fn roundtrip_synthetic_dat() {
        // 250 点 = 2 s；末尾补 padding（完整网格里保留，valid=false）
        let mut samples = sample_stream(250);
        let pad = 250 - 240;
        for v in samples.iter_mut().skip(240) {
            *v = PAD_ADC;
        }
        assert_eq!(pad, 10);
        let bytes = build_dat(&samples, 2);
        let rec = decode_dat(&bytes, "R20261017222040").unwrap();
        assert_eq!(rec.len(), 250);
        assert_eq!(rec.meta.fs, FS);
        assert_eq!(rec.meta.t0_unix_ms, crate::types::rid_to_unix_ms("R20261017222040").unwrap());
        assert_eq!(rec.adc, samples);
        assert_eq!(rec.n_valid(), 240);
    }

    #[test]
    fn rejects_bad_magic() {
        let samples = sample_stream(125);
        let mut bytes = build_dat(&samples, 1);
        let n = bytes.len();
        bytes[n - 1] ^= 0xFF;
        let err = decode_dat(&bytes, "R20261017222040").unwrap_err();
        assert!(err.contains("magic"), "{err}");
    }

    #[test]
    fn rejects_bad_crc() {
        let samples = sample_stream(125);
        let mut bytes = build_dat(&samples, 1);
        bytes[20] ^= 0x01; // 破坏样本区 → CRC 不匹配
        let err = decode_dat(&bytes, "R20261017222040").unwrap_err();
        assert!(err.contains("dataCrc"), "{err}");
    }

    #[test]
    fn rejects_sample_count_mismatch() {
        let samples = sample_stream(250);
        // 声称 3 s（375 点），实际 250 点 → 必须报错，不截断也不补零
        let bytes = build_dat(&samples, 3);
        let err = decode_dat(&bytes, "R20261017222040").unwrap_err();
        assert!(err.contains("样本数"), "{err}");
        assert!(err.contains("375"), "{err}");
    }

    #[test]
    fn rejects_short_file() {
        assert!(decode_dat(&[0u8; 10], "R20261017222040").is_err());
    }

    #[test]
    fn crc_corruption_is_rejected() {
        let samples = sample_stream(125);
        let mut bytes = build_dat(&samples, 1);
        // 破坏样本区 → CRC 对不上，必须报错（不能静默通过）
        bytes[20] ^= 0x01;
        assert!(decode_dat(&bytes, "R20261017222040").is_err());
    }

    #[test]
    fn control_byte_placeholders_are_skipped() {
        // [0, 1000, -1000, 5] 会用上 0x80/0x7F/0x81；占位不应变成样本
        let samples = [0i16, 1000, -1000, 5, -32767, 32767];
        let payload = encode_delta(&samples);
        assert_eq!(decode_delta(&payload), samples.to_vec());
        // 状态机在控制字节处不产出样本：字节数 > 样本数
        assert!(payload.len() > samples.len());
    }

    // -- 真实文件（仓库内官方 SDK 样本；不存在则跳过，便于在别处跑测试） ----

    fn repo_root() -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf()
    }

    #[test]
    fn official_sdk_sample_decodes_pointwise() {
        let p = repo_root().join("webble/samples/R20210930114104.dat");
        if !p.exists() {
            eprintln!("跳过：缺少 {}", p.display());
            return;
        }
        let bytes = std::fs::read(&p).unwrap();
        let rec = decode_dat(&bytes, "R20210930114104").unwrap();
        assert_eq!(rec.len(), 352_500); // recordingTime=2820
        assert_eq!(rec.len() % FS as usize, 0);
        // 官方样本有 6579 个尾部 0x7FFF 填充点（完整网格口径保留）
        let pad = rec.adc.iter().rev().take_while(|&&v| v == PAD_ADC).count();
        assert_eq!(pad, 6579);
        assert_eq!(&rec.adc[..16], &[-94, -128, -161, -97, 202, 516, 550, -66, -563, -390, -124, -98, -74, -21, 25, 73]);
        // 与 Python `decode_delta` 的整段统计核对（首尾 + 和 + 平方和 + xor）
        let sum: i64 = rec.adc.iter().map(|&v| v as i64).sum();
        assert_eq!(sum, 218_098_131);
        let sum_sq: i64 = rec.adc.iter().map(|&v| (v as i64) * (v as i64)).sum();
        assert_eq!(sum_sq, 7_076_013_004_487);
        let xor = rec
            .adc
            .iter()
            .fold(0u16, |a, &v| a ^ (v as u16));
        assert_eq!(xor, 33137);
    }

    #[test]
    fn demo_fixture_with_fake_crc_is_rejected() {
        // er1lib/samples/demo_er1.dat 是 build_dat(data_crc=0x1234) 造的**故意**
        // 带假 CRC 的测试夹具：严格解码必须拒绝它（这正是"校验 CRC"的意义）。
        let p = repo_root().join("er1lib/samples/demo_er1.dat");
        if !p.exists() {
            eprintln!("跳过：缺少 {}", p.display());
            return;
        }
        let bytes = std::fs::read(&p).unwrap();
        let err = decode_dat(&bytes, "R20261017222040").unwrap_err();
        assert!(err.contains("dataCrc"), "{err}");
    }
}
