#import "Er1Central.h"

#import <CoreBluetooth/CoreBluetooth.h>
#import <Foundation/Foundation.h>
#import <QuartzCore/QuartzCore.h>

#include <math.h>

#include "er1_frame.h"
#include "er1_proto.h"
#import "Diag.h"
#import "Log.h"

/* 帧回调（C 函数指针）→ 交给 Objective-C；定义在文件末尾，这里先声明 */
static void er1_frame_callback_bridge(void *ud, uint8_t cmd, uint8_t pkg_type,
                                      uint8_t pkg_no, const uint8_t *content,
                                      uint16_t len);

static NSString *const kEr1ServiceUUID = @"14839ac4-7d7e-415c-9a42-167340cf2339";
static NSString *const kEr1WriteUUID = @"8B00ACE7-EB0B-49B0-BBE9-9AEE0A26E1A3";
static NSString *const kEr1NotifyUUID = @"0734594A-A8E7-4B1A-A6B1-CD5243059A57";
static NSString *const kHrServiceUUID = @"180D";
static NSString *const kHrMeasurementUUID = @"2A37";

/* 轮询周期 200 ms（与乐普 App/SPEC 一致） */
static const NSTimeInterval kPollInterval = 0.2;
/* 后台/锁屏时用"贴片推 HR 的那次唤醒"顺手补一次波形请求。
   HR 通知约 1 Hz，GET_RT_DATA 一次可取 125 个样本（1 秒量），速率正好匹配；
   间隔设 0.8 s 是为了不被抖动带着重复请求。 */
static const NSTimeInterval kEventPollMinGap = 0.8;
/* 连接超时、扫描重扫周期、静默判定 */
static const NSTimeInterval kConnectTimeout = 8.0;
static const NSTimeInterval kScanRestart = 15.0;
/* 连续这么多秒没有任何 notification 才算异常（设备 ~1s 一块，3s 与 wave_timeout_s 对齐） */
static const NSTimeInterval kFrameTimeout = 3.0;
/* 静默持续 5 次心跳（约 5 s）才强制重连：避免把"设备暂时没新数据"误判成断连 */
static const NSUInteger kMaxSilentTicks = 5;

@interface Er1Central () <CBCentralManagerDelegate, CBPeripheralDelegate>
@end

@implementation Er1Central {
    CBCentralManager *_cm;
    CBPeripheral *_peripheral;
    CBCharacteristic *_writeChar;
    CBCharacteristic *_notifyChar;
    CBCharacteristic *_hrChar;

    Er1FrameParser *_parser;
    float _wave[ER1_RT_DATA_SAMPLES + 8];

    BOOL _running;
    BOOL _notifyArmed;
    BOOL _awaitingWriteRsp;
    BOOL _pollingPaused; /* #40：回读期间暂停 0x03 实时轮询（见 -er1SyncSetPollingPaused:） */
    Er1LinkState _state;
    NSString *_deviceName;

    NSUInteger _backoffAttempt;
    NSUInteger _reconnects;
    /* 断连后「立刻补连」的防抖：设备在临界距离反复连上又掉时，
       不加限制会变成快速 连-断 循环烧电。 */
    double _lastDisconnectAt;
    NSUInteger _rapidFlaps;
    unsigned _timeouts;
    unsigned long long _chunks;
    BOOL _loggedNoWriteChar;
    int _lastHr;
    int _battery;
    uint8_t _pkgNo;

    /* 真机排障：最大通知长度（分包是否真的按预期来） */
    NSUInteger _maxNotifyLen;
    NSUInteger _maxWriteLen;
    unsigned _silentTicks;
    unsigned long long _skippedPolls;

    NSTimeInterval _lastFrameAt;
    NSTimeInterval _lastPollAt;
    NSTimeInterval _startAt;

    dispatch_source_t _pollTimer;
    NSTimer *_watchdog;
    NSTimer *_scanRestartTimer;
    NSTimer *_connectTimeoutTimer;
    NSTimer *_backoffTimer;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _parser = er1_frame_new();
        _nameSubstring = @"ER1";
        _state = Er1LinkStateIdle;
        _pkgNo = 0;
    }
    return self;
}

- (void)dealloc {
    [self stopPollTimer];
    [_watchdog invalidate];
    [_scanRestartTimer invalidate];
    [_connectTimeoutTimer invalidate];
    [_backoffTimer invalidate];
    if (_parser != NULL) {
        er1_frame_free(_parser);
        _parser = NULL;
    }
}

#pragma mark - 对外

