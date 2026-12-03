/* ER1SwiftSupport.h —— 给 SwiftUI 层用的极小 ObjC 工具（#40 v34）
 *
 * 只有两件事，都是「Swift 直接调不了」的 ObjC 能力：
 *   1) Log 的日志方法是 C 可变参数（+ (void)info:(NSString *)fmt, ...），Swift 无法调用；
 *      这里包一个只用单条 NSString 的薄封装（不新增任何日志逻辑）。
 *   2) Objective-C 的 blocks 类型定义不跨语言，不需要专门封装 —— 健康开关的
 *      三态授权逻辑放在 HealthKitWriter 上（见 HealthKitWriter.h），这里不重复。
 */
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/** 打一行 App 日志（等价于 [Log info:@"%@", line]）。主线程调用。 */
FOUNDATION_EXPORT void ER1UILogLine(NSString *line);

/** 打一行**警告**日志（等价于 [Log warn:@"%@", line]，文件里带 WARN 前缀）。
 *  单独一个函数是因为 Log 的格式串是 C 可变参数，Swift 调不了（#66 睡眠上传用）。 */
FOUNDATION_EXPORT void ER1UILogWarn(NSString *line);

NS_ASSUME_NONNULL_END
