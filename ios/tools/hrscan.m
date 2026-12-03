//
//  hrscan.m — macOS 端 BLE 验收工具（ER1 RR 桥的消费端）
//
//  用途：在 Mac 上被动验证 iPhone 上的「ER1 RR 桥」是否真的以标准心率服务
//        (Service 0x180D / Characteristic 0x2A37) 推送带 RR 间期的通知包。
//        契约见 ios/SPEC.md §2（flags 位定义、RR 换算）与 §6（关 1 / 关 2 验收）。
//
//  三种模式：
//    ./hrscan list [--seconds 10]
//    ./hrscan --name ER1-RR-Bridge --seconds 30 [--csv out/hrs.csv]
//    ./hrscan --raw --name ER1-RR-Bridge --seconds 10
//
//  编译：bash build.sh   （只需要 CLT 的 clang，不需要 Xcode）
//  权限：macOS 上访问蓝牙要走 TCC 授权，纯 SSH 会话通常拿不到（README.md 有实测）。
//
//  设计约束：单文件、无第三方依赖、只用 Foundation + CoreBluetooth。
//

#import <Foundation/Foundation.h>
#import <CoreBluetooth/CoreBluetooth.h>

#include <math.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// 退出码（README 里也写了）
enum {
    EXIT_PASS = 0,             // 成功 / 验收 PASS
    EXIT_FAIL = 1,             // 失败 / 没找到设备 / 验收 FAIL
    EXIT_USAGE = 2,            // 命令行参数错误
    EXIT_BLE_UNAVAILABLE = 3,  // 蓝牙不可用（TCC 未授权 / 蓝牙关闭 / 不支持）
};

// SIGINT：只置标志位，真正的收尾在主循环里做（异步信号安全）
static volatile sig_atomic_t g_stop = 0;
static void on_sigint(int sig) { (void)sig; g_stop = 1; }

// ---------------------------------------------------------------- 小工具

static NSString *cbStateName(CBManagerState s) {
    switch (s) {
        case CBManagerStateUnknown:      return @"unknown（未知/未初始化）";
        case CBManagerStateResetting:    return @"resetting（蓝牙栈重置中）";
        case CBManagerStateUnsupported:  return @"unsupported（本机不支持 BLE）";
        case CBManagerStateUnauthorized: return @"unauthorized（未授权！被 TCC 拦截）";
        case CBManagerStatePoweredOff:   return @"poweredOff（蓝牙已关闭）";
        case CBManagerStatePoweredOn:    return @"poweredOn（正常）";
    }
    return @"?";
}

static NSString *cbAuthName(CBManagerAuthorization a) {
    switch (a) {
        case CBManagerAuthorizationNotDetermined: return @"notDetermined（尚未询问过）";
        case CBManagerAuthorizationRestricted:    return @"restricted（被策略限制）";
        case CBManagerAuthorizationDenied:        return @"denied（用户拒绝过）";
        case CBManagerAuthorizationAllowedAlways: return @"allowedAlways（已允许）";
    }
    return @"?";
}

// flags bit1-2：接触状态（SIG HRS v1.0）
//  0 = 不支持接触检测，1 = 保留，2 = 支持但未接触，3 = 支持且已接触
static char contactChar(uint8_t flags) {
    switch ((flags >> 1) & 0x03) {
        case 0: return '-';
        case 1: return '?';
        case 2: return 'N';
        default: return 'Y';
    }
}

static NSString *hexString(const uint8_t *b, size_t n) {
    NSMutableString *s = [NSMutableString stringWithCapacity:n * 3];
    for (size_t i = 0; i < n; i++) [s appendFormat:@"%02X", b[i]];
    return s;
}

static NSString *hexStringData(NSData *d) {
    return d.length ? hexString((const uint8_t *)d.bytes, d.length) : @"";
}

static double medianOf(const double *a, int n) {
    if (n <= 0) return NAN;
    double *tmp = malloc(sizeof(double) * (size_t)n);
    if (!tmp) return NAN;
    memcpy(tmp, a, sizeof(double) * (size_t)n);
    for (int i = 1; i < n; i++) {  // 插入排序：几百个元素足够
        double v = tmp[i];
        int j = i - 1;
        while (j >= 0 && tmp[j] > v) { tmp[j + 1] = tmp[j]; j--; }
        tmp[j + 1] = v;
    }
    double m = (n % 2) ? tmp[n / 2] : 0.5 * (tmp[n / 2 - 1] + tmp[n / 2]);
    free(tmp);
    return m;
}

// ---------------------------------------------------------------- 主类

@interface HrScanner : NSObject <CBCentralManagerDelegate, CBPeripheralDelegate>
@property (nonatomic) BOOL listMode;
@property (nonatomic) BOOL rawMode;
@property (nonatomic, copy) NSString *nameFilter;
@property (nonatomic, assign) double seconds;
@property (nonatomic, copy) NSString *csvPath;
@property (nonatomic) BOOL allServices;     // 关掉 0x180D 扫描过滤（默认开着）
@property (nonatomic) BOOL allowNameless;   // 允许连接没有广播名的 0x180D 设备
@property (nonatomic) BOOL done;
@property (nonatomic) BOOL selfTest;
@property (nonatomic) int exitCode;
- (int)runWithArgs:(int)argc argv:(const char **)argv;
- (void)tick;
- (void)gracefulStop;
- (int)runSelfTest;
@end

@implementation HrScanner {
    CBCentralManager *_central;
    CBPeripheral *_per;
    CBCharacteristic *_hrChar;      // 0x2A37
    BOOL _stateReported;
    BOOL _connected;
    BOOL _gotFirstNotify;
    BOOL _summaryPrinted;
    BOOL _pass;
    BOOL _quiet;            // 自检模式：不打逐包日志
    BOOL _waitHintPrinted;
    CFAbsoluteTime _startTime;
    CFAbsoluteTime _stateDeadline;
    CFAbsoluteTime _listDeadline;
    CFAbsoluteTime _scanDeadline;
    CFAbsoluteTime _connectDeadline;
    CFAbsoluteTime _measureDeadline;
    CFAbsoluteTime _firstNotifyTime;

    // ---- 统计 ----
    long _packetCount;      // 收到的 2A37 通知包数（≈拍数）
    long _hrCount;          // 有效 HR 样本数
    double _hrSum;
    long _contactYes, _contactNo, _contactUnknown;
    long _shortPackets;     // 长度不够的畸形包
    int _rrCount;
    double _rr[8192];       // RR 序列（ms）
    long _rrOver2000;

    // ---- 扫描到的设备 ----
    NSMutableDictionary<NSString *, NSMutableDictionary *> *_devices;
    NSMutableArray<NSString *> *_devOrder;
    int _deviceCount;

    FILE *_csv;
}

