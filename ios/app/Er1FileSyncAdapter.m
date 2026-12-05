/* Er1FileSyncAdapter.m —— 见 Er1FileSyncAdapter.h。ObjC ARC；不含任何心电/回读算法。 */

#import "Er1FileSyncAdapter.h"

#import "er1_file_sync.h"  // 优先 ios/core/er1_file_sync.h；缺失时用 ios/toolchain/mule/vendor 的契约副本

#include <string.h>
#include <time.h>

// ---------------------------------------------------------------- 桥函数所需的小工具

/** 单调时钟（ms）。不用 mach_absolute_time，保持 macOS/iOS 同一份代码。 */
static uint64_t Er1MonoMs(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ull + (uint64_t)(ts.tv_nsec / 1000000);
}

static NSString *Er1SyncStateName(Er1SyncState st) {
    switch (st) {
        case ER1_SYNC_IDLE: return @"idle";
        case ER1_SYNC_BATTERY: return @"battery";
        case ER1_SYNC_LIST: return @"list";
        case ER1_SYNC_OPEN: return @"open";
        case ER1_SYNC_READ: return @"read";
        case ER1_SYNC_END: return @"end";
        case ER1_SYNC_VERIFY: return @"verify";
        case ER1_SYNC_NEXT: return @"next";
        case ER1_SYNC_BACKOFF: return @"backoff";
        case ER1_SYNC_DONE: return @"done";
        case ER1_SYNC_ERROR: return @"error";
    }
    return @"unknown";
}


// ---------------------------------------------------------------- 引擎回调（C ABI）
//
// C 函数指针不能捕获 Objective-C 方法，所以先声明桥接方法（下面 @implementation 里实现），
// 再让每个回调把 ud（= self 的 __bridge 指针）转回对象。

@interface Er1FileSyncAdapter (BridgeInternal)
- (int)engineSendFrame:(const uint8_t *)frame length:(size_t)n;
- (int)engineAppendPartial:(const char *)name bytes:(const uint8_t *)d length:(size_t)n;
- (uint32_t)enginePartialSize:(const char *)name;
- (int)engineFinalizePartial:(const char *)name;
- (int)engineDiscardPartial:(const char *)name;
- (int)engineVerifyFile:(const char *)name errBuf:(char *)err capacity:(size_t)cap;
- (int)engineSaveState:(const char *)json;
- (int)engineLoadState:(char *)json capacity:(size_t)cap;
- (void)engineEvent:(Er1SyncState)st name:(const char *)name offset:(uint32_t)offset size:(uint32_t)size;
- (void)engineFileDone:(const char *)name datPath:(const char *)datPath;
- (void)engineLog:(const char *)msg;
@end

static int Er1BridgeSend(void *ud, const uint8_t *frame, size_t n) {
    Er1FileSyncAdapter *a = (__bridge Er1FileSyncAdapter *)ud;
    return [a engineSendFrame:frame length:n];
}
static int Er1BridgeAppend(void *ud, const char *name, const uint8_t *d, size_t n) {
    Er1FileSyncAdapter *a = (__bridge Er1FileSyncAdapter *)ud;
    return [a engineAppendPartial:name bytes:d length:n];
}
static uint32_t Er1BridgeSize(void *ud, const char *name) {
    Er1FileSyncAdapter *a = (__bridge Er1FileSyncAdapter *)ud;
    return [a enginePartialSize:name];
}
static int Er1BridgeFinalize(void *ud, const char *name) {
    Er1FileSyncAdapter *a = (__bridge Er1FileSyncAdapter *)ud;
    return [a engineFinalizePartial:name];
}
static int Er1BridgeDiscard(void *ud, const char *name) {
    Er1FileSyncAdapter *a = (__bridge Er1FileSyncAdapter *)ud;
    return [a engineDiscardPartial:name];
}
static int Er1BridgeVerify(void *ud, const char *name, char *err, size_t cap) {
    Er1FileSyncAdapter *a = (__bridge Er1FileSyncAdapter *)ud;
    return [a engineVerifyFile:name errBuf:err capacity:cap];
}
static int Er1BridgeStateSave(void *ud, const char *json) {
    Er1FileSyncAdapter *a = (__bridge Er1FileSyncAdapter *)ud;
    return [a engineSaveState:json];
}
static int Er1BridgeStateLoad(void *ud, char *json, size_t cap) {
    Er1FileSyncAdapter *a = (__bridge Er1FileSyncAdapter *)ud;
    return [a engineLoadState:json capacity:cap];
}
static uint64_t Er1BridgeNowMs(void *ud) {
    (void)ud;
    return Er1MonoMs();
}
static void Er1BridgeOnEvent(void *ud, Er1SyncState st, const char *name, uint32_t offset, uint32_t size) {
    Er1FileSyncAdapter *a = (__bridge Er1FileSyncAdapter *)ud;
    [a engineEvent:st name:name offset:offset size:size];
}
static void Er1BridgeFileDone(void *ud, const char *name, const char *datPath) {
    Er1FileSyncAdapter *a = (__bridge Er1FileSyncAdapter *)ud;
    [a engineFileDone:name datPath:datPath];
}
static void Er1BridgeLog(void *ud, const char *msg) {
    Er1FileSyncAdapter *a = (__bridge Er1FileSyncAdapter *)ud;
    [a engineLog:msg];
}

