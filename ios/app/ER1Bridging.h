/* ER1Bridging.h —— swiftc 的 bridging header（#40 v34：SwiftUI 页面）
 *
 * 为什么单独一个文件：`swiftc -import-objc-header` 只接受**一个**头文件，而 App 的 ObjC
 * 头文件有几十个。这里只挑 SwiftUI 层真正要调的那几个，依赖面最小、编译最快。
 *
 * 关键约定：
 *   * 本文件**只给 Swift 用**（build_local.sh / sim_build.sh 的 swiftc 步骤），
 *     ObjC 源码不 import 它，避免把 Swift 的依赖渗回 ObjC 编译单元。
 *   * 头里出现的 ObjC 类型会全部进 Clang importer，所以这里必须先 import UIKit
 *     （BridgeController.h 只依赖 Foundation + er1_proto.h；HealthKitWriter.h 只依赖 Foundation）。
 *   * BridgeController / HealthKitWriter 的逻辑一行没改：Swift 只是它们的调用方。
 */
#import <UIKit/UIKit.h>

#import "BridgeController.h"
#import "DemoState.h"
#import "HealthKitWriter.h"
#import "ER1SwiftSupport.h"
