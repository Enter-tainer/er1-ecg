/* ER1SwiftUI.h —— ObjC（SceneDelegate）取得 SwiftUI 根视图的唯一入口（#40 v34）
 *
 * 为什么用 C 函数而不是 -Swift.h：
 *   本工程的构建是「clang 一条命令 + zip」（ios/toolchain/build_ipa.sh），没有 Xcode 工程，
 *   也就没有 swiftc 生成 <Module>-Swift.h 的环节。Swift 侧用
 *   `@_cdecl("ER1MakeSwiftUIRootViewController")` 直接导出同名 C 符号（见 AppEntry.swift），
 *   ObjC 侧照普通 C 函数调用即可，零生成文件、零额外构建设置。
 *
 * 为什么不换 @main：
 *   App 的进程入口仍是 main.m 的 UIApplicationMain + AppDelegate —— er1_diag_install()
 *   必须在 UIApplicationMain 之前跑（"进主循环前就崩"也要留 boot.log，见 main.m）。
 *   再加一个 SwiftUI `@main` 会变成两套入口 / duplicate symbol _main。
 *   所以采用「ObjC 壳 + SwiftUI 根视图」：SceneDelegate 把 root 换成 UIHostingController。
 */
#import <UIKit/UIKit.h>

#import "BridgeController.h"

NS_ASSUME_NONNULL_BEGIN

/** 用**传入的同一个** BridgeController 建 SwiftUI 主页并返回 hosting controller。
 *
 *  @param bridge ObjC 侧创建的 BridgeController（Swift 侧只强引用、不新建，
 *                否则 BLE 状态与 ObjC 层不通）。
 *  @note 必须在主线程调用（SceneDelegate 的 willConnectToSession 满足）。
 */
FOUNDATION_EXPORT UIViewController *ER1MakeSwiftUIRootViewController(BridgeController *bridge);

/** 注册睡眠同步的 BGTask launch handler（#66）。
 *
 *  @note **必须在** `application:didFinishLaunchingWithOptions:` 里调用。
 *        BGTaskScheduler 的 launch handler 只允许在 App 启动完成前注册，晚注册会抛
 *        `NSInternalInconsistencyException`（第二次启动必崩），BG 冷启动也找不到 handler。
 */
FOUNDATION_EXPORT void ER1RegisterSleepBackgroundTask(void);

NS_ASSUME_NONNULL_END
