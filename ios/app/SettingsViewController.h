/* SettingsViewController.h —— 「设置」页（modal nav，v33 精简：诊断 + 关于）
 *
 * v33：主页右上角齿轮以 pageSheet 弹起，右上角「完成」关闭。
 * 只保留「导出日志」+「版本 / 构建时间」；同步/上传相关的配置项已全部删除。
 */
#import <UIKit/UIKit.h>

@class BridgeController;

NS_ASSUME_NONNULL_BEGIN

@interface SettingsViewController : UIViewController

- (instancetype)initWithBridge:(BridgeController *)bridge NS_DESIGNATED_INITIALIZER;
- (instancetype)initWithNibName:(nullable NSString *)nibNameOrNil
                         bundle:(nullable NSBundle *)nibBundleOrNil NS_UNAVAILABLE;
- (instancetype)initWithCoder:(NSCoder *)coder NS_UNAVAILABLE;
- (instancetype)init NS_UNAVAILABLE;

@end

NS_ASSUME_NONNULL_END