- (void)start {
    if (_running) {
        return;
    }
    _running = YES;
    _backoffAttempt = 0;
    _startAt = CACurrentMediaTime();
    er1_diag_mark("central-start-begin");
    [Log info:@"central：启动（名字匹配 \"%@\"）", self.nameSubstring];

    if (_cm == nil) {
        /* 创建 manager 会触发权限弹窗（Info.plist 里必须有 NSBluetoothAlwaysUsageDescription）。
           RestoreIdentifierKey：进程被系统挂起/回收后，iOS 会带着已连接的贴片把我们唤醒，
           没有它的话「后台/锁屏 → 连接断开 → 永远重连不回来」。 */
        NSDictionary *opts = @{
            CBCentralManagerOptionShowPowerAlertKey : @YES,
            CBCentralManagerOptionRestoreIdentifierKey : @"ee.7f.er1rrbridge.central"
        };
        _cm = [[CBCentralManager alloc] initWithDelegate:self queue:dispatch_get_main_queue()
                                                 options:opts];
    } else if (_cm.state == CBManagerStatePoweredOn) {
        [self beginScan];
    } else {
        [self setState:Er1LinkStateUnavailable text:[self stateTextFor:_cm.state]];
    }
}

- (void)stop {
    if (!_running && _peripheral == nil) {
        return;
    }
    _running = NO;
    [self stopPollTimer];
    [_watchdog invalidate];
    _watchdog = nil;
    [_scanRestartTimer invalidate];
    _scanRestartTimer = nil;
    [_connectTimeoutTimer invalidate];
    _connectTimeoutTimer = nil;
    [_backoffTimer invalidate];
    _backoffTimer = nil;

    if (_cm != nil) {
        [_cm stopScan];
        if (_peripheral != nil) {
            [_cm cancelPeripheralConnection:_peripheral];
        }
    }
    _peripheral = nil;
    _writeChar = nil;
    _notifyChar = nil;
    _hrChar = nil;
    _notifyArmed = NO;
    _deviceName = nil;
    [self setState:Er1LinkStateIdle text:@"未开始"];
    [Log info:@"central：已停止"];
}

- (void)reconnectNow {
    _backoffAttempt = 0;
    [_backoffTimer invalidate];
    _backoffTimer = nil;
    if (_peripheral != nil) {
        [_cm cancelPeripheralConnection:_peripheral];
        _peripheral = nil;
    }
    [self beginScan];
}

#pragma mark - 只读属性

- (Er1LinkState)state {
    return _state;
}

- (NSString *)deviceName {
    return _deviceName;
}

- (unsigned)crcErrors {
    return _parser != NULL ? er1_frame_crc_errors(_parser) : 0;
}

- (unsigned)droppedBytes {
    return _parser != NULL ? er1_frame_dropped_bytes(_parser) : 0;
}

- (unsigned long long)frames {
    return _parser != NULL ? (unsigned long long)er1_frame_ok_frames(_parser) : 0;
}

- (NSUInteger)maxNotifyLength {
    return _maxNotifyLen;
}

- (NSUInteger)maxWriteLength {
    return _maxWriteLen;
}

- (unsigned)partialBytes {
    /* 解析器里尚未组成完整帧的字节数（持续增长 = 分包没接住/丢了 notification） */
    return _parser != NULL ? (unsigned)er1_frame_pending_bytes(_parser) : 0;
}

- (int)lastHr {
    return _lastHr;
}

- (int)battery {
    return _battery;
}

- (NSUInteger)reconnects {
    return _reconnects;
}

- (unsigned long long)chunks {
    return _chunks;
}

- (unsigned)timeouts {
    return _timeouts;
}

#pragma mark - 状态 / 扫描

- (NSString *)stateTextFor:(CBManagerState)st {
    switch (st) {
        case CBManagerStatePoweredOn:
            return @"蓝牙就绪";
        case CBManagerStatePoweredOff:
            return @"蓝牙已关闭（请到设置里打开）";
        case CBManagerStateUnauthorized:
            return @"蓝牙权限未授权（设置 → 隐私 → 蓝牙）";
        case CBManagerStateUnsupported:
            return @"设备不支持 BLE";
        case CBManagerStateResetting:
            return @"蓝牙复位中";
        case CBManagerStateUnknown:
        default:
            return @"蓝牙状态未知";
    }
}

- (void)setState:(Er1LinkState)state text:(NSString *)text {
    _state = state;
    if ([self.delegate respondsToSelector:@selector(er1Central:stateChanged:text:)]) {
        [self.delegate er1Central:self stateChanged:state text:text];
    }
}

- (void)beginScan {
    if (!_running) {
        return;
    }
    if (_cm == nil || _cm.state != CBManagerStatePoweredOn) {
        [self setState:Er1LinkStateUnavailable text:[self stateTextFor:_cm.state]];
        return;
    }
    if (_peripheral != nil) {
        return;
    }
    [_backoffTimer invalidate];
    _backoffTimer = nil;
    [_cm stopScan];
    _notifyArmed = NO;
    [self setState:Er1LinkStateScanning text:@"扫描中"];
    /* 必须带服务 UUID：iOS 只允许后台「按服务过滤」扫描，services=nil 在后台拿不到任何结果
       （实测：锁屏后一直 "扫描 15 s 仍未发现匹配设备"）。
       ER1 的广播包里带 0x180D（Mac 侧实测确认），所以用它做后台可用的过滤条件。 */
    [_cm scanForPeripheralsWithServices:@[ [CBUUID UUIDWithString:kHrServiceUUID] ]
                                options:@{CBCentralManagerScanOptionAllowDuplicatesKey : @NO}];
    [Log info:@"central：扫描中（服务 0x180D + 名字子串 \"%@\"）", self.nameSubstring];

    /* iOS 会一直扫下去；这里只是周期性"踢一下"，并把没找到的事实写进日志 */
    [_scanRestartTimer invalidate];
    __weak typeof(self) weakSelf = self;
    _scanRestartTimer = [NSTimer scheduledTimerWithTimeInterval:kScanRestart
                                                        repeats:NO
                                                          block:^(NSTimer *_Nonnull t) {
        __strong typeof(weakSelf) self_ = weakSelf;
        if (self_ == nil) {
            return;
        }
        if (self_->_running && self_->_peripheral == nil &&
            self_->_state == Er1LinkStateScanning) {
            [Log warn:@"central：扫描 %.0f s 仍未发现匹配设备（检查心电贴是否开机/是否被乐普 App 占用）",
                        kScanRestart];
            [self_ beginScan];
        }
    }];
}

