/* SimEr1Transport.h —— **仅模拟器**的真路径 ER1 设备传输（截图/联调用）
 *
 * 目的：让 App 在模拟器里走**真实链路**：
 *   Er1FileSyncAdapter → C 引擎(er1_file_sync.c) → er1_sim 设备模拟器(ios/core/tests/er1_sim.c)
 *   → IngestRunner(Rust FFI) → Uploader → mock Worker(127.0.0.1:8787)
 * 而不是用 DemoState 直接画静态数据。整文件 `#if TARGET_OS_SIMULATOR`，真机包不含任何 sim 字符串。
 *
 * 用法（Mac）：
 *   SIMCTL_CHILD_ER1_SIM_REAL=1 SIMCTL_CHILD_ER1_SIM_PAUSE_PCT=45 \
 *   SIMCTL_CHILD_ER1_WORKER_URL=http://127.0.0.1:8787 \
 *   SIMCTL_CHILD_ER1_ACCESS_CLIENT_ID=demo SIMCTL_CHILD_ER1_ACCESS_CLIENT_SECRET=demo \
 *   xcrun simctl launch --terminate-running-process <udid> com.mgt.er1rrbridge
 */
#import <Foundation/Foundation.h>

#if TARGET_OS_SIMULATOR
#import "Er1FileSyncAdapter.h"

NS_ASSUME_NONNULL_BEGIN

@interface SimEr1Transport : NSObject <Er1SyncTransport>

/** 响应字节流（App 侧把它喂给 Er1FileSyncAdapter.feedNotifyBytes:）。 */
@property (nonatomic, copy, nullable) void (^notifyHandler)(NSData *bytes);

/** 服务端当前是否"连着"（er1_sim 的 stopped=0）。 */
@property (nonatomic, readonly) BOOL connected;
/** 已输出的数据字节数（截图/断言用）。 */
@property (nonatomic, readonly) unsigned long long servedBytes;

/** @param datPath  .dat 容器文件（从 App bundle 的 ER1SimDat 读，模拟器构建时打入）
 *  @param rid      设备侧文件名（R + 14 位时间）
 *  @param chunk    0xF3 数据块大小（默认 2048）
 *  @param pausePct 0..100；>0 时"数据输出到该百分比就暂停"，用于截「回读 45%」；
 *                  调用 resumePumping 继续。 */
- (instancetype)initWithDatPath:(NSString *)datPath
                            rid:(NSString *)rid
                          chunk:(uint32_t)chunk
                       pausePct:(NSUInteger)pausePct;

- (void)resumePumping;
/** 模拟 BLE 断连（测试用）；重新 start 前调用 resetConnection。 */
- (void)disconnect;
- (void)resetConnection;

@end

NS_ASSUME_NONNULL_END
#endif /* TARGET_OS_SIMULATOR */
