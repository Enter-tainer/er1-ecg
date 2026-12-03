/* IngestRunner.h —— 调 Rust FFI `ecg_ingest_dat()`，把 `.dat` 变成与网页入库页同字节的
 * 6 个产物 + manifest（ObjC ARC，iOS + macOS 通用）。
 *
 * 契约：设计记录（未公开） §2（FFI ABI）、§3（manifest 字段规则）、§5（本文件行）。
 *
 * 关键点：
 *   * **算法一行都不在 ObjC 里**：解码/检峰/RR/指标/parquet 全在 `ecg_ingest_dat()`
 *     （它内部走 `ecg-core::ingest`，与 `ecg-cli` / 网页 wasm 同一条流水线）。
 *     本类只负责：读 .dat → 调 FFI（先探测 manifest 缓冲大小再正式调用）→ 解析 manifest
 *     → **按契约 §3 逐字段复核**（防止 FFI 侧回归悄悄改变上传语义）→ 回调给 Uploader。
 *   * 产物由 FFI 自己落盘到 `<outDir>/<r2 key>`（`outDir` 就是 R2 的本地镜像），
 *     本类不重写任何产物字节。
 *   * 后台串行队列：一次只跑一个 ingest（FFI 是同步阻塞的，parquet 编码吃 CPU）。
 *   * `ECG_COMPUTED_AT_MS` 测试钩子：5 张 parquet 里有 `computed_at` 列（= 产出时刻），
 *     回归/端到端对账必须 pin。调用方在进程环境里设，或 mule 用 `--computed-at-ms`
 *     参数（mule 会 setenv）。本类不替调用方改环境，只在 status 里把当前值带出来。
 */

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

extern NSString *const IngestRunnerErrorDomain;

typedef NS_ENUM(NSInteger, IngestRunnerErrorCode) {
    IngestRunnerErrorBadRID = 1,
    IngestRunnerErrorReadDat = 2,
    IngestRunnerErrorFFI = 3,
    IngestRunnerErrorBadManifest = 4,
    IngestRunnerErrorMissingArtifact = 5,
    IngestRunnerErrorManifestMismatch = 6,
};

@interface IngestRunner : NSObject

/** 产物根目录（manifest 的 key 相对此目录；= 上传时 PUT 的对象来源）。 */
@property (nonatomic, readonly, copy) NSString *outDir;
/** 默认 YES：严格按 §3 复核 manifest（表顺序/layer/tbl/rows/version/key 前缀/bytes/sha256）。 */
@property (nonatomic, assign) BOOL strictManifest;

- (instancetype)initWithOutDir:(NSString *)outDir NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

/** FFI 版本串（"tech40-ingest-1"）；拿不到返回 nil。 */
+ (nullable NSString *)ffiVersion;

/** 异步：后台串行队列执行，completion 也在该队列上调用（UI 请自行 dispatch 回主队列）。
 *  manifest 为 §3 的 JSON 对象（已展开成 NSDictionary）；失败时 manifest=nil + error。 */
- (void)ingestDatAtPath:(NSString *)datPath
                    rid:(NSString *)rid
             completion:(void (^)(NSDictionary<NSString *, id> *_Nullable manifest,
                                  NSError *_Nullable error))completion;

/** 同步版本（仅供 mule/测试内部使用；iOS 上不要在主线程序列上调用）。 */
- (nullable NSDictionary<NSString *, id> *)ingestDatAtPathSync:(NSString *)datPath
                                                           rid:(NSString *)rid
                                                         error:(NSError **)error;

/** 最近一次成功的 manifest（给 UI/调试用）。 */
@property (nonatomic, copy, readonly, nullable) NSDictionary<NSString *, id> *lastManifest;

@end

NS_ASSUME_NONNULL_END