/* 连接超时看门狗：扫描路径与「断连后立刻补连」共用。
   超时就放弃这次连接、回到扫描兜底。
   注意它在后台不一定跑得起来（挂起时定时器冻结）——那正是我们要的：
   前台有兜底不会卡死，后台挂起时 pending 的 connect 请求继续由系统托管，
   设备一出现就把 App 唤醒。 */
- (void)armConnectTimeout {
    [_connectTimeoutTimer invalidate];
    __weak typeof(self) weakSelf = self;
    _connectTimeoutTimer =
        [NSTimer scheduledTimerWithTimeInterval:kConnectTimeout
                                        repeats:NO
                                          block:^(NSTimer *_Nonnull t) {
        __strong typeof(weakSelf) self_ = weakSelf;
        if (self_ == nil) {
            return;
        }
        if (self_->_peripheral != nil && self_->_state == Er1LinkStateConnecting) {
            [Log warn:@"central：连接超时 %.0f s，放弃并重扫", kConnectTimeout];
            [self_->_cm cancelPeripheralConnection:self_->_peripheral];
            self_->_peripheral = nil;
            [self_ scheduleReconnect:@"连接超时"];
        }
    }];
}

- (BOOL)nameMatches:(nullable NSString *)name {
    if (name.length == 0) {
        return NO;
    }
    NSString *upper = [name uppercaseString];
    NSString *sub = [self.nameSubstring
        stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (sub.length == 0) {
        sub = @"ER1";
    }
    if ([upper containsString:[sub uppercaseString]]) {
        return YES;
    }
    /* 兜底：ER1 系列的已知别名（用户在界面改了子串也不至于完全扫不到） */
    NSArray<NSString *> *aliases = @[ @"ER1S", @"ER1-S", @"ER1-H", @"ER1-W", @"ER1-L",
                                      @"VBEAT", @"HHM1" ];
    for (NSString *a in aliases) {
        if ([upper containsString:a]) {
            return YES;
        }
    }
    return NO;
}

- (void)centralManager:(CBCentralManager *)central
 didDiscoverPeripheral:(CBPeripheral *)peripheral
     advertisementData:(NSDictionary<NSString *, id> *)advertisementData
                  RSSI:(NSNumber *)RSSI {
    if (!_running || _peripheral != nil) {
        return;
    }
    NSString *advName = advertisementData[CBAdvertisementDataLocalNameKey];
    NSString *name = advName.length > 0 ? advName : peripheral.name;
    if (![self nameMatches:name]) {
        return;
    }
    [Log info:@"central：发现 %@（RSSI %@ dBm, id %@）", name, RSSI,
                peripheral.identifier.UUIDString];
    _peripheral = peripheral;
    peripheral.delegate = self;
    _deviceName = [name copy];
    [_scanRestartTimer invalidate];
    _scanRestartTimer = nil;
    [_cm stopScan];
    [self setState:Er1LinkStateConnecting text:@"连接中"];
    [_cm connectPeripheral:peripheral options:@{}];

    [_connectTimeoutTimer invalidate];
    [self armConnectTimeout];
}

- (void)centralManager:(CBCentralManager *)central
    didConnectPeripheral:(CBPeripheral *)peripheral {
    /* 连接不一定由「扫描 → 连接」发起：系统自动重连、willRestoreState、
       以及断连后立刻补的 pending connect 都会走到这里，所以状态自己兜住。 */
    _peripheral = peripheral;
    peripheral.delegate = self;
    _rapidFlaps = 0; /* 连上了，防抖计数归零 */
    [_connectTimeoutTimer invalidate];
    _connectTimeoutTimer = nil;
    _notifyArmed = NO;
    _awaitingWriteRsp = NO;
    _timeouts = 0;
    _silentTicks = 0;
    _skippedPolls = 0;
    _maxNotifyLen = 0;
    if (_parser != NULL) {
        er1_frame_reset(_parser); /* 新连接从干净缓冲开始 */
    }
    _lastFrameAt = CACurrentMediaTime();
    _deviceName = (peripheral.name.length > 0 ? peripheral.name : _deviceName);
    /* 观察值：写方向单包上限（iOS 不能 requestMtu；读方向 MTU 由系统协商，
       真机上一帧 ~280B 会被拆成 2 条 notification，喂给帧解析器时按字节流处理即可） */
    _maxWriteLen = [peripheral maximumWriteValueLengthForType:
                                  CBCharacteristicWriteWithoutResponse];
    [Log info:@"central：已连接 %@（写方向 maxWriteLength=%lu B），发现服务",
                _deviceName, (unsigned long)_maxWriteLen];
    [self setState:Er1LinkStateConnected text:@"已连接"];
    if ([self.delegate respondsToSelector:@selector(er1Central:connected:)]) {
        [self.delegate er1Central:self connected:_deviceName ?: @"ER1"];
    }
    [peripheral discoverServices:@[
        [CBUUID UUIDWithString:kEr1ServiceUUID], [CBUUID UUIDWithString:kHrServiceUUID]
    ]];
}

- (void)centralManager:(CBCentralManager *)central
    didFailToConnectPeripheral:(CBPeripheral *)peripheral
                         error:(nullable NSError *)error {
    [_connectTimeoutTimer invalidate];
    _connectTimeoutTimer = nil;
    [Log warn:@"central：连接失败 %@（%@）", peripheral.identifier.UUIDString,
                error.localizedDescription ?: @"未知原因"];
    _peripheral = nil;
    [self scheduleReconnect:@"连接失败"];
}

- (void)centralManager:(CBCentralManager *)central
    didDisconnectPeripheral:(CBPeripheral *)peripheral
                       error:(nullable NSError *)error {
    NSString *reason = error != nil ? error.localizedDescription : @"对端断开";
    [Log warn:@"central：连接断开（%@），立刻补发连接请求", reason];
    [self stopPollTimer];
    [_watchdog invalidate];
    _watchdog = nil;
    [_connectTimeoutTimer invalidate];
    _connectTimeoutTimer = nil;
    _writeChar = nil;
    _notifyChar = nil;
    _hrChar = nil;
    _notifyArmed = NO;
    _awaitingWriteRsp = NO;
    _deviceName = nil;
    if ([self.delegate respondsToSelector:@selector(er1Central:disconnected:)]) {
        [self.delegate er1Central:self disconnected:reason];
    }
    if (!_running) {
        _peripheral = nil;
        [self setState:Er1LinkStateIdle text:@"未开始"];
        return;
    }

    /* #21 的关键一行：断开后**立刻**对这个外设重新发起连接，而不是只等
       0.5–1 s 的定时器去重扫。

       为什么必须这样：交给系统的 pending connect 请求在 App 被挂起/回收后依然有效，
       设备重新出现时系统会把我们唤醒并回调 didConnectPeripheral —— 这是后台保活
       能真正成立的前提。只靠定时器重扫的话，挂起期间既没人重扫也没人唤醒
       （实测 18 小时里 133 次重连、426 次波形缺口，锁屏时段尤其明显）。

       顺带比「扫描 → 连接」省电也更快：后台扫描是低占空比，发现要等好几个广播窗；
       pending connect 一进范围就连上，且不占扫描功耗。

       iOS 17+ 再叠一层 EnableAutoReconnect：断连后由系统自己重连，连「等我们醒」
       都不需要。 */

    /* 防抖：2 s 内又掉 = 在临界距离反复连断，退回「退避 + 重扫」，别原地空转烧电 */
    double nowSec = CACurrentMediaTime();
    if (nowSec - _lastDisconnectAt < 2.0) {
        _rapidFlaps++;
    } else {
        _rapidFlaps = 0;
    }
    _lastDisconnectAt = nowSec;
    if (_rapidFlaps >= 4) {
        [Log warn:@"central：短时间内连断 %lu 次，改为退避重扫", (unsigned long)_rapidFlaps];
        _peripheral = nil;
        [self scheduleReconnect:reason];
        return;
    }

    _peripheral = peripheral;
    peripheral.delegate = self;
    NSMutableDictionary *opts = [NSMutableDictionary dictionary];
    if (@available(iOS 17.0, *)) {
        opts[CBConnectPeripheralOptionEnableAutoReconnect] = @YES;
    }
    [self setState:Er1LinkStateConnecting text:@"重连中"];
    [_cm connectPeripheral:peripheral options:opts];
    [Log info:@"central：已补发连接请求（后台唤醒依赖它）"];
    /* 前台兜底：连不上就放弃回扫描，避免状态卡在「重连中」。
       后台挂起时这个定时器冻结，pending connect 继续有效。 */
    [self armConnectTimeout];
}

/* 系统从挂起/回收中把我们唤醒时先走这里：外设连接是系统替我们保住的，
   接管它并把轮询链路重新拉起来（否则醒来后 _peripheral 是 nil，白醒）。 */
- (void)centralManager:(CBCentralManager *)central
      willRestoreState:(NSDictionary<NSString *, id> *)dict {
    _cm = central;
    NSArray<CBPeripheral *> *peripherals = dict[CBCentralManagerRestoredStatePeripheralsKey];
    [Log info:@"central：系统恢复 BLE 状态（%lu 个已连接外设）",
                (unsigned long)peripherals.count];
    er1_diag_mark("central-restore");
    for (CBPeripheral *p in peripherals) {
        NSString *n = p.name;
        if (![self nameMatches:n]) {
            continue;
        }
        p.delegate = self;
        _peripheral = p;
        _deviceName = n;
        _running = YES;
        _notifyArmed = NO;
        _awaitingWriteRsp = NO;
        _timeouts = 0;
        _silentTicks = 0;
        _skippedPolls = 0;
        _maxNotifyLen = 0;
        if (_parser != NULL) {
            er1_frame_reset(_parser);
        }
        _lastFrameAt = CACurrentMediaTime();
        _maxWriteLen = [p maximumWriteValueLengthForType:CBCharacteristicWriteWithoutResponse];
        [self setState:Er1LinkStateConnected text:@"已连接（系统恢复）"];
        [Log info:@"central：恢复后接管 %@，重新发现服务", n ?: @"ER1"];
        [p discoverServices:@[
            [CBUUID UUIDWithString:kEr1ServiceUUID], [CBUUID UUIDWithString:kHrServiceUUID]
        ]];
    }
}

- (void)centralManagerDidUpdateState:(CBCentralManager *)central {
    [Log info:@"central：蓝牙状态 → %@", [self stateTextFor:central.state]];
    switch (central.state) {
        case CBManagerStatePoweredOn:
            if (_running) {
                [self beginScan];
            } else {
                [self setState:Er1LinkStateIdle text:@"未开始"];
            }
            break;
        case CBManagerStatePoweredOff:
        case CBManagerStateUnauthorized:
        case CBManagerStateUnsupported:
        case CBManagerStateResetting:
        case CBManagerStateUnknown:
        default:
            [self stopPollTimer];
            [_watchdog invalidate];
            _watchdog = nil;
            [_cm stopScan];
            /* 不主动 cancel 连接：系统恢复蓝牙后会走 didDisconnect */
            [self setState:Er1LinkStateUnavailable text:[self stateTextFor:central.state]];
            break;
    }
}

- (void)scheduleReconnect:(NSString *)reason {
    if (!_running) {
        return;
    }
    _reconnects++;
    _backoffAttempt++;
    /* 0.5s → 1s 封顶（SPEC §4.2） */
    NSTimeInterval delay = 0.5 * pow(2.0, (double)(_backoffAttempt - 1));
    if (delay > 1.0) {
        delay = 1.0;
    }
    [self setState:Er1LinkStateBackoff
              text:[NSString stringWithFormat:@"重连中（%.1fs 后重扫：%@）", delay, reason]];
    [Log info:@"central：%.1fs 后重扫（第 %lu 次重连）", delay,
                (unsigned long)_reconnects];
    [_backoffTimer invalidate];
    __weak typeof(self) weakSelf = self;
    _backoffTimer = [NSTimer scheduledTimerWithTimeInterval:delay
                                                    repeats:NO
                                                      block:^(NSTimer *_Nonnull t) {
        __strong typeof(weakSelf) self_ = weakSelf;
        if (self_ == nil || !self_->_running) {
            return;
        }
        self_->_backoffAttempt = 0;
        [self_ beginScan];
    }];
}

#pragma mark - 服务/特征发现

- (void)peripheral:(CBPeripheral *)peripheral didDiscoverServices:(nullable NSError *)error {
    if (error != nil) {
        [Log warn:@"central：发现服务失败：%@", error.localizedDescription];
        [_cm cancelPeripheralConnection:peripheral];
        return;
    }
    BOOL foundEr1 = NO;
    for (CBService *svc in peripheral.services) {
        NSString *uuid = [svc.UUID.UUIDString uppercaseString];
        if ([uuid isEqualToString:[kEr1ServiceUUID uppercaseString]]) {
            foundEr1 = YES;
            [peripheral discoverCharacteristics:@[
                [CBUUID UUIDWithString:kEr1WriteUUID],
                [CBUUID UUIDWithString:kEr1NotifyUUID]
            ]
                                     forService:svc];
        } else if ([uuid isEqualToString:[kHrServiceUUID uppercaseString]]) {
            /* 可选：拿设备自算 HR 做对照（不是 RR 来源） */
            [peripheral discoverCharacteristics:@[ [CBUUID UUIDWithString:kHrMeasurementUUID] ]
                                     forService:svc];
        }
    }
    if (!foundEr1) {
        [Log warn:@"central：设备上找不到 ER1 私有服务（0x%08X），可能不是 ER1 系列",
                   0x14839ac4u];
        [_cm cancelPeripheralConnection:peripheral];
    }
}

- (void)peripheral:(CBPeripheral *)peripheral
    didDiscoverCharacteristicsForService:(CBService *)service
                                   error:(nullable NSError *)error {
    if (error != nil) {
        [Log warn:@"central：发现特征失败：%@", error.localizedDescription];
        return;
    }
    for (CBCharacteristic *ch in service.characteristics) {
        NSString *uuid = [ch.UUID.UUIDString uppercaseString];
        if ([uuid isEqualToString:[kEr1NotifyUUID uppercaseString]]) {
            _notifyChar = ch;
            [Log info:@"central：订阅私有 notify 特征"];
            [peripheral setNotifyValue:YES forCharacteristic:ch];
        } else if ([uuid isEqualToString:[kEr1WriteUUID uppercaseString]]) {
            _writeChar = ch;
        } else if ([uuid isEqualToString:[kHrMeasurementUUID uppercaseString]]) {
            _hrChar = ch;
            [peripheral setNotifyValue:YES forCharacteristic:ch];
        }
    }
}

- (void)peripheral:(CBPeripheral *)peripheral
    didUpdateNotificationStateForCharacteristic:(CBCharacteristic *)characteristic
                                          error:(nullable NSError *)error {
    if (error != nil) {
        [Log warn:@"central：设置订阅失败（%@）：%@", characteristic.UUID.UUIDString,
                    error.localizedDescription];
        /* 私有 notify 订阅失败 → 这个会话没法取波形，重连一次 */
        if ([characteristic.UUID.UUIDString.uppercaseString
                isEqualToString:[kEr1NotifyUUID uppercaseString]]) {
            [_cm cancelPeripheralConnection:peripheral];
        }
        return;
    }
    if ([characteristic.UUID.UUIDString.uppercaseString
            isEqualToString:[kEr1NotifyUUID uppercaseString]]) {
        _notifyArmed = characteristic.isNotifying;
        if (_notifyArmed) {
            [Log info:@"central：私有 notify 已就绪，开始 200ms 轮询"];
            if (_writeChar == nil) {
                [Log warn:@"central：没有可写特征，无法轮询（设备固件不符？）"];
            } else {
                [self startPollTimer];
                [self startWatchdog];
            }
        }
    }
}

#pragma mark - 轮询

- (void)startPollTimer {
    [self stopPollTimer];
    _lastPollAt = 0;
    _pollTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0,
                                       dispatch_get_main_queue());
    uint64_t interval = (uint64_t)(kPollInterval * NSEC_PER_SEC);
    dispatch_source_set_timer(_pollTimer, dispatch_time(DISPATCH_TIME_NOW, interval), interval,
                              (uint64_t)(20ull * NSEC_PER_MSEC));
    __weak typeof(self) weakSelf = self;
    dispatch_source_set_event_handler(_pollTimer, ^{
        __strong typeof(weakSelf) self_ = weakSelf;
        [self_ pollOnce];
    });
    dispatch_resume(_pollTimer);
}

