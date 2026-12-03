#import "BridgeController.h"

#import <QuartzCore/QuartzCore.h>

#include <math.h>
#include <stdlib.h>
#include <string.h>

#import "Er1Central.h"
#import "Er1FileSyncAdapter.h" /* #40 文件回读 */
#import "IngestRunner.h"
#import "SyncStore.h"
#import "Uploader.h"
#import "HrPeripheral.h"
#import "Log.h"
#import "RrCsv.h"
/* 算法核心已换成 Rust（rust/ecg-ffi → libecg_ffi.a）：不再用 rpeak.c / hrv.c。
   index_aligner 仍是 C（它做的是"HRS 索引 ↔ 波形索引"的 BLE 对齐，不是心电算法）。 */
#import "EcgRust.h"
#import "HealthKitWriter.h"
#import "index_aligner.h"
#import "ER1URLTools.h" /* URL path 安全拼接（v18 测试连接 bug） */
/* 产品 UI（#40 UX）：通知 + 模拟器 demo 钩子（demo 仅在 TARGET_OS_SIMULATOR 编译） */
#import "DemoState.h"
#if DEBUG
#import "UIDemoState.h"
#endif
#if TARGET_OS_SIMULATOR
#import "SimEr1Transport.h"
#endif
#import <UserNotifications/UserNotifications.h>
#import <UIKit/UIKit.h>
#import <Network/Network.h>

/* core 的 RR 回调（C 函数指针）→ Objective-C；定义在文件末尾，先声明 */
static void bridge_rr_cb(void *ud, double rr_ms, long peak_sample_index, double hr_bpm);

/* ============================================================================
 * #40 v33：ER1 → 手机 的「文件回读 / ingest / 上传」链路**停用**
 *
 * 用户决定放弃文件同步/上传，只保留 BLE 连接 + 实时数据（0x03 轮询 / HRS / HealthKit / 日志）。
 * 这里的实现代码**全部保留**（SyncStore / Er1FileSyncAdapter / IngestRunner / Uploader 与
 * 本类的同步/上传方法都不删，记录页 RecordSyncViewController 也留在仓库），
 * 只是把所有自动触发点在一个常量后面集中早退：
 *
 *   * scheduleAutoSyncAfter: / autoSyncTick: / startSyncInternalRequireGate: 一进来就 return；
 *   * 连接成功不再 LIST、不再排自动同步；
 *   * 录音结束 / 充电结束 / 回前台 / uiRefresh 的 6h 兜底全部去掉；
 *   * 不再调用 refreshCloudRecordsWithCompletion:，不启动上传，不发本地通知。
 *
 * 恢复链路时：把 kER1SyncDisabled 改成 NO，并把上面被删掉的那几个调用点加回去
 * （git history 里有 v32 的原样）。
 * ========================================================================== */
static const BOOL kER1SyncDisabled = YES;

/* 波形采样率（ER1 固定 125 Hz） */
static const int kSampleRate = 125;
/* 降级/恢复阈值（SPEC §2，对齐 bridge/main.py） */
static const NSTimeInterval kWaveTimeout = 3.0;
static const NSTimeInterval kNoPeakTimeout = 5.0;
static const NSTimeInterval kHrOnlyInterval = 1.0;
/* RR 生理范围（超出的当噪声丢掉） */
static const double kMinRrMs = 300.0;
static const double kMaxRrMs = 2000.0;
/* 一块里 NaN 比例超过它就当"无波形" */
static const double kMaxNanFraction = 0.2;

/* HRV 报「最近 1 分钟」的窗口，对齐 Apple Health 的 SDNN 口径。
   原来是「最近 300 拍」（≈5 分钟）：自由生活数据在这个尺度上不平稳，心率趋势会
   整段算进 SDNN。实测同一批数据 300 拍窗口 p50 = 84 ms，1 分钟窗口 p50 = 66 ms。 */
static const NSTimeInterval kHrvWindowSec = 60.0;
/* RR 缓冲保留时长（窗口的 2 倍）：够窗沿滑动，又不会无限增长。 */
static const NSTimeInterval kHrvKeepSec = 120.0;

@implementation BridgeStats

- (NSString *)countLine {
    /* SPEC §4.3 固定文案 */
    return [NSString stringWithFormat:
                         @"块 %llu ｜ 波形 %llu ｜ R峰 %llu ｜ 已发 RR %llu ｜ 丢块 %llu ｜ "
                         @"重连 %llu ｜ CRC错 %u",
                         self.chunks, self.waveSamples, self.peaks, self.rrNotified,
                         self.droppedChunks, self.reconnects, self.crcErrors];
}

@end

@interface BridgeController () <Er1CentralDelegate, HrPeripheralDelegate>
/* v24（A）：上传成功后删本机文件（实现见「存储占用 / 清缓存」段） */
- (void)deleteLocalFilesForUploadedRID:(NSString *)rid;
@end

@implementation BridgeController {
    Er1Central *_central;
    HrPeripheral *_periph;
    IndexAligner *_aligner;
    void *_rpd;                 /* Rust 流式检测器句柄（EcgBeat/EcgTimeDomain 见 EcgRust.h） */
    NSMutableArray<NSNumber *> *_nn;   /* 时间窗内的 RR（毫秒），按拍时淘汰 */
    NSMutableArray<NSDate *> *_nnAt;   /* 与 _nn 平行的每拍时刻 */
    NSDate *_sessionStart;
    NSTimeInterval _lastSdnnWrite;
    RrCsv *_csv;
    NSTimer *_tickTimer;
    BridgeStats *_stats;
    NSMutableArray<NSNumber *> *_recentRR;
    float _work[ER1_RT_DATA_SAMPLES + 8];

    BOOL _running;
    BOOL _rrMode;
    Er1LinkState _link;
    NSString *_linkText;
    NSString *_deviceName;

    double _startAt;
    double _lastGoodWave;
    double _lastPeak;
    double _lastHrOnlySent;
    double _lastStatLog;
    int _hrEma;
    int _lastHr;
    int _battery;
    int _lastFlags;
    int _nativeHr;
    double _lastRrMs;
    BOOL _contact;
    int _curStatus;   /* ER1 runStatus 低 4 位：0 空闲/1 准备/2 记录中/…/7 导联脱落 */
    BridgeLeadState _lastLeadState; /* 上一块的导联状态，用于边沿处理 */
    unsigned long long _loggedNoWave;

    /* #40 文件同步：懒加载（不 start 就不会建目录、不会碰蓝牙） */
    SyncStore *_syncStore;
    Er1FileSyncAdapter *_fileSyncAdapter;

    /* ---- 产品 UI：记录同步数据源（UX §2/§3/§4） ---- */
    NSString *_syncPhase;             /* idle / notConnected / blocked_charging / blocked_recording / listing / reading / done / error */
    NSString *_syncDetail;            /* 卡片一行文案 */
    double _syncProgress;             /* 0..1；-1=不确定态 */
    /* v28：断线续传时设备可能先回 0 偏移 / 重新 LIST，进度会「倒退」。
       这里记同一文件已到达的最高进度，界面只升不降；换文件/新一轮才清零。 */
    double _syncProgressHighWater;
    NSString *_currentSyncFile;
    NSUInteger _syncFileIndex;
    NSUInteger _syncFileTotal;
    NSString *_syncErrorReason;       /* 人话 */
    NSString *_syncRawReason;         /* 引擎原样 reason */
    NSString *_uploadPhaseText;
    NSUInteger _uploadDoneCount;
    NSUInteger _uploadTotalCount;
    NSString *_uploadErrorText;
    NSString *_uploadCurrentRID;
    NSDate *_lastSyncAt;
    NSMutableDictionary<NSString *, NSDictionary *> *_syncHistory;
    NSArray<NSDictionary *> *_deviceFileList;
    /** 云端 catalog（GET /api/records）：判断「是否已上传」的权威来源。
        网页/电脑上传的记录也会在这里出现，不再只信本机 syncHistory。 */
    NSMutableDictionary<NSString *, NSDictionary *> *_cloudRecords;
    NSTimeInterval _cloudFetchedAt;
    BOOL _cloudFetching;
    BOOL _syncRunning;
    NSTimer *_autoSyncTimer;
    NSTimeInterval _lastAutoAttemptAt;
    NSTimeInterval _lastForegroundAutoAt;
    /* v25（E）：一轮同步真正新增的记录数 + 本轮结束时刻。
       实测 21:47:31.8 与 21:47:33.4 各弹了一条「已下载到本地」——后台重连触发的一轮刚结束
       1.6s，连接后 3s 定时器又触发一轮（这轮设备里 0 条新记录），每次都发通知。
       修法：结束时刻记下来，自动触发在 45s 内直接跳过；且只有本轮**新增了记录**才发通知。 */
    NSUInteger _newRecordsThisRound;
    NSTimeInterval _lastSyncFinishedAt;
    /* 通知去重：同标题+同正文 90s 内只发一条（兜底，防不同触发路径重复）。 */
    NSTimeInterval _lastNotifyAt;
    NSString *_lastNotifyKey;
    BOOL _notificationsRequested;
    NSString *_credentialSource;
    /* 网络类型（「仅 Wi-Fi 上传」闸门用）：NWPathMonitor 持续更新 */
    nw_path_monitor_t _pathMonitor;  /* Network.framework C API（该 SDK 没有 ObjC NWPathMonitor 类） */
    dispatch_queue_t _pathQueue;
    BOOL _networkSatisfied;
    BOOL _networkIsWiFi;
    BOOL _networkIsCellular;
    BOOL _networkTypeKnown;
    BOOL _chargingFromRt;             /* sysFlag batteryState != 0（0xE4 的权威充电由引擎判） */
    int _lastCurStatusForAuto;        /* 录制结束沿用 */
    BOOL _observingForeground;
    BOOL _autoSyncSuppressed;         /* 「停止等待」：本轮不再自动触发 */
    NSUInteger _pendingIngestCount;   /* 已下完但还在 ingest/上传的文件数 */
    NSMutableSet<NSString *> *_uploadingRIDs;  /* 正在上传的 RID，防并发重复补传 */
    NSMutableSet<Uploader *> *_activeUploaders; /* 在飞的上传会话（「停止上传」要能 cancel） */
    BOOL _uploadCancelRequested;               /* 用户点了「停止上传」：不再排新 RID、不写失败态 */
    NSTimeInterval _lastPendingRetryAt;        /* 补传节流（秒） */
    BOOL _hasListedOnce;              /* 是否成功 LIST 过（区分空态文案） */
#if TARGET_OS_SIMULATOR
    id<Er1SyncTransport> _simTransport;   /* SimEr1Transport：模拟器真路径（er1_sim 设备模拟器） */
    NSTimer *_simTickTimer;
    BOOL _simReal;
    BOOL _simForceCellular;
    BOOL _simForceCharging;
    NSString *_simShotPhase;
    NSString *_lastShotMarker;
#endif
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _central = [[Er1Central alloc] init];
        _central.delegate = self;
        _periph = [[HrPeripheral alloc] init];
        _periph.delegate = self;
        _aligner = ia_new();
        _rpd = ecg_stream_new((uint32_t)kSampleRate);
        _csv = [[RrCsv alloc] init];
        _recentRR = [NSMutableArray arrayWithCapacity:8];
        _stats = [[BridgeStats alloc] init];
        _link = Er1LinkStateIdle;
        _linkText = @"未开始";
        _nameSubstring = @"ER1";
        _rrMode = YES;
        _contact = YES;
        _bridgeEnabled = [[NSUserDefaults standardUserDefaults] boolForKey:@"er1.hrsEnabled"];  /* 默认关，用户显式开启才持久化 */
        _syncPhase = @"idle";
        _syncProgress = -1;
        _lastCurStatusForAuto = -1;
        _uploadingRIDs = [NSMutableSet set];
        _cloudRecords = [NSMutableDictionary dictionary];
        _activeUploaders = [NSMutableSet set];
        [self loadSyncHistory];
        [self startNetworkMonitor];
#if DEBUG
        /* 自测（仅 Debug/模拟器）：ER1_SELFTEST_URL=1 时验证「测试连接」的 URL 拼接
           （v18 修的真机 bug），结果写日志，供截图/验收脚本 grep。 */
        if ([[NSProcessInfo processInfo].environment[@"ER1_SELFTEST_URL"] isEqualToString:@"1"]) {
            [self runURLSelfTest];
        }
#endif
#if TARGET_OS_SIMULATOR
        [self setupSimRealIfRequested];
#endif
        [[NSNotificationCenter defaultCenter] addObserver:self
                                                 selector:@selector(appDidBecomeActive:)
                                                     name:UIApplicationDidBecomeActiveNotification
                                                   object:nil];
        _observingForeground = YES;
        /* v33：回读/上传链路停用 —— 启动日志明确写一句，别让人以为同步没跑起来。 */
        if (kER1SyncDisabled) {
            [Log info:@"记录同步：已停用（v33 只保留 BLE 连接与实时数据，不做回读/上传）"];
        } else {
            [Log info:@"记录同步：数据源就绪（自动同步 %@，上次同步 %@）",
                        self.autoSyncEnabled ? @"开" : @"关", [self formattedLastSync]];
        }
    }
    return self;
}

- (void)dealloc {
    [_tickTimer invalidate];
    [_autoSyncTimer invalidate];
    nw_path_monitor_cancel(_pathMonitor);
    if (_observingForeground) {
        [[NSNotificationCenter defaultCenter] removeObserver:self];
    }
    /* 适配层只弱引用 self，但 central 的 block 会强持有它需要的东西；显式断开更稳。
       注意：block 里捕获的是 weak adapter，所以这里清掉只是省一次空调用。 */
    _central.rawNotifyHandler = nil;
    _central.heartbeatHandler = nil;
    if (_aligner != NULL) {
        ia_free(_aligner);
        _aligner = NULL;
    }
    if (_rpd != NULL) {
        ecg_stream_free(_rpd);
        _rpd = NULL;
    }
}

#pragma mark - 生命周期

#pragma mark - Rust 核：NN 窗口与 HRV 指标

/* 为什么要这一层：`time_domain` 要求入参「已按 NN 过滤」，而实时路径原先只有
   范围门控（handleRr: 里的 300–2000 ms），没有中位数准则、没有保留率/平稳性判定、
   最少只要 10 拍就报 SDNN。实测写进 HealthKit 的 SDNN 有 7.53% 超过 150 ms
   （p95 161 ms，最大 258 ms），而本人静息值应在 60–70 ms。

   现在筛选全部交给 Rust 的 ecg_time_domain_gated（ecg-core::nn），与离线管线
   共用同一份实现 —— 各宿主各写一遍是这类缺陷的根源。 */
- (void)nnReset {
    [_nn removeAllObjects];
    [_nnAt removeAllObjects];
}

- (void)nnAdd:(double)rrMs at:(NSDate *)when {
    if (!isfinite(rrMs) || rrMs <= 0.0) {
        return;
    }
    if (_nn == nil) {
        _nn = [NSMutableArray arrayWithCapacity:256];
        _nnAt = [NSMutableArray arrayWithCapacity:256];
    }
    NSDate *t = when ?: [NSDate date];
    [_nn addObject:@(rrMs)];
    [_nnAt addObject:t];
    while (_nnAt.count > 0 && [t timeIntervalSinceDate:_nnAt.firstObject] > kHrvKeepSec) {
        [_nn removeObjectAtIndex:0];
        [_nnAt removeObjectAtIndex:0];
    }
}

/* 最近 kHrvWindowSec 秒的 RR → Rust 门控 → 时域指标。
   门控拒绝时 FFI 把整个结构体写 0（含 n_nn），所以 `n_nn > 0` 就是「本窗可用」，
   调用方据此决定要不要写 HealthKit。 */
- (EcgTimeDomain)timeDomain {
    NSUInteger cap = _nn.count;
    NSUInteger n = 0;
    double *buf = NULL;
    if (cap > 0) {
        buf = (double *)malloc(sizeof(double) * cap);
        if (buf != NULL) {
            NSDate *now = [NSDate date];
            for (NSUInteger i = 0; i < cap; i++) {
                if ([now timeIntervalSinceDate:_nnAt[i]] > kHrvWindowSec) {
                    continue; /* 超出 1 分钟窗口 */
                }
                buf[n++] = _nn[i].doubleValue;
            }
        }
    }
    EcgTimeDomain td;
    memset(&td, 0, sizeof(td));
    ecg_time_domain_gated(buf, n, &td);
    free(buf);
    return td;
}