// ---------------------------------------------------------------- 适配层

@interface Er1FileSyncAdapter () {
    Er1SyncEngine *_engine;
    Er1SyncIO _io;
}
@property (nonatomic, assign, readwrite) Er1FileSyncAdapterState state;
@property (nonatomic, copy, nullable) NSString *lastError;
@property (nonatomic, copy, nullable) NSString *lastStateName;
@property (nonatomic, copy, nullable) NSString *lastFileName;
@property (nonatomic, assign) uint32_t lastOffset;
@property (nonatomic, assign) uint32_t lastSize;
@property (nonatomic, assign) BOOL pollingPaused;
@property (nonatomic, assign) BOOL started;
@property (nonatomic, assign) NSUInteger filesDone;
@property (nonatomic, assign) unsigned long long bytesFed;
@property (nonatomic, assign) unsigned long long framesWritten;
@property (nonatomic, assign) unsigned long long sendFailures;
@property (nonatomic, assign) unsigned long long verifyFailures;
/** 引擎终态原因（er1_sync_reason）：complete/no_files/budget/verify_failed/cancelled/… */
@property (nonatomic, copy, nullable) NSString *lastReason;
/** send_failed 后的自动续传次数（避免无限重试；上限 3 次后等重连）。 */
@property (nonatomic, assign) NSUInteger autoResumeAttempts;
/** 只 LIST（下拉刷新）：完成回调 + 超时定时器 */
@property (nonatomic, copy, nullable) void (^refreshCompletion)(NSArray<NSDictionary *> *, NSError *);
@property (nonatomic, strong, nullable) NSTimer *refreshTimeoutTimer;
/** 终态只处理一次：引擎 DONE 后每次 tick/数据回调仍报告 DONE，重复 deliverFinish
    会让上层日志/回调以 5–10 Hz 刷屏（2026-11-07 真机实测）。 */
@property (nonatomic, assign) BOOL terminalHandled;
@end

@implementation Er1FileSyncAdapter