- (void)stopPollTimer {
    if (_pollTimer != nil) {
        dispatch_source_cancel(_pollTimer);
        _pollTimer = nil;
    }
}

- (void)startWatchdog {
    [_watchdog invalidate];
    __weak typeof(self) weakSelf = self;
    _watchdog = [NSTimer scheduledTimerWithTimeInterval:1.0
                                                repeats:YES
                                                  block:^(NSTimer *_Nonnull t) {
        __strong typeof(weakSelf) self_ = weakSelf;
        [self_ watchdogTick];
    }];
}

- (void)watchdogTick {
    if (_peripheral == nil || _state != Er1LinkStateConnected) {
        return;
    }
    /* #40：把 1 Hz 心跳交给文件回读适配层（驱动 er1_sync_tick：超时重发/预算） */
    if (self.heartbeatHandler != nil) {
        self.heartbeatHandler();
    }
    NSTimeInterval now = CACurrentMediaTime();
    /* v28：文件回读期间 0x03 轮询主动暂停，设备安静是正常的（收尾写 flash 时尤其）。
       绝不能因为"没有 notification"就强制重连 —— 实测每 8 秒断一次，把正在续传的会话反复打断，
       进度永远走不完还会倒退。回读超时交给引擎自己的 tick/backoff。 */
    if (_pollingPaused) {
        _silentTicks = 0;
        return;
    }
    NSTimeInterval silent = (now - _lastFrameAt);
    /* 设备约 1 s 才攒出一块数据，200 ms 轮询下大多数 poll 本来就没有新数据，
       所以"空 poll"绝不算异常；只有**持续一条 notification 都没有**才重连。 */
    if (silent > kFrameTimeout) {
        _silentTicks++;
        if (_silentTicks == 1) {
            [Log warn:@"central：%.1fs 没有任何 notification（继续等待，达到 %u 次就重连）",
                        silent, (unsigned)kMaxSilentTicks];
        }
        if (_silentTicks >= (unsigned)kMaxSilentTicks) {
            [Log warn:@"central：静默 %.1fs（%u 次心跳无数据），强制重连", silent,
                        _silentTicks];
            _silentTicks = 0;
            _timeouts++;
            [_cm cancelPeripheralConnection:_peripheral];
        }
    } else {
        _silentTicks = 0;
    }
}