- (instancetype)init {
    if ((self = [super init])) {
        _seconds = 0;
        _devices = [NSMutableDictionary dictionary];
        _devOrder = [NSMutableArray array];
        self.exitCode = EXIT_FAIL;
    }
    return self;
}

// ---------------------------------------------------------- 命令行解析

static void usage(void) {
    printf(
        "hrscan — macOS 端 BLE 心率/RR 验收工具（ER1 RR 桥消费端）\n"
        "\n"
        "用法:\n"
        "  hrscan list [--seconds 10]                     扫描附近所有 BLE 设备（被动，不连接）\n"
        "  hrscan --name <子串> [--seconds 30] [--csv p]  连接并订阅 0x2A37，逐包打印 + 统计 + PASS/FAIL\n"
        "  hrscan --raw --name <子串> [--seconds 10]      同时打印原始通知字节 hex\n"
        "  hrscan --help\n"
        "\n"
        "参数:\n"
        "  --name <子串>      按广播名/设备名做子串匹配（不区分大小写），如 ER1-RR-Bridge\n"
        "  --seconds <N>      扫描/测量窗口秒数（list 默认 10，连接模式默认 30）\n"
        "  --csv <路径>       把逐包结果写成 CSV（列: t_ms,flags,hr,contact,rr_ms,rr_raw）\n"
        "  --raw              打印原始 hex\n"
        "  --all-services     扫描时不加 0x180D 服务过滤（默认加，兼容 iOS 后台只播 service UUID）\n"
        "  --allow-nameless   允许连接没有名字、但广播了 0x180D 的设备\n"
        "  --selftest         自检：喂合成 0x2A37 包，验证解析/统计/CSV（不碰蓝牙、不需要 TCC）\n"
        "\n"
        "退出码: 0=PASS/成功  1=FAIL/未找到  2=参数错误  3=蓝牙不可用(TCC/关闭/不支持)\n"
        "\n"
        "注意: 只连 ER1-RR-Bridge（我们自己的 App）。不要连真实 ER1 —— 它是单连接设备，\n"
        "      连接会抢掉手机的连接；ER1 只用 list 模式被动观察。\n");
}

// 是否匹配 --name 子串（不区分大小写）；name 为空时返回 NO
static BOOL nameMatches(const char *filter, NSString *name) {
    if (!filter || !name.length) return NO;
    NSString *f = [NSString stringWithUTF8String:filter];
    return [name rangeOfString:f options:NSCaseInsensitiveSearch].location != NSNotFound;
}

- (int)runWithArgs:(int)argc argv:(const char **)argv {
    BOOL hadName = NO;
    _startTime = CFAbsoluteTimeGetCurrent();
    _stateDeadline = _startTime + 6.0;

    if (argc >= 2 && strcmp(argv[1], "list") == 0) {
        self.listMode = YES;
        self.seconds = 10.0;
    } else {
        self.seconds = 30.0;
    }

    for (int i = (self.listMode ? 2 : 1); i < argc; i++) {
        const char *a = argv[i];
        if (!strcmp(a, "--name") || !strcmp(a, "-n")) {
            if (++i >= argc) { fprintf(stderr, "错误: --name 需要一个参数\n"); return EXIT_USAGE; }
            self.nameFilter = [NSString stringWithUTF8String:argv[i]];
            hadName = YES;
        } else if (!strcmp(a, "--seconds") || !strcmp(a, "-s")) {
            if (++i >= argc) { fprintf(stderr, "错误: --seconds 需要一个数字\n"); return EXIT_USAGE; }
            self.seconds = atof(argv[i]);
            if (!(self.seconds > 0.1) || self.seconds > 3600) {
                fprintf(stderr, "错误: --seconds 取值应在 0.1..3600 之间\n");
                return EXIT_USAGE;
            }
        } else if (!strcmp(a, "--csv")) {
            if (++i >= argc) { fprintf(stderr, "错误: --csv 需要一个路径\n"); return EXIT_USAGE; }
            self.csvPath = [NSString stringWithUTF8String:argv[i]];
        } else if (!strcmp(a, "--raw")) {
            self.rawMode = YES;
        } else if (!strcmp(a, "--all-services")) {
            self.allServices = YES;
        } else if (!strcmp(a, "--allow-nameless")) {
            self.allowNameless = YES;
        } else if (!strcmp(a, "--selftest")) {
            self.selfTest = YES;
        } else if (!strcmp(a, "--help") || !strcmp(a, "-h")) {
            usage();
            self.done = YES;     // 别进事件循环
            return EXIT_PASS;
        } else if (!strcmp(a, "--version") || !strcmp(a, "-v")) {
            printf("hrscan 1.0.0 (macOS, CoreBluetooth)\n");
            self.done = YES;
            return EXIT_PASS;
        } else if (!strcmp(a, "list") && !self.listMode) {
            self.listMode = YES;  // 允许 list 出现在后面
            if (!(self.seconds > 0)) self.seconds = 10.0;
        } else {
            fprintf(stderr, "错误: 不认识的参数 \"%s\"（--help 看用法）\n", a);
            return EXIT_USAGE;
        }
    }

    if (!self.listMode && !hadName && !self.selfTest) {
        fprintf(stderr, "错误: 连接模式必须给 --name <子串>（如 --name ER1-RR-Bridge）\n\n");
        usage();
        return EXIT_USAGE;
    }

    // 自检：喂合成包验证解析/统计/CSV，不碰蓝牙（因此不需要 TCC）。在任何 CBCentralManager 之前返回。
    if (self.selfTest) {
        int rc = [self runSelfTest];
        self.done = YES;
        return rc;
    }

    // 等蓝牙状态回调的期限：GUI 上第一次跑会弹「hrscan 想使用蓝牙」，用户点「允许」前
    // CoreBluetooth 不会回调，所以这里必须留够时间（至少 15 s，随 --seconds 放宽）。
    _stateDeadline = _startTime + (self.seconds + 10.0 > 15.0 ? self.seconds + 10.0 : 15.0);

    // CSV：写表头
    if (self.csvPath.length) {
        _csv = fopen(self.csvPath.UTF8String, "w");
        if (!_csv) {
            fprintf(stderr, "警告: 打不开 CSV 文件 \"%s\"，本次不写 CSV\n", self.csvPath.UTF8String);
        } else {
            fprintf(_csv, "t_ms,flags,hr,contact,rr_ms,rr_raw\n");
        }
    }

    // 启动 CoreBluetooth。ShowPowerAlert=NO：蓝牙关了也别弹 GUI 警告，我们自己打印原因。
    NSDictionary *opts = @{ CBCentralManagerOptionShowPowerAlertKey: @NO };
    _central = [[CBCentralManager alloc] initWithDelegate:self queue:nil options:opts];

    printf("hrscan 1.0.0 — 程序身份 bundleID=%s\n",
           NSBundle.mainBundle.bundleIdentifier.UTF8String ?: "(无)");
    printf("模式: %s\n",
           self.listMode ? "list（只扫不连）"
                         : (self.rawMode ? "连接+订阅 0x2A37（raw）" : "连接+订阅 0x2A37"));
    printf("窗口: %.1f s（%s）\n", self.seconds,
           self.listMode ? "扫描窗口" : "扫描/连接超时；收到首包后再计同样长的测量窗口");
    if (!self.listMode) printf("目标名字子串: \"%s\"\n", self.nameFilter.UTF8String);
    fflush(stdout);
    return EXIT_PASS;
}

