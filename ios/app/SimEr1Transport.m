/* SimEr1Transport.m —— 见 .h。真机编译后本文件为空（#if TARGET_OS_SIMULATOR）。 */

#import "SimEr1Transport.h"

#if TARGET_OS_SIMULATOR

#include "er1_sim.h"


/* 私有方法（trampoline 用） */
@interface SimEr1Transport ()
- (void)handleResponseBytes:(const uint8_t *)buf length:(size_t)n;
@property (nonatomic, assign) Er1Sim *sim;
@property (nonatomic, copy) NSString *rid;
@property (nonatomic, assign) NSUInteger pausePct;
@property (nonatomic, assign) unsigned long long pausedAtBytes;
@property (nonatomic, assign) BOOL pumpingPaused;
@property (nonatomic, strong) dispatch_queue_t queue;
@property (nonatomic, assign) BOOL connected;
@end

static void SimFeedTrampoline(void *ud, const uint8_t *buf, size_t n) {
    SimEr1Transport *t = (__bridge SimEr1Transport *)ud;
    [t handleResponseBytes:buf length:n];
}

@implementation SimEr1Transport {
    NSData *_dat;
    uint32_t _chunk;
    unsigned long long _served;
}

- (instancetype)initWithDatPath:(NSString *)datPath
                            rid:(NSString *)rid
                          chunk:(uint32_t)chunk
                       pausePct:(NSUInteger)pausePct {
    self = [super init];
    if (self) {
        _dat = [NSData dataWithContentsOfFile:datPath];
        _rid = [rid copy];
        _chunk = chunk > 0 ? chunk : 2048;
        _pausePct = MIN(pausePct, (NSUInteger)100);
        _queue = dispatch_queue_create("er1.sim.transport", DISPATCH_QUEUE_SERIAL);
        _sim = er1_sim_new(NULL);
        if (_sim == NULL) return nil;
        er1_sim_set_chunk(_sim, _chunk);
        er1_sim_set_battery_state(_sim, 0);
        if (_dat.length > 0) {
            er1_sim_add_file(_sim, _rid.UTF8String, (const uint8_t *)_dat.bytes, _dat.length);
        }
        _connected = YES;
        NSLog(@"[sim] SimEr1Transport 就绪：rid=%@ bytes=%lu chunk=%u pause=%lu%%",
              _rid, (unsigned long)_dat.length, _chunk, (unsigned long)_pausePct);
    }
    return self;
}

- (void)dealloc {
    if (_sim != NULL) er1_sim_free(_sim);
}

- (BOOL)connected {
    return _connected && _sim != NULL && _sim->stopped == 0;
}

- (unsigned long long)servedBytes {
    return _served;
}

#pragma mark - Er1SyncTransport

- (BOOL)er1SyncWriteFrame:(NSData *)frame error:(NSError **)error {
    if (frame.length == 0 || _sim == NULL) {
        if (error) {
            *error = [NSError errorWithDomain:@"SimEr1Transport" code:1
                                     userInfo:@{NSLocalizedDescriptionKey : @"模拟设备未就绪"}];
        }
        return NO;
    }
    if (_sim->stopped) {
        if (error) {
            *error = [NSError errorWithDomain:@"SimEr1Transport" code:2
                                     userInfo:@{NSLocalizedDescriptionKey : @"模拟设备已断开"}];
        }
        return NO;
    }
    er1_sim_send(_sim, (const uint8_t *)frame.bytes, frame.length);
    [self pumpIfPossible];
    return YES;
}

- (BOOL)er1SyncIsConnected {
    return self.connected;
}

- (void)er1SyncSetPollingPaused:(BOOL)paused {
    (void)paused;  /* 模拟设备没有 0x03 实时轮询，无需暂停 */
}

#pragma mark - 泵数据

- (void)pumpIfPossible {
    if (_pumpingPaused) return;
    unsigned long long limit = 0;
    if (_pausePct > 0 && _dat.length > 0) {
        limit = (unsigned long long)((double)_dat.length * (double)_pausePct / 100.0);
    }
    NSInteger rounds = 0;
    while (er1_sim_pending(_sim) > 0 && rounds++ < 256) {
        if (limit > 0 && _served >= limit) {
            _pumpingPaused = YES;
            _pausedAtBytes = _served;
            NSLog(@"[sim] 数据暂停在 %llu B（%lu%%），等 resumePumping",
                  _served, (unsigned long)_pausePct);
            break;
        }
        size_t n = er1_sim_pump(_sim, SimFeedTrampoline, (__bridge void *)self);
        if (n == 0) break;
        _served += n;
    }
}

- (void)resumePumping {
    _pumpingPaused = NO;
    [self pumpIfPossible];
}

- (void)handleResponseBytes:(const uint8_t *)buf length:(size_t)n {
    if (n == 0) return;
    NSData *data = [NSData dataWithBytes:buf length:n];
    void (^handler)(NSData *) = self.notifyHandler;
    if (handler == nil) return;
    /* 关键：**异步**投递。er1_sim_send() 是在引擎的 io.send 里同步调用的，
       如果立刻把响应喂回 er1_sync_feed() 就会重入引擎（在 er1_sync_start 调用栈里），
       引擎会丢帧/状态错乱 → 卡在 LIST。回到主队列再喂，让引擎先退出当前调用。 */
    dispatch_async(dispatch_get_main_queue(), ^{
        handler(data);
    });
}

#pragma mark - 断连模拟

- (void)disconnect {
    if (_sim != NULL) er1_sim_set_stopped(_sim, 1);
    _connected = NO;
}

- (void)resetConnection {
    if (_sim != NULL) er1_sim_reset_conn(_sim);
    _connected = YES;
    _served = 0;
    _pumpingPaused = NO;
}

@end

#endif /* TARGET_OS_SIMULATOR */