- (void)start {
    if (_running) {
        return;
    }
    _running = YES;
    _startAt = CACurrentMediaTime();
    /* 用启动时刻初始化两个"最后正常"时间戳：降级判据从 0 开始计时
       （否则第一块数据到来时会立刻误判成降级） */
    _lastGoodWave = _startAt;
    _lastPeak = _startAt;
    _lastHrOnlySent = 0;
    _lastStatLog = 0;
    _hrEma = 0;
    _lastHr = 0;
    _lastRrMs = 0;
    _lastFlags = 0;
    _nativeHr = 0;
    _battery = 0;
    _contact = YES;
    _rrMode = YES;
    _stats = [[BridgeStats alloc] init];
    [_recentRR removeAllObjects];
    [self nnReset];
    /* 新的检测器/对齐器：避免上一次会话的相位污染 */
    if (_aligner != NULL) {
        ia_free(_aligner);
    }
    _aligner = ia_new();
    if (_rpd != NULL) {
        ecg_stream_free(_rpd);
    }
    _rpd = ecg_stream_new((uint32_t)kSampleRate);
    [_csv openNew];
    _sessionStart = [NSDate date];
    _lastSdnnWrite = 0;
    [[HealthKitWriter shared] requestAuthorizationWithCompletion:^(BOOL granted, NSError *err) {
        if (granted) {
            [Log info:@"HealthKit：已获得写入授权（HR / SDNN / 心跳序列）"];
        } else {
            [Log warn:@"HealthKit：未授权或不可用（数据只写 CSV）：%@",
                        err.localizedDescription ?: @"-"];
        }
    }];

    /* 对外广播可以单独关掉（只写 CSV / Health）；真机管线始终走 */
    if (self.bridgeEnabled) {
        [_periph start];
    }

    _central.nameSubstring = self.nameSubstring;
    [_central start];
    [Log info:@"桥：启动（真机模式，名字匹配 \"%@\"）", self.nameSubstring];

    __weak typeof(self) weakSelf = self;
    _tickTimer = [NSTimer scheduledTimerWithTimeInterval:1.0
                                                 repeats:YES
                                                   block:^(NSTimer *_Nonnull t) {
        __strong typeof(weakSelf) self_ = weakSelf;
        [self_ tick];
    }];
    [self notifyDelegate];
}

- (void)stop {
    if (!_running) {
        return;
    }
    _running = NO;
    [_tickTimer invalidate];
    _tickTimer = nil;
    [_central stop];
    [_periph stop];
    [_csv closeFile];
    [[HealthKitWriter shared] flush];
    _link = Er1LinkStateIdle;
    _linkText = @"未开始";
    _rrMode = YES;
    [self logStat];
    [Log info:@"桥：已停止"];
    [self notifyDelegate];
}

- (void)reconnectNow {
    if (!_running) {
        return;
    }
    [_central reconnectNow];
}

#pragma mark - 配置

