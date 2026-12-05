//! wasm-bindgen 边界（只在 `wasm32` 下编译）。
//!
//! 设计原则：
//! * **边界只做搬运，不做计算。** JS 侧拿到 `Uint8Array` / 普通数组 / JSON 字符串，
//!   不需要理解 Rust 类型；Rust 侧不碰 DOM。
//! * **1080 万采样只跨一次边界。** 所以 `Record` 是句柄（`WasmRecord`），
//!   峰值检测和 parquet 写出都挂在它上面，JS 不用把波形来回传。
//! * **catalog 行的数字由 Rust 算。** `summaryJson()` 直接产出可以 POST 给
//!   Worker `/commit` 的 record 字段，避免 JS 里再算一遍导致口径漂移。
//!
//! 前端典型调用：
//! ```js
//! import init, { decodeDat, r2Key } from './wasm/ecg_core.js';
//! await init();
//!
//! const rec   = decodeDat(bytes, 'R20261027223833');
//! const peaks = rec.detectPeaks();
//! const files = rec.buildParquet(peaks);      // Map<table, Uint8Array>
//! const meta  = JSON.parse(rec.summaryJson());
//! for (const [table, bytes] of files) {
//!   await fetch('/api/obj/' + r2Key(table, rec.rid), { method: 'PUT', body: bytes });
//! }
//! await fetch(`/api/records/${rec.rid}/commit`, { method: 'POST', body: JSON.stringify({ record: meta, files }) });
//! ```

use wasm_bindgen::prelude::*;

use crate::types::{r2_key as key_of, Peaks, Record};

/// 表名 → R2 键（前端上传时用，保证与 Rust 侧/catalog 侧一致）。
#[wasm_bindgen(js_name = r2Key)]
pub fn r2_key(table: &str, rid: &str) -> String {
    key_of(table, rid)
}

/// 峰值句柄。
#[wasm_bindgen]
pub struct WasmPeaks {
    inner: Peaks,
}

#[wasm_bindgen]
impl WasmPeaks {
    /// 整数样本位。
    #[wasm_bindgen(getter)]
    pub fn indexes(&self) -> Vec<u32> {
        self.inner.index.clone()
    }

    /// 亚采样小数（±0.5 样本）。125 Hz 下 HRV 不失真的前提。
    #[wasm_bindgen(getter)]
    pub fn fracs(&self) -> Vec<f32> {
        self.inner.frac.clone()
    }

    #[wasm_bindgen(getter)]
    pub fn len(&self) -> usize {
        self.inner.index.len()
    }
}

/// 解码后的记录句柄。
#[wasm_bindgen]
pub struct WasmRecord {
    inner: Record,
    /// 懒计算的 mV 数组（24 h ≈ 43 MB f32，算完就不重复算）。
    mv: Option<Vec<f32>>,
}

#[wasm_bindgen]
impl WasmRecord {
    #[wasm_bindgen(getter)]
    pub fn rid(&self) -> String {
        self.inner.meta.rid.clone()
    }

    #[wasm_bindgen(getter, js_name = t0UnixMs)]
    pub fn t0_unix_ms(&self) -> f64 {
        self.inner.meta.t0_unix_ms as f64
    }

    #[wasm_bindgen(getter, js_name = nSamples)]
    pub fn n_samples(&self) -> usize {
        self.inner.len()
    }

    #[wasm_bindgen(getter, js_name = nValid)]
    pub fn n_valid(&self) -> usize {
        self.inner.n_valid()
    }

    /// 原始 ADC（`Int16Array`）。
    #[wasm_bindgen(getter)]
    pub fn adc(&self) -> Vec<i16> {
        self.inner.adc.clone()
    }

    /// mV 数组（首次调用时计算并缓存）。
    #[wasm_bindgen(js_name = mvArray)]
    pub fn mv_array(&mut self) -> Vec<f32> {
        if self.mv.is_none() {
            self.mv = Some(self.inner.to_mv());
        }
        self.mv.as_ref().unwrap().clone()
    }

    /// 检测 R 峰。
    #[wasm_bindgen(js_name = detectPeaks)]
    pub fn detect_peaks(&mut self) -> WasmPeaks {
        if self.mv.is_none() {
            self.mv = Some(self.inner.to_mv());
        }
        let fs = self.inner.meta.fs;
        WasmPeaks {
            inner: crate::rpeak::detect_rpeaks(self.mv.as_ref().unwrap(), fs),
        }
    }

