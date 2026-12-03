//! # ecg-ingest-ffi —— 端上 ingest 的 C ABI 边界
//!
//! 目的：让 iOS（Objective-C）在设备端把回读到的 `.dat` 变成**与网页入库页逐字节相同**
//! 的 6 个 R2 对象 + 一份 manifest JSON（iOS 上传器的唯一输入）。
//!
//! 实现**不复制任何算法/编码逻辑**：全部转调 [`ecg_core::ingest`]（网页 wasm、`ecg-cli`
//! 共用同一份实现）。本 crate 只负责：
//!
//! 1. C 指针/长度/缓冲区的安全检查（NULL、非法 `rid`、缓冲不足、非 UTF-8）；
//! 2. `catch_unwind`（任何 panic 都不得跨 FFI 边界）；
//! 3. manifest JSON 序列化（字段规则 = `cf/web/src/upload.ts::fileEntry`）。
//!
//! ## ABI 约定（与 `include/ecg_ingest_ffi.h` 必须一致）
//!
//! * `ecg_ingest_version(out, cap)`：返回**所需长度（含结尾 NUL）**，与 `snprintf`
//!   同一套语义；`cap` 不足时**不写**（不会写半截字符串）。
//! * `ecg_ingest_dat(...)`：返回 `0` 成功，`< 0` 失败（错误码见下）；失败原因写 `err`
//!   （UTF-8、NUL 结尾、超长安全截断且不切断 UTF-8 码点）。
//! * manifest 缓冲不足（含 `manifest_json == NULL` / `cap == 0` 的探测调用）返回
//!   [`ERR_MANIFEST_BUF`]，`*need` 写入所需长度（含 NUL），**且一个产物都不写**
//!   （不会留半截；探测完再按 `need` 调一次即可）。
//! * `rid` 必须严格匹配 `^R[0-9]{14}$`：它直接进 R2 key，不校验就会有路径穿越。
//! * 同一进程内可并发调用（无全局可变状态；落盘走「临时文件 + rename」原子替换）。
//!
//! ## 错误码
//!
//! | 值 | 名称 | 含义 |
//! |---|---|---|
//! | 0 | `ECG_INGEST_OK` | 成功 |
//! | -1 | `ECG_INGEST_ERR_INVALID_ARG` | NULL 指针 / 非 UTF-8 / `out_dir` 为空 |
//! | -2 | `ECG_INGEST_ERR_RID` | `rid` 不匹配 `^R[0-9]{14}$` |
//! | -3 | `ECG_INGEST_ERR_INGEST` | 解码/计算失败（空文件、截断、CRC、坏 magic…） |
//! | -4 | `ECG_INGEST_ERR_IO` | 落盘失败 |
//! | -5 | `ECG_INGEST_ERR_MANIFEST_BUF` | manifest 缓冲不足（`*need` 有效，未写产物） |
//! | -6 | `ECG_INGEST_ERR_PANIC` | 内部 panic（已被 `catch_unwind` 拦住） |

use std::ffi::{c_char, c_int, CStr};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::slice;
use std::sync::atomic::AtomicU64;

use ecg_core::ingest::{computed_at_from_env, ingest_dat_at_run, IngestManifest};

/// 版本串（manifest 的消费者用它判断 ABI/字段规则，不匹配就拒绝）。
pub const VERSION: &str = "tech40-ingest-1";

/// `ecg_ingest_dat` 成功。
pub const ERR_OK: c_int = 0;
/// 参数非法（NULL 指针 / 非 UTF-8 / 空 `out_dir`）。
pub const ERR_INVALID_ARG: c_int = -1;
/// `rid` 非法。
pub const ERR_RID: c_int = -2;
/// 解码/计算失败。
pub const ERR_INGEST: c_int = -3;
/// 落盘失败。
pub const ERR_IO: c_int = -4;
/// manifest 缓冲不足（`*need` 有效；未写任何产物）。
pub const ERR_MANIFEST_BUF: c_int = -5;
/// 内部 panic（已被拦截）。
pub const ERR_PANIC: c_int = -6;

/// `rid` 是否严格匹配 `^R[0-9]{14}$`。
///
/// 只允许这 15 个字符：`rid` 会进 R2 key（`data/.../record_id=<rid>/...`），
/// 放任 `/`、`\`、`..`、`:` 就是路径穿越 / NTFS 备用流。
pub fn valid_rid(rid: &str) -> bool {
    let b = rid.as_bytes();
    b.len() == 15 && b[0] == b'R' && b[1..].iter().all(u8::is_ascii_digit)
}

