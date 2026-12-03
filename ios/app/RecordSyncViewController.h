/* RecordSyncViewController.h —— 「记录」tab（产品主页，#40 UX 规格 §2）
 *
 * 只读 BridgeController 的产品数据源（deviceCardInfo / recordSyncStatus / mergedRecords），
 * 不自己维护状态；所有动作转调 BridgeController（syncNowManual / cancelSyncOnly / refresh…）。
 */
#import <UIKit/UIKit.h>

@class BridgeController;

NS_ASSUME_NONNULL_BEGIN

@interface RecordSyncViewController : UIViewController

- (instancetype)initWithBridge:(BridgeController *)bridge NS_DESIGNATED_INITIALIZER;
- (instancetype)initWithNibName:(nullable NSString *)nibNameOrNil
                         bundle:(nullable NSBundle *)nibBundleOrNil NS_UNAVAILABLE;
- (instancetype)initWithCoder:(NSCoder *)coder NS_UNAVAILABLE;
- (instancetype)init NS_UNAVAILABLE;

@end

NS_ASSUME_NONNULL_END