- (instancetype)initWithStore:(SyncStore *)store {
    self = [super init];
    if (self) {
        _store = store;
        _state = Er1FileSyncAdapterStateIdle;
        _lastStateName = @"idle";
        memset(&_io, 0, sizeof(_io));
        _io.ud = (__bridge void *)self;
        _io.send = Er1BridgeSend;
        _io.partial_append = Er1BridgeAppend;
        _io.partial_size = Er1BridgeSize;
        _io.partial_finalize = Er1BridgeFinalize;
        _io.partial_discard = Er1BridgeDiscard;
        _io.data_verify = Er1BridgeVerify;
        _io.state_save = Er1BridgeStateSave;
        _io.state_load = Er1BridgeStateLoad;
        _io.now_ms = Er1BridgeNowMs;
        _io.on_event = Er1BridgeOnEvent;
        _io.on_file_done = Er1BridgeFileDone;
        _io.log = Er1BridgeLog;

        // 契约 §4 的默认值；显式填一遍，避免依赖引擎对 NULL cfg 的容错。
        Er1SyncCfg cfg;
        memset(&cfg, 0, sizeof(cfg));
        cfg.session_max_ms = 1800000;  /* v33：30 分钟（一条 11 MB 记录一轮吃完） */
        cfg.session_max_bytes = 32u * 1024u * 1024u;  /* v33：4 MB → 32 MB，别把大文件切十几轮 */
        cfg.resp_timeout_ms = 2000;
        cfg.max_same_retry = 3;
        cfg.max_restart_retry = 2;
        cfg.max_files_per_session = 16;
        _engine = er1_sync_new(&_io, &cfg);
        if (_engine == NULL) {
            _lastError = @"er1_sync_new 失败（引擎未初始化）";
            _state = Er1FileSyncAdapterStateError;
        }
    }
    return self;
}

- (void)dealloc {
    if (_engine != NULL) {
        er1_sync_free(_engine);
        _engine = NULL;
    }
}

// ---------------------------------------------------------------- 回调派发

- (void)deliverEvent:(NSDictionary<NSString *, id> *)event {
    void (^handler)(NSDictionary<NSString *, id> *) = self.eventHandler;
    if (handler == nil) return;
    if (self.callbackQueue != nil) {
        dispatch_async(self.callbackQueue, ^{
            handler(event);
        });
    } else {
        handler(event);
    }
}

- (void)deliverLog:(NSString *)message {
    void (^handler)(NSString *) = self.logHandler;
    if (handler == nil) return;
    if (self.callbackQueue != nil) {
        dispatch_async(self.callbackQueue, ^{
            handler(message);
        });
    } else {
        handler(message);
    }
}

- (void)deliverFinish:(Er1FileSyncAdapterState)state error:(nullable NSString *)error {
    void (^handler)(Er1FileSyncAdapterState, NSString *) = self.finishHandler;
    if (handler == nil) return;
    if (self.callbackQueue != nil) {
        dispatch_async(self.callbackQueue, ^{
            handler(state, error);
        });
    } else {
        handler(state, error);
    }
}

- (void)deliverFileDone:(NSString *)name path:(NSString *)path {
    void (^handler)(NSString *, NSString *) = self.fileDoneHandler;
    if (handler == nil) return;
    if (self.callbackQueue != nil) {
        dispatch_async(self.callbackQueue, ^{
            handler(name, path);
        });
    } else {
        handler(name, path);
    }
}

// ---------------------------------------------------------------- 生命周期 / 数据入口

- (void)setPollingPausedInternal:(BOOL)paused {
    if (self.pollingPaused == paused) return;
    self.pollingPaused = paused;
    id<Er1SyncTransport> transport = self.transport;
    if ([transport respondsToSelector:@selector(er1SyncSetPollingPaused:)]) {
        [transport er1SyncSetPollingPaused:paused];
    }
}

- (BOOL)transportConnected {
    id<Er1SyncTransport> t = self.transport;
    return [t respondsToSelector:@selector(er1SyncIsConnected)] && [t er1SyncIsConnected];
}