// ---------------------------------------------------------------------------
// C ABI
// ---------------------------------------------------------------------------

/// `ecg_ingest_version(out, cap) -> 所需长度(含 NUL)`
///
/// `cap` 足够时才写（含结尾 NUL），否则原样返回所需长度，调用方按需扩容。
///
/// # Safety
///
/// `out` 可空；非空时必须指向至少 `cap` 字节可写内存。
#[no_mangle]
pub unsafe extern "C" fn ecg_ingest_version(out: *mut c_char, cap: usize) -> c_int {
    let need = VERSION.len() + 1;
    if !out.is_null() && cap >= need {
        // SAFETY: 调用方保证 out 至少 cap 字节可写；need <= cap
        std::ptr::copy_nonoverlapping(VERSION.as_ptr(), out as *mut u8, VERSION.len());
        *out.add(VERSION.len()) = 0;
    }
    need as c_int
}

/// `.dat` → 6 个产物落盘到 `out_dir`，manifest JSON 写进 `manifest_json`。
///
/// 返回 0 成功；否则见模块文档的错误码表。`*need` 总是被写成 manifest 所需长度
/// （含 NUL），便于调用方先探测。
///
/// # Safety
///
/// * `dat` 可空（当且仅当 `len == 0`），否则必须指向 `len` 字节可读内存；
/// * `rid` / `out_dir` 必须指向 NUL 结尾的 UTF-8 字符串；
/// * `manifest_json` 可空（= 探测），非空时必须指向 `manifest_cap` 字节可写内存；
/// * `need` / `err` 可空（为空则跳过对应输出）。
#[no_mangle]
pub unsafe extern "C" fn ecg_ingest_dat(
    dat: *const u8,
    len: usize,
    rid: *const c_char,
    out_dir: *const c_char,
    manifest_json: *mut c_char,
    manifest_cap: usize,
    need: *mut usize,
    err: *mut c_char,
    err_cap: usize,
) -> c_int {
    // 先把输出参数归零/清空，避免失败路径上调用方读到未初始化值
    if !need.is_null() {
        // SAFETY: 调用方保证 need 指向可写的 usize
        unsafe { *need = 0 };
    }
    if !err.is_null() && err_cap > 0 {
        // SAFETY: 调用方保证 err 至少 err_cap 字节可写
        unsafe { *err = 0 };
    }

    // 防御损坏的 C 调用方：`from_raw_parts` 要求 len <= isize::MAX，否则是 UB 而不是错误码。
    if len > isize::MAX as usize {
        write_cstr(err, err_cap, "len 超过 isize::MAX");
        return ERR_INVALID_ARG;
    }

    let result = catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: 指针有效性由调用方按上面的约定保证；全部解引用都在本 unsafe fn 内
        unsafe {
            ingest_dat_impl(
                dat,
                len,
                rid,
                out_dir,
                manifest_json,
                manifest_cap,
                need,
                err,
                err_cap,
            )
        }
    }));

    match result {
        Ok(code) => code,
        Err(payload) => {
            let msg = panic_message(&payload);
            // SAFETY: err 的约定同函数文档
            unsafe {
                write_cstr(err, err_cap, &format!("panic: {msg}"));
            }
            ERR_PANIC
        }
    }
}

