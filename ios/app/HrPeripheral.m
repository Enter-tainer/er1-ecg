#import "HrPeripheral.h"

#import "Diag.h"
#import "Log.h"

static NSString *const kHrServiceUUID = @"180D";
static NSString *const kHrMeasurementUUID = @"2A37";
static NSString *const kBodySensorLocationUUID = @"2A38";
/* Body Sensor Location = Chest（ER1 是胸贴） */
static const uint8_t kBodySensorChest = 0x01;
/* 发送队列满时最多缓存多少条待发 payload（超出丢最旧） */
static const NSUInteger kMaxPending = 8;

@interface HrPeripheral () <CBPeripheralManagerDelegate>
- (void)ensureManager;
@end

@implementation HrPeripheral {
    CBPeripheralManager *_pm;
    CBMutableService *_service;
    CBMutableCharacteristic *_hrChar;
    CBMutableCharacteristic *_bodyChar;
    NSMutableArray<CBCentral *> *_centrals;
    NSMutableArray<NSData *> *_pending;

    BOOL _wantAdvertising;
    BOOL _serviceReady;
    HrPeripheralState _state;
    NSData *_lastPayload;
    int _lastFlags;
    int _lastHr;

    unsigned long long _notifications;
    unsigned long long _drops;
    unsigned long long _errors;
    BOOL _loggedFullOnce;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _advertisedName = @"ER1-RR-Bridge";
        _centrals = [NSMutableArray array];
        _pending = [NSMutableArray array];
        _state = HrPeripheralStateIdle;
        /* flags=0x04, hr=0：支持接触检测但当前未接触（未开始时的合法初始值） */
        _lastPayload = [NSData dataWithBytes:(const uint8_t[]){0x04, 0x00} length:2];
        _lastFlags = 0x04;
        _lastHr = 0;
        /* 注意：这里**不**创建 CBPeripheralManager。
           创建它会触发蓝牙隐私权限检查，而权限归属"当前进程"：
           LiveContainer 这类把 guest 二进制加载进宿主进程的容器里，宿主 Info.plist
           没有 NSBluetoothAlwaysUsageDescription 时，iOS 会直接 SIGKILL 进程
           （表现就是黑屏一闪退回桌面，连权限弹窗都不出现）。
           所以 manager 改成懒加载，等用户点「开始桥」再建（见 -start），
           启动路径上只建 UI。 */
    }
    return self;
}

/* 懒加载：第一次真正需要蓝牙时才创建 manager。
   返回后 state 通常还是 CBManagerStateUnknown，真正的就绪/拒绝状态
   由 peripheralManagerDidUpdateState: 回调进来（那里已处理 _wantAdvertising）。 */
- (void)ensureManager {
    if (_pm != nil) {
        return;
    }
    er1_diag_mark("periph-manager-create");
    /* RestoreIdentifierKey：进程被系统回收后，iOS 会为「正在广播的外设」把 App 唤醒；
       没有它，锁屏/后台被杀之后广播就永久消失（Mac 侧再也扫不到 0x180D）。 */
    NSDictionary *opts = @{
        CBPeripheralManagerOptionShowPowerAlertKey : @YES,
        CBPeripheralManagerOptionRestoreIdentifierKey : @"ee.7f.er1rrbridge.periph"
    };
    _pm = [[CBPeripheralManager alloc] initWithDelegate:self queue:dispatch_get_main_queue()
                                                options:opts];
    er1_diag_mark("periph-manager-created");
}


- (void)dealloc {
    [_pm stopAdvertising];
    [_pm removeAllServices];
}

#pragma mark - 只读属性

- (HrPeripheralState)state {
    return _state;
}

- (BOOL)advertising {
    return _pm != nil && _pm.isAdvertising;
}

- (BOOL)serviceReady {
    return _serviceReady;
}

- (NSUInteger)subscriberCount {
    return _centrals.count;
}

- (unsigned long long)notifications {
    return _notifications;
}

- (unsigned long long)drops {
    return _drops;
}

- (unsigned long long)errors {
    return _errors;
}

- (int)lastFlags {
    return _lastFlags;
}

- (int)lastHr {
    return _lastHr;
}

#pragma mark - 生命周期

- (void)start {
    _wantAdvertising = YES;
    /* 启动阶段不碰蓝牙：点「开始桥」时才建 manager（蓝牙权限弹窗也随之出现） */
    [self ensureManager];
    if (_serviceReady) {
        [self startAdvertisingIfNeeded];
        return;
    }
    if (_pm.state == CBManagerStatePoweredOn) {
        [self setupService];
    } else {
        [Log warn:@"peripheral：蓝牙未就绪（state=%ld），等状态回调后再启动",
                    (long)_pm.state];
        [self setState:HrPeripheralStateUnavailable
                  text:[self stateTextFor:_pm.state]];
    }
}