- (void)setNameSubstring:(NSString *)nameSubstring {
    NSString *s = [nameSubstring
        stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (s.length == 0) {
        s = @"ER1";
    }
    _nameSubstring = [s copy];
    _central.nameSubstring = _nameSubstring;
}

- (void)setBridgeEnabled:(BOOL)bridgeEnabled {
    if (_bridgeEnabled == bridgeEnabled) {
        return;
    }
    _bridgeEnabled = bridgeEnabled;
    [[NSUserDefaults standardUserDefaults] setBool:bridgeEnabled forKey:@"er1.hrsEnabled"];
    [[NSUserDefaults standardUserDefaults] synchronize];
    [Log info:@"对外广播 → %@", bridgeEnabled ? @"开" : @"关（只写 CSV/Health）"];
    if (!_running) {
        return;
    }
    if (bridgeEnabled) {
        [_periph start];
    } else {
        [_periph stop];
    }
}

#pragma mark - 读取属性

- (BOOL)isRunning {
    return _running;
}

- (BridgeStats *)stats {
    return _stats;
}

- (int)lastHr {
    return _lastHr;
}

- (double)lastRrMs {
    return _lastRrMs;
}

- (NSArray<NSNumber *> *)recentRR {
    return [_recentRR copy];
}

- (double)rmssd {
    return [self timeDomain].rmssd_ms;
}

- (double)sdnn {
    return [self timeDomain].sdnn_ms;
}

- (int)rrCount {
    /* 当前 1 分钟窗口里通过 NN 筛选的拍数（窗口未通过门控时为 0，UI 显示 —） */
    return (int)[self timeDomain].n_nn;
}

- (int)battery {
    return _battery;
}

- (NSUInteger)subscriberCount {
    return _periph.subscriberCount;
}

- (int)lastFlags {
    return _lastFlags;
}

- (BOOL)contact {
    return _contact;
}

- (int)curStatus {
    return _curStatus;
}

/* 见 BridgeController.h 里 BridgeLeadState 的口径说明：只用 curStatus，不看 sysFlag 的位。 */
- (BridgeLeadState)leadState {
    if (_stats.chunks == 0) {
        return BridgeLeadUnknown; /* 还没收到任何 RT_DATA，curStatus 无意义 */
    }
    switch (_curStatus) {
        case 1: /* 测量准备 */
        case 2: /* 记录中 */
        case 6: /* 复测 */
            return BridgeLeadMeasuring;
        case 7: /* 导联脱落 */
            return BridgeLeadOff;
        case 0: /* 空闲待机（官方定义含导联脱落） */
            return BridgeLeadIdle;
        default: /* 3 分析存储 / 4 已存储 / 5 <30s 未保存：测量后的收尾状态 */
            return BridgeLeadFinishing;
    }
}

- (NSString *)leadText {
    switch (self.leadState) {
        case BridgeLeadMeasuring:
            return @"正常（测量中）";
        case BridgeLeadOff:
            return @"脱落（设备报 lead off）";
        case BridgeLeadIdle:
            return @"未在测量（空闲待机＝未贴合）";
        case BridgeLeadFinishing:
            return @"未在测量（收尾中）";
        default:
            return @"—";
    }
}

- (double)uptime {
    return _running ? (CACurrentMediaTime() - _startAt) : 0.0;
}

- (NSString *)csvPath {
    return _csv.filePath ?: @"";
}

- (BridgeMode)mode {
    if (!_running) {
        return BridgeModeIdle;
    }
    switch (_link) {
        case Er1LinkStateScanning:
            return BridgeModeScanning;
        case Er1LinkStateConnecting:
            return BridgeModeConnecting;
        case Er1LinkStateBackoff:
            return BridgeModeReconnecting;
        case Er1LinkStateUnavailable:
            return BridgeModeError;
        case Er1LinkStateConnected: {
            /* curStatus 为准：设备没在测量时不要谎报「降级(仅 HR)」 */
            BridgeLeadState lead = self.leadState;
            if (lead == BridgeLeadIdle || lead == BridgeLeadFinishing ||
                lead == BridgeLeadOff) {
                return BridgeModeNotMeasuring;
            }
            return _rrMode ? BridgeModeStreaming : BridgeModeDegraded;
        }
        case Er1LinkStateIdle:
        default:
            return BridgeModeIdle;
    }
}

- (NSString *)modeText {
    switch (self.mode) {
        case BridgeModeScanning:
            return @"扫描中";
        case BridgeModeConnecting:
            return @"连接中";
        case BridgeModeStreaming:
            return @"桥接中(RR)";
        case BridgeModeDegraded:
            return @"降级(仅 HR)";
        case BridgeModeReconnecting:
            return @"重连中";
        case BridgeModeError:
            return @"错误";
        case BridgeModeNotMeasuring:
            return @"未在测量";
        case BridgeModeIdle:
        default:
            return @"未开始";
    }
}

- (NSString *)deviceText {
    if (_deviceName.length > 0 && _link == Er1LinkStateConnected) {
        return [NSString stringWithFormat:@"ER1：%@", _deviceName];
    }
    return @"ER1：未连接";
}

#pragma mark - 数据处理

- (void)consumeChunk:(Er1RtParam)param
                wave:(const float *)mv
               count:(int)n
             invalid:(int)nInvalid {
    if (!_running) {
        return;
    }
    _stats.chunks++;
    _battery = (int)param.battery;
    _curStatus = (int)param.cur_status;
    {
        /* curStatus 为准（2026-11-01）：离开「测量中」就把 HRV 窗口清掉，
           否则重新贴合后「贴合前 + 贴合后的 RR」会落在同一个 1 分钟窗里算 SDNN，
           那是两段不同的生理状态，混算没有意义。 */
        BOOL wasMeasuring = (_lastLeadState == BridgeLeadMeasuring);
        _contact = param.contact_ok ? YES : NO;
        BridgeLeadState lead = self.leadState;
        if (wasMeasuring && lead != BridgeLeadMeasuring) {
            [self nnReset];
            [Log info:@"离开测量中（curStatus=%d %@）：清空 HRV 窗口", _curStatus,
                        self.leadText];
        }
        _lastLeadState = lead;
    }
    if (param.hr > 0) {
        _lastHr = (int)param.hr;
    }
    [self syncStats];

    NSTimeInterval now = CACurrentMediaTime();
    BOOL waveOk = NO;
    int usable = 0;

    if (n > 0 && mv != NULL) {
        const float *out = NULL;
        int gap = 0;
        int got = ia_push(_aligner, param.first_index, mv, n, &out, &gap);
        if (gap) {
            ecg_stream_mark_gap(_rpd);
            _sessionStart = [NSDate date]; /* 峰序号从 0 重算，HealthKit 时间基准同步重置 */
            _stats.waveGaps++;
            [Log debug:@"波形缺口/断点（first_index=%u），重置 R 峰基准",
                        (unsigned)param.first_index];
        }
        if (got < 0) {
            _stats.droppedChunks++;
            [Log debug:@"整块重复/无效，丢弃（first_index=%u）", (unsigned)param.first_index];
        } else if (got > 0 && out != NULL) {
            int cap = (int)(sizeof(_work) / sizeof(_work[0]));
            int cnt = got < cap ? got : cap;
            int nan = 0;
            int i;
            for (i = 0; i < cnt; i++) {
                float v = out[i];
                _work[i] = v;
                if (!isfinite(v)) {
                    nan++;
                }
            }
            if (cnt > 0 && (double)nan / (double)cnt > kMaxNanFraction) {
                _stats.droppedChunks++;
                if (_loggedNoWave % 20 == 0) {
                    [Log debug:@"本块无效样本 %d/%d（>%.0f%%），按无波形处理", nan, cnt,
                                kMaxNanFraction * 100.0];
                }
                _loggedNoWave++;
            } else {
                /* NaN 线性插值（对齐 bridge/er1_central.py sanitize_samples） */
                if (nan > 0) {
                    int prev = -1;
                    for (i = 0; i < cnt; i++) {
                        if (!isfinite(_work[i])) {
                            int next = i + 1;
                            while (next < cnt && !isfinite(_work[next])) {
                                next++;
                            }
                            float a = (prev >= 0) ? _work[prev] : (next < cnt ? _work[next] : 0.0f);
                            float b = (next < cnt) ? _work[next] : a;
                            int span = next - prev;
                            float step = (span > 0) ? (b - a) / (float)span : 0.0f;
                            _work[i] = a + step * (float)(i - prev);
                        } else {
                            prev = i;
                        }
                    }
                }
                usable = cnt;
                /* curStatus 为准（2026-11-01 改）：只有 1/2/6「真的在测量」才把波形喂给检测器。
                   原来用 contact_ok（!bad && !poor && cur!=7），但设备空闲待机报的是
                   curStatus=0 而不是 7，bad/poor 也都是 0 ⇒ 没贴合时也当成正常处理。 */
                waveOk = (self.leadState == BridgeLeadMeasuring);
            }
        }
    }
    (void)nInvalid;

    if (waveOk && usable > 0) {
        _lastGoodWave = now;
        _stats.waveSamples += (unsigned long long)usable;
        ecg_stream_push(_rpd, _work, (size_t)usable);
        {
            /* Rust 侧一次可能吐出多条 RR（块内多个峰），逐条走原来的回调逻辑 */
            EcgBeat beats[16];
            for (;;) {
                int32_t nb = ecg_stream_take_beats(_rpd, beats, 16);
                if (nb <= 0) {
                    break;
                }
                for (int32_t bi = 0; bi < nb; bi++) {
                    bridge_rr_cb((__bridge void *)self, beats[bi].rr_ms,
                                 (long)beats[bi].peak_sample_index, beats[bi].hr_bpm);
                }
                if (nb < 16) {
                    break;
                }
            }
        }
    } else if (n > 0 && !param.contact_ok) {
        if (_loggedNoWave % 20 == 0) {
            [Log debug:@"设备报接触不良（sysFlag=0x%02X curStatus=%u），本块不用于 RR",
                        (unsigned)param.sys_flag, (unsigned)param.cur_status];
        }
        _loggedNoWave++;
    }

    [self updateMode:now];
    if (!_rrMode) {
        [self maybeSendHrOnly:param now:now];
    }
}

/* core 的 RR 回调（C 函数指针） */
static void bridge_rr_cb(void *ud, double rr_ms, long peak_index, double hr_bpm) {
    BridgeController *c = (__bridge BridgeController *)ud;
    [c handleRr:rr_ms peakIndex:peak_index hrBpm:hr_bpm];
}

- (void)handleRr:(double)rrMs peakIndex:(long)peakIndex hrBpm:(double)hrBpm {
    if (!_running) {
        return;
    }
    if (!(rrMs >= kMinRrMs && rrMs <= kMaxRrMs)) {
        return; /* 生理范围外：噪声 */
    }
    /* 关键门控（SPEC §4.2）：纯噪声下流式检测器仍会出假峰，宁可只发 HR-only
       也不发假 RR。门控为假时不更新 _lastPeak ⇒ 5 s 后自动进入降级。 */
    if (ecg_stream_signal_usable(_rpd) == 0) {
        _stats.rrGated++;
        [Log debug:@"信号不可用（Rust 噪声门控=0），本拍 RR 不广播：%.0f ms", rrMs];
        return;
    }
    int hr = (int)lround(hrBpm > 0.0 ? hrBpm : 60000.0 / rrMs);
    if (hr < 20) {
        hr = 20;
    }
    if (hr > 250) {
        hr = 250;
    }
    /* HRS flags 的 contact 位：以 curStatus 为准（真在测量才算有接触） */
    BOOL contact = (self.leadState == BridgeLeadMeasuring);
    int flags = contact ? 0x16 : 0x14;
    NSTimeInterval now = CACurrentMediaTime();

    BOOL sent = NO;
    if (self.bridgeEnabled) {
        sent = [_periph notifyHr:hr rrMs:rrMs hasRR:YES contact:contact];
    }
    if (sent) {
        _stats.rrNotified++;
    }
    _stats.peaks++;
    _lastHr = hr;
    _lastRrMs = rrMs;
    _lastFlags = _periph.lastFlags;
    _lastPeak = now;

    [_recentRR addObject:@(rrMs)];
    while (_recentRR.count > 5) {
        [_recentRR removeObjectAtIndex:0];
    }
    [self nnAdd:rrMs at:[NSDate date]];
    [self healthKitAddRR:rrMs peakIndex:peakIndex hr:hr];

    long long unixMs = (long long)([[NSDate date] timeIntervalSince1970] * 1000.0);
    [_csv appendTMs:(now - _startAt) * 1000.0
             unixMs:unixMs
               rrMs:rrMs
                 hr:hr
            contact:contact
              flags:flags
          peakIndex:peakIndex];

    [Log telemetry:@"RR %.1f %d %d", rrMs, hr, contact ? 1 : 0];
    [Log debug:@"RR %.1f ms HR %d peak=%ld flags=0x%02X 发出=%d", rrMs, hr, peakIndex, flags,
                sent ? 1 : 0];
    [self notifyDelegate];
}

- (void)maybeSendHrOnly:(Er1RtParam)param now:(NSTimeInterval)now {
    if (!self.bridgeEnabled) {
        return;
    }
    if (now - _lastHrOnlySent < kHrOnlyInterval) {
        return;
    }
    int hr = [self smoothHr:(int)param.hr];
    if (hr <= 0) {
        return;
    }
    _lastHrOnlySent = now;
    /* HRS flags 的 contact 位：以 curStatus 为准（真在测量才算有接触） */
    BOOL contact = (self.leadState == BridgeLeadMeasuring);
    BOOL sent = [_periph notifyHr:hr rrMs:0 hasRR:NO contact:contact];
    if (sent) {
        _stats.hrOnlyNotified++;
    }
    _lastFlags = _periph.lastFlags;
    [Log debug:@"HR-only 包 HR=%d contact=%d", hr, contact ? 1 : 0];
}

- (int)smoothHr:(int)hr {
    if (hr <= 0) {
        int v = (int)lround(_hrEma);
        return v > 0 ? v : 0;
    }
    if (_hrEma <= 0) {
        _hrEma = hr;
    } else {
        _hrEma = (int)lround(0.4 * (double)hr + 0.6 * (double)_hrEma);
    }
    return _hrEma;
}

#pragma mark - 模式判定

- (void)updateMode:(NSTimeInterval)now {
    if (_stats.chunks == 0) {
        return; /* 还没有数据：保持 startup 状态，不要一上来就喊降级 */
    }
    double waveAge = _lastGoodWave > 0 ? (now - _lastGoodWave) : INFINITY;
    double peakAge = _lastPeak > 0 ? (now - _lastPeak) : INFINITY;
    BOOL degraded = (waveAge > kWaveTimeout) || (peakAge > kNoPeakTimeout);
    if (!degraded) {
        if (!_rrMode) {
            _rrMode = YES;
            [Log info:@"恢复 RR 广播（波形与 R 峰都正常）"];
            [self notifyDelegate];
        }
        return;
    }
    if (_rrMode) {
        _rrMode = NO;
        [Log warn:@"进入 HR-only 降级（wave_age=%.1fs peak_age=%.1fs）",
                    isfinite(waveAge) ? waveAge : -1.0, isfinite(peakAge) ? peakAge : -1.0];
        [self notifyDelegate];
    }
}

#pragma mark - 统计 / 日志

- (void)syncStats {
    _stats.crcErrors = [_central crcErrors];
    _stats.reconnects = [_central reconnects];
    _stats.maxNotifyLength = [_central maxNotifyLength];
    _stats.partialBytes = [_central partialBytes];
    _stats.notifyDrops = [_periph drops];
    _stats.notifyErrors = [_periph errors];
}

- (void)logStat {
    [self syncStats];
    NSString *line = [NSString stringWithFormat:
                                   @"STAT 模式=%@ 块=%llu 波形=%llu R峰=%llu RR=%llu "
                                   @"HRonly=%llu RR门控=%llu 缺口=%llu 丢块=%llu 重连=%llu "
                                   @"CRC=%u maxNotify=%lu partial=%u | HR=%d RR=%.0f RRn=%d 电量=%d%% "
                                   @"curStatus=%d 导联=%@",
                                   self.modeText, _stats.chunks, _stats.waveSamples,
                                   _stats.peaks, _stats.rrNotified, _stats.hrOnlyNotified,
                                   _stats.rrGated, _stats.waveGaps, _stats.droppedChunks,
                                   _stats.reconnects, _stats.crcErrors,
                                   (unsigned long)_stats.maxNotifyLength,
                                   _stats.partialBytes, _lastHr, _lastRrMs,
                                   (int)[self timeDomain].n_nn, _battery, _curStatus,
                                   self.leadText];
    [Log info:@"%@", line];
    [Log telemetry:@"%@", line];
}

#pragma mark - HealthKit 搬运

- (void)healthKitAddRR:(double)rrMs peakIndex:(long)peakIndex hr:(double)hrBpm {
    NSDate *base = _sessionStart;
    if (base == nil || !isfinite(rrMs) || !isfinite(hrBpm)) {
        return;
    }
    NSDate *date = [base dateByAddingTimeInterval:(double)peakIndex / (double)kSampleRate];
    [[HealthKitWriter shared] addBeatWithRR:rrMs hr:hrBpm date:date nnValid:YES];
}

- (void)flushSDNNIfNeeded {
    NSTimeInterval now = CACurrentMediaTime();
    if (_lastSdnnWrite == 0) {
        _lastSdnnWrite = now;
        return;
    }
    if (now - _lastSdnnWrite < 300.0) {
        return;
    }
    _lastSdnnWrite = now;
    /* 门控在 Rust 里做：拍数不足 45、伪迹过多、或心率在窗口内走趋势时，n_nn 会是 0。
       宁可这一轮不写，也不要把十几拍算出来的 SDNN 塞进健康。 */
    EcgTimeDomain td = [self timeDomain];
    if (td.n_nn == 0) {
        [Log debug:@"HealthKit：本轮跳过 SDNN（1 分钟窗口未通过 NN 门控）"];
        return;
    }
    if (!isfinite(td.sdnn_ms) || td.sdnn_ms <= 0.0) {
        return;
    }
    [[HealthKitWriter shared] addSDNN:td.sdnn_ms
                                 date:[NSDate date]
                              nnCount:(NSInteger)td.n_nn];
    [Log info:@"HealthKit：写入 SDNN %.1f ms（1 分钟窗口 NN=%u，RMSSD=%.1f）",
                td.sdnn_ms, td.n_nn, td.rmssd_ms];
}

- (void)tick {
    if (!_running) {
        return;
    }
    NSTimeInterval now = CACurrentMediaTime();
    [self updateMode:now];
    [self flushSDNNIfNeeded];
    if (now - _lastStatLog >= 5.0) {
        _lastStatLog = now;
        [self logStat];
    }
    [self notifyDelegate];
}

- (void)notifyDelegate {
    if ([self.delegate respondsToSelector:@selector(bridgeDidUpdate:)]) {
        [self.delegate bridgeDidUpdate:self];
    }
}

#pragma mark - Er1CentralDelegate

- (void)er1Central:(Er1Central *)c stateChanged:(Er1LinkState)state text:(NSString *)text {
    _link = state;
    _linkText = text;
    if (state == Er1LinkStateConnected) {
        _contact = YES;
    }
    [self notifyDelegate];
}

- (void)er1Central:(Er1Central *)c connected:(NSString *)deviceName {
    _deviceName = [deviceName copy];
    _link = Er1LinkStateConnected;
    [Log info:@"桥：ER1 已连接（%@）", deviceName];
    [self notifyDelegate];
    /* v33：连接成功后不再 LIST、不再排自动回读（kER1SyncDisabled）。
       连接动作本身完全不动 —— 实时数据链路要立刻可用。 */
}

- (void)er1Central:(Er1Central *)c disconnected:(NSString *)reason {
    _deviceName = nil;
    _lastGoodWave = 0;
    _lastPeak = 0;
    if (_aligner != NULL) {
        ia_free(_aligner);
    }
    _aligner = ia_new();
    if (_rpd != NULL) {
        ecg_stream_free(_rpd);
    }
    _rpd = ecg_stream_new((uint32_t)kSampleRate);
    _rrMode = YES;
    [Log warn:@"桥：ER1 断开（%@），重建检测器", reason];
    [self notifyDelegate];
}

- (void)er1Central:(Er1Central *)c
             chunk:(Er1RtParam)param
              wave:(const float *)mv
             count:(int)n
           invalid:(int)nInvalid {
    /* 产品层闸门用到的两个信号（0x03 RT param）：
       * batteryState(bit6-7) != 0 → 充电/线缆占用（0xE4 的权威判定在引擎里）
       * curStatus == 2 → 录制中；
       v33：这两个信号只保留给状态显示（deviceCardInfo / leadText），
       不再触发任何自动回读 —— 充电结束 / 录音结束的 scheduleAutoSyncAfter 已删除。 */
    BOOL charging = (param.battery_state != 0);
#if TARGET_OS_SIMULATOR
    if (_simForceCharging) charging = YES;
#endif
    if (charging != _chargingFromRt) {
        _chargingFromRt = charging;
    }
    int cur = (int)param.cur_status;
    _lastCurStatusForAuto = cur;
    [self consumeChunk:param wave:mv count:n invalid:nInvalid];
}

- (void)er1Central:(Er1Central *)c nativeHr:(int)hr {
    _nativeHr = hr;
    [Log debug:@"ER1 原生 HR（0x2A37，仅对照）=%d", hr];
}

#pragma mark - HrPeripheralDelegate

- (void)hrPeripheral:(HrPeripheral *)p stateChanged:(HrPeripheralState)state text:(NSString *)text {
    [Log info:@"peripheral 状态：%@（%@）",
                text, state == HrPeripheralStateAdvertising ? @"广播中" : @"未广播"];
    [self notifyDelegate];
}

- (void)hrPeripheral:(HrPeripheral *)p subscribersChanged:(NSUInteger)count {
    [Log info:@"peripheral：订阅者数量 = %lu", (unsigned long)count];
    [self notifyDelegate];
}

#pragma mark - #40 文件回读（ER1 → .dat → ingest → 上传）

/* 上传用 background URLSession 的 identifier（AppDelegate 的后台事件转发按它匹配） */
static NSString *const kFileSyncUploaderSessionId = @"com.mgt.er1rrbridge.uploader";
/* Worker 基地址从 Info.plist 读（可选键；没配就只落盘不上传，绝不假装成功） */
static NSString *const kFileSyncWorkerBaseURLKey = @"ER1WorkerBaseURL";

- (void)setupFileSyncIfNeeded {
    if (_fileSyncAdapter != nil) {
        return;
    }
    NSError *storeErr = nil;
    SyncStore *store = [SyncStore defaultStoreWithError:&storeErr];
    if (store == nil) {
        [Log warn:@"文件同步：SyncStore 初始化失败（%@），同步不可用", storeErr.localizedDescription];
        return;
    }
    Er1FileSyncAdapter *adapter = [[Er1FileSyncAdapter alloc] initWithStore:store];
    /* 关键：transport 直接用 Er1Central —— 回读复用同一条 BLE 连接（它已实现
       Er1SyncTransport：写帧 / 连接态 / 暂停 0x03）。 */
#if TARGET_OS_SIMULATOR
    adapter.transport = _simReal ? _simTransport : _central;
#else
    adapter.transport = _central;
#endif

    __weak typeof(self) weakSelf = self;
    __weak typeof(adapter) weakAdapter = adapter;
    /* notify 原始字节 → 引擎拆包器；看门狗 1 Hz → er1_sync_tick */
#if TARGET_OS_SIMULATOR
    if (_simReal) {
        /* 模拟器真路径：er1_sim 的响应字节直接喂给同一个适配器/引擎 */
        ((SimEr1Transport *)_simTransport).notifyHandler = ^(NSData *data) {
            [weakAdapter feedNotifyBytes:data];
        };
    } else
#endif
    {
        _central.rawNotifyHandler = ^(NSData *data) {
            [weakAdapter feedNotifyBytes:data];
        };
        _central.heartbeatHandler = ^{
            [weakAdapter tick];
        };
    }
    adapter.logHandler = ^(NSString *msg) {
        [Log info:@"文件同步：%@", msg];
    };
    /* 状态机事件 → UI 的 phase/进度/当前文件；清单列表也从适配器快照拿。 */
    adapter.eventHandler = ^(NSDictionary<NSString *, id> *ev) {
        __strong typeof(weakSelf) self_ = weakSelf;
        if (self_ == nil) return;
        [self_ handleAdapterEvent:ev];
    };
    adapter.fileDoneHandler = ^(NSString *name, NSString *datPath) {
        __strong typeof(weakSelf) self_ = weakSelf;
        [self_ handleSyncedFile:name datPath:datPath];
    };
    adapter.finishHandler = ^(Er1FileSyncAdapterState state, NSString *err) {
        __strong typeof(weakSelf) self_ = weakSelf;
        if (self_ == nil) return;
        [self_ handleAdapterFinish:state errorText:err];
    };

    _syncStore = store;
    _fileSyncAdapter = adapter;
    [Log info:@"文件同步：适配层就绪（目录 %@）", store.rootDir];
}

- (void)startFileSync {
    // 兼容入口（旧调用点/测试）：等价于手动同步
    [self syncNowManual];
}

- (void)stopFileSync {
    [self cancelSyncOnly];
}

- (NSDictionary<NSString *, id> *)fileSyncStatus {
    if (_fileSyncAdapter == nil) {
        return nil;
    }
    NSMutableDictionary *d = [[_fileSyncAdapter statusJSON] mutableCopy];
    d[@"link"] = _linkText ?: @"?";
    d[@"polling_paused"] = @(_central.pollingPaused);
    return d;
}

/** 一个 .dat 落盘并通过 CRC 后：ingest（Rust FFI）→ 可选上传。 */
- (void)handleSyncedFile:(NSString *)name datPath:(NSString *)datPath {
    if (datPath.length == 0 || name.length == 0) {
        return;
    }
    _pendingIngestCount += 1;
    _syncPhase = @"ingesting";
    _syncDetail = [NSString stringWithFormat:@"解析心电数据…（%@）", name];
    _syncProgress = -1;
    [self notifyDelegate];
    NSString *artifactsDir =
        [_syncStore.rootDir stringByAppendingPathComponent:[NSString stringWithFormat:@"ingest/%@", name]];
    IngestRunner *runner = [[IngestRunner alloc] initWithOutDir:artifactsDir];
    __weak typeof(self) weakSelf = self;
    [runner ingestDatAtPath:datPath
                        rid:name
                 completion:^(NSDictionary<NSString *, id> *manifest, NSError *error) {
                     __strong typeof(weakSelf) self_ = weakSelf;
                     if (manifest == nil) {
                         [Log warn:@"入库失败 %@：%@（产物目录 %@）", name, error.localizedDescription,
                                     artifactsDir];
                         if (self_ != nil) {
                             self_->_pendingIngestCount = self_->_pendingIngestCount > 0
                                                              ? self_->_pendingIngestCount - 1
                                                              : 0;
                             [self_ notifyDelegate];
                         }
                         return;
                     }
                     [Log info:@"入库完成 %@：6 产物 %@ B → %@", name, manifest[@"total_bytes"], artifactsDir];
                     if (self_ == nil) return;
                     NSDictionary *datAttrs = [[NSFileManager defaultManager]
                         attributesOfItemAtPath:datPath
                                          error:NULL];
                     unsigned long long bytes = [datAttrs[NSFileSize] unsignedLongLongValue];
                     NSMutableDictionary *fields = [NSMutableDictionary dictionary];
                     fields[@"bytes"] = @(bytes);
                     fields[@"durationH"] = @((double)(bytes > 30 ? bytes - 30 : bytes) / 125.0 / 3600.0);
                     fields[@"completedAt"] = @([[NSDate date] timeIntervalSince1970]);
                     fields[@"status"] = @"synced";
                     [self_ updateHistoryForRID:name fields:fields];
                     /* manifest 落一份到产物目录（诊断/复核用，与 mule 的 manifest.json 同格式） */
                     NSString *manifestPath = [artifactsDir stringByAppendingPathComponent:@"manifest.json"];
                     NSData *manifestJSON = [NSJSONSerialization dataWithJSONObject:manifest
                                                                            options:NSJSONWritingPrettyPrinted
                                                                              error:NULL];
                     if (manifestJSON != nil) [manifestJSON writeToFile:manifestPath atomically:YES];
                     /* 产物/uploaded.json 都是健康数据：逐项排除 iCloud 备份 */
                     [SyncStore excludeTreeFromBackup:artifactsDir];
                     /* v18（UX v5）：关掉「同步后自动上传」时**不上传**，记录停在「未上传」，
                        由记录页的「上传」按钮手动触发。 */
                     if (self_.autoUploadAfterSync && !self_->_uploadCancelRequested) {
                         [self_ uploadManifest:manifest artifactsDir:artifactsDir rid:name];
                     } else {
                         [Log info:@"记录同步：%@ 已入库，按设置停在「未上传」（同步后自动上传=关）", name];
                         [self_ notifyDelegate];
                     }
                 }];
}

/** 上传：Worker 地址从 Info.plist 读、Access Service Token 从 Keychain 读。缺任一项只记日志。 */
/** 上传：Worker 地址（UserDefaults 覆盖 Info.plist）、Access Token（Keychain/一次性导入）。
 *  缺任一项 → 产物留本地并记 failed 历史（下次触发只补传），绝不假装成功。 */
- (void)uploadManifest:(NSDictionary<NSString *, id> *)manifest
          artifactsDir:(NSString *)artifactsDir
                   rid:(NSString *)rid {
    if (rid.length == 0) return;
    if ([_uploadingRIDs containsObject:rid]) return;   /* 已有同 RID 上传在飞 */
    [_uploadingRIDs addObject:rid];
    NSString *base = self.workerBaseURL;
    if (base.length == 0) {
        [Log warn:@"记录同步：未配置 Worker 地址，%@ 的产物留本地：%@", rid, artifactsDir];
        [_uploadingRIDs removeObject:rid];
        [self updateHistoryForRID:rid
                           fields:@{@"status" : @"failed",
                                    @"lastError" : @"还没有填写 Worker 地址"}];
        [self notifyDelegate];
        return;
    }
    NSError *credErr = nil;
    NSString *source = nil;
    UploaderCredentials *cred = [UploaderCredentials loadOrImportOnceFromDirectory:_syncStore.rootDir
                                                                           source:&source
                                                                            error:&credErr];
    if (cred == nil) {
        [Log warn:@"记录同步：没有 Access Service Token（%@），%@ 留本地", credErr.localizedDescription, rid];
        [_uploadingRIDs removeObject:rid];
        [self updateHistoryForRID:rid
                           fields:@{@"status" : @"failed",
                                    @"lastError" : @"还没有填写 Access Token"}];
        [self notifyDelegate];
        return;
    }
    _credentialSource = source;
    [Log info:@"记录同步：Access Token 来源 %@", source ?: @"?"];
    /* 「仅 Wi-Fi 上传」硬闸门：蜂窝/未知网络 → 不上传，产物留本地等待 Wi-Fi。 */
    NSString *netReason = nil;
    if (![self networkAllowsUploadWithReason:&netReason]) {
        [Log info:@"记录同步：%@ 暂不上传（%@）", rid, netReason ?: @"网络不允许"];
        _syncPhase = @"waiting_wifi";
        _syncDetail = netReason ?: @"等待 Wi-Fi";
        _uploadErrorText = netReason;
        [_uploadingRIDs removeObject:rid];
        [self updateHistoryForRID:rid
                           fields:@{@"status" : @"waiting_wifi",
                                    @"lastError" : netReason ?: @"等待 Wi-Fi"}];
        [self notifyDelegate];
        return;
    }
    NSURLSessionConfiguration *cfg =
        [Uploader backgroundSessionConfigurationWithIdentifier:kFileSyncUploaderSessionId];
    Uploader *uploader = [[Uploader alloc] initWithBaseURL:[NSURL URLWithString:base] configuration:cfg];
    uploader.credentials = cred;
    [_activeUploaders addObject:uploader]; /* 记录页「停止上传」要能 cancel 它 */
    uploader.logHandler = ^(NSString *msg) {
        [Log info:@"上传：%@", msg];
    };
    __weak typeof(self) weakSelf = self;
    uploader.progressHandler = ^(NSUInteger done, NSUInteger total, NSString *key) {
        __strong typeof(weakSelf) self_ = weakSelf;
        if (self_ == nil) return;
        self_->_uploadCurrentRID = rid;
        self_->_uploadDoneCount = done;
        self_->_uploadTotalCount = total;
        self_->_uploadPhaseText = [NSString stringWithFormat:@"上传 %lu/%lu 个对象…", (unsigned long)done,
                                                             (unsigned long)total];
        if (self_->_syncPhase == nil || ![self_->_syncPhase isEqualToString:@"uploading"]) {
            self_->_syncPhase = @"uploading";
            self_->_syncDetail = self_->_uploadPhaseText;
            self_->_syncProgress = total > 0 ? (double)done / (double)total : -1;
        }
        (void)key;
        [self_ notifyDelegate];
    };
    [uploader uploadManifest:manifest
                artifactsDir:artifactsDir
                  completion:^(UploaderResult *result, NSError *error) {
                      __strong typeof(weakSelf) self_ = weakSelf;
                      if (self_ == nil) return;
                      self_->_uploadCurrentRID = nil;
                      [self_->_activeUploaders removeObject:uploader];
                      if (error != nil && self_->_uploadCancelRequested) {
                          /* 用户点了「停止上传」：不写失败态，记录退回「未上传」
                             （已发出的对象在 uploaded.json 里，下次只补缺失的）。 */
                          [Log info:@"记录同步：上传已按用户要求停止 %@", rid];
                          [self_ updateHistoryForRID:rid
                                              fields:@{@"status" : @"synced",
                                                       @"lastError" : @"已停止上传"}];
                          self_->_syncPhase = self_->_syncRunning ? @"reading" : @"idle";
                          self_->_syncDetail = @"已停止上传";
                          self_->_syncErrorReason = nil;
                          self_->_uploadErrorText = nil;
                          self_->_uploadPhaseText = nil;
                          self_->_uploadDoneCount = 0;
                          self_->_uploadTotalCount = 0;
                          [uploader invalidateAndFinish];
                          [self_ notifyDelegate];
                          return;
                      }
                      if (error != nil) {
                          NSString *human = error.localizedDescription ?: @"上传失败";
                          [Log warn:@"记录同步：上传失败 %@：%@（重试只补缺失对象）", rid, human];
                          self_->_uploadErrorText = human;
                          self_->_syncPhase = @"error";
                          self_->_syncDetail = [NSString stringWithFormat:@"上传失败：%@", human];
                          self_->_syncErrorReason = human;
                          [self_ updateHistoryForRID:rid
                                              fields:@{@"status" : @"failed",
                                                       @"lastError" : human}];
                          [self_ postLocalNotificationTitle:@"ER1 记录同步失败"
                                                       body:@"上传失败，点按查看记录页"];
                      } else {
                          if (self_->_pendingIngestCount > 0) self_->_pendingIngestCount -= 1;
                          [Log info:@"记录同步：上传成功 %@：%lu 个对象", rid,
                                      (unsigned long)result.objects.count];
                          double now = [[NSDate date] timeIntervalSince1970];
                          [self_ updateHistoryForRID:rid
                                              fields:@{@"status" : @"uploaded",
                                                       @"uploadedAt" : @(now),
                                                       @"lastError" : @""}];
                          self_->_lastSyncAt = [NSDate date];
                          [self_ persistSyncHistory];
                          /* v24（A）：用户「上传完了就能删了」—— commit 成功后立刻释放这条
                             RID 的本机文件（.dat + ingest/<rid>/ 产物）。历史行保留（uploaded/
                             字节/时长），记录页仍显示「已上传」。只删刚成功的这一条。 */
                          [self_ deleteLocalFilesForUploadedRID:rid];
                          [self_ refreshCloudRecordsWithCompletion:nil];
                          NSUInteger uploadedCount = 0;
                          for (NSString *key in self_->_syncHistory) {
                              if ([self_->_syncHistory[key][@"status"] isEqualToString:@"uploaded"]) uploadedCount++;
                          }
                          self_->_syncPhase = @"done";
                          self_->_syncDetail = [NSString stringWithFormat:@"同步完成 · %lu 条记录已入库",
                                                                          (unsigned long)uploadedCount];
                          self_->_syncProgress = 1.0;
                          self_->_uploadErrorText = nil;
                          self_->_currentSyncFile = nil;
                          [self_ postLocalNotificationTitle:@"ER1 记录同步完成"
                                                       body:[NSString stringWithFormat:@"%@ 已上传到云端", rid]];
                      }
                      [self_->_uploadingRIDs removeObject:rid];
                      [uploader invalidateAndFinish];
                      [self_ notifyDelegate];
                  }];
}
// ---------------------------------------------------------------- 引擎事件 → UI 状态机

- (void)handleAdapterEvent:(NSDictionary<NSString *, id> *)ev {
    NSString *state = [ev[@"state"] description];
    NSString *name = [ev[@"name"] isKindOfClass:[NSString class]] ? ev[@"name"] : nil;
    NSNumber *offset = [ev[@"offset"] isKindOfClass:[NSNumber class]] ? ev[@"offset"] : nil;
    NSNumber *size = [ev[@"size"] isKindOfClass:[NSNumber class]] ? ev[@"size"] : nil;
    if (name.length > 0) {
        if (![name isEqualToString:_currentSyncFile]) {
            _syncProgressHighWater = 0;  /* 换文件：进度重新从 0 起 */
        }
        _currentSyncFile = [name copy];
    }
    if (size.unsignedLongLongValue > 0 && offset != nil) {
        double p = (double)offset.unsignedLongLongValue / (double)size.unsignedLongLongValue;
        p = MIN(1.0, MAX(0.0, p));
        if (p > _syncProgressHighWater) _syncProgressHighWater = p;
        /* 只升不降：断线续传时引擎会先重新 LIST/从落盘 offset 起，期间可能报一个更小的 offset */
        _syncProgress = _syncProgressHighWater;
    } else {
        _syncProgress = -1;
    }
    if ([state isEqualToString:@"battery"] || [state isEqualToString:@"list"]) {
        _syncPhase = @"listing";
        _syncDetail = @"检查设备记录…";
        /* v28：不清 _syncProgress —— 断线重连会重新 LIST，清掉会让进度条「倒退/消失」 */
    } else if ([state isEqualToString:@"open"] || [state isEqualToString:@"read"]) {
        _syncPhase = @"reading";
        NSUInteger total = _syncFileTotal > 0 ? _syncFileTotal : 0;
        NSUInteger idx = _syncFileIndex > 0 ? _syncFileIndex : 1;
        if (_syncProgress < 0) {
            /* 还没有可信 offset（刚续传/重新 LIST）：只报第几条，不显示 -100% */
            _syncDetail = total > 0 ? [NSString stringWithFormat:@"同步中 · 第 %lu/%lu 条", (unsigned long)idx,
                                                                     (unsigned long)total]
                                  : @"同步中…";
        } else if (total > 0) {
            _syncDetail = [NSString stringWithFormat:@"同步中 · 第 %lu/%lu 条 · %d%%", (unsigned long)idx,
                                                     (unsigned long)total, (int)lround(_syncProgress * 100)];
        } else {
            _syncDetail = [NSString stringWithFormat:@"同步中 · %d%%", (int)lround(_syncProgress * 100)];
        }
    } else if ([state isEqualToString:@"end"] || [state isEqualToString:@"verify"]) {
        _syncPhase = @"verifying";
        _syncDetail = @"校验记录完整…";
        _syncProgress = -1;
    } else if ([state isEqualToString:@"backoff"]) {
        _syncDetail = @"设备忙，稍等重试…";
    } else if ([state isEqualToString:@"next"]) {
        _syncPhase = @"listing";
        _syncDetail = @"继续下一条…";
        _syncProgress = -1;
        _syncFileIndex += 1;
    }
    // 设备清单也可能随 LIST 变化（适配器快照里带 list[]）
    NSDictionary *snap = [_fileSyncAdapter statusJSON];
    if ([snap[@"list"] isKindOfClass:[NSArray class]]) {
        _deviceFileList = snap[@"list"];
        _syncFileTotal = [(NSArray *)snap[@"list"] count];
    }
    [self notifyDelegate];
}

- (void)handleAdapterFinish:(Er1FileSyncAdapterState)state errorText:(NSString *)err {
    _syncRunning = NO;
    _syncProgress = -1;
    if (state == Er1FileSyncAdapterStateDone) {
        NSString *reason = [_fileSyncAdapter lastReason] ?: @"complete";
        _syncRawReason = reason;
        if ([reason isEqualToString:@"complete"] || [reason isEqualToString:@"no_files"]) {
            /* 阶段以"上传/入库是否真的完成"为准：若已经在 uploading/done，不要被 DONE 事件打回 ingesting
               （否则会出现「卡片解析中 + 记录已上传」的不一致）。 */
            BOOL keep = [_syncPhase isEqualToString:@"uploading"] || [_syncPhase isEqualToString:@"done"];
            if (!keep && _pendingIngestCount > 0) {
                _syncPhase = @"ingesting";
                _syncDetail = @"解析心电数据…";
            } else if (!keep) {
                NSUInteger uploadedCount = 0;
                for (NSString *key in _syncHistory) {
                    if ([_syncHistory[key][@"status"] isEqualToString:@"uploaded"]) uploadedCount++;
                }
                _syncPhase = @"done";
                _syncDetail = [reason isEqualToString:@"no_files"]
                                  ? @"设备里还没有记录"
                                  : [NSString stringWithFormat:@"同步完成 · %lu 条记录已入库",
                                                               (unsigned long)uploadedCount];
            }
            _lastSyncAt = [NSDate date];
            [self persistSyncHistory];
            /* v33：本轮结束**不清**进度显示 —— 大文件会被拆成多轮，清零就是你看到的"倒退"；
               等这条记录真正完成（VERIFY 通过）或换文件时再归零。 */

            /* v25（E）：本轮结束 → 记录结束时刻，自动触发在 45s 内直接跳过
               （实测后台重连一轮刚结束 1.6s，连接后 3s 的定时器又起了第二轮）。
               并且只有**本轮真的新增了记录**才发通知：0 条新记录还弹「已下载到本地」是假消息。 */
            _lastSyncFinishedAt = CACurrentMediaTime();
            _lastAutoAttemptAt = _lastSyncFinishedAt;
            if (_newRecordsThisRound > 0) {
                [self postLocalNotificationTitle:@"ER1 记录同步完成"
                                           body:[NSString stringWithFormat:@"%lu 条记录已下载到本地",
                                                                   (unsigned long)_newRecordsThisRound]];
            } else {
                [Log info:@"记录同步：本轮无新记录，不发通知"];
            }
        } else {
            _syncPhase = @"done";
            _syncDetail = [self humanTextForReason:reason];
            _syncErrorReason = _syncDetail;
        }
        [Log info:@"记录同步：本轮结束（reason=%@）", reason];
        // 本轮没上传成功的产物，接着补传（受「同步后自动上传」开关约束）
        if (self.autoUploadAfterSync && !_uploadCancelRequested) [self retryPendingUploadsIfConfigured];
    } else {
        _syncPhase = @"error";
        _syncErrorReason = err.length > 0 ? [self humanTextForReason:err] : @"同步失败";
        _syncDetail = [NSString stringWithFormat:@"同步失败：%@", _syncErrorReason];
        _syncRawReason = err;
        _lastSyncFinishedAt = CACurrentMediaTime();  /* v25（E）：失败也算一轮结束，防抖用 */
        [Log warn:@"记录同步：失败（%@）", err ?: @"未知"];
        [self postLocalNotificationTitle:@"ER1 记录同步失败" body:@"点按查看记录页"];
    }
    [self notifyDelegate];
}

#pragma mark - 产品 UI：记录同步数据源（#40 UX §2/§3/§4）

// ---------------------------------------------------------------- 网络类型监控（仅 Wi-Fi 上传）

/* NWPathMonitor 持续给出当前路径：wifi / cellular / wired / 其它 / 不可用。
 * 「仅 Wi-Fi 上传」开启时：
 *   - 蜂窝或不可用 → 不上传，产物留本地，历史标 waiting_wifi，UI 显示「等待 Wi-Fi」；
 *   - 网络类型未知（极少见，如刚启动还没回调）→ **保守等待**（不上传），
 *     宁可晚一点传也不在未知网络上把健康数据发出去；
 *   - 切到 Wi-Fi / 有线 → 自动补传（retryPendingUploadsIfConfigured）。 */
#if TARGET_OS_SIMULATOR
/* 模拟器真路径：App 用 er1_sim 设备模拟器当 BLE 设备，走真实 Adapter→引擎→ingest→Uploader。 */
- (void)setupSimRealIfRequested {
    NSDictionary<NSString *, NSString *> *env = [NSProcessInfo processInfo].environment;
    BOOL want = [env[@"ER1_SIM_REAL"] boolValue] || [env[@"ER1_SIM_REAL"] isEqualToString:@"1"] ||
                [env[@"ER1_DEMO_STATE"] isEqualToString:@"real"];
    if (!want) return;
    NSString *datPath = [[NSBundle mainBundle] pathForResource:@"ER1SimDat" ofType:@"dat"];
    if (datPath.length == 0) {
        NSLog(@"[sim] ER1_SIM_REAL 打开但 bundle 里没有 ER1SimDat.dat");
        return;
    }
    NSUInteger pausePct = (NSUInteger)[env[@"ER1_SIM_PAUSE_PCT"] integerValue];
    SimEr1Transport *simT = [[SimEr1Transport alloc] initWithDatPath:datPath
                                                                 rid:@"R20210930114104"
                                                               chunk:2048
                                                            pausePct:pausePct];
    if (simT == nil) return;
    _simTransport = simT;
    _simReal = YES;
    _deviceName = @"ER1 0300";
    _link = Er1LinkStateConnected;
    _linkText = @"已连接";
    _battery = 94;
    _curStatus = 0;
    _networkSatisfied = YES;
    _networkIsWiFi = YES;
    _networkIsCellular = NO;
    _networkTypeKnown = YES;
    if ([env[@"ER1_SIM_NETWORK"] isEqualToString:@"cellular"]) {
        _networkIsWiFi = NO;
        _networkIsCellular = YES;
        _simForceCellular = YES;   /* 忽略真实 NWPathMonitor，保住"蜂窝"用于闸门截图 */
        [Log info:@"记录同步：模拟器强制「蜂窝」网络（测试仅 Wi-Fi 上传闸门）"];
    }
    if (env[@"ER1_SIM_SHOT_PHASE"].length > 0) {
        _simShotPhase = [env[@"ER1_SIM_SHOT_PHASE"] copy];
    }
    if ([env[@"ER1_SIM_CHARGING"] isEqualToString:@"1"]) {
        _simForceCharging = YES;
        _chargingFromRt = YES;
        _battery = 87;
        [Log info:@"记录同步：模拟器模拟「充电/线缆占用」闸门"];
    }
    if ([env[@"ER1_SIM_WIFI_ONLY"] isEqualToString:@"1"]) {
        [self setWifiOnlyUpload:YES];
    }
    if (env[@"ER1_WORKER_URL"].length > 0) {
        [[NSUserDefaults standardUserDefaults] setObject:env[@"ER1_WORKER_URL"] forKey:kCfgWorkerURL];
        [[NSUserDefaults standardUserDefaults] synchronize];
    }
    NSString *pauseAt = env[@"ER1_SIM_PAUSE_UPLOAD_MS"];
    (void)pauseAt;
    __weak typeof(self) weakSelf = self;
    /* 引擎看门狗/超时推进 */
    _simTickTimer = [NSTimer scheduledTimerWithTimeInterval:0.05
                                                   repeats:YES
                                                     block:^(NSTimer *_Nonnull t) {
        __strong typeof(weakSelf) self_ = weakSelf;
        [self_->_fileSyncAdapter tick];
    }];
    NSLog(@"[sim] 模拟器真路径已启用（rid=R20210930114104，pause=%lu%%，network=%@）",
          (unsigned long)pausePct, _networkIsWiFi ? @"wifi" : @"cellular");
    if (kER1SyncDisabled) {
        /* v33：回读/上传链路停用 —— 模拟器真路径也不再 LIST / 自动同步（避免打断 0x03 轮询） */
        NSLog(@"[sim] v33：同步链路已停用，跳过 LIST / 自动同步");
    } else if (![env[@"ER1_SIM_AUTOSYNC"] isEqualToString:@"1"]) {
        /* 自动同步关闭时也要先 LIST 一次：截图/验收要看到「已连接空闲 + 设备记录」 */
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.0 * NSEC_PER_SEC)),
                       dispatch_get_main_queue(), ^{
                           __strong typeof(weakSelf) self_ = weakSelf;
                           [self_ refreshDeviceListWithCompletion:nil];
                       });
    }
    if (!kER1SyncDisabled && [env[@"ER1_SIM_AUTOSYNC"] isEqualToString:@"1"]) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.0 * NSEC_PER_SEC)),
                       dispatch_get_main_queue(), ^{
                           __strong typeof(weakSelf) self_ = weakSelf;
                           [self_ syncNowManual];
                       });
    }
}
#endif

