/* UIDemoState.h —— **仅 DEBUG 构建**的 UI 演示数据（vphone 无 BLE 时拍状态用）
 *
 * 启动/刷新时读 NSUserDefaults（domain com.mgt.er1rrbridge）的 `ER1UIDemoState`：
 *   unconfigured | connected | reading | uploading | done | blocked_charging | waiting_wifi | error
 * 只填 UI 数据源，**不启动回读/上传**。Release 构建里本文件编译为空、不含该字符串。
 */
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface UIDemoState : NSObject
#if DEBUG
@property (class, readonly) BOOL active;
@property (class, readonly, copy, nullable) NSString *phase;
/** 设备卡快照 */
+ (NSDictionary<NSString *, id> *)deviceCard;
/** 同步卡快照（与 BridgeController.recordSyncStatus 同结构） */
+ (NSDictionary<NSString *, id> *)syncStatus;
/** 记录列表快照 */
+ (NSArray<NSDictionary<NSString *, id> *> *)records;
/** 未配置上传（banner） */
+ (BOOL)unconfigured;
#endif
@end

NS_ASSUME_NONNULL_END