// ---------------------------------------------------------- CBCentralManagerDelegate

- (void)centralManagerDidUpdateState:(CBCentralManager *)central {
    _stateReported = YES;
    CBManagerState st = central.state;
    printf("[蓝牙状态] %s\n", cbStateName(st).UTF8String);
    if (@available(macOS 12.0, *)) {
        printf("[TCC 授权] %s\n", cbAuthName(CBCentralManager.authorization).UTF8String);
    }
    fflush(stdout);

    if (st == CBManagerStateUnknown || st == CBManagerStateResetting) {
        printf("[等待] 蓝牙栈还在初始化，继续等…\n");
        return;
    }
    if (st != CBManagerStatePoweredOn) {
        // 最常见两种：被 TCC 拦（unauthorized）或用户关了蓝牙
        [self printBLEUnavailableGuide:st];
        [self finishWithCode:EXIT_BLE_UNAVAILABLE];
        return;
    }
    [self startScan];
}

- (void)startScan {
    CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
    if (self.listMode) {
        _listDeadline = now + self.seconds;
        printf("\n[扫描] 开始扫描所有 BLE 设备，%.1f s …\n", self.seconds);
        printf("%-6s %-32s %-8s %s\n", "RSSI", "名字", "服务", "厂商数据/其它");
        fflush(stdout);
        [_central scanForPeripheralsWithServices:nil
                                          options:@{ CBCentralManagerScanOptionAllowDuplicatesKey: @YES }];
        return;
    }

    _scanDeadline = now + self.seconds;
    NSArray *filter = self.allServices ? nil : @[ [CBUUID UUIDWithString:@"180D"] ];
    printf("\n[扫描] 找名字含 \"%s\" 的 0x180D 设备，最多 %.1f s（连上后重新计时）…\n",
           self.nameFilter.UTF8String, self.seconds);
    if (filter) printf("[扫描] 已按 Service 0x180D 过滤（兼容 iOS 后台无本地名广播）\n");
    fflush(stdout);
    [_central scanForPeripheralsWithServices:filter
                                     options:@{ CBCentralManagerScanOptionAllowDuplicatesKey: @YES }];
}

- (void)centralManager:(CBCentralManager *)central
    didDiscoverPeripheral:(CBPeripheral *)peripheral
        advertisementData:(NSDictionary<NSString *, id> *)adv
                     RSSI:(NSNumber *)RSSI {
    NSString *advName = adv[CBAdvertisementDataLocalNameKey];
    NSString *name = advName.length ? advName : (peripheral.name.length ? peripheral.name : @"");
    NSArray<CBUUID *> *svcs = adv[CBAdvertisementDataServiceUUIDsKey];
    NSMutableArray<NSString *> *svcStrs = [NSMutableArray array];
    BOOL hasHRService = NO;
    for (CBUUID *u in svcs) {
        [svcStrs addObject:u.UUIDString];
        if ([u.UUIDString caseInsensitiveCompare:@"180D"] == NSOrderedSame) hasHRService = YES;
    }
    NSArray<CBUUID *> *overflow = adv[CBAdvertisementDataOverflowServiceUUIDsKey];
    for (CBUUID *u in overflow) {
        if (![svcStrs containsObject:u.UUIDString]) [svcStrs addObject:u.UUIDString];
        if ([u.UUIDString caseInsensitiveCompare:@"180D"] == NSOrderedSame) hasHRService = YES;
    }
    NSData *mfr = adv[CBAdvertisementDataManufacturerDataKey];

    // ---- 连接模式：先判断是不是目标设备 ----
    if (!self.listMode && !_per) {
        BOOL nameOK = nameMatches(self.nameFilter.UTF8String, name);
        BOOL namelessOK = self.allowNameless && name.length == 0 && hasHRService;
        if (nameOK || namelessOK) {
            printf("[发现] 目标: \"%s\" RSSI=%d UUID=%s\n", name.UTF8String ?: "(无名)",
                   RSSI.intValue, peripheral.identifier.UUIDString.UTF8String);
            if (svcStrs.count) printf("[发现] 广播服务: %s\n",
                                      [[svcStrs componentsJoinedByString:@","] UTF8String]);
            if (mfr.length) printf("[发现] 厂商数据: %s\n", hexStringData(mfr).UTF8String);
            fflush(stdout);
            [_central stopScan];
            _per = peripheral;
            peripheral.delegate = self;
            printf("[连接] 正在连接 %s …\n", peripheral.identifier.UUIDString.UTF8String);
            fflush(stdout);
            [_central connectPeripheral:peripheral options:nil];
            return;
        }
        // 非目标设备也记下来：超时的时候一起打印，方便判断「目标在不在附近」
        if (!_devices[peripheral.identifier.UUIDString]) {
            _deviceCount++;
            printf("  [附近] RSSI=%-5d %-30s %s\n", RSSI.intValue, name.UTF8String ?: "(无名)",
                   svcStrs.count ? [[svcStrs componentsJoinedByString:@","] UTF8String] : "");
            fflush(stdout);
            _devices[peripheral.identifier.UUIDString] = [@{
                @"name": name.length ? name : @"(无名)",
                @"rssi": RSSI,
                @"svcs": [svcStrs componentsJoinedByString:@","],
                @"hasHR": @(hasHRService),
                @"seen": @1,
            } mutableCopy];
            [_devOrder addObject:peripheral.identifier.UUIDString];
        } else {
            _devices[peripheral.identifier.UUIDString][@"rssi"] = RSSI;
        }
        return;
    }

    // ---- list 模式（或已连上后偶发的广播）：同一设备只打一行，RSSI 持续更新 ----
    NSString *key = peripheral.identifier.UUIDString;
    NSMutableDictionary *rec = _devices[key];
    if (!rec) {
        rec = [NSMutableDictionary dictionary];
        rec[@"name"] = name.length ? name : @"(无名)";
        rec[@"uuid"] = key;
        rec[@"svcs"] = [svcStrs componentsJoinedByString:@","];
        rec[@"hasHR"] = @(hasHRService);
        rec[@"seen"] = @1;
        _devices[key] = rec;
        [_devOrder addObject:key];
        _deviceCount++;
        NSString *extra = @"";
        if (mfr.length) extra = [NSString stringWithFormat:@"厂商数据=%@", hexStringData(mfr)];
        printf("%-6d %-32s %-8s %s\n", RSSI.intValue, name.UTF8String ?: "(无名)",
               hasHRService ? "180D(HR)" : (svcStrs.count ? svcStrs[0].UTF8String : "-"),
               extra.UTF8String);
        fflush(stdout);
    } else {
        if (name.length && [rec[@"name"] isEqualToString:@"(无名)"]) {
            rec[@"name"] = name;   // 名字常出现在 scan response，后到
            printf("%-6d %-32s %-8s %s\n", RSSI.intValue, name.UTF8String, "", "（后来才广播名字）");
            fflush(stdout);
        }
    }
    rec[@"rssi"] = RSSI;
    rec[@"seen"] = @([rec[@"seen"] intValue] + 1);
    if (mfr.length && !rec[@"mfr"]) rec[@"mfr"] = hexStringData(mfr);
    if (hasHRService) rec[@"hasHR"] = @YES;
}