/** 只 LIST：走引擎的 list_only 会话（不发 0xF2），完成即回调，不改变"回读完成"状态。 */
- (void)refreshListWithCompletion:(void (^)(NSArray<NSDictionary *> *_Nullable, NSError *_Nullable))completion {
    if (completion == nil) return;
    if (_engine == NULL) {
        completion(nil, [NSError errorWithDomain:@"Er1Sync" code:1
                                       userInfo:@{NSLocalizedDescriptionKey : @"引擎未初始化"}]);
        return;
    }
    if (![self transportConnected]) {
        completion(nil, [NSError errorWithDomain:@"Er1Sync" code:2
                                       userInfo:@{NSLocalizedDescriptionKey : @"未连接设备"}]);
        return;
    }
    if (self.state == Er1FileSyncAdapterStateRunning || _refreshCompletion != nil) {
        completion(nil, [NSError errorWithDomain:@"Er1Sync" code:3
                                       userInfo:@{NSLocalizedDescriptionKey : @"同步进行中，稍后刷新"}]);
        return;
    }
    _refreshCompletion = [completion copy];
    self.terminalHandled = NO;
    [self setPollingPausedInternal:YES];
    self.state = Er1FileSyncAdapterStateRunning;
    [self deliverLog:@"下拉刷新：只 LIST（er1_sync_start_list_only，不发 0xF2）"];
    __weak typeof(self) weakSelf = self;
    _refreshTimeoutTimer = [NSTimer scheduledTimerWithTimeInterval:3.0
                                                          repeats:NO
                                                            block:^(NSTimer *_Nonnull t) {
        __strong typeof(weakSelf) self_ = weakSelf;
        [self_ finishRefreshList:nil
                          error:[NSError errorWithDomain:@"Er1Sync" code:4
                                                userInfo:@{NSLocalizedDescriptionKey : @"读取设备列表超时"}]];
    }];
    er1_sync_start_list_only(_engine, (uint32_t)Er1MonoMs());
    Er1SyncState after = er1_sync_state(_engine);
    if (after == ER1_SYNC_DONE || after == ER1_SYNC_ERROR) [self handleTerminalState:after];
}

- (NSArray<NSDictionary *> *)engineList {
    NSMutableArray *list = [NSMutableArray array];
    if (_engine == NULL) return list;
    int n = er1_sync_list_count(_engine);
    for (int i = 0; i < n; i++) {
        const char *nm = er1_sync_list_name(_engine, i);
        if (nm == NULL || nm[0] == '\0') continue;
        NSString *name = [NSString stringWithUTF8String:nm];
        [list addObject:@{@"name" : name, @"done" : @(er1_sync_is_done(_engine, nm) != 0)}];
    }
    return list;
}

- (void)finishRefreshList:(NSArray<NSDictionary *> *)list error:(NSError *)error {
    [_refreshTimeoutTimer invalidate];
    _refreshTimeoutTimer = nil;
    void (^completion)(NSArray<NSDictionary *> *, NSError *) = _refreshCompletion;
    _refreshCompletion = nil;
    self.autoResumeAttempts = 0;
    self.state = Er1FileSyncAdapterStateIdle;
    [self setPollingPausedInternal:NO];
    [self deliverLog:list != nil ? [NSString stringWithFormat:@"LIST 完成：%lu 条记录", (unsigned long)list.count]
                                 : [NSString stringWithFormat:@"LIST 失败：%@", error.localizedDescription]];
    if (completion != nil) completion(list, error);
}

- (void)start {
    if (_engine == NULL) {
        [self deliverLog:@"start 被忽略：引擎未初始化"];
        return;
    }
    if (self.state == Er1FileSyncAdapterStateRunning) return;  // 幂等
    [self setPollingPausedInternal:YES];
    self.started = YES;
    self.state = Er1FileSyncAdapterStateRunning;
    self.lastError = nil;
    self.lastReason = nil;
    self.terminalHandled = NO;
    Er1SyncState st = er1_sync_state(_engine);
    [self deliverLog:[NSString stringWithFormat:@"er1_sync_start（引擎起始状态=%@）", Er1SyncStateName(st)]];
    er1_sync_start(_engine, (uint32_t)Er1MonoMs());
    Er1SyncState after = er1_sync_state(_engine);
    if (after == ER1_SYNC_DONE || after == ER1_SYNC_ERROR) {
        [self handleTerminalState:after];
    }
}

- (void)stop {
    if (_engine == NULL) return;
    er1_sync_cancel(_engine);
    [self setPollingPausedInternal:NO];
    self.state = Er1FileSyncAdapterStateIdle;
    [self deliverLog:@"er1_sync_cancel（优雅 0xF4）"];
}