/// 实际实现（`ecg_ingest_dat` 的 `catch_unwind` 内层）。
///
/// # Safety
///
/// 同 [`ecg_ingest_dat`]。
#[allow(clippy::too_many_arguments)] // C ABI 形状固定，参数多不可避免
unsafe fn ingest_dat_impl(
    dat: *const u8,
    len: usize,
    rid: *const c_char,
    out_dir: *const c_char,
    manifest_json: *mut c_char,
    manifest_cap: usize,
    need: *mut usize,
    err: *mut c_char,
    err_cap: usize,
) -> c_int {
    // ---- 1) 参数校验 ----
    if rid.is_null() || out_dir.is_null() {
        unsafe { write_cstr(err, err_cap, "rid / out_dir 不能为 NULL") };
        return ERR_INVALID_ARG;
    }
    if dat.is_null() && len > 0 {
        unsafe { write_cstr(err, err_cap, "dat 为 NULL 但 len > 0") };
        return ERR_INVALID_ARG;
    }

    let rid = match unsafe { CStr::from_ptr(rid) }.to_str() {
        Ok(s) => s,
        Err(_) => {
            unsafe { write_cstr(err, err_cap, "rid 不是合法 UTF-8") };
            return ERR_INVALID_ARG;
        }
    };
    if !valid_rid(rid) {
        unsafe {
            write_cstr(
                err,
                err_cap,
                &format!("rid 非法（必须 ^R[0-9]{{14}}$）: {rid:?}"),
            );
        }
        return ERR_RID;
    }

    let out_dir = match unsafe { CStr::from_ptr(out_dir) }.to_str() {
        Ok(s) if !s.is_empty() => s,
        Ok(_) => {
            unsafe { write_cstr(err, err_cap, "out_dir 不能为空") };
            return ERR_INVALID_ARG;
        }
        Err(_) => {
            unsafe { write_cstr(err, err_cap, "out_dir 不是合法 UTF-8") };
            return ERR_INVALID_ARG;
        }
    };

    // SAFETY: len == 0 时允许 dat 为 NULL；否则调用方保证 dat..dat+len 可读
    let dat: &[u8] = if len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(dat, len) }
    };

    // ---- 2) 计算（唯一实现：ecg-core::ingest；computed_at pin 与 ecg-cli 同一逻辑）----
    let run = match ingest_dat_at_run(dat, rid, computed_at_from_env(), "ios-ingest") {
        Ok(r) => r,
        Err(e) => {
            unsafe { write_cstr(err, err_cap, &format!("ingest 失败: {e}")) };
            return ERR_INGEST;
        }
    };

    // ---- 3) manifest JSON + 缓冲检查（不足则不落盘，绝不写半截）----
    let manifest = run.manifest();
    let json = manifest_json_string(&manifest);
    let need_len = json.len() + 1;
    if !need.is_null() {
        // SAFETY: 调用方保证 need 可写
        unsafe { *need = need_len };
    }

    if manifest_json.is_null() || manifest_cap < need_len {
        // 这是**预期路径**（调用方先探测）；不是错误，只是不能返回成功。
        return ERR_MANIFEST_BUF;
    }

    // ---- 4) 落盘（临时文件 + rename 原子替换）----
    if let Err(e) = run.write_to_dir(Path::new(out_dir)) {
        unsafe { write_cstr(err, err_cap, &format!("落盘失败: {e}")) };
        return ERR_IO;
    }

    // ---- 5) 写回 manifest（此时 cap 已确认足够）----
    // SAFETY: manifest_json 非空且至少 need_len 字节可写
    unsafe {
        std::ptr::copy_nonoverlapping(json.as_ptr(), manifest_json as *mut u8, json.len());
        *manifest_json.add(json.len()) = 0;
    }

    ERR_OK
}

// ---------------------------------------------------------------------------
// manifest JSON（字段规则 = cf/web/src/upload.ts::fileEntry，契约 §3）
// ---------------------------------------------------------------------------

/// 序列化 manifest。字段顺序固定：
///
/// ```text
/// {"rid":"R...","record":{...},"artifacts":[
///   {"table":"signal","layer":"signal","tbl":null,"key":"...","bytes":N,
///    "sha256":"...","rows":N,"t0":"...","t_end":"...","version":"..."}, ...
/// ],"total_bytes":N}
/// ```
///
/// * `record`：summaryJson 原文**作为 JSON 对象**内联（不是字符串）；
/// * `tbl`：signal/events → `null`；metrics → 表名；
/// * `rows`：signal → `n_samples`；events → `n_rr`；metrics → `null`；
/// * `version`：signal → `signal_version`；events → `events_version`；其余 → `metrics_version`。
///
/// `etag` 不在这里：它由 PUT 的响应头得到，Uploader 上传后再补进 commit 的 file 条目
/// （manifest 里没有它，契约 §3 亦无）。
fn manifest_json_string(m: &IngestManifest) -> String {
    let mut s = String::with_capacity(m.record_json.len() + 512 + m.artifacts.len() * 320);
    s.push_str("{\"rid\":\"");
    push_json_escaped(&mut s, &m.rid);
    s.push_str("\",\"record\":");
    // record_json 由 `ingest::summary_json` 生成，是合法 JSON 对象，直接内联
    s.push_str(&m.record_json);
    s.push_str(",\"artifacts\":[");
    for (i, a) in m.artifacts.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str("{\"table\":\"");
        push_json_escaped(&mut s, &a.table);
        s.push_str("\",\"layer\":\"");
        push_json_escaped(&mut s, &a.layer);
        s.push_str("\",\"tbl\":");
        push_opt_json_str(&mut s, a.tbl.as_deref());
        s.push_str(",\"key\":\"");
        push_json_escaped(&mut s, &a.key);
        s.push_str("\",\"bytes\":");
        s.push_str(&a.len.to_string());
        s.push_str(",\"sha256\":\"");
        push_json_escaped(&mut s, &a.sha256);
        s.push_str("\",\"rows\":");
        match a.rows {
            Some(n) => s.push_str(&n.to_string()),
            None => s.push_str("null"),
        }
        s.push_str(",\"t0\":");
        push_opt_json_str(&mut s, a.t0.as_deref());
        s.push_str(",\"t_end\":");
        push_opt_json_str(&mut s, a.t_end.as_deref());
        s.push_str(",\"version\":");
        push_opt_json_str(&mut s, a.version.as_deref());
        s.push('}');
    }
    s.push_str("],\"total_bytes\":");
    s.push_str(&m.total_bytes.to_string());
    s.push('}');
    s
}