- (void)centralManager:(CBCentralManager *)central
    didConnectPeripheral:(CBPeripheral *)peripheral {
    _connected = YES;
    _connectDeadline = CFAbsoluteTimeGetCurrent() + 10.0;
    printf("[连接] 已连接: %s（等待 0x180D 服务发现）\n",
           (peripheral.name.length ? peripheral.name : peripheral.identifier.UUIDString).UTF8String);
    fflush(stdout);
    [peripheral discoverServices:@[ [CBUUID UUIDWithString:@"180D"] ]];
}

- (void)centralManager:(CBCentralManager *)central
    didFailToConnectPeripheral:(CBPeripheral *)peripheral
                         error:(NSError *)error {
    printf("[连接] 失败: %s\n", error.localizedDescription.UTF8String ?: "未知错误");
    fflush(stdout);
    [self printSeenDevices];
    [self finishWithCode:EXIT_FAIL];
}

- (void)centralManager:(CBCentralManager *)central
    didDisconnectPeripheral:(CBPeripheral *)peripheral
                      error:(NSError *)error {
    if (self.done) return;  // 自己主动断开，不算错误
    printf("[连接] 意外断开: %s\n", error.localizedDescription.UTF8String ?: "（无 error）");
    fflush(stdout);
    [self finishWithCode:EXIT_FAIL];
}

// ---------------------------------------------------------- CBPeripheralDelegate

- (void)peripheral:(CBPeripheral *)peripheral didDiscoverServices:(NSError *)error {
    if (error) {
        printf("[GATT] 服务发现失败: %s\n", error.localizedDescription.UTF8String);
        [self finishWithCode:EXIT_FAIL];
        return;
    }
    CBService *hrService = nil;
    for (CBService *s in peripheral.services) {
        printf("[GATT] 服务 %s\n", s.UUID.UUIDString.UTF8String);
        if ([s.UUID.UUIDString caseInsensitiveCompare:@"180D"] == NSOrderedSame) hrService = s;
    }
    if (!hrService) {
        printf("[GATT] 错误: 没发现标准心率服务 0x180D —— 这不是一个标准心率带\n");
        [self finishWithCode:EXIT_FAIL];
        return;
    }
    [peripheral discoverCharacteristics:@[ [CBUUID UUIDWithString:@"2A37"],
                                           [CBUUID UUIDWithString:@"2A38"] ]
                             forService:hrService];
}

- (void)peripheral:(CBPeripheral *)peripheral
    didDiscoverCharacteristicsForService:(CBService *)service
                                   error:(NSError *)error {
    if (error) {
        printf("[GATT] 特征发现失败: %s\n", error.localizedDescription.UTF8String);
        [self finishWithCode:EXIT_FAIL];
        return;
    }
    for (CBCharacteristic *c in service.characteristics) {
        printf("[GATT] 特征 %s 属性=0x%lx\n", c.UUID.UUIDString.UTF8String,
               (unsigned long)c.properties);
        if ([c.UUID.UUIDString caseInsensitiveCompare:@"2A37"] == NSOrderedSame) {
            _hrChar = c;
            printf("[GATT] 订阅 0x2A37 通知…\n");
            [peripheral setNotifyValue:YES forCharacteristic:c];
        } else if ([c.UUID.UUIDString caseInsensitiveCompare:@"2A38"] == NSOrderedSame) {
            [peripheral readValueForCharacteristic:c];  // 身体传感器位置，顺手读一下
        }
    }
    if (!_hrChar) {
        printf("[GATT] 错误: 0x180D 里没有 0x2A37 特征\n");
        [self finishWithCode:EXIT_FAIL];
    }
    fflush(stdout);
}

- (void)peripheral:(CBPeripheral *)peripheral
    didUpdateNotificationStateForCharacteristic:(CBCharacteristic *)characteristic
                                          error:(NSError *)error {
    if (error) {
        printf("[GATT] 订阅失败: %s\n", error.localizedDescription.UTF8String);
        [self finishWithCode:EXIT_FAIL];
        return;
    }
    if ([characteristic.UUID.UUIDString caseInsensitiveCompare:@"2A37"] == NSOrderedSame) {
        printf("[GATT] 已订阅 0x2A37（isNotifying=%d），开始收包，测量窗口 %.1f s（从首包起算）\n",
               characteristic.isNotifying ? 1 : 0, self.seconds);
        fflush(stdout);
    }
}

- (void)peripheral:(CBPeripheral *)peripheral
    didUpdateValueForCharacteristic:(CBCharacteristic *)characteristic
                              error:(NSError *)error {
    if (error) {
        printf("[数据] 读/通知出错: %s\n", error.localizedDescription.UTF8String);
        return;
    }
    if ([characteristic.UUID.UUIDString caseInsensitiveCompare:@"2A38"] == NSOrderedSame) {
        NSData *d = characteristic.value;
        if (d.length >= 1) {
            uint8_t loc = ((const uint8_t *)d.bytes)[0];
            static const char *names[] = { "其它", "胸部", "腕部", "手指", "手掌", "耳垂", "脚" };
            printf("[GATT] 2A38 身体传感器位置 = 0x%02X（%s）\n", loc,
                   loc <= 6 ? names[loc] : "未知");
        }
        return;
    }
    if ([characteristic.UUID.UUIDString caseInsensitiveCompare:@"2A37"] != NSOrderedSame) return;
    [self handleHRData:characteristic.value];
}

