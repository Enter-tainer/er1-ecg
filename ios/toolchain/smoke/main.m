/*
 * main.m — smoke 测试用最小 iOS App（Objective-C + ARC）
 *
 * 这不是产品代码，只有一个作用：【证明构建链是活的】。它刻意覆盖真实 App 需要的每一块：
 *   1. UIApplicationMain + 纯代码 UIWindow/UIViewController/UILabel（无 storyboard/xib）
 *   2. ObjC ARC（strong 属性、block、字面量语法）
 *   3. 链接并真的调用三个 framework 的符号：
 *        UIKit          UILabel / UIWindow / UIColor
 *        Foundation     NSBundle / NSString / NSDictionary / NSLog
 *        CoreBluetooth  CBCentralManager / CBCentralManagerDelegate /
 *                       CBUUID(UUIDWithString:) / CBCentralManagerOptionShowPowerAlertKey
 *   4. 与 C 源码混编（smoke_core.c，模拟 ios/core），验证 -I 搜索路径 + C99
 *   5. 从 Info.plist 读 ER1BuildTime —— 证明构建脚本真的把时间注进了产物
 */
#import <UIKit/UIKit.h>
#import <Foundation/Foundation.h>
#import <CoreBluetooth/CoreBluetooth.h>

#include "smoke_core.h"

#pragma mark - CoreBluetooth delegate

@interface SmokeBLEDelegate : NSObject <CBCentralManagerDelegate, CBPeripheralManagerDelegate>
@property (nonatomic, copy) NSString *lastStateText;
@end

@implementation SmokeBLEDelegate

- (void)centralManagerDidUpdateState:(CBCentralManager *)central
{
    // 引用了 CBCentralManager.state，链接器必须能解析 CoreBluetooth.tbd 里的这个属性
    NSArray<NSString *> *names = @[ @"unknown", @"resetting", @"unsupported",
                                   @"unauthorized", @"poweredOff", @"poweredOn" ];
    NSUInteger idx = (NSUInteger)central.state;
    self.lastStateText = (idx < names.count) ? names[idx] : @"?";
    NSLog(@"[smoke] CB central state = %@ (%lu)", self.lastStateText, (unsigned long)idx);
}

- (void)peripheralManagerDidUpdateState:(CBPeripheralManager *)peripheral
{
    NSLog(@"[smoke] CB peripheral state = %ld", (long)peripheral.state);
}

@end

#pragma mark - AppDelegate

@interface AppDelegate : UIResponder <UIApplicationDelegate>
@property (nonatomic, strong) UIWindow *window;
@property (nonatomic, strong) CBCentralManager *central;
@property (nonatomic, strong) SmokeBLEDelegate *bleDelegate;
@end

@implementation AppDelegate

- (BOOL)application:(UIApplication *)application
        didFinishLaunchingWithOptions:(NSDictionary *)launchOptions
{
    // ---- 1) 纯代码 UI（无 scene / storyboard）
    self.window = [[UIWindow alloc] initWithFrame:[[UIScreen mainScreen] bounds]];
    UIViewController *root = [[UIViewController alloc] init];
    root.view.backgroundColor = [UIColor whiteColor];

    UILabel *label = [[UILabel alloc] initWithFrame:CGRectZero];
    label.numberOfLines = 0;
    label.textAlignment = NSTextAlignmentCenter;
    label.font = [UIFont monospacedSystemFontOfSize:13 weight:UIFontWeightRegular];

    // ---- 2) 构建时间：从 Info.plist 的 ER1BuildTime 读回来（构建脚本注入的那一个）
    NSString *buildTime = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"ER1BuildTime"] ?: @"(未注入)";
    NSString *version   = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"CFBundleShortVersionString"] ?: @"?";
    NSString *buildNo   = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"CFBundleVersion"] ?: @"?";

    // ---- 3) CoreBluetooth：CBUUID 符号 + 标准 HR Service/Characteristic UUID（SPEC §2）
    CBUUID *hrService = [CBUUID UUIDWithString:@"180D"];
    CBUUID *hrMeas    = [CBUUID UUIDWithString:@"2A37"];
    CBUUID *bodyLoc   = [CBUUID UUIDWithString:@"2A38"];
    // 设备侧私有服务（SPEC §2 GATT）
    CBUUID *er1Service = [CBUUID UUIDWithString:@"14839AC4-7D7E-415C-9A42-167340CF2339"];

    self.bleDelegate = [[SmokeBLEDelegate alloc] init];
    NSDictionary *opts = @{ CBCentralManagerOptionShowPowerAlertKey : @NO };
    self.central = [[CBCentralManager alloc] initWithDelegate:self.bleDelegate
                                                        queue:nil
                                                      options:opts];

    // ---- 4) C 核心：组一帧 GET_RT_DATA（验证 ObjC 调 C、-I 头文件路径）
    uint8_t frame[SMOKE_FRAME_MAX];
    size_t n = smoke_build_get_rt_data(frame, 0);
    char hex[2 * SMOKE_FRAME_MAX + 1];
    NSString *frameHex = [NSString stringWithUTF8String:smoke_frame_hex(frame, n, hex)];

    NSLog(@"[smoke] hr=%@ meas=%@ loc=%@ er1=%@", hrService, hrMeas, bodyLoc, er1Service);
    NSLog(@"[smoke] GET_RT_DATA(%zu) = %@", n, frameHex);
    NSLog(@"[smoke] build=%@ (#%@) ER1BuildTime=%@", version, buildNo, buildTime);

    label.text = [NSString stringWithFormat:
                  @"LEPU iOS smoke OK\n\n"
                   "UIKit + Foundation + CoreBluetooth\n"
                   "ObjC ARC + C99 core\n\n"
                   "HR svc %@ / meas %@\n"
                   "frame %@\n\n"
                   "v%@ (%@) · 构建 %@",
                  hrService.UUIDString, hrMeas.UUIDString, frameHex,
                  version, buildNo, buildTime];
    [label sizeToFit];
    label.center = root.view.center;
    label.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    [root.view addSubview:label];

    self.window.rootViewController = root;
    [self.window makeKeyAndVisible];
    return YES;
}

@end

#pragma mark - main

int main(int argc, char *argv[])
{
    @autoreleasepool {
        return UIApplicationMain(argc, argv, nil, NSStringFromClass([AppDelegate class]));
    }
}