- (void)noteDisconnected:(NSString *)reason {
    [self deliverLog:[NSString stringWithFormat:@"BLE 断开：%@（等重连后 -start 续传，已落盘 offset 不丢）",
                                                reason ?: @"unknown"]];
    self.state = Er1FileSyncAdapterStateIdle;
}

- (void)noteConnected {
    [self deliverLog:@"BLE 重连：触发续传（引擎会先 LIST 再按 offset 续）"];
    self.state = Er1FileSyncAdapterStateIdle;
    [self start];
}

- (void)feedNotifyBytes:(NSData *)data {
    if (_engine == NULL || data.length == 0) return;
    self.bytesFed += data.length;
    er1_sync_feed(_engine, (const uint8_t *)data.bytes, (size_t)data.length, (uint32_t)Er1MonoMs());
    Er1SyncState st = er1_sync_state(_engine);
    if (st == ER1_SYNC_DONE || st == ER1_SYNC_ERROR) [self handleTerminalState:st];
}

- (void)tick {
    if (_engine == NULL) return;
    id<Er1SyncTransport> t = self.transport;
    BOOL connected = [t respondsToSelector:@selector(er1SyncIsConnected)] && [t er1SyncIsConnected];
    /* v28：链路断了就别再 tick 引擎 —— 它每拍都会尝试发帧 → send_failed → 再打一条日志，
       实测断连期间每秒刷一条"写失败"，还把状态机搅乱。等重连后 -start 续传。 */
    if (!connected) return;
    er1_sync_tick(_engine, (uint32_t)Er1MonoMs());
    Er1SyncState st = er1_sync_state(_engine);
    if (st == ER1_SYNC_DONE || st == ER1_SYNC_ERROR) [self handleTerminalState:st];
}

- (void)noteBatteryState:(uint8_t)batteryState {
    // RT param 的 sysFlag bit6-7：0=未充电，1/2/3 视为线缆占用/充电（与 0xE4 的 state 同义）。
    // 权威闸门仍是引擎自己读的 0xE4；这里只是把 App 侧已知信息也告诉引擎。
    if (_engine != NULL) er1_sync_set_charging(_engine, batteryState != 0 ? 1 : 0);
}

- (void)handleTerminalState:(Er1SyncState)st {
    if (st == ER1_SYNC_DONE) {
        if (self.terminalHandled) return;
        self.terminalHandled = YES;
    }
    NSString *reason = [self engineReason];
    self.lastReason = reason;
    if (_refreshCompletion != nil) {
        /* 只 LIST 会话：DONE("listed") → 回列表；ERROR → 报错。不碰回读状态机。 */
        if (st == ER1_SYNC_DONE && [reason isEqualToString:@"listed"]) {
            [self finishRefreshList:[self engineList] error:nil];
        } else {
            [self finishRefreshList:nil
                              error:[NSError errorWithDomain:@"Er1Sync" code:5
                                                    userInfo:@{NSLocalizedDescriptionKey :
                                                                   reason ?: @"读取设备列表失败"}]];
        }
        return;
    }
    if (st == ER1_SYNC_DONE) {
        self.state = Er1FileSyncAdapterStateDone;
        self.autoResumeAttempts = 0;
        [self setPollingPausedInternal:NO];
        NSString *detail = reason ?: @"complete";
        [self deliverLog:[NSString stringWithFormat:@"同步结束（DONE，reason=%@）", detail]];
        // 非 complete 的 DONE（budget / verify_failed / charging_gate / no_files / cancelled）
        // 通过 error 参数告诉调用方"为什么结束"，不要把"提前结束"当成功。
        BOOL clean = (reason == nil || [reason isEqualToString:@"complete"]);
        [self deliverFinish:Er1FileSyncAdapterStateDone error:clean ? nil : detail];
        return;
    }
    if (st != ER1_SYNC_ERROR) {
        return;
    }
    /* send_failed：写特征失败（多半是链路断了/写队列满）。这在语义上**不是终态**：
       契约 §4.3 要求"断连后调用方对同一引擎再次 er1_sync_start() → 先 LIST 再续"。
       所以这里不报 Error、不恢复 0x03 轮询，而是：
         * 链路还在（队列满）→ 300 ms 后自动重试一次，最多 3 次；
         * 链路已断 → 停在 Idle，等 noteConnected/-start 续传。 */
    if (reason != nil && [reason isEqualToString:@"send_failed"]) {
        self.state = Er1FileSyncAdapterStateIdle;
        id<Er1SyncTransport> transport = self.transport;
        BOOL connected = [transport respondsToSelector:@selector(er1SyncIsConnected)] && [transport er1SyncIsConnected];
        if (connected && self.autoResumeAttempts < 3) {
            self.autoResumeAttempts += 1;
            NSUInteger attempt = self.autoResumeAttempts;
            [self deliverLog:[NSString stringWithFormat:@"写失败（send_failed），300ms 后自动续传（第 %lu/3 次）",
                                                        (unsigned long)attempt]];
            __weak typeof(self) weakSelf = self;
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.3 * NSEC_PER_SEC)),
                           dispatch_get_main_queue(), ^{
                               __strong typeof(weakSelf) self_ = weakSelf;
                               if (self_ != nil && self_.state == Er1FileSyncAdapterStateIdle) {
                                   [self_ start];
                               }
                           });
        } else {
            [self deliverLog:@"写失败（send_failed）：链路不可用，等重连后 -start 续传（已落盘 offset 不丢）"];
        }
        return;
    }
    self.state = Er1FileSyncAdapterStateError;
    [self setPollingPausedInternal:NO];
    NSString *msg = reason ?: self.lastError ?: @"引擎进入 ERROR";
    [self deliverLog:[NSString stringWithFormat:@"同步失败：%@", msg]];
    [self deliverFinish:Er1FileSyncAdapterStateError error:msg];
}

