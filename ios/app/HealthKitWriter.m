/* HealthKitWriter.m */

#import "HealthKitWriter.h"

#import <HealthKit/HealthKit.h>

#import "Log.h"

/* 心率写入节流：一分钟一条。
 *
 * 为什么从 5 秒放宽到 60 秒（2026-10-31）：
 *   - Health 里的心率曲线是分钟级/小时级趋势，1 分钟一个点完全够看；
 *   - Apple Watch 自己在静息状态下本来就是几分钟一条，我们写 1 分钟已经更密；
 *   - 我们自己的 HRV 分析不读 Health 的心率，用的是原始 RR（CSV 里每拍都有），
 *     所以这条曲线变粗不影响任何分析精度；
 *   - 写入量从 17,280 条/天降到 1,440 条/天（1/12），省掉大量数据库事务与同步排队。
 * SDNN 不动：heartRateVariabilitySDNN 的定义就是约 5 分钟窗，口径必须和 Apple 一致。
 */
static const NSTimeInterval kHrMinInterval = 60.0;
/* 心跳序列单个包最长 30 秒，超过就收尾重开（避免一个 builder 无限长） */
static const NSTimeInterval kSeriesMaxSpan = 30.0;
/* 两拍间隔超过它就认为中间漏拍，序列里标 precededByGap */
static const NSTimeInterval kSeriesGap = 2.5;

@interface HealthKitWriter ()
@property (nonatomic, strong, nullable) HKHealthStore *store;
@property (nonatomic, strong, nullable) HKDevice *device;
@property (nonatomic, assign) BOOL authorized;
@property (nonatomic, assign) BOOL requested;
@property (nonatomic, assign) BOOL denied;

/* 节流/序列状态（都在 _q 上访问） */
@property (nonatomic, strong, nullable) NSDate *lastHrWrite;
@property (nonatomic, strong, nullable) HKHeartbeatSeriesBuilder *series;
@property (nonatomic, strong, nullable) NSDate *seriesStart;
@property (nonatomic, strong, nullable) NSDate *lastBeatDate;
@property (nonatomic, assign) NSUInteger seriesBeats;
@end

@implementation HealthKitWriter {
    dispatch_queue_t _q;
}

- (BOOL)writesHeartbeatSeries {
    return [[NSUserDefaults standardUserDefaults] boolForKey:@"er1.healthSeries"];
}

- (void)setWritesHeartbeatSeries:(BOOL)writesHeartbeatSeries {
    [[NSUserDefaults standardUserDefaults] setBool:writesHeartbeatSeries forKey:@"er1.healthSeries"];
    [[NSUserDefaults standardUserDefaults] synchronize];
}

+ (instancetype)shared {
    static HealthKitWriter *shared = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        shared = [[HealthKitWriter alloc] initPrivate];
    });
    return shared;
}

- (instancetype)initPrivate {
    self = [super init];
    if (self) {
        _q = dispatch_queue_create("ee.7f.er1rrbridge.healthkit", DISPATCH_QUEUE_SERIAL);
        if ([HKHealthStore isHealthDataAvailable]) {
            _store = [[HKHealthStore alloc] init];
            /* HKDevice 没有工厂方法，只有 8 参数指定初始化器 */
            _device = [[HKDevice alloc] initWithName:@"ER1 贴片"
                                        manufacturer:@"Lepu"
                                               model:@"ER1"
                                     hardwareVersion:nil
                                     firmwareVersion:nil
                                     softwareVersion:@"0.1.0"
                                     localIdentifier:nil
                                 UDIDeviceIdentifier:nil];
        }
        _authorized = NO;
        _requested = NO;
        _denied = NO;
    }
    return self;
}

- (BOOL)isAvailable {
    return self.store != nil;
}

#pragma mark - 授权

- (NSSet<HKObjectType *> *)writeTypes {
    NSMutableSet *s = [NSMutableSet set];
    HKQuantityType *hr = [HKQuantityType quantityTypeForIdentifier:HKQuantityTypeIdentifierHeartRate];
    HKQuantityType *sdnn =
        [HKQuantityType quantityTypeForIdentifier:HKQuantityTypeIdentifierHeartRateVariabilitySDNN];
    if (hr) {
        [s addObject:hr];
    }
    if (sdnn) {
        [s addObject:sdnn];
    }
    HKSeriesType *beat = [HKSeriesType seriesTypeForIdentifier:HKDataTypeIdentifierHeartbeatSeries];
    if (beat) {
        [s addObject:beat];
    }
    return s;
}