    /// 峰值 → parquet 六件套，返回 `Map<table, Uint8Array>`。
    #[wasm_bindgen(js_name = buildParquet)]
    pub fn build_parquet(&self, peaks: &WasmPeaks) -> Result<js_sys::Map, JsError> {
        let mut beats = crate::rr::build_beats(&self.inner.meta, &peaks.inner);
        let owned_mv;
        let mv = match &self.mv {
            Some(v) => v.as_slice(),
            None => {
                owned_mv = self.inner.to_mv();
                &owned_mv
            }
        };
        crate::ectopy::annotate_ectopy(mv, self.inner.meta.fs, &mut beats);
        let bundle = crate::parquet_out::build_bundle(&self.inner, &beats);
        let map = js_sys::Map::new();
        for (name, bytes) in &bundle.tables {
            map.set(
                &JsValue::from_str(name),
                &js_sys::Uint8Array::from(bytes.as_slice()),
            );
        }
        Ok(map)
    }

    /// 峰值 → catalog 的 `record` 字段（JSON 字符串，可直接 POST 给 Worker）。
    ///
    /// 逻辑在 [`crate::ingest::summary_json`]（原生 / wasm / iOS FFI 共用同一份），
    /// 这里只是句柄适配；**输出字节与抽取前完全一致**。
    #[wasm_bindgen(js_name = summaryJson)]
    pub fn summary_json(&self, peaks: &WasmPeaks) -> String {
        let mut beats = crate::rr::build_beats(&self.inner.meta, &peaks.inner);
        let owned_mv;
        let mv = match &self.mv {
            Some(v) => v.as_slice(),
            None => {
                owned_mv = self.inner.to_mv();
                &owned_mv
            }
        };
        crate::ectopy::annotate_ectopy(mv, self.inner.meta.fs, &mut beats);
        crate::ingest::summary_json(&self.inner, &beats)
    }
}

/// `.dat` → `WasmRecord`。`rid` 形如 `R20261027223833`。
#[wasm_bindgen(js_name = decodeDat)]
pub fn decode_dat(bytes: &[u8], rid: &str) -> Result<WasmRecord, JsError> {
    crate::decode::decode_dat(bytes, rid)
        .map(|inner| WasmRecord { inner, mv: None })
        .map_err(|e| JsError::new(&e))
}

// ---------------------------------------------------------------------------
// ECGL0（L0 波形自研编码，SPEC §6）
// ---------------------------------------------------------------------------
//
// 边界约定：adc 用 `Int16Array` 进出；`t0` 用 JS `number`（毫秒整数，1.7e12 ≪ 2^53，
// 不丢精度）；anchors 用 `Uint32Array`（缺省 = 不用 LTP）。错误一律 `JsError`，
// 消息可直接 `console.error` 出来（`L0Error` 实现了 Display）。
//
// 前端典型用法：
// ```js
// const bytes = encodeL0(rec.adc, rec.t0UnixMs, peaksIndexes);   // Uint8Array
// const all   = decodeL0(bytes);                                  // Int16Array
// const win   = decodeL0Window(bytes, 1000, 3750);                // 30 s 窗口
// const meta  = JSON.parse(decodeL0HeaderJson(bytes));            // 尺寸/头字段自检
// ```

/// 编码：`encodeL0(adc, t0UnixMs, anchors?) -> Uint8Array`。
///
/// `anchors` 传 R 峰下标（升序、全局下标）；不传/空数组则全走 mode 0。
///
/// **必须**走 [`crate::l0::encode_record_signal`]（内部 `L0Config::auto_for`），
/// 不要在这里自己拼 `L0Config`：曾经这里用 `default()`（phase_bins=16），而 CLI 用
/// `auto_for()`（<100 万点降为 0），短记录上两边产出不同字节。
#[wasm_bindgen(js_name = encodeL0)]
pub fn encode_l0(
    adc: &[i16],
    t0_unix_ms: f64,
    anchors: Option<Vec<u32>>,
) -> Result<Vec<u8>, JsError> {
    if !t0_unix_ms.is_finite() {
        return Err(JsError::new("t0UnixMs 必须是有限数"));
    }
    let anchors = anchors.filter(|a| !a.is_empty());
    crate::l0::encode_record_signal(
        adc,
        t0_unix_ms as i64,
        crate::types::FS,
        anchors.as_deref(),
    )
    .map_err(|e| JsError::new(&e.to_string()))
}

/// 全量解码：`decodeL0(bytes) -> Int16Array`。
#[wasm_bindgen(js_name = decodeL0)]
pub fn decode_l0(bytes: &[u8]) -> Result<Vec<i16>, JsError> {
    crate::l0::decode_l0(bytes)
        .map(|d| d.adc)
        .map_err(|e| JsError::new(&e.to_string()))
}