- (void)pollOnce {
    if (_pollingPaused) {
        return; /* #40 文件回读中：链路让给 0xF2/0xF3/0xF4，不再发 0x03 */
    }
    if (!_running || _peripheral == nil || _state != Er1LinkStateConnected ||
        _notifyChar == nil || _writeChar == nil) {
        return;
    }
    if (_awaitingWriteRsp) {
        return; /* 上一帧还在等 with-response 的回调 */
    }
    uint8_t req[16];
    size_t len = er1_build_get_rt_data(req, _pkgNo++);
    NSData *data = [NSData dataWithBytes:req length:len];
    CBCharacteristicProperties props = _writeChar.properties;
    BOOL canNoRsp = (props & CBCharacteristicPropertyWriteWithoutResponse) != 0;
    BOOL canRsp = (props & CBCharacteristicPropertyWrite) != 0;
    _lastPollAt = CACurrentMediaTime();

    if (canNoRsp) {
        if (!_peripheral.canSendWriteWithoutResponse) {
            /* 发送队列满：**跳过这一拍**，等 peripheralIsReadyToSendWriteWithoutResponse
               后可写时下一拍自然会继续（20 Hz 的节奏，跳过 1 拍远好过写阻塞） */
            _skippedPolls++;
            if (_skippedPolls == 1 || _skippedPolls % 100 == 0) {
                [Log debug:@"central：写队列满，跳过第 %llu 次轮询", _skippedPolls];
            }
            return;
        }
        [_peripheral writeValue:data forCharacteristic:_writeChar
                           type:CBCharacteristicWriteWithoutResponse];
        return;
    }
    if (canRsp) {
        /* 极少数固件只支持 with-response：慢一点，但不丢轮询 */
        _awaitingWriteRsp = YES;
        [_peripheral writeValue:data forCharacteristic:_writeChar
                           type:CBCharacteristicWriteWithResponse];
        return;
    }
    if (!_loggedNoWriteChar) {
        _loggedNoWriteChar = YES;
        [Log warn:@"central：写特征既不支持 write 也不支持 write-no-rsp，无法轮询"];
    }
}

