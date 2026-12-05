/* ER1 RR 桥 —— iOS App 入口
 *
 * 纯 Objective-C + 纯代码 UI：无 storyboard / xib / asset catalog / Swift。
 * UI 结构见 BridgeViewController，业务见 BridgeController。
 *
 * 诊断：er1_diag_install() 必须在 UIApplicationMain 之前调用，
 * 这样连"进入 iOS 主循环前就崩"的情况也能在 Documents/boot.log 里留下痕迹
 * （LiveContainer 里黑屏闪退就是这类现象，见 设计记录（未公开））。
 */
#import <UIKit/UIKit.h>

#import "AppDelegate.h"
#import "Diag.h"

int main(int argc, char *argv[]) {
    er1_diag_install();
    er1_diag_mark("main-enter");

    @autoreleasepool {
        er1_diag_mark("uiapplicationmain-call");
        int rc = UIApplicationMain(argc, argv, nil, NSStringFromClass([AppDelegate class]));
        er1_diag_mark("uiapplicationmain-returned");
        return rc;
    }
}
