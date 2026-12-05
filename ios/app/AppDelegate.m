#import "AppDelegate.h"

#import "Diag.h"
#import "ER1SwiftUI.h"   /* #66：BGTask launch handler 的 C 入口 */
#import "Log.h"
#import "Uploader.h"
#import <UserNotifications/UserNotifications.h> /* #40：后台 URLSession 事件转发 */

@implementation AppDelegate


- (void)userNotificationCenter:(UNUserNotificationCenter *)center
    didReceiveNotificationResponse:(UNNotificationResponse *)response
             withCompletionHandler:(void (^)(void))completionHandler {
    /* v33：本地通知只由「记录同步/上传」链路发出，链路停用后不会再排任何通知
       （也就不再需要「点通知 → 切到记录 tab」这条跳转；单页结构里没有记录 tab）。
       这里保留 delegate 回调本身，保证系统契约被满足。 */
    (void)center;
    (void)response;
    completionHandler();
}

- (BOOL)application:(UIApplication *)application
    didFinishLaunchingWithOptions:(NSDictionary<UIApplicationLaunchOptionsKey, id> *)launchOptions {
    er1_diag_mark("app-delegate-didFinishLaunching-begin");
    [UNUserNotificationCenter currentNotificationCenter].delegate = self;  /* 通知点开要落「记录」页 */
    /* #66：BGTaskScheduler 的 launch handler 必须在启动完成之前注册（否则崩）。
       这里只注册 handler，不读 HealthKit、不弹权限框 —— 那些留给用户打开开关时做。 */
    ER1RegisterSleepBackgroundTask();
    /* 窗口不再在这里创建：iOS 26/27 SDK 起强制 UIScene 生命周期，
       窗口由 SceneDelegate 的 scene:willConnectToSession:options: 负责建立。 */
    UIDevice *dev = [UIDevice currentDevice];
    [Log info:@"App 启动：%@ / iOS %@ / %@",
                dev.model, dev.systemVersion,
                [[NSBundle mainBundle] infoDictionary][@"CFBundleShortVersionString"] ?: @"?"];
    er1_diag_mark("app-delegate-didFinishLaunching-end");
    return YES;
}

- (void)applicationDidReceiveMemoryWarning:(UIApplication *)application {
    [Log warn:@"收到内存警告"];
}

/* iOS 后台 URLSession：系统把「后台会话的完成事件」交回 App 时调用。
 *
 * 典型场景：ER1 回读完成 → ingest → Uploader 用 background URLSession 上传，
 * 上传期间 App 被挂起/杀掉；系统把 App 唤醒（或冷启动）只为让我们收尾时走这里。
 * **必须**最终调用 completionHandler，否则系统会认为 App 处理不完，后续后台唤醒会被降级。
 * 具体消费逻辑（存活会话→委托、无会话→立即放行、10 s 兜底）在 Uploader 里。 */
- (void)application:(UIApplication *)application
    handleEventsForBackgroundURLSession:(NSString *)identifier
                      completionHandler:(void (^)(void))completionHandler {
    (void)application;
    [Log info:@"后台 URLSession 事件：%@", identifier];
    [Uploader handleBackgroundSessionEventsForIdentifier:identifier completionHandler:completionHandler];
}

- (void)applicationWillTerminate:(UIApplication *)application {
    [Log info:@"App 即将退出"];
}

@end