- (void)startNetworkMonitor {
    /* v33：网络类型监控只服务「仅 Wi-Fi 上传」闸门；上传链路停用后不再启动（省电、少噪音）。 */
    if (kER1SyncDisabled) return;
    if (_pathMonitor != nil) return;
    _pathQueue = dispatch_queue_create("er1.network.monitor", DISPATCH_QUEUE_SERIAL);
    _pathMonitor = nw_path_monitor_create();
    if (_pathMonitor == NULL) {
        [Log warn:@"记录同步：网络类型监控创建失败（仅 Wi-Fi 上传将按保守策略等待）"];
        return;
    }
    __weak typeof(self) weakSelf = self;
    nw_path_monitor_set_update_handler(_pathMonitor, ^(nw_path_t path) {
        __strong typeof(weakSelf) self_ = weakSelf;
        if (self_ == nil) return;
        dispatch_async(dispatch_get_main_queue(), ^{
            [self_ handleNetworkPath:path];
        });
    });
    nw_path_monitor_set_queue(_pathMonitor, _pathQueue);
    nw_path_monitor_start(_pathMonitor);
    [Log info:@"记录同步：网络类型监控已启动（仅 Wi-Fi 上传=%@）", self.wifiOnlyUpload ? @"开" : @"关"];
}

