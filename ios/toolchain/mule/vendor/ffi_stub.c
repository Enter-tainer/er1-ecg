/* ffi_stub.c —— **只在 libecg_ingest_ffi.a 不存在时**编入（build_mule.sh 会自动判断）。
 *
 * 目的：让 mule 在 M1（Rust ingest/FFI）还没交付时也能编译、跑 `--sync-only`
 * （验证 BLE 回读 + 落盘 + CRC 这半条链），而不是整个构建挂掉。
 *
 * 绝不假装成功：两个函数都返回 -1 并在 err 里写清楚原因，mule 的
 * 「FFI 版本 = tech40-ingest-1」断言会明确 FAIL。
 */

#include "ecg_ingest_ffi.h"

#include <stdio.h>
#include <string.h>

static void StubWriteErr(char *err, size_t cap, const char *msg) {
    if (err == NULL || cap == 0) return;
    snprintf(err, cap, "%s", msg);
}

int ecg_ingest_version(char *out, size_t cap) {
    (void)out;
    (void)cap;
    return -1;
}

int ecg_ingest_dat(const uint8_t *dat, size_t len,
                   const char *rid, const char *out_dir,
                   char *manifest_json, size_t manifest_cap, size_t *need,
                   char *err, size_t err_cap) {
    (void)dat;
    (void)len;
    (void)rid;
    (void)out_dir;
    (void)manifest_json;
    (void)manifest_cap;
    if (need != NULL) *need = 0;
    StubWriteErr(err, err_cap, "ecg-ingest-ffi 尚未交付（当前是 mule 的 vendor/ffi_stub.c）");
    return -1;
}
