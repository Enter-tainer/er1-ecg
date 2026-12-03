/* ⚠️ 离线副本：内容 = rust/ecg-ingest-ffi/include/ecg_ingest_ffi.h（canonical，唯一真理）。
 * 只在 canonical 头未同步到构建机时被 -I 选中（build_mule.sh 的 -I 顺序 canonical 优先）。
 */
/* ecg_ingest_ffi.h —— 端上 ingest 的 C ABI（#40）
 *
 * 输入：ER1 记录 `.dat` 的全部字节（已通过 magic + CRC-16/CCITT-FALSE 校验）
 *        + `rid`（`^R[0-9]{14}$`，来自文件名）
 * 输出：与网页入库页（`cf/web/src/upload.ts`）**逐字节相同**的 6 个 R2 对象，
 *        按 R2 key 的目录布局写到 `out_dir` 下；同时返回一份 manifest JSON，
 *        字段规则与 `upload.ts::fileEntry` 逐字段对齐（iOS 上传器的唯一输入）。
 *
 * 实现不复制任何算法：全部转调 `ecg_core::ingest`（与浏览器 wasm、ecg-cli 同一份）。
 * 本头文件必须与 `rust/ecg-ingest-ffi/src/lib.rs` 的 `#[no_mangle]` 签名一致。
 *
 * 错误码（`ecg_ingest_dat` 返回值）：
 *    0  ECG_INGEST_OK            成功
 *   -1  ECG_INGEST_ERR_INVALID_ARG  NULL / 非 UTF-8 / out_dir 为空 / dat==NULL 且 len>0
 *   -2  ECG_INGEST_ERR_RID          rid 不匹配 ^R[0-9]{14}$
 *   -3  ECG_INGEST_ERR_INGEST       解码/计算失败（空、截断、坏 magic/CRC…）
 *   -4  ECG_INGEST_ERR_IO           落盘失败（权限/磁盘满…）
 *   -5  ECG_INGEST_ERR_MANIFEST_BUF manifest 缓冲不足（*need 有效；**一个产物都不写**）
 *   -6  ECG_INGEST_ERR_PANIC        内部 panic（已被 catch_unwind 拦住）
 */

#ifndef ECG_INGEST_FFI_H
#define ECG_INGEST_FFI_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define ECG_INGEST_VERSION "tech40-ingest-1"

#define ECG_INGEST_OK 0
#define ECG_INGEST_ERR_INVALID_ARG (-1)
#define ECG_INGEST_ERR_RID (-2)
#define ECG_INGEST_ERR_INGEST (-3)
#define ECG_INGEST_ERR_IO (-4)
#define ECG_INGEST_ERR_MANIFEST_BUF (-5)
#define ECG_INGEST_ERR_PANIC (-6)

/* 返回版本字符串所需长度（含结尾 NUL），与 snprintf 同语义：
 * cap 足够时写入 `out`（含 NUL）；否则不写、只返回所需长度。 */
int ecg_ingest_version(char *out, size_t cap);

/* `.dat` → 6 个产物 + manifest JSON。
 *
 * 参数：
 *   dat             .dat 字节；可空当且仅当 len==0
 *   len             dat 字节数
 *   rid             "R" + 14 位数字（NUL 结尾 UTF-8）
 *   out_dir         产物根目录（NUL 结尾 UTF-8；不存在时自动创建）
 *   manifest_json   输出缓冲；可为 NULL（仅探测 need）
 *   manifest_cap    manifest_json 容量
 *   need            输出：manifest 所需长度（含 NUL），总是写入（可空）
 *   err             错误信息缓冲（UTF-8，NUL 结尾，安全截断）；可空
 *   err_cap         err 容量
 *
 * 返回 0 成功；<0 错误码见上。
 *
 * 语义保证：
 *   * manifest 缓冲不足返回 -5 时 **不会写任何产物**（不会留半截），
 *     调用方按 *need 扩容后重调一次即可；
 *   * `rid` 直接进 R2 key，非法值一律拒绝（防路径穿越）；
 *   * 同一进程内可并发调用（无全局可变状态；落盘走 tmp+rename 原子替换）；
 *   * 任何 panic 不会跨 FFI 边界（返回 -6）。
 *
 * 产物布局（与 R2 key 一致，`out_dir` 为根）：
 *   data/signal/record_id=<rid>/data.ecgl0
 *   data/events/record_id=<rid>/data.parquet
 *   data/metrics/{hr_1min,hrv_5min,hourly,record_summary}/record_id=<rid>/data.parquet
 */
int ecg_ingest_dat(const uint8_t *dat, size_t len,
                   const char *rid, const char *out_dir,
                   char *manifest_json, size_t manifest_cap, size_t *need,
                   char *err, size_t err_cap);

#ifdef __cplusplus
}
#endif

#endif /* ECG_INGEST_FFI_H */