// ---------------------------------------------------------- 解析 0x2A37

// flags（SIG HRS v1.0，SPEC §2）：
//  bit0   HR 值格式：0=u8，1=u16
//  bit1-2 接触状态：0=不支持，2=支持未接触，3=支持已接触
//  bit3   能量消耗字段存在（u16 kJ）
//  bit4   RR 间期字段存在（可多个，u16 LE，单位 1/1024 s）
- (void)handleHRData:(NSData *)d {
    const uint8_t *b = (const uint8_t *)d.bytes;
    NSUInteger n = d.length;

    if (!_gotFirstNotify) {
        _gotFirstNotify = YES;
        _firstNotifyTime = CFAbsoluteTimeGetCurrent();
        _measureDeadline = _firstNotifyTime + self.seconds;
        if (!_quiet) printf("\n[数据] 收到首包，t=0 起点，测量窗口 %.1f s\n", self.seconds);
        fflush(stdout);
    }
    long t_ms = (long)llround((CFAbsoluteTimeGetCurrent() - _firstNotifyTime) * 1000.0);
    _packetCount++;

    if (n < 2) {
        _shortPackets++;
        if (!_quiet) printf("t=%ldms  [畸形包] 长度 %lu 太短\n", t_ms, (unsigned long)n);
        return;
    }

    uint8_t flags = b[0];
    NSUInteger off = 1;
    unsigned hr = 0;
    if (flags & 0x01) {  // u16 HR
        if (off + 2 > n) {
            _shortPackets++;
            if (!_quiet) printf("t=%ldms [畸形包] u16 HR 越界\n", t_ms);
            return;
        }
        hr = (unsigned)(b[off] | (b[off + 1] << 8));
        off += 2;
    } else {             // u8 HR
        hr = b[off];
        off += 1;
    }
    char contact = contactChar(flags);
    if (contact == 'Y') _contactYes++;
    else if (contact == 'N') _contactNo++;
    else _contactUnknown++;

    if (hr > 0) { _hrSum += hr; _hrCount++; }

    if (flags & 0x08) off += 2;  // 能量消耗字段（u16 kJ）存在时跳过

    // RR 间期：0 个或多个 u16 LE
    int rrInPacket = 0;
    while (off + 2 <= n) {
        unsigned raw = (unsigned)(b[off] | (b[off + 1] << 8));
        off += 2;
        double rr_ms = raw * 1000.0 / 1024.0;   // SPEC §2: raw = round(rr_ms*1024/1000)
        rrInPacket++;
        if (_rrCount < 8192) _rr[_rrCount++] = rr_ms;
        if (rr_ms > 2000.0) _rrOver2000++;

        if (!_quiet) {
            if (self.rawMode) {
                printf("t=%ldms flags=0x%02X hr=%u contact=%c rr=%.1fms raw_rr=%u hex=%s\n",
                       t_ms, flags, hr, contact, rr_ms, raw, hexString(b, n).UTF8String);
            } else {
                printf("t=%ldms flags=0x%02X hr=%u contact=%c rr=%.1fms\n",
                       t_ms, flags, hr, contact, rr_ms);
            }
        }
        if (_csv) fprintf(_csv, "%ld,%u,%u,%c,%.1f,%u\n", t_ms, flags, hr, contact, rr_ms, raw);
        fflush(stdout);
    }

    if (rrInPacket == 0) {
        // HR-only 包：没有 RR 字段
        if (!_quiet) {
            if (self.rawMode) {
                printf("t=%ldms flags=0x%02X hr=%u contact=%c rr=-  hex=%s\n",
                       t_ms, flags, hr, contact, hexString(b, n).UTF8String);
            } else {
                printf("t=%ldms flags=0x%02X hr=%u contact=%c rr=-\n", t_ms, flags, hr, contact);
            }
        }
        if (_csv) fprintf(_csv, "%ld,%u,%u,%c,,\n", t_ms, flags, hr, contact);
        fflush(stdout);
    }
}

// ---------------------------------------------------------- 收尾 / 报表

- (void)finishWithCode:(int)code {
    if (self.done) return;
    self.done = YES;
    self.exitCode = code;
    if (_csv) { fflush(_csv); fclose(_csv); _csv = NULL; }
    if (_per && _central) [_central cancelPeripheralConnection:_per];
}

- (void)gracefulStop {
    if (self.done) return;
    printf("\n[中断] 收到 SIGINT/SIGTERM，提前收尾…\n");
    if (self.listMode) {
        [self printScanSummary];
        [self finishWithCode:_deviceCount > 0 ? EXIT_PASS : EXIT_FAIL];
    } else {
        [self printMeasurementReport];
        [self finishWithCode:_pass ? EXIT_PASS : EXIT_FAIL];
    }
}

- (void)printSeenDevices {
    if (_devices.count == 0) {
        printf("[附近设备] 一个都没扫到（蓝牙权限或距离问题，见 README 的 TCC 一节）\n");
        fflush(stdout);
        return;
    }
    printf("\n[附近设备] 共 %d 个（可用于判断目标在不在附近）:\n", _deviceCount);
    for (NSString *k in _devOrder) {
        NSMutableDictionary *r = _devices[k];
        printf("  RSSI=%-5d %-32s %s\n", [r[@"rssi"] intValue],
               [r[@"name"] UTF8String], [r[@"svcs"] length] ? [r[@"svcs"] UTF8String] : "");
    }
    fflush(stdout);
}

