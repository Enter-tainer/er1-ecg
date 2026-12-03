#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

/* iOS 26/27 SDK 起，UIKit 强制要求 UIScene 生命周期：
   只用 AppDelegate 建窗口的老写法会在启动时被判为运行时问题并终止进程
   （日志：Application failed to launch: UIScene life cycle is required for apps built with this SDK）。
   所以窗口改在这里建。 */
@interface SceneDelegate : UIResponder <UIWindowSceneDelegate>

@property (nonatomic, strong) UIWindow *window;

@end

NS_ASSUME_NONNULL_END