fn push_opt_json_str(out: &mut String, v: Option<&str>) {
    match v {
        Some(v) => {
            out.push('"');
            push_json_escaped(out, v);
            out.push('"');
        }
        None => out.push_str("null"),
    }
}

/// JSON 字符串转义（`record_json` 之外的字段都走这里，避免以后放宽 rid/table 时注入）。
fn push_json_escaped(out: &mut String, s: &str) {
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/// 把 UTF-8 消息写进 C 缓冲：NUL 结尾、超长安全截断（不切断 UTF-8 码点）。
///
/// # Safety
///
/// `dst` 若非空，必须指向至少 `cap` 字节可写内存。
unsafe fn write_cstr(dst: *mut c_char, cap: usize, text: &str) {
    if dst.is_null() || cap == 0 {
        return;
    }
    let max = cap - 1;
    let mut n = text.len().min(max);
    while n > 0 && !text.is_char_boundary(n) {
        n -= 1;
    }
    // SAFETY: 调用方保证 dst 有 cap 字节；n <= max = cap-1
    unsafe {
        std::ptr::copy_nonoverlapping(text.as_ptr(), dst as *mut u8, n);
        *dst.add(n) = 0;
    }
}

fn panic_message(payload: &Box<dyn std::any::Any + Send>) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "Unknown panic payload".to_string()
    }
}

/// 给集成测试/调用方用的一次性计数（只是为了在临时文件名里制造唯一性；
/// 正式 C ABI 不需要）。
static _UNUSED: AtomicU64 = AtomicU64::new(0);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rid_rules() {
        assert!(valid_rid("R20261018230251"));
        assert!(!valid_rid("R2026101823025")); // 14 位
        assert!(!valid_rid("R202610182302511")); // 16 位
        assert!(!valid_rid("r20261018230251")); // 小写 r
        assert!(!valid_rid("X20261018230251"));
        assert!(!valid_rid("R2026101823025a"));
        assert!(!valid_rid("R2026101823025/"));
        assert!(!valid_rid("../R20261018230251"));
        assert!(!valid_rid("R20261018230251/../../etc"));
        assert!(!valid_rid(""));
    }

    #[test]
    fn json_escape() {
        let mut s = String::new();
        push_json_escaped(&mut s, "a\"b\\c\n\u{1}");
        assert_eq!(s, "a\\\"b\\\\c\\n\\u0001");
    }

    #[test]
    fn version_buffer_semantics() {
        let need = VERSION.len() + 1;
        assert_eq!(unsafe { ecg_ingest_version(std::ptr::null_mut(), 0) }, need as c_int);
        let mut buf = vec![0i8; need];
        assert_eq!(
            unsafe { ecg_ingest_version(buf.as_mut_ptr(), need) },
            need as c_int
        );
        let got = unsafe { CStr::from_ptr(buf.as_ptr()) }.to_str().unwrap();
        assert_eq!(got, VERSION);
        // 缓冲不够：不写（保持原值）
        let mut small = vec![-1i8; 3];
        assert_eq!(unsafe { ecg_ingest_version(small.as_mut_ptr(), 3) }, need as c_int);
        assert_eq!(small, vec![-1i8; 3]);
    }
}