- (void)printScanSummary {
    printf("\n===== 扫描结束（%.1f s）=====\n", self.seconds);
    printf("共扫到 %d 个 BLE 设备\n", _deviceCount);
    if (_deviceCount == 0) {
        printf("一个都没扫到，可能原因：\n");
        printf("  a) 蓝牙权限没给（TCC）——SSH 会话里几乎必然如此，见 README「TCC 实测」；\n");
        printf("  b) 蓝牙关了；c) 附近确实没有 BLE 设备。\n");
        fflush(stdout);
        return;
    }
    printf("\n%-6s %-32s %-12s %-6s %s\n", "RSSI", "名字", "服务", "次数", "备注");
    // RSSI 大的排前面
    NSMutableArray<NSString *> *sorted = [NSMutableArray arrayWithArray:_devOrder];
    [sorted sortUsingComparator:^NSComparisonResult(NSString *a, NSString *b) {
        int ra = [self->_devices[a][@"rssi"] intValue];
        int rb = [self->_devices[b][@"rssi"] intValue];
        if (ra == rb) return NSOrderedSame;
        return ra > rb ? NSOrderedAscending : NSOrderedDescending;
    }];
    int er1Count = 0, bridgeCount = 0;
    for (NSString *k in sorted) {
        NSMutableDictionary *r = _devices[k];
        NSString *name = r[@"name"];
        NSMutableArray *notes = [NSMutableArray array];
        if ([r[@"hasHR"] boolValue]) [notes addObject:@"广告 0x180D(HR)"];
        NSString *lower = [name lowercaseString];
        if ([lower containsString:@"er1"] || [lower containsString:@"vbeat"] ||
            [lower containsString:@"hhm1"]) {
            [notes addObject:@"★名字像 ER1 家族"];
            er1Count++;
        }
        if ([lower containsString:@"rr-bridge"]) {
            [notes addObject:@"★★这就是我们的桥"];
            bridgeCount++;
        }
        printf("%-6d %-32s %-12s %-6d %s\n", [r[@"rssi"] intValue], name.UTF8String ?: "?",
               [r[@"svcs"] length] ? [r[@"svcs"] UTF8String] : "-",
               [r[@"seen"] intValue],
               notes.count ? [[notes componentsJoinedByString:@"；"] UTF8String] : "");
        if ([r[@"mfr"] length]) printf("       厂商数据: %s\n", [r[@"mfr"] UTF8String]);
    }
    printf("\n结论: ER1 家族设备 %d 个，ER1-RR-Bridge %d 个\n", er1Count, bridgeCount);
    if (bridgeCount > 0) {
        printf("→ 桥在广播！继续验证 RR：\n");
        printf("  ./hrscan --name ER1-RR-Bridge --seconds 30 --csv out/hrs.csv\n");
    } else if (er1Count > 0) {
        printf("→ ER1 在附近，但没看到 ER1-RR-Bridge：iPhone 上 App 还没点「开始桥」或广播没起来\n");
    } else {
        printf("→ 既没看到 ER1 也没看到桥：设备不在范围内，或 Mac 蓝牙扫描有问题\n");
    }
    fflush(stdout);
}

// 测量窗口结束：统计 + 判据
- (void)printMeasurementReport {
    if (_summaryPrinted) return;
    _summaryPrinted = YES;

    double win = _gotFirstNotify ? (CFAbsoluteTimeGetCurrent() - _firstNotifyTime) : 0.0;
    printf("\n===== 测量结束（窗口 %.1f s）=====\n", win);
    printf("包数(≈拍数)      : %ld\n", _packetCount);
    printf("RR 条数          : %d\n", _rrCount);
    printf("畸形包           : %ld\n", _shortPackets);
    printf("HR 均值          : %.1f bpm（有效 HR 样本 %ld）\n",
           _hrCount > 0 ? _hrSum / _hrCount : 0.0, _hrCount);

    if (_rrCount == 0) {
        printf("\n[!] 0 条 RR —— 桥在 HR-only 降级（flags 没置 bit4，2A37 里只有 HR 没有 RR）。\n");
        printf("    常见原因：ER1 波形没起来(waveSwitch)、信号差被清 contact、或桥主动降级到仅 HR。\n");
        printf("    排查：用 --raw 看每包原始 hex；再看 App 日志里 块/波形/R峰/已发 RR 是否在涨。\n");
        printf("\n判定: FAIL\n");
        fflush(stdout);
        return;
    }

    // ---- RR 统计 ----
    double sum = 0.0;
    double mn = _rr[0], mx = _rr[0];
    for (int i = 0; i < _rrCount; i++) {
        sum += _rr[i];
        if (_rr[i] < mn) mn = _rr[i];
        if (_rr[i] > mx) mx = _rr[i];
    }
    double mean = sum / _rrCount;
    double med = medianOf(_rr, _rrCount);
    double var = 0.0;
    for (int i = 0; i < _rrCount; i++) {
        double d = _rr[i] - mean;
        var += d * d;
    }
    double sdnn = _rrCount > 1 ? sqrt(var / (_rrCount - 1)) : 0.0;

    // RMSSD / pNN50：相邻 RR 差值
    double diffsq = 0.0;
    long nn50 = 0, npairs = 0, diffsOver100 = 0;
    for (int i = 1; i < _rrCount; i++) {
        double d = _rr[i] - _rr[i - 1];
        diffsq += d * d;
        npairs++;
        if (fabs(d) > 50.0) nn50++;
        if (fabs(d) > 100.0) diffsOver100++;
    }
    double rmssd = npairs > 0 ? sqrt(diffsq / npairs) : 0.0;
    double pnn50 = npairs > 0 ? 100.0 * (double)nn50 / (double)npairs : 0.0;
    double hrMean = _hrCount > 0 ? _hrSum / _hrCount : 0.0;
    double hrFromRR = mean > 0 ? 60000.0 / mean : 0.0;

    printf("RR 均值          : %.1f ms（= %.1f bpm）\n", mean, hrFromRR);
    printf("RR 中位数        : %.1f ms\n", med);
    printf("RR 标准差(SDNN)  : %.1f ms\n", sdnn);
    printf("RMSSD            : %.1f ms\n", rmssd);
    printf("pNN50            : %.1f %%\n", pnn50);
    printf("RR 最小/最大     : %.1f / %.1f ms\n", mn, mx);
    printf(">2000ms 异常 RR  : %ld 条\n", _rrOver2000);
    printf("相邻差 >100ms    : %ld / %ld 对\n", diffsOver100, npairs);
    printf("接触状态         : 已接触 %ld 包 / 未接触 %ld 包 / 未知 %ld 包\n",
           _contactYes, _contactNo, _contactUnknown);

    // ---- 判据（任务书规定，README 同步）----
    int rrNeed = (int)ceil(25.0 * self.seconds / 30.0);   // 30 s → 25 条
    if (rrNeed < 1) rrNeed = 1;
    BOOL c1 = _rrCount >= rrNeed;
    BOOL c2 = (hrMean > 0) && (fabs(mean - 60000.0 / hrMean) / (60000.0 / hrMean) < 0.05);
    _pass = c1 && c2;

    printf("\n===== 判据（SPEC §6 / 任务书）=====\n");
    printf("[%s] RR 条数 ≥ %d：实际 %d 条（窗口 %.1f s）\n",
           c1 ? "PASS" : "FAIL", rrNeed, _rrCount, win);
    if (hrMean > 0) {
        printf("[%s] RR 均值与 60000/HR 相差 < 5%%：RR=%.1fms，60000/HR=%.1fms，偏差 %+.1f%%\n",
               c2 ? "PASS" : "FAIL", mean, 60000.0 / hrMean,
               100.0 * (mean - 60000.0 / hrMean) / (60000.0 / hrMean));
    } else {
        printf("[FAIL] 没收到有效 HR 值，无法与 60000/HR 比较\n");
    }

    // 附加检查：只作提示，不改变上面的判决（SPEC §6 关 2 也会看这些）
    long rrPct = _packetCount > 0 ? (long)llround(100.0 * _rrCount / (double)_packetCount) : 0;
    printf("\n附加检查（提示性，不影响上面判决）:\n");
    printf("  RR 条数/包数 = %ld%%（≥90%% 为好，偏低说明有 HR-only 包混进来）\n", rrPct);
    printf("  无 >2000ms 异常值 ? %s\n", _rrOver2000 == 0 ? "OK" : "有异常，检查信号质量");
    printf("  接触状态为已接触 ? %s\n", _contactNo == 0 ? "OK" : "出现过未接触包");

    printf("\n判定: %s\n", _pass ? "PASS" : "FAIL");
    fflush(stdout);
}