- (void)handleNetworkPath:(nw_path_t)path {
#if TARGET_OS_SIMULATOR
    if (_simForceCellular) return;   /* 截图：网络类型由 env 强制 */
#endif
    BOOL wasWiFi = _networkIsWiFi;
    BOOL wasSatisfied = _networkSatisfied;
    _networkSatisfied = (nw_path_get_status(path) == nw_path_status_satisfied);
    BOOL isWifi = nw_path_uses_interface_type(path, nw_interface_type_wifi);
    BOOL isWired = nw_path_uses_interface_type(path, nw_interface_type_wired);
    BOOL isCell = nw_path_uses_interface_type(path, nw_interface_type_cellular);
    BOOL isOther = nw_path_uses_interface_type(path, nw_interface_type_other);
    _networkIsWiFi = isWifi || isWired;
    _networkIsCellular = isCell;
    _networkTypeKnown = _networkSatisfied && (_networkIsWiFi || _networkIsCellular || isOther);
    NSString *desc = _networkSatisfied ? (_networkIsWiFi ? @"Wi-Fi/有线"
                                                         : (_networkIsCellular ? @"蜂窝" : @"其它/未知"))
                                       : @"无网络";
    if (!wasSatisfied || wasWiFi != _networkIsWiFi) {
        [Log info:@"记录同步：网络变为 %@（仅 Wi-Fi 上传=%@）", desc, self.wifiOnlyUpload ? @"开" : @"关"];
    }
    /* 切到可用 Wi-Fi：把 waiting_wifi 的产物补传（受「同步后自动上传」开关约束） */
    if (_networkIsWiFi && self.wifiOnlyUpload && self.autoUploadAfterSync && !_uploadCancelRequested) {
        [self retryPendingUploadsIfConfigured];
    }
    [self notifyDelegate];
}

/** 当前网络是否允许上传：wifiOnly 关 → 只要通就允许；开 → 只允许 Wi-Fi/有线。 */
- (BOOL)networkAllowsUploadWithReason:(NSString *_Nullable *_Nullable)reasonOut {
    if (!_networkSatisfied) {
        if (reasonOut) *reasonOut = @"等待网络（当前没有网络连接）";
        return NO;
    }
    if (!self.wifiOnlyUpload) return YES;
    if (_networkIsWiFi) return YES;
    if (!_networkTypeKnown) {
        if (reasonOut) *reasonOut = @"等待 Wi-Fi（网络类型未知，开启仅 Wi-Fi 上传时不冒险走流量）";
        return NO;
    }
    if (reasonOut) *reasonOut = @"等待 Wi-Fi（已开启仅 Wi-Fi 上传，当前是蜂窝网络）";
    return NO;
}


/* 这一节是「记录」页与「设置」页唯一的数据源：
 *   * 同步状态机（phase/detail/progress/currentFile/fileIndex/fileTotal/error）
 *   * 设备记录 LIST + 本地历史 → mergedRecords
 *   * 同步历史 / 上次同步时间 / 待同步数
 *   * Worker 地址 + Access Token（UserDefaults / Keychain）+ 「测试连接」
 *   * 自动同步触发与闸门（UX §4）、本地通知（§2.5）
 *   * 存储占用 / 清缓存 / 失败原因人话映射
 * 线程：全部在主队列（CoreBluetooth/定时器/上传回调都会切主线程再改状态）。 */

static NSString *const kCfgAutoSync = @"er1.autoSync";         // BOOL, 默认 YES
static NSString *const kCfgAutoUpload = @"er1.autoUploadAfterSync"; // BOOL, 默认 YES（v18 UX v5）
static NSString *const kCfgWifiOnly = @"er1.wifiOnlyUpload";   // BOOL, 默认 NO
static NSString *const kCfgNotify = @"er1.notifyOnFinish";     // BOOL, 默认 NO（H12 契约）
static NSString *const kCfgWorkerURL = @"er1.workerBaseURL";   // NSString
static NSString *const kCfgHistory = @"er1.syncHistory";       // {rid: {...}}
static NSString *const kCfgLastSync = @"er1.lastSyncAt";       // double(timeIntervalSince1970)

/** 规范化 Worker 地址：只接受 https://、去首尾空白与结尾斜杠、去掉路径里的 /api 后缀。
 *  返回 nil 并给出人话原因（UI 直接展示）。 */
static NSString *ER1NormalizeWorkerURL(NSString *raw, NSString **errorOut) {
    NSString *s = [raw stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    while ([s hasSuffix:@"/"]) s = [s substringToIndex:s.length - 1];
    if (s.length == 0) {
        if (errorOut) *errorOut = @"Worker 地址不能为空";
        return nil;
    }
    NSRange scheme = [s rangeOfString:@"://"];
    NSString *lower = s.lowercaseString;
    BOOL isHTTPS = [lower hasPrefix:@"https://"];
    BOOL isLocalHTTP = NO;
#if DEBUG
    /* 本地 mock Worker（127.0.0.1/localhost）允许 http，仅 Debug/模拟器构建；
       正式 Release 仍只接受 https（健康数据不走明文）。 */
    if (!isHTTPS && [lower hasPrefix:@"http://"]) {
        NSURLComponents *probe = [NSURLComponents componentsWithString:s];
        NSString *host = probe.host.lowercaseString;
        isLocalHTTP = [host isEqualToString:@"127.0.0.1"] || [host isEqualToString:@"localhost"];
    }
#endif
    if (scheme.location == NSNotFound || (!isHTTPS && !isLocalHTTP)) {
        if (errorOut) *errorOut = @"Worker 地址必须以 https:// 开头（Cloudflare 只走 HTTPS；本地 mock 例外仅限 Debug）";
        return nil;
    }
    NSURLComponents *c = [NSURLComponents componentsWithString:s];
    if (c == nil || c.host.length == 0) {
        if (errorOut) *errorOut = @"Worker 地址不是合法 URL";
        return nil;
    }
    if (c.query.length > 0 || c.fragment.length > 0) {
        if (errorOut) *errorOut = @"Worker 地址不要带 query/fragment，只填根地址";
        return nil;
    }
    NSString *path = c.path ?: @"";
    if ([path hasSuffix:@"/api"]) path = [path substringToIndex:path.length - 4];
    while ([path hasSuffix:@"/"]) path = [path substringToIndex:path.length - 1];
    c.path = path.length > 0 ? path : @"";
    c.query = nil;
    c.fragment = nil;
    return c.string;
}
static NSString *const kSyncServiceTokenFile = @"service-token.json";

- (BOOL)er1CfgBool:(NSString *)key defaultValue:(BOOL)dflt {
    id v = [[NSUserDefaults standardUserDefaults] objectForKey:key];
    return v == nil ? dflt : [v boolValue];
}

- (void)er1SetCfgBool:(BOOL)value forKey:(NSString *)key {
    [[NSUserDefaults standardUserDefaults] setBool:value forKey:key];
    [[NSUserDefaults standardUserDefaults] synchronize];
}

- (void)setAutoSyncEnabled:(BOOL)on {
    [self er1SetCfgBool:on forKey:kCfgAutoSync];
    [Log info:@"记录同步：自动同步 %@", on ? @"开" : @"关"];
}
- (BOOL)autoSyncEnabled {
    return [self er1CfgBool:kCfgAutoSync defaultValue:YES];
}
/* v18（UX v5 §13-1）：「同步后自动上传」只在设置页出现（默认开）。关掉时回读/入库完成
   的记录停在「未上传」，「上传」按钮手动触发；**所有自动补传路径都要过这个开关**。 */
- (void)setAutoUploadAfterSync:(BOOL)on {
    [self er1SetCfgBool:on forKey:kCfgAutoUpload];
    [Log info:@"记录同步：同步后自动上传 %@", on ? @"开" : @"关"];
}
- (BOOL)autoUploadAfterSync {
    return [self er1CfgBool:kCfgAutoUpload defaultValue:YES];
}
- (void)setWifiOnlyUpload:(BOOL)on {
    [self er1SetCfgBool:on forKey:kCfgWifiOnly];
    [Log info:@"记录同步：仅 Wi-Fi 上传 %@", on ? @"开" : @"关"];
    if (!on && self.autoUploadAfterSync && !_uploadCancelRequested) [self retryPendingUploadsIfConfigured];
}
- (BOOL)wifiOnlyUpload {
    return [self er1CfgBool:kCfgWifiOnly defaultValue:NO];
}
- (void)setNotifyOnFinish:(BOOL)on {
    BOOL was = self.notifyOnFinish;
    [self er1SetCfgBool:on forKey:kCfgNotify];
    /* ① 用户首次在设置里打开「完成后通知」时才请求系统授权（默认不弹） */
    if (on && !was) [self setupNotificationsIfNeeded];
}
- (BOOL)notifyOnFinish {
    /* H12：默认关闭；仅当用户显式打开（写入 YES）才为真。旧版本遗留的 YES 仍被尊重。 */
    NSNumber *v = [[NSUserDefaults standardUserDefaults] objectForKey:kCfgNotify];
    if (v == nil) return NO;
    return v.boolValue;
}

- (void)setWorkerBaseURL:(NSString *)url {
    NSString *err = nil;
    NSString *norm = url.length > 0 ? ER1NormalizeWorkerURL(url, &err) : nil;
    if (norm == nil && url.length > 0) {
        [Log warn:@"记录同步：Worker 地址无效（%@）：%@", url, err ?: @"未知"];
        [[NSUserDefaults standardUserDefaults] removeObjectForKey:kCfgWorkerURL];
    } else if (norm.length > 0) {
        [[NSUserDefaults standardUserDefaults] setObject:norm forKey:kCfgWorkerURL];
        [Log info:@"记录同步：Worker 地址已保存（%@）", norm];
    } else {
        [[NSUserDefaults standardUserDefaults] removeObjectForKey:kCfgWorkerURL];
    }
    [[NSUserDefaults standardUserDefaults] synchronize];
}
- (NSString *)workerBaseURL {
    NSString *over = [[NSUserDefaults standardUserDefaults] stringForKey:kCfgWorkerURL];
    if (over.length > 0) return over;
    id plist = [[NSBundle mainBundle] objectForInfoDictionaryKey:kFileSyncWorkerBaseURLKey];
    if ([plist isKindOfClass:[NSString class]] && [plist length] > 0) {
        NSString *norm = ER1NormalizeWorkerURL(plist, NULL);
        if (norm.length > 0) return norm;
    }
    return nil;
}

// ---------------------------------------------------------------- 同步历史

- (void)loadSyncHistory {
    id raw = [[NSUserDefaults standardUserDefaults] objectForKey:kCfgHistory];
    _syncHistory = [NSMutableDictionary dictionary];
    if ([raw isKindOfClass:[NSDictionary class]]) {
        [(NSDictionary *)raw enumerateKeysAndObjectsUsingBlock:^(id k, id v, BOOL *stop) {
            if ([k isKindOfClass:[NSString class]] && [v isKindOfClass:[NSDictionary class]]) {
                self->_syncHistory[k] = v;
            }
        }];
    }
    double ts = [[NSUserDefaults standardUserDefaults] doubleForKey:kCfgLastSync];
    _lastSyncAt = ts > 0 ? [NSDate dateWithTimeIntervalSince1970:ts] : nil;
}

- (void)persistSyncHistory {
    [[NSUserDefaults standardUserDefaults] setObject:_syncHistory forKey:kCfgHistory];
    if (_lastSyncAt != nil) {
        [[NSUserDefaults standardUserDefaults] setDouble:[_lastSyncAt timeIntervalSince1970]
                                                  forKey:kCfgLastSync];
    }
    [[NSUserDefaults standardUserDefaults] synchronize];
}

- (void)updateHistoryForRID:(NSString *)rid fields:(NSDictionary<NSString *, id> *)fields {
    if (rid.length == 0) return;
    BOOL isNew = (_syncHistory[rid] == nil);
    NSMutableDictionary *entry = [_syncHistory[rid] mutableCopy] ?: [NSMutableDictionary dictionary];
    [entry addEntriesFromDictionary:fields];
    entry[@"rid"] = rid;
    _syncHistory[rid] = entry;
    if (isNew) _newRecordsThisRound += 1;  /* v25（E）：本轮真正新增的记录（通知只在这种情况下发） */
    [self persistSyncHistory];
}

- (NSDictionary<NSString *, id> *)syncHistoryForRID:(NSString *)rid {
    return rid.length ? _syncHistory[rid] : nil;
}

- (NSDate *)lastSyncAt {
    return _lastSyncAt;
}

/* 「上次上传」：历史里所有 uploaded 行的 uploadedAt 取最大值。
   为什么不另存一个时间戳：uploadedAt 每条记录本来就有（上传成功时写入），
   取最大值既不用新 key，也不怕中途清缓存/换设备后数值漂移。 */
- (NSDate *)lastUploadAt {
    NSDate *best = nil;
    for (NSString *rid in _syncHistory) {
        NSDictionary *h = _syncHistory[rid];
        if (![h[@"status"] isEqualToString:@"uploaded"]) continue;
        id raw = h[@"uploadedAt"];
        if (![raw respondsToSelector:@selector(doubleValue)]) continue;
        double ts = [raw doubleValue];
        if (ts <= 0) continue;
        NSDate *d = [NSDate dateWithTimeIntervalSince1970:ts];
        if (best == nil || [d compare:best] == NSOrderedDescending) best = d;
    }
    return best;
}

// ---------------------------------------------------------------- 配置检查

- (NSString *)credentialSource {
    if ([DemoState active]) return @"配置文件导入";
    if (_credentialSource.length > 0) {
        return [self humanCredentialSource:_credentialSource];
    }
    if ([UploaderCredentials loadFromKeychainWithError:NULL] != nil) {
        _credentialSource = @"keychain";
        return @"Keychain";
    }
    return nil;
}

- (NSString *)humanCredentialSource:(NSString *)raw {
    if ([raw isEqualToString:@"keychain"]) return @"Keychain";
    if ([raw hasPrefix:@"env"]) return @"环境变量";
    if ([raw containsString:@"service-token"]) return @"配置文件导入";
    return raw;
}

- (BOOL)uploadConfigured {
    return [self uploadConfigProblem] == nil;
}

- (NSString *)uploadConfigProblem {
#if DEBUG
    /* UI demo（vphone 截图）：除了 unconfigured 场景，都按「已配置上传」呈现，
       否则 demo 的「1 条未上传」会被误显示成「未配置上传」。 */
    if ([UIDemoState active]) return [UIDemoState unconfigured] ? @"还没有填写 Worker 地址" : nil;
#endif
    if ([DemoState active]) {
        BOOL configured = [[DemoState snapshot][@"uploadConfigured"] boolValue];
        return configured ? nil : @"还没有填写 Worker 地址";
    }
    NSString *raw = [[NSUserDefaults standardUserDefaults] stringForKey:kCfgWorkerURL];
    if (raw.length > 0 && self.workerBaseURL.length == 0) {
        NSString *err = nil;
        ER1NormalizeWorkerURL(raw, &err);
        return err ?: @"Worker 地址无效（必须以 https:// 开头）";
    }
    if (self.workerBaseURL.length == 0) {
        return @"还没有填写 Worker 地址";
    }
    if ([UploaderCredentials loadFromKeychainWithError:NULL] == nil) {
        // 还有两条"一次性导入"的路：env（DEBUG）与 service-token.json
        NSString *tokenPath = _syncStore.rootDir.length > 0
                                  ? [_syncStore.rootDir stringByAppendingPathComponent:kSyncServiceTokenFile]
                                  : nil;
        BOOL hasFile = [[NSFileManager defaultManager] fileExistsAtPath:tokenPath];
        BOOL hasEnv = NO;
#if DEBUG
        NSDictionary<NSString *, NSString *> *env = [NSProcessInfo processInfo].environment;
        hasEnv = env[@"ER1_ACCESS_CLIENT_ID"].length > 0 && env[@"ER1_ACCESS_CLIENT_SECRET"].length > 0;
#endif
        if (!hasFile && !hasEnv) {
            return @"还没有填写 Access Token";
        }
    }
    return nil;
}

- (BOOL)saveUploadCredentialsClientId:(NSString *)clientId
                         clientSecret:(NSString *)secret
                                error:(NSError **)error {
    UploaderCredentials *cred = [UploaderCredentials credentialsWithClientId:clientId clientSecret:secret];
    if (![cred saveToKeychainWithError:error]) return NO;
    _credentialSource = @"keychain";
    [Log info:@"记录同步：Access Token 已保存到 Keychain（来源 keychain）"];
    return YES;
}

- (BOOL)clearUploadCredentialsWithError:(NSError **)error {
    BOOL ok = [UploaderCredentials deleteFromKeychainWithError:error];
    if (_syncStore.rootDir.length > 0) {
        NSString *tokenPath = [_syncStore.rootDir stringByAppendingPathComponent:kSyncServiceTokenFile];
        [[NSFileManager defaultManager] removeItemAtPath:tokenPath error:NULL];
    }
    _credentialSource = nil;
    [Log info:@"记录同步：Access Token 已清除"];
    return ok;
}

#if DEBUG
/** 自测（ER1_SELFTEST_URL=1）：把「测试连接」的 URL 拼法在若干 base 形态上跑一遍。
 *  v18 修的是：base 没有路径时 `[@"" stringByAppendingPathComponent:@"api/records"]`
 *  得到 `api/records`（缺前导 `/`）→ components.URL 变 nil → 误报「不是合法 URL」。
 *  这里断言：URL 非 nil、host 正确、path 以 `/api/records` 结尾、没有 `//`。 */
- (void)runURLSelfTest {
    NSArray<NSString *> *bases = @[
        @"https://er1.example.workers.dev",
        @"https://er1.example.workers.dev/",
        @"https://er1.example.workers.dev/team",
        @"https://er1.example.workers.dev/team/",
    ];
    NSInteger pass = 0;
    NSInteger fail = 0;
    for (NSString *base in bases) {
        NSURLComponents *comp = [NSURLComponents componentsWithString:base];
        comp.path = ER1URLJoinPath(comp.path, @"api/records");
        comp.queryItems = @[ [NSURLQueryItem queryItemWithName:@"limit" value:@"1"] ];
        NSURL *url = comp.URL;
        NSString *path = url.path ?: @"";
        BOOL ok = url != nil && [url.host isEqualToString:@"er1.example.workers.dev"] &&
                  [path hasSuffix:@"/api/records"] && ![path containsString:@"//"];
        if (ok) pass++;
        else fail++;
        [Log info:@"URL 自测 %@：%@ → %@", ok ? @"PASS" : @"FAIL", base, url.absoluteString ?: @"(nil)"];
    }
    NSString *emptyJoined = ER1URLJoinPath(@"", @"api/records");
    BOOL emptyOK = [emptyJoined isEqualToString:@"/api/records"];
    if (emptyOK) pass++;
    else fail++;
    [Log info:@"URL 自测 %@：空 path + api/records → %@", emptyOK ? @"PASS" : @"FAIL", emptyJoined];
    NSString *dupJoined = ER1URLJoinPath(@"/team//", @"/api/records");
    BOOL dupOK = [dupJoined isEqualToString:@"/team/api/records"];
    if (dupOK) pass++;
    else fail++;
    [Log info:@"URL 自测 %@：重复斜杠归一 → %@", dupOK ? @"PASS" : @"FAIL", dupJoined];
    [Log info:@"URL 自测汇总：%@（PASS %ld / FAIL %ld）", fail == 0 ? @"PASS" : @"FAIL", (long)pass, (long)fail];
}
#endif

- (void)testUploadConnectionWithCompletion:(void (^)(BOOL, NSString *))completion {
    NSString *base = self.workerBaseURL;
    if (base.length == 0) {
        if (completion) completion(NO, @"先填写 Worker 地址");
        return;
    }
    NSString *normErr = nil;
    NSString *baseNorm = ER1NormalizeWorkerURL(base, &normErr);
    if (baseNorm.length == 0) {
        if (completion) completion(NO, normErr ?: @"Worker 地址无效");
        return;
    }
    NSURLComponents *comp = [NSURLComponents componentsWithString:baseNorm];
    /* v18：**不能**用 stringByAppendingPathComponent —— base 没有路径时它给的是
       "api/records"（缺前导 "/"），拼出来的 URL 会让 NSURL 解析失败。 */
    comp.path = ER1URLJoinPath(comp.path, @"api/records");
    comp.queryItems = @[ [NSURLQueryItem queryItemWithName:@"limit" value:@"1"] ];
    NSURL *url = comp.URL;
    if (url == nil) {
        if (completion) completion(NO, @"Worker 地址不是合法 URL");
        return;
    }
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.timeoutInterval = 8.0;
    [req setValue:@"application/json" forHTTPHeaderField:@"Accept"];
    NSError *credErr = nil;
    NSString *source = nil;
    UploaderCredentials *cred = [UploaderCredentials loadOrImportOnceFromDirectory:_syncStore.rootDir
                                                                           source:&source
                                                                            error:&credErr];
    if (cred != nil) {
        _credentialSource = source;
        [req setValue:cred.clientId forHTTPHeaderField:@"CF-Access-Client-Id"];
        [req setValue:cred.clientSecret forHTTPHeaderField:@"CF-Access-Client-Secret"];
    }
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block NSInteger status = -1;
        __block NSData *body = nil;
        __block NSString *netErr = nil;
        NSURLSession *session = [NSURLSession
            sessionWithConfiguration:[NSURLSessionConfiguration ephemeralSessionConfiguration]];
        [[session dataTaskWithRequest:req
                    completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
                        status = [(NSHTTPURLResponse *)resp statusCode];
                        body = data;
                        netErr = err.localizedDescription;
                        dispatch_semaphore_signal(sem);
                    }] resume];
        dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(12 * NSEC_PER_SEC)));
        [session finishTasksAndInvalidate];
        NSString *msg = nil;
        BOOL ok = NO;
        if (netErr.length > 0) {
            msg = [NSString stringWithFormat:@"连不上：%@", netErr];
        } else if (status == 401 || status == 403) {
            msg = @"Access 校验失败（401/403）：Token 不对或已过期";
        } else if (status == 404) {
            msg = @"404：Worker 地址不对（应到 workers.dev 根，不带 /api）";
        } else if (status >= 200 && status < 300) {
            id json = body.length ? [NSJSONSerialization JSONObjectWithData:body options:0 error:NULL] : nil;
            NSNumber *count = [json isKindOfClass:[NSDictionary class]] ? json[@"count"] : nil;
            ok = YES;
            msg = [NSString stringWithFormat:@"连接成功 · %@ 条记录",
                                             count != nil ? count : @"?"];
        } else if (status == 0) {
            msg = @"请求超时（8s）";
        } else {
            NSString *text = [[NSString alloc] initWithData:body encoding:NSUTF8StringEncoding] ?: @"";
            msg = [NSString stringWithFormat:@"HTTP %ld %@", (long)status,
                                             [text substringToIndex:MIN(text.length, (NSUInteger)120)]];
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            [Log info:@"记录同步：测试连接 → %@", msg];
            if (completion) completion(ok, msg);
        });
    });
}