/** 引擎终态原因（只读诊断；运行中为空串）。 */
- (NSString *)engineReason {
    if (_engine == NULL) return nil;
    const char *r = er1_sync_reason(_engine);
    return (r != NULL && r[0] != '\0') ? [NSString stringWithUTF8String:r] : nil;
}

// ---------------------------------------------------------------- 引擎回调实现

- (int)engineSendFrame:(const uint8_t *)frame length:(size_t)n {
    id<Er1SyncTransport> transport = self.transport;
    if (transport == nil) {
        self.sendFailures += 1;
        return -1;
    }
    NSData *data = [NSData dataWithBytes:frame length:n];
    NSError *err = nil;
    if (![transport er1SyncWriteFrame:data error:&err]) {
        self.sendFailures += 1;
        if (err != nil) [self deliverLog:[NSString stringWithFormat:@"写特征失败：%@", err.localizedDescription]];
        return -1;
    }
    self.framesWritten += 1;
    return 0;
}

- (int)engineAppendPartial:(const char *)name bytes:(const uint8_t *)d length:(size_t)n {
    if (name == NULL) return -1;
    NSString *sname = [NSString stringWithUTF8String:name];
    NSError *err = nil;
    if (![self.store appendPartialNamed:sname bytes:d length:n error:&err]) {
        [self deliverLog:[NSString stringWithFormat:@"落盘失败(%@)：%@", sname, err.localizedDescription]];
        return -1;
    }
    return 0;
}

- (uint32_t)enginePartialSize:(const char *)name {
    if (name == NULL) return 0;
    return [self.store partialSizeNamed:[NSString stringWithUTF8String:name]];
}

- (int)engineFinalizePartial:(const char *)name {
    if (name == NULL) return -1;
    NSString *sname = [NSString stringWithUTF8String:name];
    NSError *err = nil;
    if (![self.store finalizePartialNamed:sname error:&err]) {
        [self deliverLog:[NSString stringWithFormat:@"finalize 失败(%@)：%@", sname, err.localizedDescription]];
        return -1;
    }
    [self deliverLog:[NSString stringWithFormat:@"落盘完成：%@", [self.store datPathNamed:sname]]];
    return 0;
}

