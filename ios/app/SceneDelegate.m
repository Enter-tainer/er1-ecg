/* SceneDelegate.m —— 单页结构（#40 v34：UI 换成 SwiftUI，底层仍是 ObjC）
 *
 * v34：唯一一页的 UI 从 UIKit（BridgeViewController，v33）换成 SwiftUI（ContentView.swift）。
 *      **入口不动**：仍是 main.m 的 UIApplicationMain + AppDelegate + UIScene 生命周期，
 *      这里只把 window 的 rootViewController 换成 SwiftUI 的 hosting controller
 *      （见 AppEntry.swift 的说明：为什么不用 @main）。
 *
 *      连接/实时数据/开关/名称匹配/设置页全部在 SwiftUI 里，但数据与动作都通过
 *      **同一个** BridgeController 实例（下面创建、交给 Swift 侧强引用）落到 ObjC 层：
 *      BLE（Er1Central）、0x03 实时轮询、HRS 广播、HealthKit 写入、日志——一行没改。
 *
 * 保留：DEBUG 截图开关（ER1UIDemoDark / ER1UIDemoTextSize，仅 DEBUG 包）；
 *      ER1_SIM_OPEN_SETTINGS / ER1_DEMO_STATE=settings 的截图钩子已搬到 ContentView（模拟器分支）。
 *
 * History:
 *   v33：App 从「记录 / 实时」双 tab 收成唯一一页（UINavigationController + BridgeViewController），
 *        RecordSyncViewController 保留在仓库但不参与真机包编译。
 */

#import "SceneDelegate.h"

#import "BridgeController.h"
#import "DemoState.h"
#import "Diag.h"
#import "ER1SwiftUI.h"
#import "Log.h"

@implementation SceneDelegate

- (void)scene:(UIScene *)scene
    willConnectToSession:(UISceneSession *)session
                 options:(UISceneConnectionOptions *)connectionOptions {
    er1_diag_mark("scene-willConnect-begin");
    if (![scene isKindOfClass:[UIWindowScene class]]) {
        [Log warn:@"scene：不是 UIWindowScene，忽略"];
        return;
    }
    UIWindowScene *windowScene = (UIWindowScene *)scene;
    self.window = [[UIWindow alloc] initWithWindowScene:windowScene];
    self.window.backgroundColor = [UIColor blackColor];
    er1_diag_mark("scene-window-created");

    /* 单页：**整页共用一个 BridgeController**（SwiftUI 侧强引用同一个实例，
       不新建，否则 BLE 状态与 ObjC 层不通）。 */
    BridgeController *bridge = [[BridgeController alloc] init];

#if DEBUG
    /* vphone 截图开关（仅 DEBUG 包；Release 不含）：ER1UIDemoDark / ER1UIDemoTextSize */
    NSUserDefaults *demoDefaults = [NSUserDefaults standardUserDefaults];
    if ([demoDefaults boolForKey:@"ER1UIDemoDark"]) {
        self.window.overrideUserInterfaceStyle = UIUserInterfaceStyleDark;
        [Log info:@"UIDemo：强制深色外观（ER1UIDemoDark）"];
    }
    NSString *textSize = [demoDefaults stringForKey:@"ER1UIDemoTextSize"];
    if (textSize.length > 0) {
        if (@available(iOS 17.0, *)) {
            NSString *cat = nil;
            if ([textSize isEqualToString:@"AX5"]) cat = UIContentSizeCategoryAccessibilityExtraExtraExtraLarge;
            else if ([textSize isEqualToString:@"AX3"]) cat = UIContentSizeCategoryAccessibilityExtraExtraLarge;
            else if ([textSize isEqualToString:@"AX1"]) cat = UIContentSizeCategoryAccessibilityMedium;
            if (cat != nil) {
                self.window.traitOverrides.preferredContentSizeCategory = cat;
                [Log info:@"UIDemo：字号覆盖 %@（ER1UIDemoTextSize）", textSize];
            }
        }
    }
#endif

    /* SwiftUI 根视图（Swift 侧用 @_cdecl 导出同名 C 符号，见 AppEntry.swift）。 */
    self.window.rootViewController = ER1MakeSwiftUIRootViewController(bridge);
    [self.window makeKeyAndVisible];
    er1_diag_mark("scene-window-visible");
    [Log info:@"场景已连接（UIScene 生命周期，根=SwiftUI UIHostingController，单页）"];
}

- (void)sceneDidDisconnect:(UIScene *)scene {
    [Log info:@"场景断开"];
}

- (void)sceneDidBecomeActive:(UIScene *)scene {
    [Log info:@"场景进入前台活动"];
}

- (void)sceneWillResignActive:(UIScene *)scene {
    [Log info:@"场景即将失去活动"];
}

- (void)sceneWillEnterForeground:(UIScene *)scene {
    [Log info:@"场景将进入前台"];
}

- (void)sceneDidEnterBackground:(UIScene *)scene {
    /* Info.plist 里已声明 bluetooth-central + bluetooth-peripheral：
       锁屏/切后台后仍可继续轮询 ER1 并广播（iOS 会在后台只广播 service UUID，
       扫描端必须按 0x180D 过滤才能发现）。 */
    [Log info:@"场景进入后台（后台模式：bluetooth-central + bluetooth-peripheral）"];
}

@end