// ---------------------------------------------------------------- 状态机快照

- (NSString *)humanTextForReason:(NSString *)reason {
    if (reason.length == 0) return @"";
    static NSDictionary<NSString *, NSString *> *map;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        map = @{
            @"complete" : @"同步完成",
            @"no_files" : @"设备里还没有记录",
            @"listed" : @"已发现设备记录",
            @"budget" : @"本次同步的时间/流量预算用完，下次会自动继续",
            @"verify_failed" : @"记录校验失败（传输中可能损坏，已跳过这条）",
            @"cancelled" : @"已停止",
            @"charging_gate" : @"设备在充电/接电脑，拔线后再同步",
            @"usb_occupied" : @"设备通过 USB 连着电脑，拔线后再同步",
            @"device_occupied" : @"设备正忙（可能在录制）",
            @"waiting_wifi" : @"等待 Wi-Fi（已开启仅 Wi-Fi 上传）",
            @"waiting_network" : @"等待网络（当前没有网络连接）",
            @"file_quota" : @"单次同步的文件数达到上限，下次会继续",
            @"send_failed" : @"与设备的连接中断了",
            @"notConnected" : @"未连接设备",
            @"blocked_charging" : @"设备在充电/接电脑，拔线后自动同步",
            @"blocked_recording" : @"设备录制中，结束后自动同步",
            @"busy" : @"同步进行中",
            @"timeout" : @"设备响应超时",
        };
    });
    NSString *human = map[reason];
    if (human != nil) return human;
    if ([reason hasPrefix:@"http_401"] || [reason containsString:@"401"]) return @"Access 校验失败（Token 不对或过期）";
    if ([reason hasPrefix:@"http_404"] || [reason containsString:@"404"]) return @"Worker 地址不对（404）";
    if ([reason containsString:@"网络"] || [reason containsString:@"network"] ||
        [reason containsString:@"timed out"]) {
        return @"网络错误，请检查网络后重试";
    }
    return reason;
}

- (NSDictionary<NSString *, id> *)deviceCardInfo {
    if ([DemoState active]) {
        NSDictionary *d = [DemoState snapshot][@"device"];
        if ([d isKindOfClass:[NSDictionary class]]) return d;
    }
    BOOL connected = [self transportConnected];
    NSMutableDictionary *d = [NSMutableDictionary dictionary];
    d[@"connected"] = @(connected);
    d[@"connecting"] = @(_link == Er1LinkStateConnecting || _link == Er1LinkStateScanning);
    d[@"name"] = _deviceName ?: @"";
    /* 电量：没连上 / 还没收到 RT 帧（_battery 还是 0）时是**未知**（-1），
       UI 显示 "—" 而不是假的 0%。 */
    d[@"battery"] = @((connected && _battery > 0) ? _battery : -1);
    d[@"charging"] = @(_chargingFromRt);
    d[@"curStatus"] = @(_curStatus);
    NSString *status = @"未知";
    if (!connected) {
        status = (_link == Er1LinkStateUnavailable) ? @"蓝牙已关闭" : @"未连接";
    } else if (_chargingFromRt) {
        status = @"充电/线缆占用";
    } else if (_curStatus == 2) {
        status = @"录制中";
    } else if (_curStatus == 1 || _curStatus == 6) {
        status = @"测量准备";
    } else {
        status = @"空闲";
    }
    d[@"statusText"] = status;
    d[@"actionTitle"] = connected ? @"重连" : @"连接";
    return d;
}

- (NSString *)formattedLastSync {
    if (_lastSyncAt == nil) return @"从未同步";
    return [self formattedRelativeDate:_lastSyncAt];
}

- (NSString *)formattedLastUpload {
    NSDate *at = self.lastUploadAt;
    if (at == nil) return @"从未上传";
    return [self formattedRelativeDate:at];
}

/** 相对时间文本：今天 HH:mm / 昨天 HH:mm / MM-dd HH:mm（「上次同步/上次上传」共用）。 */
- (NSString *)formattedRelativeDate:(NSDate *)date {
    NSCalendar *cal = [NSCalendar currentCalendar];
    NSDateFormatter *f = [[NSDateFormatter alloc] init];
    if ([cal isDateInToday:date]) {
        f.dateFormat = @"'今天' HH:mm";
    } else if ([cal isDateInYesterday:date]) {
        f.dateFormat = @"'昨天' HH:mm";
    } else {
        f.dateFormat = @"MM-dd HH:mm";
    }
    return [f stringFromDate:date];
}

- (NSUInteger)pendingSyncCount {
    // 设备侧还没落到本地的 + 已落地但还没上传的
    NSUInteger pending = 0;
    NSArray *list = _deviceFileList;
    for (NSDictionary *item in list) {
        NSString *name = item[@"name"];
        if (name.length == 0) continue;
        NSDictionary *h = _syncHistory[name];
        BOOL uploaded = [h[@"status"] isEqualToString:@"uploaded"];
        BOOL done = [item[@"done"] boolValue];
        if (!uploaded) pending += 1;
        (void)done;
    }
    for (NSString *rid in _syncHistory) {
        NSDictionary *h = _syncHistory[rid];
        NSString *st = h[@"status"];
        if ([st isEqualToString:@"synced"] || [st isEqualToString:@"failed"]) {
            BOOL inList = NO;
            for (NSDictionary *item in list) {
                if ([item[@"name"] isEqual:rid]) {
                    inList = YES;
                    break;
                }
            }
            if (!inList) pending += 1;
        }
    }
    return pending;
}

/* demo 快照补齐 v18（UX v5）上传段字段：demo 数据只写它关心的键，其余给安全缺省，
   免得每次加字段都要改三处 demo 表。 */
static void ER1FillUploadSectionDefaults(NSMutableDictionary *d) {
    if (d == nil) return;
    NSString *phase = [d[@"phase"] description] ?: @"idle";
    if (d[@"uploading"] == nil) d[@"uploading"] = @([phase isEqualToString:@"uploading"]);
    if (d[@"uploadCurrentRID"] == nil) d[@"uploadCurrentRID"] = @"";
    if (d[@"uploadDone"] == nil) d[@"uploadDone"] = @0;
    if (d[@"uploadTotal"] == nil) d[@"uploadTotal"] = @0;
    if (d[@"uploadError"] == nil) d[@"uploadError"] = @"";
    if (d[@"uploadPhase"] == nil) d[@"uploadPhase"] = @"";
    if (d[@"lastUploadText"] == nil) d[@"lastUploadText"] = @"从未上传";
    if (d[@"error"] == nil) d[@"error"] = @"";
    if (d[@"detail"] == nil) d[@"detail"] = @"";
    if (d[@"fileIndex"] == nil) d[@"fileIndex"] = @0;
    if (d[@"fileTotal"] == nil) d[@"fileTotal"] = @0;
}

#if TARGET_OS_SIMULATOR
- (void)logShotMarkerIfNeeded {
    if (_simShotPhase.length == 0) return;
    static NSArray<NSString *> *phases;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        phases = @[ @"idle", @"done", @"waiting_wifi", @"blocked_charging", @"blocked_recording",
                    @"uploading", @"reading", @"notConnected", @"error" ];
    });
    NSString *cur = _syncPhase ?: @"idle";
    if ([cur isEqualToString:_simShotPhase] && ![_lastShotMarker isEqualToString:cur]) {
        _lastShotMarker = cur;
        NSLog(@"[shot] phase=%@", cur);
    }
}
#endif

- (NSDictionary<NSString *, id> *)recordSyncStatus {
#if DEBUG
    if ([UIDemoState active]) {
        NSMutableDictionary *d = [[UIDemoState syncStatus] mutableCopy];
        ER1FillUploadSectionDefaults(d);
        return d;
    }
#endif
#if TARGET_OS_SIMULATOR
    [self logShotMarkerIfNeeded];
#endif
    if ([DemoState active]) {
        NSDictionary *snap = [DemoState snapshot];
        NSMutableDictionary *d = [snap[@"sync"] mutableCopy] ?: [NSMutableDictionary dictionary];
        d[@"pending"] = @([DemoState snapshot][@"pending"] ? [[DemoState snapshot][@"pending"] integerValue] : 0);
        d[@"lastSyncText"] = snap[@"sync"][@"lastSyncText"] ?: @"从未同步";
        NSArray *demoRecords = snap[@"records"];
        d[@"hasListed"] = @(demoRecords.count > 0);
        d[@"deviceListCount"] = @(demoRecords.count);
        ER1FillUploadSectionDefaults(d);
        return d;
    }
    NSMutableDictionary *d = [NSMutableDictionary dictionary];
    NSString *phase = _syncPhase ?: @"idle";
    BOOL connectedNow = [self transportConnected];
    if (!_syncRunning && !connectedNow &&
        ([phase isEqualToString:@"idle"] || [phase isEqualToString:@"done"] || [phase isEqualToString:@"error"] ||
         [phase isEqualToString:@"notConnected"])) {
        phase = @"notConnected";
    } else if ([phase isEqualToString:@"done"] && [_syncRawReason isEqualToString:@"listed"]) {
        phase = @"idle";
        _syncPhase = @"idle";
        _syncDetail = [NSString stringWithFormat:@"已发现 %lu 条记录，可以开始同步",
                                                 (unsigned long)_deviceFileList.count];
        _syncRawReason = nil;
    } else if (!_syncRunning && connectedNow && [phase isEqualToString:@"idle"] && _syncDetail.length == 0) {
        phase = @"idle";
    }
    d[@"phase"] = phase;
    NSString *detail = _syncDetail;
    if (detail.length == 0) {
        /* 首帧兜底文案：标题说状态，这里只给"下一步做什么"，不重复 */
        if ([phase isEqualToString:@"notConnected"]) {
            detail = @"连接 ER1 后自动同步";
        } else if ([phase isEqualToString:@"idle"]) {
            detail = @"等待自动同步，或点「同步」";
        } else if ([phase isEqualToString:@"done"]) {
            detail = @"已是最新";
        }
    }
    d[@"detail"] = detail ?: @"";
    d[@"progress"] = @(_syncProgress);
    d[@"currentFile"] = _currentSyncFile ?: @"";
    /* 展示用 1 基序号（_syncFileIndex 是「已完成几条」，第一条约等于 1） */
    d[@"fileIndex"] = @(_syncFileIndex + 1);
    d[@"fileTotal"] = @(_syncFileTotal);
    d[@"lastSyncAt"] = _lastSyncAt ?: [NSNull null];
    d[@"lastSyncText"] = [self formattedLastSync];
    d[@"pending"] = @([self pendingSyncCount]);
    d[@"hasListed"] = @(_hasListedOnce);
    d[@"deviceListCount"] = @(_deviceFileList.count);
    d[@"error"] = _syncErrorReason ?: @"";
    d[@"reason"] = _syncRawReason ?: @"";
    d[@"uploadPhase"] = _uploadPhaseText ?: @"";
    d[@"uploadDone"] = @(_uploadDoneCount);
    d[@"uploadTotal"] = @(_uploadTotalCount);
    d[@"uploadError"] = _uploadErrorText ?: @"";
    /* v18（UX v5）：上传段自己的状态，与同步段分开上屏 */
    d[@"uploading"] = @(_uploadCurrentRID != nil || _uploadingRIDs.count > 0);
    d[@"uploadCurrentRID"] = _uploadCurrentRID ?: @"";
    d[@"lastUploadText"] = [self formattedLastUpload];
    d[@"autoUpload"] = @(self.autoUploadAfterSync);
    return d;
}