- (void)stop {
    _wantAdvertising = NO;
    [_pending removeAllObjects];
    if (_pm != nil) {
        [_pm stopAdvertising];
    }
    [self setState:HrPeripheralStateIdle text:@"未开始"];
    [Log info:@"peripheral：已停止广播（服务保留）"];
}

- (NSString *)stateTextFor:(CBManagerState)st {
    switch (st) {
        case CBManagerStatePoweredOn:
            return @"蓝牙就绪";
        case CBManagerStatePoweredOff:
            return @"蓝牙已关闭";
        case CBManagerStateUnauthorized:
            return @"蓝牙权限未授权";
        case CBManagerStateUnsupported:
            return @"设备不支持 BLE 外设模式";
        case CBManagerStateResetting:
            return @"蓝牙复位中";
        case CBManagerStateUnknown:
        default:
            return @"蓝牙状态未知";
    }
}

- (void)setState:(HrPeripheralState)state text:(NSString *)text {
    _state = state;
    if ([self.delegate respondsToSelector:@selector(hrPeripheral:stateChanged:text:)]) {
        [self.delegate hrPeripheral:self stateChanged:state text:text];
    }
}

#pragma mark - GATT

- (void)setupService {
    if (_serviceReady || _pm == nil) {
        return;
    }
    // 注意：value 必须是 nil。CoreBluetooth 要求「带缓存值的特征必须是纯 read-only」，
    // 而 0x2A37 需要 notify；两者同时给会抛 NSException
    // （"Characteristics with cached values must be read-only"），设备上直接崩。
    // Read 由 -peripheralManager:didReceiveReadRequest: 动态应答 _lastPayload。
    CBMutableCharacteristic *hr =
        [[CBMutableCharacteristic alloc] initWithType:[CBUUID UUIDWithString:kHrMeasurementUUID]
                                          properties:CBCharacteristicPropertyNotify |
                                                     CBCharacteristicPropertyRead
                                               value:nil
                                         permissions:CBAttributePermissionsReadable];
    CBMutableCharacteristic *body =
        [[CBMutableCharacteristic alloc] initWithType:[CBUUID UUIDWithString:kBodySensorLocationUUID]
                                          properties:CBCharacteristicPropertyRead
                                               value:[NSData dataWithBytes:&kBodySensorChest
                                                                    length:1]
                                         permissions:CBAttributePermissionsReadable];

    CBMutableService *svc =
        [[CBMutableService alloc] initWithType:[CBUUID UUIDWithString:kHrServiceUUID]
                                       primary:YES];
    svc.characteristics = @[ hr, body ];
    _hrChar = hr;
    _bodyChar = body;
    _service = svc;

    [_pm addService:svc];
    [Log info:@"peripheral：注册 0x180D（0x2A37 notify+read / 0x2A38 read=0x01）"];
}

- (void)startAdvertisingIfNeeded {
    if (_pm == nil || !_serviceReady || _pm.state != CBManagerStatePoweredOn) {
        return;
    }
    if (_pm.isAdvertising) {
        return;
    }
    /* 名字 + 0x180D 必须一起给：iOS 后台只广播 service UUID，客户端只能按服务过滤 */
    NSDictionary *adv = @{
        CBAdvertisementDataLocalNameKey : self.advertisedName ?: @"ER1-RR-Bridge",
        CBAdvertisementDataServiceUUIDsKey : @[ [CBUUID UUIDWithString:kHrServiceUUID] ],
    };
    [_pm startAdvertising:adv];
    [Log info:@"peripheral：开始广播（名字 %@ + 0x180D）", self.advertisedName];
}

#pragma mark - CBPeripheralManagerDelegate

/* 系统唤醒后：恢复出来的 service 对象不带我们的特征引用，直接重建一遍最稳，
   重建完立刻恢复广播（否则客户端再也看不到 0x180D）。 */
- (void)peripheralManager:(CBPeripheralManager *)peripheral
          willRestoreState:(NSDictionary<NSString *, id> *)dict {
    _pm = peripheral;
    er1_diag_mark("periph-restore");
    [Log info:@"peripheral：系统恢复广播状态，重建 GATT"];
    _serviceReady = NO;
    _service = nil;
    _hrChar = nil;
    _bodyChar = nil;
    if (_wantAdvertising) {
        [self setupService]; /* addService 成功后 didAddService 里会续上广播 */
    }
}