- (ER1HealthWriteStatus)writeAuthorizationStatus {
    if (self.store == nil) return ER1HealthWriteStatusUnavailable;
    BOOL anyAuthorized = NO;
    BOOL anyDenied = NO;
    for (HKObjectType *type in [self writeTypes]) {
        HKAuthorizationStatus status = HKAuthorizationStatusNotDetermined;
        /* 心跳序列（HKSeriesType）在个别系统版本上查状态会抛异常：
           @try 兜住，按「未决定」处理，绝不因为一次查询把开关点崩。 */
        @try {
            status = [self.store authorizationStatusForType:type];
        } @catch (NSException *e) {
            [Log warn:@"HealthKit：查询 %@ 授权状态异常：%@", type.identifier, e.reason ?: @"未知"];
            continue;
        }
        if (status == HKAuthorizationStatusSharingAuthorized) anyAuthorized = YES;
        else if (status == HKAuthorizationStatusSharingDenied) anyDenied = YES;
    }
    if (anyAuthorized) return ER1HealthWriteStatusAuthorized;
    if (anyDenied) return ER1HealthWriteStatusDenied;
    return ER1HealthWriteStatusNotDetermined;
}

- (void)requestAuthorizationWithCompletion:(void (^)(BOOL, NSError *_Nullable))cb {
    void (^reply)(BOOL, NSError *) = ^(BOOL ok, NSError *err) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (cb) {
                cb(ok, err);
            }
        });
    };

    if (self.store == nil) {
        reply(NO, nil);
        return;
    }

    /* v24（D）：先看系统状态。已决定的情况绝不再调 requestAuthorization
       （它不弹框、回调也不保证回来，就是「点了没反应」的根因）。 */
    ER1HealthWriteStatus status = [self writeAuthorizationStatus];
    if (status == ER1HealthWriteStatusAuthorized) {
        self.authorized = YES;
        self.denied = NO;
        self.requested = YES;
        reply(YES, nil);
        return;
    }
    if (status == ER1HealthWriteStatusDenied) {
        self.authorized = NO;
        self.denied = YES;
        [Log info:@"HealthKit：写入权限已被拒绝（系统不会再弹框）"];
        reply(NO, nil);
        return;
    }

    NSSet *types = [self writeTypes];
    if (types.count == 0) {
        [Log warn:@"HealthKit：本系统不支持要写的类型"];
        self.denied = YES;
        reply(NO, nil);
        return;
    }
    self.requested = YES;
    __weak typeof(self) weakSelf = self;
    [self.store requestAuthorizationToShareTypes:types readTypes:nil
                                     completion:^(BOOL success, NSError *_Nullable error) {
        __strong typeof(weakSelf) self_ = weakSelf;
        if (self_ == nil) {
            return;
        }
        /* 系统回调的 success 只代表流程跑完；真实结果用状态复核（用户点了允许 → Authorized） */
        ER1HealthWriteStatus after = [self_ writeAuthorizationStatus];
        BOOL granted = (after == ER1HealthWriteStatusAuthorized);
        self_.authorized = granted;
        self_.denied = !granted;
        if (granted) {
            [Log info:@"HealthKit：写入授权已获得（HR / SDNN / 心跳序列）"];
        } else if (after == ER1HealthWriteStatusDenied) {
            [Log warn:@"HealthKit：用户拒绝写入授权"];
        } else {
            [Log warn:@"HealthKit：授权状态仍未决定（%@）", error.localizedDescription ?: @"无错误信息"];
        }
        reply(granted, granted ? nil : error);
    }];
}

/* 主页「写入健康 App」开关的三态判断（#40 v34：从 BridgeViewController.healthChanged
 * 原样搬进来，逻辑一行没改，只是让 SwiftUI 也能调）。见 HealthKitWriter.h 的注释。 */
- (void)setWritesHeartbeatSeriesFromUI:(BOOL)on
                            completion:(void (^_Nullable)(ER1HealthToggleResult,
                                                          NSString *_Nullable))completion {
    void (^reply)(ER1HealthToggleResult, NSString *_Nullable) =
        ^(ER1HealthToggleResult result, NSString *_Nullable message) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (completion) {
                    completion(result, message);
                }
            });
        };

    if (!on) {
        self.writesHeartbeatSeries = NO;
        reply(ER1HealthToggleResultOff, nil);
        return;
    }
    if (![self isAvailable]) {
        /* iPad 无 Health / 模拟器：明确告知，开关回弹（不能"点了没反应"）。 */
        self.writesHeartbeatSeries = NO;
        reply(ER1HealthToggleResultUnavailable, @"这台设备不能写入健康数据。");
        return;
    }
    ER1HealthWriteStatus status = [self writeAuthorizationStatus];
    if (status == ER1HealthWriteStatusAuthorized) {
        /* 系统权限早就给了：直接开，不要再走 requestAuthorization（它不会再弹框） */
        self.writesHeartbeatSeries = YES;
        [Log info:@"主页：写入健康 开（系统已授权）"];
        reply(ER1HealthToggleResultOn, nil);
        return;
    }
    if (status == ER1HealthWriteStatusDenied) {
        /* 已经拒绝过：requestAuthorization 不弹框也不回调 → 只能引导去设置 */
        self.writesHeartbeatSeries = NO;
        reply(ER1HealthToggleResultDenied,
              @"之前拒绝过健康数据写入。请到「设置 › 隐私与安全性 › 健康 › ER1 RR 桥」里打开权限。");
        return;
    }
    /* 未决定：请求权限（系统只在第一次弹框）。 */
    __weak typeof(self) weakSelf = self;
    [self requestAuthorizationWithCompletion:^(BOOL granted, NSError *_Nullable error) {
        __strong typeof(weakSelf) self_ = weakSelf;
        if (self_ == nil) {
            return;
        }
        self_.writesHeartbeatSeries = granted;
        if (granted) {
            [Log info:@"主页：写入健康 开（刚授权）"];
            reply(ER1HealthToggleResultOn, nil);
            return;
        }
        NSString *message = error.localizedDescription.length > 0
                                ? error.localizedDescription
                                : @"未获得健康数据写入权限。请到「设置 › 隐私与安全性 › 健康 › ER1 RR 桥」里打开。";
        reply(ER1HealthToggleResultFailed, message);
    }];
}