- (void)peripheral:(CBPeripheral *)peripheral
    didWriteValueForCharacteristic:(CBCharacteristic *)characteristic
                             error:(nullable NSError *)error {
    _awaitingWriteRsp = NO;
    if (error != nil) {
        [Log warn:@"central：写特征失败：%@", error.localizedDescription];
    }
}

- (void)peripheralIsReadyToSendWriteWithoutResponse:(CBPeripheral *)peripheral {
    _awaitingWriteRsp = NO;
    _skippedPolls = 0;
}

#pragma mark - 收数据

- (void)peripheral:(CBPeripheral *)peripheral
    didUpdateValueForCharacteristic:(CBCharacteristic *)characteristic
                              error:(nullable NSError *)error {
    if (error != nil) {
        [Log warn:@"central：收到 %@ 数据错误：%@", characteristic.UUID.UUIDString,
                    error.localizedDescription];
        return;
    }
    NSData *value = characteristic.value;
    if (value.length == 0) {
        return;
    }
    if (characteristic == _hrChar) {
        [self decodeNativeHr:value];
        /* 关键：贴片推 HR 会唤醒我们（锁屏/后台也一样），趁醒着把波形取走。
           否则进程一挂起，200 ms 定时器再无机会 → 只剩 HR-only 降级、拿不到 RR。 */
        if (CACurrentMediaTime() - _lastPollAt >= kEventPollMinGap) {
            [self pollOnce];
        }
        return;
    }
    if (characteristic != _notifyChar) {
        return;
    }
    /* #40：先把**原始字节**交给文件回读适配层（0xE4/0xF1–0xF4 的响应也走这里）。
       桥接解析照旧在下面进行；两个消费者各自维护拆包器，互不干扰。 */
    if (self.rawNotifyHandler != nil) {
        self.rawNotifyHandler(value);
    }
    _lastFrameAt = CACurrentMediaTime();
    _silentTicks = 0;
    /* ⚠ 一条 RT_DATA 整帧 ≈280 B，而 ATT 单条 notification ≈244 B ⇒ 设备必然拆成
       2 条 notification（也可能与下一帧粘在一起）。所以这里**永远按字节流喂**，
       绝不假设"一次回调 = 一帧"。 */
    if (value.length > _maxNotifyLen) {
        _maxNotifyLen = value.length;
    }
    if (_parser == NULL) {
        return;
    }
    er1_frame_feed(_parser, (const uint8_t *)value.bytes, (size_t)value.length,
                   er1_frame_callback_bridge, (__bridge void *)self);
}

