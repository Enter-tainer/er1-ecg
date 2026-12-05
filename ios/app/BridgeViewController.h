/* BridgeViewController：**唯一页面**（#40 v33 单页结构，纯代码 UI，无 storyboard/xib/asset）
 *
 * v33 变更：App 从「记录 / 实时」双 tab 收成**单页**（无 tab bar），
 * ER1 → 手机的记录回读/上传链路整体停用（见 notes/tech40-v33 与 build_local.sh 的 -x）。
 *
 * 页面结构（系统 grouped list 骨架，ER1ListKit）：
 *   0 连接    ：设备名 + 状态（已连接/未连接/连接中）/ 电量 / [连接·断开·连接中…] 按钮
 *   1 实时数据：大号 HR（bpm）+ RR 间期 + RMSSD + 测量状态文案（1s 刷新）
 *   2 功能    ：对外广播心率（HRS）/ 写入健康 App（含授权三态判断）
 *   3 高级    ：ER1 名称匹配（子串，alert 输入）
 *   右上角齿轮 → 设置页（pageSheet，「完成」关闭）
 *
 * 按钮语义（用户 v27/v33 要求）：
 *   已连接   → 红底「断开」（filled + systemRed）
 *   连接中   → 灰底 + 系统转圈 + 「连接中…」（仍可点，轻点=取消）
 *   未连接   → 蓝底「连接」
 *   实现一律走 UIButton.Configuration（showsActivityIndicator），不自绘。
 *
 * 隐藏手势：双击「计数行」切换 DEBUG 级日志（真机排障用）—— 见 BridgeController。
 */
#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

@class BridgeController;

@interface BridgeViewController : UIViewController

/** 注入共享的 BridgeController（设置页与主页看到同一台设备/同一份状态）。
 *  不注入时自己 new 一个。 */
- (instancetype)initWithBridge:(BridgeController *)bridge;

@end

NS_ASSUME_NONNULL_END