// ---------------------------------------------------------- 自检（不需要蓝牙/TCC）

- (void)resetStats {
    _packetCount = 0;
    _hrCount = 0;
    _hrSum = 0;
    _contactYes = _contactNo = _contactUnknown = 0;
    _shortPackets = 0;
    _rrCount = 0;
    _rrOver2000 = 0;
    _gotFirstNotify = NO;
    _summaryPrinted = NO;
    _pass = NO;
    _firstNotifyTime = CFAbsoluteTimeGetCurrent();
}

- (int)runSelfTest {
    _quiet = YES;
    self.seconds = 30.0;   // 判据阈值按 30 s 窗口算 → 25 条
    int fails = 0;

    printf("===== hrscan 自检（合成 0x2A37 包，不碰蓝牙，不需要 TCC）=====\n");

    // case 1：正常带 RR 的流。30 个包，flags=0x16（支持接触+已接触+有RR），HR=60，
    //         rr_raw=0x0400=1024 → 1000 ms → 应判 PASS
    [self resetStats];
    for (int i = 0; i < 30; i++) {
        uint8_t p[] = { 0x16, 60, 0x00, 0x04 };
        [self handleHRData:[NSData dataWithBytes:p length:sizeof(p)]];
    }
    int rr1 = _rrCount;
    double mean1 = rr1 > 0 ? _rr[0] : 0.0;
    [self printMeasurementReport];
    if (rr1 == 30 && fabs(mean1 - 1000.0) < 0.05 && _pass) {
        printf("  [PASS] case1 正常 RR 流：30 条 RR，均值 %.1f ms，判决 PASS\n", mean1);
    } else {
        printf("  [FAIL] case1: rrCount=%d mean=%.1f pass=%d\n", rr1, mean1, _pass ? 1 : 0);
        fails++;
    }

    // case 2：HR-only 降级。5 个 flags=0x06 包（无 RR 位）→ 0 条 RR，应打印降级提示并判 FAIL
    [self resetStats];
    for (int i = 0; i < 5; i++) {
        uint8_t p[] = { 0x06, 60 };
        [self handleHRData:[NSData dataWithBytes:p length:sizeof(p)]];
    }
    printf("\n-- case2（HR-only 降级，期望看到降级提示 + FAIL）--\n");
    [self printMeasurementReport];
    if (_rrCount == 0 && _packetCount == 5) {
        printf("  [PASS] case2 HR-only：5 包 0 条 RR，正确识别为 HR-only 降级\n");
    } else {
        printf("  [FAIL] case2: rrCount=%d packets=%ld\n", _rrCount, _packetCount);
        fails++;
    }

    // case 3：畸形包（长度 1）+ 长度 2 的 HR-only 包，不能崩、要计数
    [self resetStats];
    {
        uint8_t bad[] = { 0x16 };
        uint8_t hrOnly[] = { 0x16, 61 };
        [self handleHRData:[NSData dataWithBytes:bad length:sizeof(bad)]];
        [self handleHRData:[NSData dataWithBytes:hrOnly length:sizeof(hrOnly)]];
    }
    if (_shortPackets == 1 && _packetCount == 2 && _rrCount == 0 && _hrCount == 1) {
        printf("  [PASS] case3 畸形包容错：short=%ld packets=%ld hr=%ld\n",
               _shortPackets, _packetCount, _hrCount);
    } else {
        printf("  [FAIL] case3: short=%ld packets=%ld hr=%ld rr=%d\n",
               _shortPackets, _packetCount, _hrCount, _rrCount);
        fails++;
    }

    // case 4：一个包带 2 个 RR（0x0400=1024→1000ms，0x0200=512→500ms）
    [self resetStats];
    {
        uint8_t p[] = { 0x16, 60, 0x00, 0x04, 0x00, 0x02 };
        [self handleHRData:[NSData dataWithBytes:p length:sizeof(p)]];
    }
    if (_rrCount == 2 && fabs(_rr[0] - 1000.0) < 0.05 && fabs(_rr[1] - 500.0) < 0.05) {
        printf("  [PASS] case4 单包多 RR：%.1f / %.1f ms\n", _rr[0], _rr[1]);
    } else {
        printf("  [FAIL] case4: rrCount=%d rr0=%.1f rr1=%.1f\n", _rrCount, _rr[0], _rr[1]);
        fails++;
    }

    // case 5：u16 HR（flags bit0=1），HR=300
    [self resetStats];
    {
        uint8_t p[] = { 0x03, 0x2C, 0x01 };  // 0x012C = 300
        [self handleHRData:[NSData dataWithBytes:p length:sizeof(p)]];
    }
    if (_hrCount == 1 && fabs(_hrSum - 300.0) < 0.01) {
        printf("  [PASS] case5 u16 HR：hr=%.0f\n", _hrSum);
    } else {
        printf("  [FAIL] case5: hrCount=%ld hrSum=%.0f\n", _hrCount, _hrSum);
        fails++;
    }

    // case 6：CSV 列固定为 t_ms,flags,hr,contact,rr_ms,rr_raw；2 个 RR 包 + 1 个 HR-only 包 → 4 行（含表头）
    [self resetStats];
    {
        NSString *csvPath = @".build/selftest.csv";
        FILE *f = fopen(csvPath.UTF8String, "w");
        if (!f) {
            printf("  [FAIL] case6: 打不开 %s\n", csvPath.UTF8String);
            fails++;
        } else {
            fprintf(f, "t_ms,flags,hr,contact,rr_ms,rr_raw\n");
            _csv = f;
            uint8_t p1[] = { 0x16, 60, 0x00, 0x04 };
            uint8_t p2[] = { 0x16, 61, 0x00, 0x04 };
            uint8_t p3[] = { 0x06, 62 };
            [self handleHRData:[NSData dataWithBytes:p1 length:sizeof(p1)]];
            [self handleHRData:[NSData dataWithBytes:p2 length:sizeof(p2)]];
            [self handleHRData:[NSData dataWithBytes:p3 length:sizeof(p3)]];
            fflush(_csv);
            fclose(_csv);
            _csv = NULL;

            FILE *rf = fopen(csvPath.UTF8String, "r");
            char line[256];
            int lines = 0;
            BOOL headerOK = NO;
            static const char *want = "t_ms,flags,hr,contact,rr_ms,rr_raw";
            if (rf) {
                while (fgets(line, sizeof(line), rf)) {
                    lines++;
                    if (lines == 1 && strncmp(line, want, strlen(want)) == 0) headerOK = YES;
                }
                fclose(rf);
            }
            if (headerOK && lines == 4) {
                printf("  [PASS] case6 CSV：表头正确，数据 %d 行（2 条 RR + 1 条 HR-only）\n", lines - 1);
            } else {
                printf("  [FAIL] case6 CSV：headerOK=%d lines=%d\n", headerOK ? 1 : 0, lines);
                fails++;
            }
        }
    }

    printf("\n===== 自检结果: %s（%d 个用例失败）=====\n", fails == 0 ? "全部 PASS" : "有 FAIL", fails);
    fflush(stdout);
    return fails == 0 ? EXIT_PASS : EXIT_FAIL;
}