/* 帧回调（C 函数指针）→ 交给 Objective-C */
static void er1_frame_callback_bridge(void *ud, uint8_t cmd, uint8_t pkg_type, uint8_t pkg_no,
                                      const uint8_t *content, uint16_t len) {    Er1Central *self_ = (__bridge Er1Central *)ud;
    [self_ handleFrameCmd:cmd pkgType:pkg_type pkgNo:pkg_no content:content len:len];
}

- (void)handleFrameCmd:(uint8_t)cmd
               pkgType:(uint8_t)pkgType
                 pkgNo:(uint8_t)pkgNo
               content:(const uint8_t *)content
                   len:(uint16_t)len {
    [Log debug:@"frame cmd=0x%02X pkgType=%u pkgNo=%u len=%u", cmd, pkgType, pkgNo,
                (unsigned)len];
    if (cmd != (uint8_t)ER1_CMD_GET_RT_DATA) {
        /* 其它命令（配置/固件等）与桥无关，忽略 */
        return;
    }
    if (pkgType != 1) {
        /* 非 1 即错误码（0xCC/0xCD/0xE0 之类）：真机排障时这条是关键线索 */
        [Log warn:@"central：RT_DATA 响应 pkgType=0x%02X pkgNo=%u（错误码），跳过", pkgType,
                    pkgNo];
        return;
    }
    Er1RtParam param;
    int nInvalid = 0;
    int n = er1_parse_rt_data(content, len, &param, _wave, (int)ER1_RT_DATA_SAMPLES,
                              &nInvalid);
    if (n < 0) {
        [Log warn:@"central：RT_DATA 解析失败（len=%u）", (unsigned)len];
        return;
    }
    _chunks++;
    _lastHr = (int)param.hr;
    _battery = (int)param.battery;
    if ([self.delegate respondsToSelector:@selector(er1Central:chunk:wave:count:invalid:)]) {
        [self.delegate er1Central:self
                            chunk:param
                             wave:_wave
                            count:n
                          invalid:nInvalid];
    }
}

