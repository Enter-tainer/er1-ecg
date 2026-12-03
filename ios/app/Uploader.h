/* Uploader.h —— 把 manifest 的 6 个产物 PUT 到 Worker + commit（ObjC ARC，iOS + macOS 通用）。
 *
 * 契约：设计记录（未公开） §5（本文件行）、§6（mock Worker 验收）。
 * 唯一真理：`cf/web/src/upload.ts`（`putObject` / `fileEntry` / commit 流程）与 `api.ts`。
 *
 * 逐字段对齐（**审查会对着 upload.ts 一行行看**）：
 *
 *   1) 上传对象  PUT {base}/api/obj/<key>
 *        * URL：`key.split('/').map(encodeURIComponent).join('/')` —— 逐段编码，**保留 `/`**
 *          （整套编码会把 `/` 变 %2F，Worker 的 decodeKeyFromPath 会拒绝）。
 *        * header `content-type: application/octet-stream`（所有对象，含 parquet）。
 *        * 取响应 `ETag`。真实 Worker 只在 **JSON body** 里回 `etag`（不带 ETag 头），
 *          mock Worker 两处都给；所以：**先读响应头，退化读 body.etag**，两边都成立。
 *        * PUT 幂等覆盖 ⇒ 失败重试只传没成功的那几个，不从头来。
 *
 *   2) 提交 catalog POST {base}/api/records/<rid>/commit
 *        * header `content-type: application/json`
 *        * body `{record, files[]}`；`record` = manifest.record（summaryJson 原文对象）
 *        * `files[]` 每个元素字段严格照 upload.ts::fileEntry：
 *            key, layer, tbl, rows, bytes, t0, t_end, version, etag
 *          - layer: signal→"signal"，events→"events"，其余→"metrics"
 *          - tbl:   metrics→表名；**signal/events→null**（Worker 校验 tbl == key 前缀推导值）
 *          - rows:  signal→n_samples，events→n_rr，metrics→null
 *          - bytes: 对象字节数
 *          - version: signal→signal_version，events→events_version，其余→metrics_version
 *          - t0/t_end: record 摘要里的值
 *        * 顺序 = bundle 顺序（= manifest.artifacts 顺序）
 *
 *   3) 鉴权：Cloudflare Access **Service Token**，两个请求头
 *        `CF-Access-Client-Id` / `CF-Access-Client-Secret`（Access 对 Service Token 会自行
 *        校验并注入 Cf-Access-Jwt-Assertion，Worker 侧零改动）。凭据从 Keychain 读
 *        （kSecAttrAccessibleAfterFirstUnlock），**后台不刷新 JWT**（Service Token 是长效的）。
 *
 *   4) 断点：本地 `uploaded.json`（默认 `<artifactsDir>/uploaded.json`）记录每个对象的
 *        {bytes, etag}。再次调用时大小一致的对象直接跳过 PUT（只补传缺失/失败的对象），
 *       commit 里仍带上它们（用记下的 etag）。
 *
 * 会话：iOS 用 background URLSession（`+backgroundSessionConfigurationWithIdentifier:`，
 * 由 Info.plist/系统按 bundle id 归档，不需要新增 UIBackgroundModes）；macOS mule 传
 * default/ephemeral 配置。**同一份实现**，只有配置不同——mule 测的就是 iOS 走的代码。
 *
 * 线程：completion 在内部串行队列上回调（不保证主线程）。
 */

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

extern NSString *const UploaderErrorDomain;

typedef NS_ENUM(NSInteger, UploaderErrorCode) {
    UploaderErrorConfig = 1,
    UploaderErrorManifest = 2,
    UploaderErrorIO = 3,
    UploaderErrorPut = 4,
    UploaderErrorCommit = 5,
    UploaderErrorKeychain = 6,
};

/** Cloudflare Access Service Token 一对。 */
@interface UploaderCredentials : NSObject
@property (nonatomic, copy) NSString *clientId;
@property (nonatomic, copy) NSString *clientSecret;
+ (instancetype)credentialsWithClientId:(NSString *)clientId clientSecret:(NSString *)clientSecret;
@end

/**
 * Keychain（kSecClassGenericPassword，service 固定，account = client-id / client-secret）。
 * 写入用 kSecAttrAccessibleAfterFirstUnlock：App 在后台被唤醒（设备已解锁过一次）时仍可读，
 * 锁屏未解锁期间不可读——与"后台回读→上传"的时序一致，也避免把长效 token 放进
 * kSecAttrAccessibleWhenUnlocked 导致后台读不到。
 */
@interface UploaderCredentials (Keychain)
+ (nullable instancetype)loadFromKeychainWithError:(NSError **)error;
- (BOOL)saveToKeychainWithError:(NSError **)error;
+ (BOOL)deleteFromKeychainWithError:(NSError **)error;

/**
 * 真机"零改码"入口：先读 Keychain；没有就做**一次性导入**，成功后写进 Keychain。
 *
 * 导入顺序（每步都会把来源写进 `sourceOut`，日志里照实说）：
 *   1. Keychain（正常路径；之后都从这里读）
 *   2. 环境变量 `ER1_ACCESS_CLIENT_ID` / `ER1_ACCESS_CLIENT_SECRET`
 *      （调试/桌面自动化用；App 正常启动时通常没有）
 *   3. `<rootDir>/service-token.json`（文件名固定）：
 *        {"client_id":"...","client_secret":"..."}   也接受 clientId/clientSecret
 *      约束：普通文件、≤4KB、权限必须是 0600（更宽会先 chmod 0600 再读）；
 *      iOS 上设 NSFileProtectionCompleteUntilFirstUserAuthentication。
 *      **导入成功并写进 Keychain 后会删除这个明文文件**（不让 token 长期躺在沙箱里）。
 *
 * 这样真机接上时：把 service-token.json 塞进 App 沙箱（或用启动环境变量），
 * 第一次上传就会自动导入，不需要为了填 token 先做设置页。
 *
 * @param rootDir   er1sync 根目录（通常 SyncStore.rootDir）
 * @param sourceOut 可选：返回实际来源（"keychain" / "env" / "service-token.json"）
 */