- (void)peripheralManagerDidUpdateState:(CBPeripheralManager *)peripheral {
    [Log info:@"peripheral：蓝牙状态 → %@", [self stateTextFor:peripheral.state]];
    if (peripheral.state == CBManagerStatePoweredOn) {
        [self setState:HrPeripheralStateIdle text:@"蓝牙就绪"];
        if (_wantAdvertising) {
            if (_serviceReady) {
                [self startAdvertisingIfNeeded];
            } else {
                [self setupService];
            }
        }
    } else {
        [self setState:HrPeripheralStateUnavailable
                  text:[self stateTextFor:peripheral.state]];
    }
}

- (void)peripheralManager:(CBPeripheralManager *)peripheral
            didAddService:(CBService *)service
                    error:(nullable NSError *)error {
    if (error != nil) {
        [Log warn:@"peripheral：addService 失败：%@", error.localizedDescription];
        [self setState:HrPeripheralStateUnavailable text:@"0x180D 注册失败"];
        return;
    }
    _serviceReady = YES;
    [Log info:@"peripheral：0x180D 已注册"];
    if (_wantAdvertising) {
        [self startAdvertisingIfNeeded];
    }
}

- (void)peripheralManagerDidStartAdvertising:(CBPeripheralManager *)peripheral
                                       error:(nullable NSError *)error {
    if (error != nil) {
        [Log warn:@"peripheral：startAdvertising 失败：%@", error.localizedDescription];
        [self setState:HrPeripheralStateUnavailable text:@"广播启动失败"];
        return;
    }
    [self setState:HrPeripheralStateAdvertising text:@"广播中"];
    [Log info:@"peripheral：广播中（%@）", self.advertisedName];
}

- (void)peripheralManager:(CBPeripheralManager *)peripheral
    didReceiveReadRequest:(CBATTRequest *)request {
    NSString *uuid = request.characteristic.UUID.UUIDString.uppercaseString;
    NSData *value = nil;
    if ([uuid isEqualToString:kBodySensorLocationUUID]) {
        value = [NSData dataWithBytes:&kBodySensorChest length:1];
    } else if ([uuid isEqualToString:kHrMeasurementUUID]) {
        value = _lastPayload.length > 0 ? _lastPayload
                                        : [NSData dataWithBytes:(const uint8_t[]){0x04, 0x00}
                                                         length:2];
    }
    if (value == nil) {
        [_pm respondToRequest:request withResult:CBATTErrorRequestNotSupported];
        return;
    }
    if (request.offset > value.length) {
        [_pm respondToRequest:request withResult:CBATTErrorInvalidOffset];
        return;
    }
    request.value = [value subdataWithRange:NSMakeRange(request.offset,
                                                        value.length - request.offset)];
    [_pm respondToRequest:request withResult:CBATTErrorSuccess];
    [Log info:@"peripheral：收到 Read（%@）→ %@", uuid,
                [request.value.description stringByReplacingOccurrencesOfString:@" " withString:@""]];
}

- (void)peripheralManager:(CBPeripheralManager *)peripheral
    didReceiveWriteRequests:(NSArray<CBATTRequest *> *)requests {
    for (CBATTRequest *r in requests) {
        /* 0x2A39 Heart Rate Control Point：规范里只有 "reset energy expended"，
           桥不实现，回成功但不动作（避免客户端卡在写入失败） */
        [Log info:@"peripheral：收到 Write（%@，%lu 字节），忽略", r.characteristic.UUID.UUIDString,
                    (unsigned long)r.value.length];
        [_pm respondToRequest:r withResult:CBATTErrorSuccess];
    }
    (void)peripheral;
}

- (void)peripheralManager:(CBPeripheralManager *)peripheral
                  central:(CBCentral *)central
    didSubscribeToCharacteristic:(CBCharacteristic *)characteristic {
    if (![_centrals containsObject:central]) {
        [_centrals addObject:central];
    }
    [Log info:@"peripheral：客户端订阅 0x2A37（当前 %lu 个）", (unsigned long)_centrals.count];
    if ([self.delegate respondsToSelector:@selector(hrPeripheral:subscribersChanged:)]) {
        [self.delegate hrPeripheral:self subscribersChanged:_centrals.count];
    }
    /* 立刻补一条当前值，客户端不用等下一拍 */
    if (_hrChar != nil && _lastPayload.length > 0) {
        BOOL ok = [_pm updateValue:_lastPayload
                forCharacteristic:_hrChar
             onSubscribedCentrals:nil];
        if (ok) {
            _notifications++;
        } else {
            [_pending addObject:_lastPayload];
        }
    }
}