#pragma mark - #40 文件回读（Er1SyncTransport，契约 §5）

- (BOOL)pollingPaused {
    return _pollingPaused;
}

/** 把回读引擎构造的帧写进 write 特征。
 *
 *  语义（与 Er1FileSyncAdapter 的约定一致）：成功返回 YES；失败返回 NO 并给出原因，
 *  引擎会按 resp_timeout 重发，**不要**在这里阻塞或重试。
 *  优先级：write-without-response（快、不需要等回调）→ write-with-response（少数固件）。 */
- (BOOL)er1SyncWriteFrame:(NSData *)frame error:(NSError **)error {
    if (frame.length == 0) {
        if (error) {
            *error = [NSError errorWithDomain:@"Er1Central" code:1
                                    userInfo:@{NSLocalizedDescriptionKey : @"空帧"}];
        }
        return NO;
    }
    if (![self er1SyncIsConnected] || _writeChar == nil || _peripheral == nil) {
        if (error) {
            *error = [NSError errorWithDomain:@"Er1Central" code:2
                                    userInfo:@{NSLocalizedDescriptionKey : @"链路未连接（或写特征未就绪）"}];
        }
        return NO;
    }
    CBCharacteristicProperties props = _writeChar.properties;
    BOOL canNoRsp = (props & CBCharacteristicPropertyWriteWithoutResponse) != 0;
    BOOL canRsp = (props & CBCharacteristicPropertyWrite) != 0;
    if (canNoRsp) {
        if (!_peripheral.canSendWriteWithoutResponse) {
            /* 写队列满：交给引擎超时重发（比在这里排队/阻塞好，回读本身有重试） */
            if (error) {
                *error = [NSError errorWithDomain:@"Er1Central" code:3
                                        userInfo:@{NSLocalizedDescriptionKey : @"写队列满"}];
            }
            return NO;
        }
        [_peripheral writeValue:frame forCharacteristic:_writeChar
                           type:CBCharacteristicWriteWithoutResponse];
        _lastPollAt = CACurrentMediaTime();
        return YES;
    }
    if (canRsp) {
        _awaitingWriteRsp = YES;
        [_peripheral writeValue:frame forCharacteristic:_writeChar
                           type:CBCharacteristicWriteWithResponse];
        return YES;
    }
    if (error) {
        *error = [NSError errorWithDomain:@"Er1Central" code:4
                                userInfo:@{NSLocalizedDescriptionKey : @"写特征不支持 write"}];
    }
    return NO;
}

- (BOOL)er1SyncIsConnected {
    return (_state == Er1LinkStateConnected && _peripheral != nil) ? YES : NO;
}

- (void)er1SyncSetPollingPaused:(BOOL)paused {
    if (_pollingPaused == paused) {
        return;
    }
    _pollingPaused = paused;
    if (paused) {
        [self stopPollTimer];
        [Log info:@"central：文件同步开始 → 暂停 0x03 实时轮询"];
    } else {
        if (_running && _state == Er1LinkStateConnected && _writeChar != nil) {
            [self startPollTimer];
        }
        [Log info:@"central：文件同步结束 → 恢复 0x03 实时轮询"];
    }
}

- (void)decodeNativeHr:(NSData *)value {
    const uint8_t *b = (const uint8_t *)value.bytes;
    NSUInteger n = value.length;
    if (n < 2) {
        return;
    }
    uint8_t flags = b[0];
    int hr = 0;
    if (flags & 0x01) {
        if (n >= 3) {
            hr = (int)((uint16_t)b[1] | ((uint16_t)b[2] << 8));
        }
    } else {
        hr = (int)b[1];
    }
    if (hr > 0 && [self.delegate respondsToSelector:@selector(er1Central:nativeHr:)]) {
        [self.delegate er1Central:self nativeHr:hr];
    }
}

@end