+ (nullable instancetype)loadOrImportOnceFromDirectory:(NSString *)rootDir
                                                source:(NSString *_Nullable *_Nullable)sourceOut
                                                 error:(NSError **)error;
@end

/** 一次 uploadManifest 的结果（给调用方/测试断言用）。 */
@interface UploaderResult : NSObject
/** 每个对象的实际动作：{key, bytes, etag, action: put|skipped}，顺序 = PUT/提交顺序。 */
@property (nonatomic, copy) NSArray<NSDictionary<NSString *, id> *> *objects;
/** 实际发起的 PUT 次数（跳过的不算）。 */
@property (nonatomic, assign) NSUInteger putCount;
/** commit 响应（mock/Worker 的 JSON）；失败为 nil。 */
@property (nonatomic, copy, nullable) NSDictionary<NSString *, id> *commitResponse;
/** commit 实际提交的 files[]（逐字段 = upload.ts::fileEntry）。 */
@property (nonatomic, copy) NSArray<NSDictionary<NSString *, id> *> *files;
@end

@interface Uploader : NSObject

/** config 传 nil = ephemeral。iOS 传 `+backgroundSessionConfigurationWithIdentifier:`。 */
- (instancetype)initWithBaseURL:(NSURL *)baseURL
                  configuration:(nullable NSURLSessionConfiguration *)config NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

/** iOS 后台会话配置（同一 identifier 会续上系统里未完成的任务）。 */
+ (NSURLSessionConfiguration *)backgroundSessionConfigurationWithIdentifier:(NSString *)identifier;

@property (nonatomic, strong, nullable) UploaderCredentials *credentials;  // strong：凭据是值对象，不做 copy（copy 要求 NSCopying，静态分析器之外运行时直接崩）
/** 断点文件；nil 时用 `<artifactsDir>/uploaded.json`。 */
@property (nonatomic, copy, nullable) NSString *uploadedStatePath;
/** 单个请求最大尝试次数（含首次）。默认 3。 */
@property (nonatomic, assign) NSUInteger maxAttempts;
/** 每次重试前等待（秒），按尝试序号取；默认 0.5 / 1 / 2。 */
@property (nonatomic, copy) NSArray<NSNumber *> *retryDelays;
/** 日志（含每次 PUT 的 URL/字节/ETag）。 */
@property (nonatomic, copy, nullable) void (^logHandler)(NSString *message);
/** 上传进度：done=已成功 PUT 的对象数（含跳过的断点），total=对象总数，key=当前对象。
 *  在**每次 PUT 前**和 commit 前回调；用于 UI 的「上传 4/6 个对象…」。 */
@property (nonatomic, copy, nullable) void (^progressHandler)(NSUInteger done, NSUInteger total, NSString *key);

/**
 * 上传 + commit。
 * @param manifest  §3 的 manifest（已解析成 NSDictionary；record 是对象、artifacts 是数组）
 * @param artifactsDir 产物根目录（manifest.artifacts[].key 相对它）
 * @return 完成时在内部串行队列回调
 */
- (void)uploadManifest:(NSDictionary<NSString *, id> *)manifest
          artifactsDir:(NSString *)artifactsDir
            completion:(void (^)(UploaderResult *_Nullable result, NSError *_Nullable error))completion;

/** 结束会话（iOS 后台会话必须显式 finish，否则任务挂起）。 */
- (void)invalidateAndFinish;

/** 取消会话：**中断在飞的上传任务**并结束会话（记录页「停止上传」用）。
 *  与 invalidateAndFinish 的区别：那个让在飞任务传完，这个立刻取消。
 *  取消后本对象的 uploadManifest completion 会以 NSError(NSURLErrorCancelled) 回调；
 *  已成功 PUT 的对象仍记在 uploaded.json 里（下次只补缺失的）。 */
- (void)cancel;

/**
 * iOS 后台 URLSession 事件转发（AppDelegate 的
 * `application:handleEventsForBackgroundURLSession:completionHandler:` 直接调这里）。
 *
 * 系统会在后台会话把事件交回 App 后，**要求 App 最终调用一次 completionHandler**
 * （否则系统会认为 App 处理不完、后续唤醒会被降级）。规则：
 *   * 有存活的、identifier 匹配的 Uploader → 把 handler 挂到它身上，等它自己的
 *     `URLSessionDidFinishEventsForBackgroundURLSession:` 被调用时消费；
 *   * 没有存活会话（App 冷启动只为处理事件）→ 立即调用，别让系统等；
 *   * 兜底：挂了 handler 但 10 s 内没人消费（会话僵住/identifier 配错）也调用一次，
 *     且**保证只调用一次**（handler 包成单次闭包）。
 */
+ (void)handleBackgroundSessionEventsForIdentifier:(NSString *)identifier
                                 completionHandler:(void (^)(void))completionHandler;

@end

NS_ASSUME_NONNULL_END
