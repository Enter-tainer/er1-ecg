/* AppEntry.swift —— SwiftUI 入口（#40 v34：主页 UI 从 ObjC/UIKit 换成 SwiftUI）
 *
 * **为什么没有 `@main struct ER1App: App`：**
 *   App 的进程入口仍是 main.m 的 `UIApplicationMain(... AppDelegate ...)`。
 *   原因有两个，都不是风格问题：
 *     1) er1_diag_install() 必须在 UIApplicationMain **之前**执行，
 *        这样「进 iOS 主循环前就崩」也能在 Documents/boot.log 留痕（见 main.m 注释）；
 *     2) @main + ObjC 的 main() 同时存在会 duplicate symbol _main，链接不过。
 *   所以走「ObjC 壳 + SwiftUI 根视图」：SceneDelegate 把 root 换成 UIHostingController，
 *   BLE / HealthKit / 日志的生命周期与 v33 完全一致，只换了这一页 UI。
 *
 * 导出给 ObjC 的符号：ER1MakeSwiftUIRootViewController(BridgeController *)
 *   （用 @_cdecl 直接给 C 符号，避免依赖 swiftc 生成 -Swift.h —— 本工程没有 Xcode 工程）
 */

import SwiftUI
import UIKit

/// 根视图：只在第一次创建 AppModel（@StateObject 语义），并把同一个 BridgeController 传进去。
struct ER1RootView: View {
    @StateObject private var model: AppModel

    init(bridge: BridgeController) {
        _model = StateObject(wrappedValue: AppModel(bridge: bridge))
    }

    var body: some View {
        ContentView(model: model)
    }
}

/// SceneDelegate 调用的 C 入口（见 ER1SwiftUI.h）。
@_cdecl("ER1MakeSwiftUIRootViewController")
@MainActor
public func er1MakeSwiftUIRootViewController(_ bridge: BridgeController) -> UIViewController {
    ER1UILogLine("UI：SwiftUI 根视图已创建（v34）")
    let host = UIHostingController(rootView: ER1RootView(bridge: bridge))
    host.view.backgroundColor = UIColor.systemBackground
    host.view.accessibilityLabel = "ER1 RR 桥"
    return host
}

/// AppDelegate（didFinishLaunching）调用的 C 入口 —— #66。
///
/// BGTaskScheduler 的 launch handler **只能**在 application 启动完成前注册：
/// 晚注册会抛 NSInternalInconsistencyException（第二次启动必崩），后台冷启动也找不到
/// handler。所以不能等 SwiftUI 的 onAppear（那时启动早已结束），必须由 ObjC 壳在
/// didFinishLaunching 里同步调用一次。见 ER1SwiftUI.h 的注释。
@_cdecl("ER1RegisterSleepBackgroundTask")
@MainActor
public func er1RegisterSleepBackgroundTask() {
    SleepSync.shared.registerLaunchHandler()
    WorkoutSync.shared.registerLaunchHandler()
}