#pragma mark - 写入工具
- (void)saveSample:(HKSample *)sample what:(NSString *)what {
    HKHealthStore *store = self.store;
    if (store == nil || sample == nil) {
        return;
    }
    [store saveObject:sample
        withCompletion:^(BOOL success, NSError *_Nullable error) {
            if (!success) {
                /* 失败不刷屏：只在日志里留一行，便于排查（Health 权限被关也会这样） */
                [Log warn:@"HealthKit：写入 %@ 失败：%@", what,
                            error.localizedDescription ?: @"未知"];
            }
        }];
}

/// 幂等元数据：同一时间段重连补写时按新版覆盖，不会重复堆叠
- (NSDictionary *)syncMetadata:(NSString *)key date:(NSDate *)date {
    long long ms = (long long)llround([date timeIntervalSince1970] * 1000.0);
    return @{
        HKMetadataKeySyncIdentifier : [NSString stringWithFormat:@"%@-%lld", key, ms],
        HKMetadataKeySyncVersion : @1,
        HKMetadataKeyExternalUUID : [NSString stringWithFormat:@"%@-%lld", key, ms],
    };
}

#pragma mark - 心率

- (void)writeHeartRate:(double)hrBpm date:(NSDate *)date {
    if (hrBpm <= 0 || hrBpm > 300) {
        return;
    }
    HKQuantityType *type = [HKQuantityType quantityTypeForIdentifier:HKQuantityTypeIdentifierHeartRate];
    if (type == nil) {
        return;
    }
    HKUnit *unit = [[HKUnit countUnit] unitDividedByUnit:[HKUnit minuteUnit]];
    HKQuantity *q = [HKQuantity quantityWithUnit:unit doubleValue:hrBpm];
    NSMutableDictionary *meta = [[self syncMetadata:@"er1-hr" date:date] mutableCopy];
    /* 贴片是静息贴附，明确标注上下文，避免 Apple 的活动算法误判 */
    [meta addEntriesFromDictionary:@{
        HKMetadataKeyHeartRateMotionContext :
            @(HKHeartRateMotionContextSedentary)
    }];
    HKQuantitySample *s = [HKQuantitySample quantitySampleWithType:type
                                                          quantity:q
                                                         startDate:date
                                                         endDate:date
                                                          device:self.device
                                                        metadata:meta];
    [self saveSample:s what:@"心率"];
}

#pragma mark - SDNN

- (void)writeSDNN:(double)sdnnMs date:(NSDate *)date nnCount:(NSInteger)nnCount {
    if (!(sdnnMs > 0.0) || !isfinite(sdnnMs) || sdnnMs > 1000.0) {
        return;
    }
    HKQuantityType *type =
        [HKQuantityType quantityTypeForIdentifier:HKQuantityTypeIdentifierHeartRateVariabilitySDNN];
    if (type == nil) {
        return;
    }
    HKUnit *unit = [HKUnit secondUnitWithMetricPrefix:HKMetricPrefixMilli];
    HKQuantity *q = [HKQuantity quantityWithUnit:unit doubleValue:sdnnMs];
    NSMutableDictionary *meta = [[self syncMetadata:@"er1-sdnn" date:date] mutableCopy];
    meta[@"ER1NNCount"] = @(nnCount);
    HKQuantitySample *s = [HKQuantitySample quantitySampleWithType:type
                                                          quantity:q
                                                         startDate:date
                                                         endDate:date
                                                          device:self.device
                                                        metadata:meta];
    [self saveSample:s what:@"SDNN"];
}

#pragma mark - 心跳序列

