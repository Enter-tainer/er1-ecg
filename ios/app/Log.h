/* Log：环形内存缓冲 + Documents/er1bridge.log 文件日志 + 可选 UDP 遥测
 *
 * 设计要点
 * --------
 * * 日志是"唯一能拿到真机行为"的手段（无法远程调试 iPhone），所以文件放在
 *   Documents 下，可用 iTunes/文件 App 或界面里的「导出日志」取出。
 * * 文件滚动：单个文件上限 2 MB，满了改名成 er1bridge.log.1（覆盖旧档）。
 * * UDP 遥测（默认关闭）：每拍一行 `RR ...`、每 5 s 一行 `STAT ...`，
 *   打给 Mac 上的 `nc -lu 9999`，用于验收时有实时数据流。
 * * 所有方法都在主线程调用（App 的 BLE 回调都排在主队列），因此不做加锁。
 */
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface Log : NSObject

/** 进程内唯一实例（BLE 回调与 UI 都在主线程，不做加锁）。
 *  用它拿 onLine 回调：`[Log shared].onLine = ^(NSString *line){ ... };` */
+ (instancetype)shared;

/** 新日志行回调（主线程，UI 用来刷日志尾巴）。 */
@property (nonatomic, copy, nullable) void (^onLine)(NSString *line);

/** 日志文件路径（Documents/er1bridge.log）。 */
@property (nonatomic, readonly) NSString *logFilePath;

/** 追加一行普通日志。 */
+ (void)info:(NSString *)fmt, ... NS_FORMAT_FUNCTION(1, 2);

/** 追加一行错误日志（文件里带 WARN 前缀）。 */
+ (void)warn:(NSString *)fmt, ... NS_FORMAT_FUNCTION(1, 2);

/** DEBUG 级：只有 debugEnabled 为真才写（ERA：逐帧 pkgType/pkgNo 这类高频信息）。 */
+ (void)debug:(NSString *)fmt, ... NS_FORMAT_FUNCTION(1, 2);
+ (void)setDebugEnabled:(BOOL)enabled;
+ (BOOL)debugEnabled;

/** 是否写日志文件（默认 YES）。关掉后仍进环形缓冲与 onLine（界面还要显示）。
 *  设置持久化由界面层负责（NSUserDefaults key er1.logEnabled）。 */
+ (void)setFileLoggingEnabled:(BOOL)enabled;
+ (BOOL)fileLoggingEnabled;

/** 只发 UDP 遥测（不写文件、不进环形缓冲，避免把 2 MB 日志刷爆）。 */
+ (void)telemetry:(NSString *)fmt, ... NS_FORMAT_FUNCTION(1, 2);

/** 内存里最近 n 行（旧→新）。 */
+ (NSArray<NSString *> *)tail:(NSUInteger)n;

/** 配置 UDP 遥测。"host:port"，传空/关闭则停用。 */
+ (void)setUdpEnabled:(BOOL)enabled hostPort:(NSString *)hostPort;
+ (BOOL)udpEnabled;

/** 把当前日志复制到临时文件并返回路径（给 UIActivityViewController 用）。 */
+ (nullable NSString *)exportCopy;

/** 清空内存缓冲与文件。 */
+ (void)clear;

@end

NS_ASSUME_NONNULL_END