- (void)peripheralManager:(CBPeripheralManager *)peripheral
                central:(CBCentral *)central
    didUnsubscribeFromCharacteristic:(CBCharacteristic *)characteristic {
    [_centrals removeObject:central];
    [Log info:@"peripheral：客户端取消订阅（剩 %lu 个）", (unsigned long)_centrals.count];
    if ([self.delegate respondsToSelector:@selector(hrPeripheral:subscribersChanged:)]) {
        [self.delegate hrPeripheral:self subscribersChanged:_centrals.count];
    }
}

- (void)peripheralManagerIsReadyToUpdateSubscribers:(CBPeripheralManager *)peripheral {
    /* 发送队列腾出空间：把缓存的 payload 按顺序补发 */
    if (_pending.count == 0) {
        _loggedFullOnce = NO;
        return;
    }
    while (_pending.count > 0 && _hrChar != nil) {
        NSData *payload = _pending.firstObject;
        BOOL ok = [_pm updateValue:payload forCharacteristic:_hrChar onSubscribedCentrals:nil];
        if (!ok) {
            break; /* 又满了，下次 ready 再说 */
        }
        [_pending removeObjectAtIndex:0];
        _notifications++;
    }
    if (_pending.count == 0) {
        _loggedFullOnce = NO;
    }
}

#pragma mark - 发送

static uint8_t hr_flags(BOOL hasRR, BOOL contact) {
    /* bit1-2 接触状态：0b11 = 支持且已接触(0x06)；0b10 = 支持但未接触(0x04) */
    uint8_t f = contact ? 0x06u : 0x04u;
    if (hasRR) {
        f |= 0x10u; /* bit4：带 RR */
    }
    return f;
}

- (NSData *)buildPayloadHr:(int)hr rrMs:(double)rrMs hasRR:(BOOL)hasRR
                   contact:(BOOL)contact flagsOut:(int *)flagsOut {
    if (hr < 0) {
        hr = 0;
    }
    if (hr > 0xFFFF) {
        hr = 0xFFFF;
    }
    BOOL hr16 = hr > 0xFF;
    uint8_t flags = hr_flags(hasRR, contact);
    if (hr16) {
        flags |= 0x01u; /* bit0：HR 为 u16 */
    }
    NSMutableData *out = [NSMutableData dataWithCapacity:8];
    [out appendBytes:&flags length:1];
    if (hr16) {
        uint16_t v = (uint16_t)hr;
        uint8_t b[2] = { (uint8_t)(v & 0xFF), (uint8_t)(v >> 8) };
        [out appendBytes:b length:2];
    } else {
        uint8_t v = (uint8_t)hr;
        [out appendBytes:&v length:1];
    }
    if (hasRR) {
        /* RR 单位 1/1024 s，四舍五入并 clamp 到 u16（SPEC §2） */
        double unitsD = rrMs * 1024.0 / 1000.0;
        long units = (long)llround(unitsD);
        if (units <= 0) {
            units = 1;
        }
        if (units > 0xFFFF) {
            units = 0xFFFF;
        }
        uint16_t u = (uint16_t)units;
        uint8_t b[2] = { (uint8_t)(u & 0xFF), (uint8_t)(u >> 8) };
        [out appendBytes:b length:2];
    }
    if (flagsOut != NULL) {
        *flagsOut = flags;
    }
    return out;
}

- (BOOL)notifyHr:(int)hr rrMs:(double)rrMs hasRR:(BOOL)hasRR contact:(BOOL)contact {
    int flags = 0;
    NSData *payload = [self buildPayloadHr:hr
                                      rrMs:rrMs
                                     hasRR:hasRR
                                   contact:contact
                                  flagsOut:&flags];
    _lastPayload = payload;
    _lastFlags = flags;
    _lastHr = hr;

    if (_pm == nil || _hrChar == nil || !_serviceReady) {
        _errors++;
        return NO;
    }
    if (_centrals.count == 0) {
        return NO; /* 没有订阅者，不需要发 */
    }
    BOOL ok = [_pm updateValue:payload forCharacteristic:_hrChar onSubscribedCentrals:nil];
    if (ok) {
        _notifications++;
        return YES;
    }
    /* 队列满：缓存等 peripheralManagerIsReadyToUpdateSubscribers 补发 */
    if (_pending.count >= kMaxPending) {
        [_pending removeObjectAtIndex:0];
        _drops++;
        if (!_loggedFullOnce) {
            _loggedFullOnce = YES;
            [Log warn:@"peripheral：发送队列持续满，丢掉最旧的待发 RR（累计 %llu）", _drops];
        }
    }
    [_pending addObject:payload];
    return NO;
}

@end