- (void)printBLEUnavailableGuide:(CBManagerState)st {
    printf("\n[!] 蓝牙不可用: %s\n", cbStateName(st).UTF8String);
    if (st == CBManagerStateUnauthorized) {
        printf("    这是 macOS 的 TCC 隐私授权被拒/没弹窗。纯 SSH 会话没有 GUI 授权上下文，\n");
        printf("    macOS 策略直接拒绝给 sshd 弹窗（tccd 实测：Policy disallows prompt），\n");
        printf("    CoreBluetooth 就返回 unauthorized——跟附近有没有设备无关。\n");
        printf("\n    降级路径（不用再折腾 TCC 也能完成验收，二选一）：\n");
        printf("      a) 换一台设备用 nRF Connect（iOS/安卓免费 App）按 ACCEPTANCE 关 1 验证：\n");
        printf("         扫描 ER1-RR-Bridge → CONNECT → Heart Rate 0x180D → 0x2A37 打开 notify，\n");
        printf("         看到的字节 [flags][hr][rr lo][rr hi]：flags=0x16 且后两字节非零\n");
        printf("         即证明桥在推 RR（RR_ms = rr_raw*1000/1024）。\n");
        printf("      b) 在 Mac 本机 GUI 终端里跑一次授权（只需点一次「允许」）：\n");
        printf("         open -a Terminal /Users/<you>/lepu-ios/tools/run_local.command\n");
        printf("         之后同一个 Terminal.app 窗口里跑 hrscan 就正常（ssh 里永远不行）。\n");
    } else if (st == CBManagerStatePoweredOff) {
        printf("    请在系统设置 > 蓝牙 里打开蓝牙。\n");
    } else if (st == CBManagerStateUnsupported) {
        printf("    本机没有 BLE 硬件 / 驱动不支持（检查是否在虚拟机里）。\n");
    }
    fflush(stdout);
}

// ---------------------------------------------------------- 主循环 tick

- (void)tick {
    if (self.done) return;
    CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();

    // 状态回调迟迟不来：可能还在等用户在 GUI 上点「允许」
    if (!_stateReported) {
        if (!_waitHintPrinted && now > _startTime + 4.0) {
            _waitHintPrinted = YES;
            printf("[等待] 还没收到蓝牙状态回调。若 Mac 屏幕上出现「hrscan 想使用蓝牙」\n");
            printf("       授权弹窗，请点「允许」；点完这里会自动继续扫描。\n");
            fflush(stdout);
        }
        if (now > _stateDeadline) {
            printf("\n[!] %.0f s 内没收到 CoreBluetooth 状态回调，也没有授权弹窗被确认。\n",
                   _stateDeadline - _startTime);
            printf("    纯 SSH 会话会直接 unauthorized（TCC 策略禁止给 sshd 弹窗）；\n");
            printf("    降级方案：a) 用 nRF Connect 在手机上按 ACCEPTANCE 关 1 验证；\n");
            printf("              b) 在 Mac 本机 GUI 终端跑一次 run_local.command 授权。\n");
            [self finishWithCode:EXIT_BLE_UNAVAILABLE];
        }
        return;
    }

    if (self.listMode) {
        if (_listDeadline > 0 && now >= _listDeadline) {
            [self printScanSummary];
            [self finishWithCode:_deviceCount > 0 ? EXIT_PASS : EXIT_FAIL];
        }
        return;
    }

    // 连接模式：_scanDeadline <= 0 表示还没开始扫，别提前判超时
    if (_scanDeadline <= 0) return;
    if (!_connected && !_per && now >= _scanDeadline) {
        printf("\n[FAIL] %.1f s 内没扫到名字含 \"%s\" 的设备。\n", self.seconds,
               self.nameFilter.UTF8String);
        [self printSeenDevices];
        printf("\n提示: 确认 iPhone 上 App 已点「开始桥」（广播名 ER1-RR-Bridge）。\n");
        printf("      iOS 后台只广播 0x180D、不带名字，可用 --allow-nameless 观察。\n");
        [self finishWithCode:EXIT_FAIL];
        return;
    }
    if (_per && !_connected && now >= _scanDeadline + 5.0) {
        printf("\n[FAIL] 找到设备但 5 s 内没连上（超时）。\n");
        [self finishWithCode:EXIT_FAIL];
        return;
    }
    if (_connected && !_gotFirstNotify && now >= _connectDeadline) {
        printf("\n[FAIL] 已连接并订阅，但 10 s 内没收到 0x2A37 通知（桥没在推包？）\n");
        [self finishWithCode:EXIT_FAIL];
        return;
    }
    if (_gotFirstNotify && now >= _measureDeadline) {
        [self printMeasurementReport];
        [self finishWithCode:_pass ? EXIT_PASS : EXIT_FAIL];
    }
}

@end

// ---------------------------------------------------------------- main

int main(int argc, const char *argv[]) {
    signal(SIGINT, on_sigint);
    signal(SIGTERM, on_sigint);

    @autoreleasepool {
        HrScanner *scanner = [[HrScanner alloc] init];
        int rc = [scanner runWithArgs:argc argv:argv];
        if (rc != EXIT_PASS || scanner.done) return rc;

        // 手写 run loop：CoreBluetooth 回调要靠它泵起来。
        // 不用 [NSRunLoop run]，这样 tick 能按 50 ms 精度检查超时。
        while (!scanner.done && !g_stop) {
            @autoreleasepool {
                [[NSRunLoop currentRunLoop] runMode:NSDefaultRunLoopMode
                                         beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
            }
            [scanner tick];
        }
        if (!scanner.done) [scanner gracefulStop];

        return scanner.exitCode;
    }
}