- (NSArray<NSDictionary<NSString *, id> *> *)mergedRecords {
#if DEBUG
    if ([UIDemoState active]) return [UIDemoState records];
#endif
    if ([DemoState active]) {
        return [DemoState snapshot][@"records"] ?: @[];
    }
    NSMutableDictionary<NSString *, NSMutableDictionary *> *byRID = [NSMutableDictionary dictionary];
    // 1) 历史（本地已同步/已上传/失败）
    for (NSString *rid in _syncHistory) {
        NSMutableDictionary *row = [NSMutableDictionary dictionary];
        row[@"rid"] = rid;
        row[@"bytes"] = _syncHistory[rid][@"bytes"] ?: @0;
        row[@"durationH"] = _syncHistory[rid][@"durationH"] ?: @0;
        row[@"status"] = _syncHistory[rid][@"status"] ?: @"synced";
        row[@"lastError"] = _syncHistory[rid][@"lastError"] ?: @"";
        [byRID setObject:row forKey:rid];
    }
    // 2) 设备 LIST
    for (NSDictionary *item in _deviceFileList) {
        NSString *rid = item[@"name"];
        if (rid.length == 0) continue;
        NSMutableDictionary *row = byRID[rid];
        if (row == nil) {
            row = [NSMutableDictionary dictionary];
            row[@"rid"] = rid;
            row[@"status"] = @"pending";
            row[@"bytes"] = @0;
            row[@"durationH"] = @0;
            byRID[rid] = row;
        }
        row[@"source"] = @"device";
    }
    // 2.5) 云端 catalog：只用来判断「是否已上传」，不新增只存在于云端的行
    //      （列表 = 本机历史 ∪ 当前 ER1 LIST；云端仅提供上传状态）
    for (NSString *rid in _cloudRecords) {
        NSDictionary *cloud = _cloudRecords[rid];
        NSMutableDictionary *row = byRID[rid];
        if (row == nil) continue;
        row[@"status"] = @"uploaded";
        row[@"source"] = row[@"source"] ?: @"cloud";
        if ([row[@"bytes"] unsignedLongLongValue] == 0) {
            unsigned long long b = [cloud[@"bytes"] unsignedLongLongValue];
            if (b > 0) row[@"bytes"] = @(b);
        }
        if ([row[@"durationH"] doubleValue] <= 0) {
            double d = [cloud[@"durationH"] doubleValue];
            if (d > 0) row[@"durationH"] = @(d);
        }
    }
    // 3) 当前正在回读/上传的标出来
    for (NSString *rid in byRID) {
        if (_syncRunning && [_currentSyncFile isEqualToString:rid]) {
            byRID[rid][@"status"] = @"syncing";
            byRID[rid][@"progress"] = @(_syncProgress);
        } else if (_uploadCurrentRID != nil && [_uploadCurrentRID isEqualToString:rid]) {
            byRID[rid][@"status"] = @"uploading";
            byRID[rid][@"progress"] = @(_uploadTotalCount > 0
                                            ? (double)_uploadDoneCount / (double)_uploadTotalCount
                                            : -1);
        }
    }
    // 4) 本地文件大小兜底
    for (NSString *rid in byRID) {
        NSMutableDictionary *row = byRID[rid];
        if ([row[@"bytes"] unsignedLongLongValue] == 0) {
            NSDictionary *attrs = [[NSFileManager defaultManager]
                attributesOfItemAtPath:[_syncStore datPathNamed:rid]
                                 error:NULL];
            unsigned long long bytes = [attrs[NSFileSize] unsignedLongLongValue];
            if (bytes > 0) {
                row[@"bytes"] = @(bytes);
                row[@"durationH"] = @((double)(bytes > 30 ? bytes - 30 : bytes) / 125.0 / 3600.0);
            }
        }
    }
    NSArray *rows = [byRID.allValues sortedArrayUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
        return [b[@"rid"] compare:a[@"rid"]];  // RYYYYMMDDHHMMSS 字典序 = 时间序
    }];
    return rows;
}

// ---------------------------------------------------------------- 自动同步（UX §4）

- (NSString *)actionableDetailForGate:(NSString *)gate {
    if ([gate isEqualToString:@"notConnected"]) return @"连接 ER1 后自动开始";
    if ([gate isEqualToString:@"blocked_charging"]) return @"拔掉数据线后自动同步";
    if ([gate isEqualToString:@"blocked_recording"]) return @"录制结束后自动同步";
    if ([gate isEqualToString:@"busy"]) return @"同步进行中";
    return [self humanTextForReason:gate];
}

- (BOOL)isDeviceRecording {
    return _curStatus == 2;
}

/** 自动同步闸门：ok / notConnected / blocked_charging / blocked_recording / busy */
- (NSString *)syncGateReasonRequireAutoToggle:(BOOL)requireToggle {
    if (requireToggle && !self.autoSyncEnabled) return @"auto_off";
    if (_syncRunning) return @"busy";
    if (![self transportConnected]) return @"notConnected";
    if (_chargingFromRt) return @"blocked_charging";
    /* 2026-11-07 用户要求：测量中也允许同步（后台回传是核心场景）。
       不再 App 侧预判 blocked_recording；若设备真的回 0xFB DeviceOccupied，
       引擎会退避，状态显示「设备忙」并自动重试，而不是提前禁用按钮。 */
    return @"ok";
}

- (void)scheduleAutoSyncAfter:(NSTimeInterval)delay reason:(NSString *)why {
    /* v33：回读/上传链路停用 —— 这里集中早退（实现保留，恢复时改 kER1SyncDisabled）。 */
    if (kER1SyncDisabled) return;
    if (!self.autoSyncEnabled || _autoSyncSuppressed) return;
    [_autoSyncTimer invalidate];
    __weak typeof(self) weakSelf = self;
    _autoSyncTimer = [NSTimer scheduledTimerWithTimeInterval:delay
                                                    repeats:NO
                                                      block:^(NSTimer *_Nonnull t) {
        __strong typeof(weakSelf) self_ = weakSelf;
        [self_ autoSyncTick:why];
    }];
}

- (void)autoSyncTick:(NSString *)why {
    if (kER1SyncDisabled) return;   /* v33：停用期间绝不进入同步流程（日志里也不会出现「开始/触发」） */
    if (!self.autoSyncEnabled || _syncRunning) return;
    NSString *gate = [self syncGateReasonRequireAutoToggle:YES];
    if (![gate isEqualToString:@"ok"]) {
        _syncPhase = gate;
        _syncDetail = [self actionableDetailForGate:gate];
        [Log info:@"记录同步：自动同步跳过（%@，原因 %@）", why ?: @"?", gate];
        [self notifyDelegate];
        return;
    }
    NSTimeInterval now = CACurrentMediaTime();
    if (now - _lastAutoAttemptAt < 60) return;  // 触发抖动保护
    /* v25（E）：刚结束一轮就别马上再来一轮（哪怕这轮是后台/手动触发的，没走上面的 _lastAutoAttemptAt）。
       否则「连接后 3s 自动同步」会紧跟上一条后台重连触发的同步，白读一遍设备 LIST 还多弹一条通知。 */
    if (now - _lastSyncFinishedAt < 45) {
        [Log info:@"记录同步：自动同步跳过（%@，刚结束一轮 %.0fs 前）", why ?: @"?",
                    now - _lastSyncFinishedAt];
        return;
    }
    /* v25（F）：设备清单里没有「本机历史里没有的 RID」就跳过整轮回读。
       实测 ER1 链路约每 100 秒断一次（CBError.Unknown，设备侧断开），每次重连都会触发一轮
       「回读→发现 0 条新记录」，既费电又让「已下载到本地」通知刷屏。连接后 1s 已经做过 LIST，
       这里直接用它的快照判断；手动点「同步」不受这个限制（要强制刷新就手动点）。 */
    if (_hasListedOnce) {
        BOOL hasNew = NO;
        for (NSDictionary *item in _deviceFileList) {
            NSString *rid = item[@"name"];
            if (rid.length > 0 && _syncHistory[rid] == nil) {
                hasNew = YES;
                break;
            }
        }
        if (!hasNew) {
            [Log info:@"记录同步：设备里没有新记录，跳过自动同步（%@）", why ?: @"?"];
            _syncPhase = @"idle";
            _syncDetail = _lastSyncAt != nil ? @"已是最新" : @"设备里还没有记录";
            [self notifyDelegate];
            return;
        }
    }
    _lastAutoAttemptAt = now;
    [Log info:@"记录同步：自动同步触发（%@）", why ?: @"?"];
    [self startSyncInternalRequireGate:YES manual:NO];
}

- (void)appDidBecomeActive:(NSNotification *)note {
    (void)note;
    /* v33：回前台不再做任何同步动作。原来这里会排「1s 自动同步 / 6h 兜底」、补传未上传产物、
       刷云端 catalog；回读/上传链路停用后整段删除（同步/上传方法本身仍保留在下面与 git history）。
       故意保留这个观察者 + 空实现：将来恢复链路时只要在这里把原逻辑加回来（改 kER1SyncDisabled）。 */
}

// ---------------------------------------------------------------- 开始/停止同步

- (void)startSyncInternalRequireGate:(BOOL)requireGate manual:(BOOL)manual {
    /* v33：链路停用 —— 任何路径走到这里都不启动回读（含模拟器 demo 钩子与手动调用）。 */
    if (kER1SyncDisabled) return;
    if (_syncRunning) return;
    if (requireGate) {
        NSString *gate = [self syncGateReasonRequireAutoToggle:!manual];
        if (![gate isEqualToString:@"ok"]) {
            _syncPhase = gate;
            _syncDetail = [self humanTextForReason:gate];
            [self notifyDelegate];
            return;
        }
    }
    [self setupFileSyncIfNeeded];
    if (_fileSyncAdapter == nil) {
        _syncPhase = @"error";
        _syncDetail = @"本地存储不可用，无法同步";
        _syncErrorReason = _syncDetail;
        [self notifyDelegate];
        return;
    }
    _syncRunning = YES;
    _newRecordsThisRound = 0;  /* v25（E）：新一轮开始清零，结束按「本轮新增几条」决定是否通知 */
    _syncErrorReason = nil;
    _syncRawReason = nil;
    _syncPhase = @"listing";
    _syncDetail = @"检查设备记录…";
    /* v28b：新一轮**不清**进度 —— 引擎的会话预算（10 分钟 / 4 MB）会把大文件切成几轮，
       每轮清零看起来就是"快完了又倒退"。进度在换文件时由 handleAdapterEvent 清零。 */
    _currentSyncFile = nil;
    _syncFileIndex = 0;
    _uploadErrorText = nil;
    _uploadCancelRequested = NO;  /* 新一轮同步：恢复自动上传 */
    [Log info:@"记录同步：开始（%@）", manual ? @"手动" : @"自动"];
    [_fileSyncAdapter start];
    [self notifyDelegate];
}

- (void)syncNowManual {
    if (_syncRunning) return;
    NSString *gate = [self syncGateReasonRequireAutoToggle:NO];
    if ([gate isEqualToString:@"busy"]) return;
    if ([gate isEqualToString:@"notConnected"]) {
        // 未连接：给 UI 明确原因（UX §2.3 notConnected 行）
        _syncPhase = @"notConnected";
        _syncDetail = [self actionableDetailForGate:@"notConnected"];
        [self notifyDelegate];
        return;
    }
    [self startSyncInternalRequireGate:NO manual:YES];
}

- (void)cancelSyncOnly {
    if (!_syncRunning) return;
    [_fileSyncAdapter stop];
    _syncPhase = @"idle";
    _syncDetail = @"已停止同步";
    _syncRunning = NO;
    [Log info:@"记录同步：用户停止同步（解析/上传继续）"];
    [self notifyDelegate];
}

- (void)refreshDeviceListWithCompletion:(void (^)(NSString *))completion {
    if (![self transportConnected]) {
        if (completion) completion(@"未连接设备，连接后才能刷新");
        return;
    }
    if (_syncRunning) {
        if (completion) completion(@"同步进行中，稍后自动刷新");
        return;
    }
    [self setupFileSyncIfNeeded];
    if (_fileSyncAdapter == nil) {
        if (completion) completion(@"本地存储不可用，无法刷新");
        return;
    }
    __weak typeof(self) weakSelf = self;
    [_fileSyncAdapter refreshListWithCompletion:^(NSArray<NSDictionary *> *list, NSError *error) {
        __strong typeof(weakSelf) self_ = weakSelf;
        if (self_ == nil) return;
        if (list != nil) {
            self_->_deviceFileList = list;
            self_->_syncFileTotal = list.count;
            self_->_hasListedOnce = YES;
            self_->_syncPhase = @"idle";
            self_->_syncDetail = [NSString stringWithFormat:@"已发现 %lu 条记录，可以开始同步",
                                                            (unsigned long)list.count];
            self_->_syncRawReason = nil;
            self_->_syncErrorReason = nil;
            [self_ notifyDelegate];
            if (completion) completion(nil);
        } else {
            if (completion) completion(error.localizedDescription ?: @"读取设备列表失败");
        }
    }];
}

- (BOOL)transportConnected {
    id<Er1SyncTransport> t = _central;
#if TARGET_OS_SIMULATOR
    if (_simTransport != nil) t = _simTransport;
#endif
    return [t respondsToSelector:@selector(er1SyncIsConnected)] && [t er1SyncIsConnected];
}

- (void)retryBlockedSyncNow {
    [Log info:@"记录同步：用户点「稍后重试」→ 重置节流并立即重判闸门"];
    _lastAutoAttemptAt = 0;
    _autoSyncSuppressed = NO;
    NSString *gate = [self syncGateReasonRequireAutoToggle:NO];
    if ([gate isEqualToString:@"ok"]) {
        [self startSyncInternalRequireGate:NO manual:YES];
    } else {
        _syncPhase = gate;
        _syncDetail = [self humanTextForReason:gate];
        [self notifyDelegate];
    }
}

/** 拉云端 catalog，作为「是否已上传」的权威判断；失败保留旧数据并只记日志。 */
- (void)refreshCloudRecordsWithCompletion:(void (^)(NSString *_Nullable note))completion {
    if (_cloudFetching) { if (completion) completion(@"正在刷新云端记录"); return; }
    NSString *base = self.workerBaseURL;
    if (base.length == 0) { if (completion) completion(@"还没有填写 Worker 地址"); return; }
    NSError *credErr = nil;
    NSString *source = nil;
    UploaderCredentials *cred = [UploaderCredentials loadOrImportOnceFromDirectory:_syncStore.rootDir
                                                                           source:&source
                                                                            error:&credErr];
    if (cred == nil) { if (completion) completion(@"还没有填写 Access Token"); return; }
    NSURLComponents *comp = [NSURLComponents componentsWithString:base];
    if (comp == nil) { if (completion) completion(@"Worker 地址无效"); return; }
    NSString *path = comp.path ?: @"";
    while ([path hasSuffix:@"/"]) path = [path substringToIndex:path.length - 1];
    comp.path = [path stringByAppendingString:@"/api/records"];
    comp.queryItems = @[ [NSURLQueryItem queryItemWithName:@"limit" value:@"200"],
                         [NSURLQueryItem queryItemWithName:@"offset" value:@"0"] ];
    NSURL *url = comp.URL;
    if (url == nil) { if (completion) completion(@"Worker 地址无效"); return; }
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.timeoutInterval = 12;
    [req setValue:@"application/json" forHTTPHeaderField:@"Accept"];
    [req setValue:cred.clientId forHTTPHeaderField:@"CF-Access-Client-Id"];
    [req setValue:cred.clientSecret forHTTPHeaderField:@"CF-Access-Client-Secret"];
    _cloudFetching = YES;
    __weak typeof(self) weakSelf = self;
    NSURLSession *session = [NSURLSession sessionWithConfiguration:
        [NSURLSessionConfiguration ephemeralSessionConfiguration]];
    [[session dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
        NSInteger status = [(NSHTTPURLResponse *)resp statusCode];
        NSDictionary *json = data.length ? [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL] : nil;
        NSArray *records = [json isKindOfClass:[NSDictionary class]] ? json[@"records"] : nil;
        dispatch_async(dispatch_get_main_queue(), ^{
            __strong typeof(weakSelf) self_ = weakSelf;
            if (self_ == nil) return;
            self_->_cloudFetching = NO;
            NSString *note = nil;
            if (err != nil) {
                note = [NSString stringWithFormat:@"连不上：%@", err.localizedDescription];
            } else if (status == 401 || status == 403) {
                note = @"Access 校验失败（401/403）";
            } else if (![records isKindOfClass:[NSArray class]]) {
                note = [NSString stringWithFormat:@"云端记录格式不对（HTTP %ld）", (long)status];
            } else {
                NSMutableDictionary *map = [NSMutableDictionary dictionary];
                for (NSDictionary *rec in records) {
                    if (![rec isKindOfClass:[NSDictionary class]]) continue;
                    NSString *rid = [rec[@"record_id"] description];
                    if (rid.length == 0) continue;
                    unsigned long long bytes = 0;
                    for (NSDictionary *f in rec[@"files"]) {
                        if ([f isKindOfClass:[NSDictionary class]]) bytes += [f[@"bytes"] unsignedLongLongValue];
                    }
                    map[rid] = @{ @"bytes" : @(bytes),
                                  @"durationH" : rec[@"duration_h"] ?: @0 };
                }
                self_->_cloudRecords = map;
                self_->_cloudFetchedAt = [[NSDate date] timeIntervalSince1970];
                [Log info:@"记录同步：云端记录已刷新（%lu 条）", (unsigned long)map.count];
                note = nil;
                [self_ notifyDelegate];
            }
            if (note != nil) [Log warn:@"记录同步：刷新云端记录失败：%@", note];
            if (completion) completion(note);
        });
    }] resume];
}