- (void)closeSeries {
    HKHeartbeatSeriesBuilder *b = self.series;
    NSUInteger n = self.seriesBeats;
    self.series = nil;
    self.seriesStart = nil;
    self.seriesBeats = 0;
    if (b == nil) {
        return;
    }
    if (n < 2) {
        /* 太少，Apple 也表达不出间期，直接丢弃（builder 不能"取消"，只能不 finish） */
        return;
    }
    __weak typeof(self) weakSelf = self;
    [b finishSeriesWithCompletion:^(HKHeartbeatSeriesSample *_Nullable sample,
                                    NSError *_Nullable error) {
        __strong typeof(weakSelf) self_ = weakSelf;
        if (sample != nil && self_ != nil) {
            [self_ saveSample:sample what:@"心跳序列"];
        } else if (error != nil) {
            [Log warn:@"HealthKit：心跳序列收尾失败：%@", error.localizedDescription];
        }
    }];
}

- (void)appendBeatToSeries:(NSDate *)date gapBefore:(BOOL)gap {
    if (self.series == nil) {
        self.series = [[HKHeartbeatSeriesBuilder alloc] initWithHealthStore:self.store
                                                                     device:self.device
                                                                  startDate:date];
        self.seriesStart = date;
        self.seriesBeats = 0;
        self.lastBeatDate = date;
    }
    NSTimeInterval interval = [date timeIntervalSinceDate:self.seriesStart];
    if (interval < 0) {
        /* 时间倒退（重连后时间戳重算）→ 收尾重开，避免写入非法间期 */
        [self closeSeries];
        self.series = [[HKHeartbeatSeriesBuilder alloc] initWithHealthStore:self.store
                                                                     device:self.device
                                                                  startDate:date];
        self.seriesStart = date;
        self.lastBeatDate = date;
        interval = 0;
    }
    if (interval >= kSeriesMaxSpan) {
        [self closeSeries];
        [self appendBeatToSeries:date gapBefore:gap];
        return;
    }
    __weak typeof(self) weakSelf = self;
    [self.series addHeartbeatWithTimeIntervalSinceSeriesStartDate:interval
                                                precededByGap:gap
                                                   completion:^(BOOL success,
                                                                NSError *_Nullable error) {
        __strong typeof(weakSelf) self_ = weakSelf;
        if (!success && error != nil && self_ != nil) {
            [Log warn:@"HealthKit：序列加拍失败：%@", error.localizedDescription];
        }
    }];
    self.seriesBeats += 1;
}

#pragma mark - 对外

- (void)addBeatWithRR:(double)rrMs
                   hr:(double)hrBpm
                 date:(NSDate *)date
              nnValid:(BOOL)nnValid {
    if (self.store == nil || self.denied || date == nil) {
        return;
    }
    __weak typeof(self) weakSelf = self;
    dispatch_async(_q, ^{
        __strong typeof(weakSelf) self_ = weakSelf;
        if (self_ == nil) {
            return;
        }
        if (!self_.authorized) {
            return; /* 授权还没回来，丢样本（后续重连会补） */
        }
        /* 1) 心率：每 60 秒最多一条 */
        NSDate *last = self_.lastHrWrite;
        if (last == nil || [date timeIntervalSinceDate:last] >= kHrMinInterval) {
            self_.lastHrWrite = date;
            [self_ writeHeartRate:hrBpm date:date];
        }
        /* 2) 心跳序列：逐拍，漏拍/大间隔打 gap 标记。
              默认关闭 —— 每 30 s 一条 sample = 2880 条/天（一年约 70 万条），
              而 Health App 里看不到它，我们自己的分析也不读它。 */
        if (self_.writesHeartbeatSeries) {
            BOOL gap = (self_.lastBeatDate != nil &&
                        [date timeIntervalSinceDate:self_.lastBeatDate] > kSeriesGap);
            self_.lastBeatDate = date;
            [self_ appendBeatToSeries:date gapBefore:gap];
        }
        (void)nnValid; /* 序列本身就是逐搏，nnValid 只影响 SDNN 的输入 */
    });
}

- (void)addSDNN:(double)sdnnMs date:(NSDate *)date nnCount:(NSInteger)nnCount {
    if (self.store == nil || self.denied) {
        return;
    }
    __weak typeof(self) weakSelf = self;
    dispatch_async(_q, ^{
        __strong typeof(weakSelf) self_ = weakSelf;
        if (self_ == nil || !self_.authorized) {
            return;
        }
        [self_ writeSDNN:sdnnMs date:date nnCount:nnCount];
    });
}

- (void)flush {
    __weak typeof(self) weakSelf = self;
    dispatch_async(_q, ^{
        __strong typeof(weakSelf) self_ = weakSelf;
        if (self_ == nil) {
            return;
        }
        [self_ closeSeries];
        self_.lastBeatDate = nil;
        self_.lastHrWrite = nil;
    });
}

@end