/// 随机访问：`decodeL0Window(bytes, start, len) -> Int16Array`。
///
/// 与全量解码逐点一致（SPEC §7.4）；只解覆盖该窗口的块。
#[wasm_bindgen(js_name = decodeL0Window)]
pub fn decode_l0_window(bytes: &[u8], start: u32, len: u32) -> Result<Vec<i16>, JsError> {
    crate::l0::decode_l0_window(bytes, start, len).map_err(|e| JsError::new(&e.to_string()))
}

/// 头字段 JSON（自检/打点用，不含波形）。
///
/// 字段：`version/flags/fsHz/t0UnixMs/nSamples/blockSamples/nBlocks/nInvalid/
/// hasValidBitmap/bytes/bytesPerSample`。
#[wasm_bindgen(js_name = decodeL0HeaderJson)]
pub fn decode_l0_header_json(bytes: &[u8]) -> Result<String, JsError> {
    let h = crate::l0::decode_l0_header(bytes).map_err(|e| JsError::new(&e.to_string()))?;
    Ok(format!(
        concat!(
            "{{\"version\":{},\"flags\":{},\"fsHz\":{},\"t0UnixMs\":{},",
            "\"nSamples\":{},\"blockSamples\":{},\"nBlocks\":{},\"nInvalid\":{},",
            "\"hasValidBitmap\":{},\"bytes\":{},\"bytesPerSample\":{:.6}}}"
        ),
        h.version,
        h.flags,
        h.fs_hz,
        h.t0_unix_ms,
        h.n_samples,
        h.block_samples,
        h.n_blocks,
        h.n_invalid,
        h.has_valid_bitmap,
        bytes.len(),
        h.bytes_per_sample(bytes.len()),
    ))
}

/// valid 位图：`decodeL0Valid(bytes) -> Uint8Array`（`1` = 有效）。
///
/// 容器里没有位图时返回**空数组**（语义 = 全部有效），避免前端多一次判断。
#[wasm_bindgen(js_name = decodeL0Valid)]
pub fn decode_l0_valid(bytes: &[u8]) -> Result<Vec<u8>, JsError> {
    // 位图是容器里的旁信息，**不需要解码波形**：走 valid-only 路径，
    // 避免首屏白付一次全量解码（~400 ms）与 ~21 MB 的 adc 物化。
    crate::l0::decode_l0_valid_only(bytes).map_err(|e| JsError::new(&e.to_string()))
}


/// 一天完整 109 列 daily（浏览器入库后调用）。参数见 `docs/daily-rust-contract.md`。
#[wasm_bindgen(js_name = computeDailyJson)]
#[allow(clippy::too_many_arguments)]
pub fn compute_daily_json(
    day: &str,
    rids: &str,
    t_ms: &[f64],
    rr_ms: &[f64],
    is_nn: &[u8],
    quality: &[f32],
    ectopic: &[u8],
    missed: &[u8],
    record_idx: &[u16],
    hourly_t_ms: &[f64],
    hourly_rsp: &[f32],
    hourly_pause2: &[i32],
    hourly_pause3: &[i32],
    hourly_ectopic: &[i32],
    hourly_tachy: &[f32],
    hr1_ms: &[f64],
    hr1_hr: &[f32],
) -> Result<String, JsError> {
    if hourly_t_ms.len() != hourly_rsp.len() {
        return Err(JsError::new("hourly_t_ms 与 hourly_rsp 长度不一致"));
    }
    for (name, len) in [
        ("hourly_pause2", hourly_pause2.len()),
        ("hourly_pause3", hourly_pause3.len()),
        ("hourly_ectopic", hourly_ectopic.len()),
        ("hourly_tachy", hourly_tachy.len()),
    ] {
        if len != hourly_t_ms.len() {
            return Err(JsError::new(&format!("{name} 长度 {len} != hourly_t_ms")));
        }
    }
    if hr1_ms.len() != hr1_hr.len() {
        return Err(JsError::new("hr1_ms 与 hr1_hr 长度不一致"));
    }
    let n = t_ms.len();
    for (name, len) in [
        ("rr_ms", rr_ms.len()),
        ("is_nn", is_nn.len()),
        ("quality", quality.len()),
        ("ectopic", ectopic.len()),
        ("missed", missed.len()),
        ("record_idx", record_idx.len()),
    ] {
        if len != n {
            return Err(JsError::new(&format!("{name} 长度 {} != t_ms {n}", len)));
        }
    }
    let input = crate::daily::DailyInput {
        day,
        rids,
        t_ms,
        rr_ms,
        is_nn,
        quality,
        ectopic,
        missed,
        record_idx,
        hourly_t_ms,
        hourly_rsp,
        hourly_pause2,
        hourly_pause3,
        hourly_ectopic,
        hourly_tachy,
        hr1_ms,
        hr1_hr,
    };
    Ok(crate::daily::compute(&input).to_json())
}