- (void)retryUploadsIfAny {
    [Log info:@"记录同步：用户点「重试上传」"];
    [self retryPendingUploadsIfConfigured];
    [self notifyDelegate];
}

/* v18（UX v5）：记录页「上传」按钮 —— 手动补传「未上传」的产物。
   与自动路径的区别：不受「同步后自动上传」开关约束、不受 2s 补传节流约束。 */
- (void)uploadPendingNow {
    _uploadCancelRequested = NO;
    _lastPendingRetryAt = 0;
    [Log info:@"记录同步：用户点「上传」→ 立刻补传未上传的产物"];
    [self retryPendingUploadsIncludingFailed:YES];
    [self notifyDelegate];
}

/* v18（UX v5）：记录页「停止」按钮（上传段）。
   取消在飞的上传任务，不再排新 RID；已发出的对象留在 uploaded.json 里，下次只补缺失的。 */
- (void)cancelUploadsNow {
    _uploadCancelRequested = YES;
    NSArray<Uploader *> *live = _activeUploaders.allObjects;
    for (Uploader *uploader in live) [uploader cancel];
    [_activeUploaders removeAllObjects];
    [_uploadingRIDs removeAllObjects];
    _uploadCurrentRID = nil;
    _uploadPhaseText = nil;
    _uploadDoneCount = 0;
    _uploadTotalCount = 0;
    _uploadErrorText = nil;
    if ([_syncPhase isEqualToString:@"uploading"]) {
        _syncPhase = _syncRunning ? @"reading" : @"idle";
        _syncDetail = @"已停止上传";
    }
    [Log info:@"记录同步：用户点「停止上传」（已发出的对象会尽快结束，下次只补缺失）"];
    [self notifyDelegate];
}

- (void)suppressAutoSyncThisSession {
    _autoSyncSuppressed = YES;
    [_autoSyncTimer invalidate];
    [Log info:@"记录同步：用户点「停止等待」→ 本轮不再自动触发（手动仍可）"];
    [self notifyDelegate];
}

- (BOOL)autoSyncSuppressed {
    return _autoSyncSuppressed;
}

// ---------------------------------------------------------------- 上传 / ingest（产品层包装）

- (void)retryPendingUploadsIfConfigured {
    [self retryPendingUploadsIncludingFailed:NO];
}

/** includeFailed=YES 给「上传」/「重试」按钮用：失败记录也要能手动重传；
    自动路径（同步结束/回前台/Wi-Fi 恢复）不包含 failed，避免失败风暴。 */
- (void)retryPendingUploadsIncludingFailed:(BOOL)includeFailed {
    /* v33：不上传 —— 自动/手动补传一律早退（上传实现与 Uploader 保留在仓库）。 */
    if (kER1SyncDisabled) return;
    if ([self uploadConfigProblem] != nil) return;
    /* 节流 + 单 RID 单飞：上传进行中时再次补传会把同一对象并发 PUT/commit，
       触发 R2「Reduce your concurrent request rate for the same object」。 */
    NSTimeInterval now = CACurrentMediaTime();
    if (!includeFailed) {
        if (now - _lastPendingRetryAt < 2.0) return;
    }
    _lastPendingRetryAt = now;
    NSArray *records = _syncHistory.allKeys;
    for (NSString *rid in records) {
        NSDictionary *h = _syncHistory[rid];
        NSString *st = h[@"status"];
        BOOL eligible = [st isEqualToString:@"synced"] || [st isEqualToString:@"waiting_wifi"] ||
                        (includeFailed && [st isEqualToString:@"failed"]);
        if (!eligible) continue;
        NSString *dir = [_syncStore.rootDir stringByAppendingPathComponent:
                                             [NSString stringWithFormat:@"ingest/%@", rid]];
        NSString *manifestPath = [dir stringByAppendingPathComponent:@"manifest.json"];
        NSData *data = [NSData dataWithContentsOfFile:manifestPath];
        if (data.length == 0) continue;
        NSDictionary *manifest = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
        if (![manifest isKindOfClass:[NSDictionary class]]) continue;
        if ([_uploadingRIDs containsObject:rid]) continue;
        [Log info:@"记录同步：补传上次未上传的 %@", rid];
        [self uploadManifest:manifest artifactsDir:dir rid:rid];
    }
}

- (void)postLocalNotificationTitle:(NSString *)title body:(NSString *)body {
    if (!self.notifyOnFinish) return;
    UIApplicationState st = [UIApplication sharedApplication].applicationState;
    if (st == UIApplicationStateActive) return;  // 前台不发（UX §2.5：后台才发）
    if ([DemoState active]) return;              // 截图/演示环境不弹系统框
    /* v25（E）：同标题+同正文 90 秒内只发一条 —— 后台重连 / 连接后定时器 / 手动补传
       可能在同一分钟内各走一遍流程，用户不该收到两条一样的通知。 */
    NSString *key = [NSString stringWithFormat:@"%@|%@", title ?: @"", body ?: @""];
    NSTimeInterval now = CACurrentMediaTime();
    if ([key isEqualToString:_lastNotifyKey] && now - _lastNotifyAt < 90) {
        [Log info:@"记录同步：通知去重（%.0fs 前已发过同一条）", now - _lastNotifyAt];
        return;
    }
    _lastNotifyKey = key;
    _lastNotifyAt = now;
#if TARGET_OS_IPHONE
    UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
    content.title = title;
    content.body = body;
    content.sound = [UNNotificationSound defaultSound];
    UNTimeIntervalNotificationTrigger *trigger =
        [UNTimeIntervalNotificationTrigger triggerWithTimeInterval:1.0 repeats:NO];
    UNNotificationRequest *req = [UNNotificationRequest requestWithIdentifier:[[NSUUID UUID] UUIDString]
                                                                     content:content
                                                                     trigger:trigger];
    [[UNUserNotificationCenter currentNotificationCenter] addNotificationRequest:req
                                                                     withCompletionHandler:^(NSError *_Nullable e) {
                                                                         if (e != nil) {
                                                                             [Log warn:@"记录同步：本地通知失败：%@", e.localizedDescription];
                                                                         }
                                                                     }];
#endif
}

- (void)setupNotificationsIfNeeded {
    if (_notificationsRequested) return;
    _notificationsRequested = YES;
    /* 仅由 setNotifyOnFinish（用户把开关从关→开）调用；同步完成/启动/后台一律不请求。 */
    if ([DemoState active]) return;  /* 截图/演示环境不弹系统授权框 */
#if TARGET_OS_SIMULATOR
    if ([[NSProcessInfo processInfo].environment[@"ER1_SIM_REAL"] isEqualToString:@"1"]) return;
#endif
#if TARGET_OS_IPHONE
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound |
                                             UNAuthorizationOptionBadge)
                          completionHandler:^(BOOL granted, NSError *_Nullable error) {
                              if (error != nil) {
                                  [Log warn:@"记录同步：通知授权失败：%@", error.localizedDescription];
                              } else {
                                  [Log info:@"记录同步：通知权限 %@", granted ? @"已允许" : @"被拒绝"];
                              }
                          }];
#endif
}

// ---------------------------------------------------------------- 存储占用 / 清缓存

- (unsigned long long)sizeOfDirectory:(NSString *)dir {
    if (dir.length == 0) return 0;  /* 还没 setup 时 _syncStore 为 nil，绝不能把 nil 传进 NSURL */
    unsigned long long total = 0;
    NSFileManager *fm = [NSFileManager defaultManager];
    NSURL *url = [NSURL fileURLWithPath:dir];
    NSDirectoryEnumerator *en = [fm enumeratorAtURL:url
                         includingPropertiesForKeys:@[ NSURLFileSizeKey ]
                                            options:0
                                       errorHandler:^BOOL(NSURL *_Nonnull u, NSError *_Nonnull e) {
                                           return YES;
                                       }];
    for (NSURL *u in en) {
        NSNumber *size = nil;
        [u getResourceValue:&size forKey:NSURLFileSizeKey error:NULL];
        total += size.unsignedLongLongValue;
    }
    return total;
}

- (NSDictionary<NSString *, NSNumber *> *)storageUsage {
    if ([DemoState active]) {
        /* 截图演示：给出合理的占用数字（真实设备上按磁盘计算） */
        return @{
            @"datBytes" : @(11747334ull),
            @"artifactBytes" : @(24576000ull),
            @"logBytes" : @(1258291ull),
            @"totalBytes" : @(11747334ull + 24576000ull + 1258291ull),
        };
    }
    unsigned long long datBytes = 0;
    NSFileManager *fm = [NSFileManager defaultManager];
    if (_syncStore == nil) {
        return @{@"datBytes" : @0, @"artifactBytes" : @0, @"logBytes" : @0, @"totalBytes" : @0};
    }
    for (NSString *name in [fm contentsOfDirectoryAtPath:_syncStore.rootDir error:NULL]) {
        if (![name.pathExtension.lowercaseString isEqualToString:@"dat"]) continue;
        NSDictionary *attrs = [fm attributesOfItemAtPath:
                                            [_syncStore.rootDir stringByAppendingPathComponent:name]
                                                     error:NULL];
        datBytes += [attrs[NSFileSize] unsignedLongLongValue];
    }
    unsigned long long artifactBytes = [self sizeOfDirectory:
                                                    [_syncStore.rootDir stringByAppendingPathComponent:@"ingest"]];
    unsigned long long logBytes = 0;
    NSString *doc = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
    for (NSString *n in @[ @"er1bridge.log", @"er1bridge.log.1" ]) {
        NSDictionary *attrs = [fm attributesOfItemAtPath:[doc stringByAppendingPathComponent:n] error:NULL];
        logBytes += [attrs[NSFileSize] unsignedLongLongValue];
    }
    return @{
        @"datBytes" : @(datBytes),
        @"artifactBytes" : @(artifactBytes),
        @"logBytes" : @(logBytes),
        @"totalBytes" : @(datBytes + artifactBytes + logBytes),
    };
}

/* v24（A）：上传成功后自动删除本机文件（用户原话：「上传完了就能删了」）。
 *
 * 删什么：该 RID 的 `<root>/<rid>.dat`（回读原件）+ `<root>/ingest/<rid>/`（6 产物 + manifest +
 *         uploaded.json 断点）。
 * 留什么：`_syncHistory[rid]` 这一行（status=uploaded、bytes、durationH、uploadedAt）——
 *         记录页仍显示「已上传」与原始大小/时长，只是本机不再占空间。
 *
 * 安全边界：
 *   * 只在 commit 成功的回调里、只针对刚成功的那个 rid 调用，绝不扫全表；
 *   * 删除在后台队列做，失败只记 warn，不影响「已上传」状态；
 *   * 同步进行中不删（正在写 .partial/产物，删目录会打断回读）。
 * 设置页的「清除已上传缓存」保留为兜底（清理升级前遗留的旧数据）。 */
- (void)deleteLocalFilesForUploadedRID:(NSString *)rid {
    if (rid.length == 0 || _syncStore == nil) return;
    if ([DemoState active]) return; /* 截图/演示环境不碰文件 */
    NSString *rootDir = _syncStore.rootDir;
    if (rootDir.length == 0) return;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        NSFileManager *fm = [NSFileManager defaultManager];
        NSError *firstError = nil;

        NSString *ingestDir = [rootDir stringByAppendingPathComponent:
                                            [NSString stringWithFormat:@"ingest/%@", rid]];
        if ([fm fileExistsAtPath:ingestDir]) {
            NSError *err = nil;
            if (![fm removeItemAtPath:ingestDir error:&err]) firstError = err;
        }
        NSString *datPath = [rootDir stringByAppendingPathComponent:
                                          [NSString stringWithFormat:@"%@.dat", rid]];
        if ([fm fileExistsAtPath:datPath]) {
            NSError *err = nil;
            if (![fm removeItemAtPath:datPath error:&err] && firstError == nil) firstError = err;
        }

        dispatch_async(dispatch_get_main_queue(), ^{
            if (firstError != nil) {
                /* 删除失败不改上传状态：记录仍是「已上传」，只是本机多占一点空间。 */
                [Log warn:@"上传完成：删除本机文件失败 %@：%@", rid,
                            firstError.localizedDescription ?: @"未知原因"];
                return;
            }
            NSMutableDictionary *h = [self->_syncHistory[rid] mutableCopy];
            if (h != nil) {
                h[@"localClearedAt"] = @([[NSDate date] timeIntervalSince1970]);
                self->_syncHistory[rid] = h;
                [self persistSyncHistory];
            }
            [Log info:@"上传完成：已删除本机文件 %@", rid];
            [self notifyDelegate];
        });
    });
}

- (void)clearUploadedLocalCacheWithCompletion:(void (^)(unsigned long long, NSError *_Nullable))completion {
    if (_syncRunning) {
        /* 同步中禁清：正在写 .partial / 产物，删目录会打断回读 */
        if (completion) completion(0, [NSError errorWithDomain:@"Er1Sync" code:1
                                                       userInfo:@{NSLocalizedDescriptionKey : @"同步进行中，请稍后再清除"}]);
        return;
    }
    if (_syncStore == nil) {
        if (completion) completion(0, nil);
        return;
    }
    /* 主线程快照（_syncHistory 只在主线程读写，避免 mutable-while-enumerating） */
    NSMutableArray<NSString *> *toDelete = [NSMutableArray array];
    for (NSString *rid in _syncHistory) {
        if ([_syncHistory[rid][@"status"] isEqualToString:@"uploaded"]) [toDelete addObject:rid];
    }
    NSString *rootDir = _syncStore.rootDir;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        unsigned long long freed = 0;
        NSFileManager *fm = [NSFileManager defaultManager];
        for (NSString *rid in toDelete) {
            NSString *dir = [rootDir stringByAppendingPathComponent:
                                         [NSString stringWithFormat:@"ingest/%@", rid]];
            freed += [self sizeOfDirectory:dir];
            [fm removeItemAtPath:dir error:NULL];
            NSString *dat = [rootDir stringByAppendingPathComponent:
                                          [NSString stringWithFormat:@"%@.dat", rid]];
            NSDictionary *attrs = [fm attributesOfItemAtPath:dat error:NULL];
            freed += [attrs[NSFileSize] unsignedLongLongValue];
            [fm removeItemAtPath:dat error:NULL];
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            for (NSString *rid in toDelete) {
                NSMutableDictionary *h = [self->_syncHistory[rid] mutableCopy];
                if (h == nil) continue;
                h[@"localClearedAt"] = @([[NSDate date] timeIntervalSince1970]);
                self->_syncHistory[rid] = h;
            }
            [self persistSyncHistory];
            [Log info:@"记录同步：清除已上传缓存，释放 %.1f MB（%lu 条）", (double)freed / 1048576.0,
                        (unsigned long)toDelete.count];
            if (completion) completion(freed, nil);
            [self notifyDelegate];
        });
    });
}
// ---------------------------------------------------------------- 通知列表刷新

- (void)uiRefresh {
    if ([DemoState active]) {
        [self notifyDelegate];
        return;
    }
    /* 从适配器同步当前 LOOP/进度（不启动新会话） */
    if (_fileSyncAdapter != nil) {
        NSDictionary *st = [_fileSyncAdapter statusJSON];
        NSArray *list = st[@"list"];
        if ([list isKindOfClass:[NSArray class]]) {
            _deviceFileList = list;
        }
        NSNumber *off = st[@"engine_offset"];
        NSNumber *size = st[@"engine_size"];
        if (size.unsignedLongLongValue > 0) {
            _syncProgress = MIN(1.0, (double)off.unsignedLongLongValue / (double)size.unsignedLongLongValue);
        }
    }
    /* v33：原来这里还有「6h 没同步就补一轮」的兜底 —— 链路停用后删除，绝不再自动触发。 */
    [self notifyDelegate];
}

@end