- (int)engineDiscardPartial:(const char *)name {
    if (name == NULL) return -1;
    NSString *sname = [NSString stringWithUTF8String:name];
    NSError *err = nil;
    if (![self.store discardPartialNamed:sname error:&err]) {
        [self deliverLog:[NSString stringWithFormat:@"丢弃 .partial 失败(%@)：%@", sname, err.localizedDescription]];
        return -1;
    }
    [self deliverLog:[NSString stringWithFormat:@"丢弃 .partial：%@", sname]];
    return 0;
}

- (int)engineVerifyFile:(const char *)name errBuf:(char *)err capacity:(size_t)cap {
    if (name == NULL) {
        if (err != NULL && cap > 0) err[0] = '\0';
        return -1;
    }
    NSString *sname = [NSString stringWithUTF8String:name];
    NSError *e = nil;
    if (![self.store verifyDatNamed:sname error:&e]) {
        self.verifyFailures += 1;
        NSString *msg = e.localizedDescription ?: @"校验失败";
        if (err != NULL && cap > 0) {
            const char *utf8 = msg.UTF8String;
            strncpy(err, utf8 ?: "verify failed", cap - 1);
            err[cap - 1] = '\0';
        }
        [self deliverLog:[NSString stringWithFormat:@"CRC 校验失败(%@)：%@", sname, msg]];
        return -1;
    }
    if (err != NULL && cap > 0) err[0] = '\0';
    [self deliverLog:[NSString stringWithFormat:@"CRC 校验通过(%@)", sname]];
    return 0;
}

- (int)engineSaveState:(const char *)json {
    if (json == NULL) return -1;
    NSString *s = [NSString stringWithUTF8String:json];
    if (s == nil) return -1;
    NSError *e = nil;
    if (![self.store saveStateJSON:s error:&e]) {
        [self deliverLog:[NSString stringWithFormat:@"state.json 保存失败：%@", e.localizedDescription]];
        return -1;
    }
    return 0;
}

- (int)engineLoadState:(char *)json capacity:(size_t)cap {
    if (json == NULL || cap == 0) return -1;
    json[0] = '\0';
    NSError *e = nil;
    NSString *s = [self.store loadStateJSONWithMaxBytes:65536 error:&e];
    if (s == nil) {
        if (e != nil) {
            [self deliverLog:[NSString stringWithFormat:@"state.json 读取失败：%@", e.localizedDescription]];
            return -1;
        }
        return 0;  // 首次运行：没有状态
    }
    const char *utf8 = s.UTF8String;
    if (utf8 == NULL) return -1;
    size_t len = strlen(utf8);
    if (len >= cap) {
        [self deliverLog:@"state.json 超过引擎缓冲，忽略（按无状态重下）"];
        return -1;
    }
    memcpy(json, utf8, len + 1);
    return (int)len;
}

- (void)engineEvent:(Er1SyncState)st
               name:(const char *)name
             offset:(uint32_t)offset
               size:(uint32_t)size {
    self.lastStateName = Er1SyncStateName(st);
    if (name != NULL) self.lastFileName = [NSString stringWithUTF8String:name];
    self.lastOffset = offset;
    self.lastSize = size;
    if (st == ER1_SYNC_BACKOFF) self.state = Er1FileSyncAdapterStateBackoff;
    if (self.state == Er1FileSyncAdapterStateBackoff && st != ER1_SYNC_BACKOFF) {
        self.state = Er1FileSyncAdapterStateRunning;
    }
    [self deliverEvent:@{
        @"event" : @"state",
        @"state" : self.lastStateName ?: @"unknown",
        @"name" : self.lastFileName ?: [NSNull null],
        @"offset" : @(offset),
        @"size" : @(size),
    }];
}

- (void)engineFileDone:(const char *)name datPath:(const char *)datPath {
    if (name == NULL) return;
    NSString *sname = [NSString stringWithUTF8String:name];
    // 契约：引擎的 dat_path 传 NULL，路径由调用方（SyncStore 的目录布局）决定。
    NSString *path = datPath != NULL ? [NSString stringWithUTF8String:datPath] : [self.store datPathNamed:sname];
    self.filesDone += 1;
    [self deliverLog:[NSString stringWithFormat:@"文件完成：%@ → %@", sname, path]];
    [self deliverFileDone:sname path:path];
}

