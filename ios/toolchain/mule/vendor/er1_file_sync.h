/* er1_file_sync.h —— 兼容头（**只在 ios/core/er1_file_sync.h 还没落地时**使用）
 *
 * 这是 设计记录（未公开） §4 的逐字副本，用来让 mule / ObjC 适配层先编译起来。
 * 真实实现由 sync-engine 落在 `ios/core/er1_file_sync.h`：构建脚本把 `-I ios/core` 放在
 * `-I ios/toolchain/mule/vendor` 前面，所以**真实头文件一出现就自动优先**，这个文件
 * 不会被包含（构建输出里会明确打印用的是哪一份）。
 *
 * 不要在这里加任何契约外的声明：mule 只依赖 §4 的 ABI。
 */

#ifndef ER1_FILE_SYNC_COMPAT_H
#define ER1_FILE_SYNC_COMPAT_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    ER1_SYNC_IDLE = 0,
    ER1_SYNC_BATTERY,
    ER1_SYNC_LIST,
    ER1_SYNC_OPEN,
    ER1_SYNC_READ,
    ER1_SYNC_END,
    ER1_SYNC_VERIFY,
    ER1_SYNC_NEXT,
    ER1_SYNC_BACKOFF,
    ER1_SYNC_DONE,
    ER1_SYNC_ERROR,
} Er1SyncState;

typedef struct {
    void *ud;
    int (*send)(void *ud, const uint8_t *frame, size_t n);
    int (*partial_append)(void *ud, const char *name, const uint8_t *d, size_t n);
    uint32_t (*partial_size)(void *ud, const char *name);
    int (*partial_finalize)(void *ud, const char *name);
    int (*partial_discard)(void *ud, const char *name);
    int (*data_verify)(void *ud, const char *name, char *err, size_t cap);
    int (*state_save)(void *ud, const char *json);
    int (*state_load)(void *ud, char *json, size_t cap);
    uint64_t (*now_ms)(void *ud);
    void (*on_event)(void *ud, Er1SyncState st, const char *name, uint32_t offset, uint32_t size);
    void (*on_file_done)(void *ud, const char *name, const char *dat_path);
    void (*log)(void *ud, const char *msg);
} Er1SyncIO;

typedef struct {
    uint32_t session_max_ms;
    uint32_t session_max_bytes;
    uint32_t resp_timeout_ms;
    uint8_t max_same_retry;
    uint8_t max_restart_retry;
    uint8_t max_files_per_session;
} Er1SyncCfg;

typedef struct Er1SyncEngine Er1SyncEngine;

Er1SyncEngine *er1_sync_new(const Er1SyncIO *io, const Er1SyncCfg *cfg);
void er1_sync_free(Er1SyncEngine *e);
void er1_sync_start(Er1SyncEngine *e, uint32_t now_ms);
void er1_sync_feed(Er1SyncEngine *e, const uint8_t *buf, size_t n, uint32_t now_ms);
void er1_sync_tick(Er1SyncEngine *e, uint32_t now_ms);
void er1_sync_set_charging(Er1SyncEngine *e, int charging);
void er1_sync_cancel(Er1SyncEngine *e);
Er1SyncState er1_sync_state(const Er1SyncEngine *e);

#ifdef __cplusplus
}
#endif

#endif /* ER1_FILE_SYNC_COMPAT_H */