- (void)engineLog:(const char *)msg {
    if (msg == NULL) return;
    [self deliverLog:[NSString stringWithFormat:@"[engine] %s", msg]];
}

// ---------------------------------------------------------------- 状态快照

- (NSDictionary<NSString *, id> *)statusJSON {
    NSMutableDictionary *d = [NSMutableDictionary dictionary];
    d[@"adapter_state"] = self.state == Er1FileSyncAdapterStateIdle
                              ? @"idle"
                              : self.state == Er1FileSyncAdapterStateRunning
                                    ? @"running"
                                    : self.state == Er1FileSyncAdapterStateBackoff
                                          ? @"backoff"
                                          : self.state == Er1FileSyncAdapterStateDone ? @"done" : @"error";
    d[@"engine_state"] = _engine != NULL ? Er1SyncStateName(er1_sync_state(_engine)) : @"none";
    d[@"last_state"] = self.lastStateName ?: @"idle";
    d[@"file"] = self.lastFileName ?: [NSNull null];
    d[@"offset"] = @(self.lastOffset);
    d[@"size"] = @(self.lastSize);
    d[@"files_done"] = @(self.filesDone);
    d[@"bytes_fed"] = @(self.bytesFed);
    d[@"frames_written"] = @(self.framesWritten);
    d[@"send_failures"] = @(self.sendFailures);
    d[@"verify_failures"] = @(self.verifyFailures);
    d[@"polling_paused"] = @(self.pollingPaused);
    d[@"last_reason"] = self.lastReason ?: [NSNull null];
    if (_engine != NULL) {
        d[@"engine_current"] = [NSString stringWithUTF8String:er1_sync_current_name(_engine)] ?: @"";
        d[@"engine_offset"] = @(er1_sync_offset(_engine));
        d[@"engine_size"] = @(er1_sync_size(_engine));
        d[@"engine_session_bytes"] = @(er1_sync_session_bytes(_engine));
    }
    d[@"root_dir"] = self.store.rootDir ?: @"";
    d[@"last_error"] = self.lastError ?: [NSNull null];

    /* 设备文件清单（引擎 LIST 结果，UX「记录列表」的数据源之一）：[{name,done}]；
     * 另给 current{name,offset,size} 与 is_done（整轮是否已结束）。 */
    NSMutableArray<NSDictionary *> *list = [NSMutableArray array];
    if (_engine != NULL) {
        int n = er1_sync_list_count(_engine);
        for (int i = 0; i < n; i++) {
            const char *nm = er1_sync_list_name(_engine, i);
            if (nm == NULL) continue;
            NSString *name = [NSString stringWithUTF8String:nm];
            if (name.length == 0) continue;
            [list addObject:@{
                @"name" : name,
                @"done" : @(er1_sync_is_done(_engine, nm) != 0),
            }];
        }
        const char *cur = er1_sync_current_name(_engine);
        NSString *curName = (cur != NULL && cur[0] != '\0') ? [NSString stringWithUTF8String:cur] : @"";
        d[@"current"] = @{
            @"name" : curName,
            @"offset" : @(er1_sync_offset(_engine)),
            @"size" : @(er1_sync_size(_engine)),
        };
        d[@"is_done"] = @(er1_sync_is_done(_engine, curName.UTF8String) != 0 ||
                          er1_sync_state(_engine) == ER1_SYNC_DONE);
    } else {
        d[@"current"] = @{@"name" : @"", @"offset" : @0, @"size" : @0};
        d[@"is_done"] = @NO;
    }
    d[@"list"] = list;
    return d;
}

- (nullable NSString *)statusJSONString {
    NSData *data = [NSJSONSerialization dataWithJSONObject:[self statusJSON] options:0 error:NULL];
    if (data == nil) return nil;
    return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}

@end

