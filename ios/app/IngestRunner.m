/* IngestRunner.m —— 见 IngestRunner.h。ObjC ARC；不实现任何心电算法。 */

#import "IngestRunner.h"

#import "SyncStore.h"       // 复用 +excludeFromBackup:（产物目录不进 iCloud 备份）
#import "ecg_ingest_ffi.h"  // 优先 rust/ecg-ingest-ffi/include；缺失时用 vendor 的契约副本

#import <CommonCrypto/CommonDigest.h>

#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

NSString *const IngestRunnerErrorDomain = @"IngestRunner";

/** §3：manifest.artifacts 的顺序必须 == build_bundle().tables 的顺序。 */
static NSArray<NSString *> *ExpectedTables(void) {
    static NSArray<NSString *> *tables;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        tables = @[ @"signal", @"events", @"hr_1min", @"hrv_5min", @"hourly", @"record_summary" ];
    });
    return tables;
}

static NSString *LayerOfTable(NSString *table) {
    if ([table isEqualToString:@"signal"]) return @"signal";
    if ([table isEqualToString:@"events"]) return @"events";
    return @"metrics";
}

/** 与 ecg_core::types::r2_key 同构（cf/web 的 r2Key / Worker 的 parseObjectKey 都认这个形状）。 */
static NSString *R2KeyOfTable(NSString *table, NSString *rid) {
    if ([table isEqualToString:@"signal"]) {
        return [NSString stringWithFormat:@"data/signal/record_id=%@/data.ecgl0", rid];
    }
    if ([table isEqualToString:@"events"]) {
        return [NSString stringWithFormat:@"data/events/record_id=%@/data.parquet", rid];
    }
    return [NSString stringWithFormat:@"data/metrics/%@/record_id=%@/data.parquet", table, rid];
}

static NSError *IngestError(IngestRunnerErrorCode code, NSString *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    NSString *msg = [[NSString alloc] initWithFormat:fmt arguments:ap];
    va_end(ap);
    return [NSError errorWithDomain:IngestRunnerErrorDomain
                               code:code
                           userInfo:@{NSLocalizedDescriptionKey : msg ?: @"IngestRunner 错误"}];
}

static BOOL IsRID(NSString *rid) {
    if (rid.length != 15) return NO;
    if (![rid hasPrefix:@"R"]) return NO;
    for (NSUInteger i = 1; i < rid.length; i++) {
        unichar c = [rid characterAtIndex:i];
        if (c < '0' || c > '9') return NO;
    }
    return YES;
}

static BOOL IsNull(id v) {
    return v == nil || v == [NSNull null];
}

static NSString *NullableString(id v) {
    if (IsNull(v)) return nil;
    return [v isKindOfClass:[NSString class]] ? (NSString *)v : [v description];
}

static BOOL NumberEquals(id a, id b) {
    if (IsNull(a) && IsNull(b)) return YES;
    if (IsNull(a) || IsNull(b)) return NO;
    if (![a isKindOfClass:[NSNumber class]] || ![b isKindOfClass:[NSNumber class]]) return NO;
    return [(NSNumber *)a doubleValue] == [(NSNumber *)b doubleValue];
}

// ---------------------------------------------------------------- SHA-256（对照 manifest.sha256）

static BOOL SHA256OfFile(NSString *path, NSString **hexOut, NSError **error) {
    int fd = open(path.fileSystemRepresentation, O_RDONLY);
    if (fd < 0) {
        if (error) *error = IngestError(IngestRunnerErrorMissingArtifact, @"@c 打不开: %@", path);
        return NO;
    }
    CC_SHA256_CTX ctx;
    CC_SHA256_Init(&ctx);
    uint8_t *buf = (uint8_t *)malloc(256 * 1024);
    if (buf == NULL) {
        close(fd);
        if (error) *error = IngestError(IngestRunnerErrorFFI, @"分配 SHA256 缓冲失败");
        return NO;
    }
    BOOL ok = YES;
    for (;;) {
        ssize_t n = read(fd, buf, 256 * 1024);
        if (n < 0) {
            ok = NO;
            break;
        }
        if (n == 0) break;
        CC_SHA256_Update(&ctx, buf, (CC_LONG)n);
    }
    free(buf);
    close(fd);
    if (!ok) {
        if (error) *error = IngestError(IngestRunnerErrorMissingArtifact, @"读 %@ 失败（SHA256）", path);
        return NO;
    }
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256_Final(digest, &ctx);
    NSMutableString *hex = [NSMutableString stringWithCapacity:CC_SHA256_DIGEST_LENGTH * 2];
    for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) [hex appendFormat:@"%02x", digest[i]];
    if (hexOut) *hexOut = hex;
    return YES;
}

// ----------------------------------------------------------------

@interface IngestRunner () {
    dispatch_queue_t _queue;
}
@property (nonatomic, copy, readwrite) NSString *outDir;
@property (nonatomic, copy, readwrite, nullable) NSDictionary<NSString *, id> *lastManifest;
@end

@implementation IngestRunner

- (instancetype)initWithOutDir:(NSString *)outDir {
    self = [super init];
    if (self) {
        _outDir = [[outDir stringByExpandingTildeInPath] copy];
        _strictManifest = YES;
        _queue = dispatch_queue_create("er1.ingest", DISPATCH_QUEUE_SERIAL);
    }
    return self;
}

+ (nullable NSString *)ffiVersion {
    // 真实 ABI（rust/ecg-ingest-ffi/src/lib.rs）：ecg_ingest_version 的返回值是**所需字节数
    // （含 NUL）**，即使缓冲够用、已写入 out 也返回 need（不是 0）。所以判据是"out 里有没有
    // 字符串"，而不是 return code。缓冲不够时按返回的 need 再要一次。
    char buf[256];
    memset(buf, 0, sizeof(buf));
    int rc = ecg_ingest_version(buf, sizeof(buf));
    if (buf[0] == '\0' && rc > 0) {
        char *bigger = (char *)calloc((size_t)rc + 1, 1);
        if (bigger != NULL) {
            (void)ecg_ingest_version(bigger, (size_t)rc + 1);
            NSString *s = bigger[0] != '\0' ? [NSString stringWithUTF8String:bigger] : nil;
            free(bigger);
            return s;
        }
        return nil;
    }
    return buf[0] != '\0' ? [NSString stringWithUTF8String:buf] : nil;
}

- (void)ingestDatAtPath:(NSString *)datPath
                    rid:(NSString *)rid
             completion:(void (^)(NSDictionary<NSString *, id> *_Nullable, NSError *_Nullable))completion {
    dispatch_async(_queue, ^{
        NSError *err = nil;
        NSDictionary *manifest = [self ingestDatAtPathSync:datPath rid:rid error:&err];
        if (manifest != nil) {
            /* 产物/清单都是健康数据：写完后再整树打「排除备份」标记 */
            [SyncStore excludeTreeFromBackup:self.outDir];
        }
        if (completion) completion(manifest, err);
    });
}

- (nullable NSDictionary<NSString *, id> *)ingestDatAtPathSync:(NSString *)datPath
                                                           rid:(NSString *)rid
                                                         error:(NSError **)error {
    if (!IsRID(rid)) {
        if (error) *error = IngestError(IngestRunnerErrorBadRID, @"rid 形状不对: %@（应为 R + YYYYMMDDHHMMSS）", rid ?: @"(nil)");
        return nil;
    }
    NSError *e = nil;
    NSData *dat = [NSData dataWithContentsOfFile:datPath options:NSDataReadingMappedIfSafe error:&e];
    if (dat == nil || dat.length == 0) {
        if (error) {
            *error = IngestError(IngestRunnerErrorReadDat, @"读 .dat 失败 %@: %@", datPath,
                                 e.localizedDescription ?: @"空文件");
        }
        return nil;
    }
    if (![self ensureOutDir:error]) return nil;

    char errbuf[1024];
    memset(errbuf, 0, sizeof(errbuf));

    // 1) 探测：给 8 KB manifest 缓冲（实测 manifest ≈ 3 KB）；不够就按 need 再要一次。
    size_t cap = 8192;
    char *buf = (char *)malloc(cap);
    if (buf == NULL) {
        if (error) *error = IngestError(IngestRunnerErrorFFI, @"分配 manifest 缓冲失败");
        return nil;
    }
    size_t need = 0;
    int rc = ecg_ingest_dat((const uint8_t *)dat.bytes, (size_t)dat.length, rid.UTF8String,
                            self.outDir.UTF8String, buf, cap, &need, errbuf, sizeof(errbuf));
    if (rc != 0 && need > cap) {
        char *bigger = (char *)realloc(buf, need + 1);
        if (bigger == NULL) {
            free(buf);
            if (error) *error = IngestError(IngestRunnerErrorFFI, @"manifest 需要 %zu B，扩容失败", need);
            return nil;
        }
        buf = bigger;
        cap = need + 1;
        memset(errbuf, 0, sizeof(errbuf));
        rc = ecg_ingest_dat((const uint8_t *)dat.bytes, (size_t)dat.length, rid.UTF8String,
                            self.outDir.UTF8String, buf, cap, &need, errbuf, sizeof(errbuf));
    }
    if (rc != 0) {
        NSString *msg = errbuf[0] != '\0' ? [NSString stringWithUTF8String:errbuf] : nil;
        free(buf);
        if (error) {
            *error = IngestError(IngestRunnerErrorFFI, @"ecg_ingest_dat 失败（rc=%d, len=%lu）: %@", rc,
                                 (unsigned long)dat.length, msg ?: @"(无错误信息)");
        }
        return nil;
    }
    buf[cap - 1] = '\0';
    NSData *jsonData = [NSData dataWithBytes:buf length:strlen(buf)];
    free(buf);

    NSError *jsonErr = nil;
    id parsed = [NSJSONSerialization JSONObjectWithData:jsonData options:0 error:&jsonErr];
    if (![parsed isKindOfClass:[NSDictionary class]]) {
        if (error) {
            *error = IngestError(IngestRunnerErrorBadManifest, @"manifest 不是 JSON 对象: %@",
                                 jsonErr.localizedDescription ?: @"解析失败");
        }
        return nil;
    }
    NSDictionary *manifest = (NSDictionary *)parsed;
    if (self.strictManifest) {
        NSError *verr = nil;
        if (![self verifyManifest:manifest rid:rid error:&verr]) {
            if (error) *error = verr;
            return nil;
        }
    }
    self.lastManifest = manifest;
    return manifest;
}

- (BOOL)ensureOutDir:(NSError **)error {
    NSError *e = nil;
    if (![[NSFileManager defaultManager] createDirectoryAtPath:self.outDir
                                   withIntermediateDirectories:YES
                                                    attributes:nil
                                                         error:&e]) {
        BOOL isDir = NO;
        if ([[NSFileManager defaultManager] fileExistsAtPath:self.outDir isDirectory:&isDir] && isDir) {
            [SyncStore excludeTreeFromBackup:self.outDir];
            return YES;
        }
        if (error) {
            *error = IngestError(IngestRunnerErrorReadDat, @"建产物目录失败 %@: %@", self.outDir,
                                       e.localizedDescription ?: @"unknown");
        }
        return NO;
    }
    // 健康数据产物（out/<rid>/）不进 iCloud 备份；失败不阻断入库。
    [SyncStore excludeTreeFromBackup:self.outDir];
    return YES;
}

/** 按契约 §3 逐字段复核（manifest 是 FFI 的输出，这里是"最后一道对齐门"）。 */
- (BOOL)verifyManifest:(NSDictionary<NSString *, id> *)manifest
                   rid:(NSString *)rid
                 error:(NSError **)error {
    if (![[manifest[@"rid"] description] isEqualToString:rid]) {
        if (error) {
            *error = IngestError(IngestRunnerErrorManifestMismatch, @"manifest.rid=%@，期望 %@",
                                       manifest[@"rid"], rid);
        }
        return NO;
    }
    NSDictionary *record = manifest[@"record"];
    if (![record isKindOfClass:[NSDictionary class]]) {
        if (error) *error = IngestError(IngestRunnerErrorBadManifest, @"manifest.record 必须是 JSON 对象");
        return NO;
    }
    // record 里的 rid/record_id 若存在必须与 URL/文件名一致（Worker 也会查）
    id recordRid = record[@"rid"] ?: record[@"record_id"];
    if (recordRid != nil && ![[recordRid description] isEqualToString:rid]) {
        if (error) {
            *error = IngestError(IngestRunnerErrorManifestMismatch, @"record.rid=%@ 与 %@ 不一致",
                                       recordRid, rid);
        }
        return NO;
    }
    NSArray *artifacts = manifest[@"artifacts"];
    if (![artifacts isKindOfClass:[NSArray class]] || artifacts.count == 0) {
        if (error) *error = IngestError(IngestRunnerErrorBadManifest, @"manifest.artifacts 必须是非空数组");
        return NO;
    }
    NSArray<NSString *> *expected = ExpectedTables();
    if (artifacts.count != expected.count) {
        if (error) {
            *error = IngestError(IngestRunnerErrorManifestMismatch, @"artifacts 有 %lu 个，期望 %lu 个（§3 固定 6 张表）",
                                       (unsigned long)artifacts.count, (unsigned long)expected.count);
        }
        return NO;
    }

    unsigned long long sumBytes = 0;
    NSFileManager *fm = [NSFileManager defaultManager];
    for (NSUInteger i = 0; i < artifacts.count; i++) {
        id raw = artifacts[i];
        if (![raw isKindOfClass:[NSDictionary class]]) {
            if (error) *error = IngestError(IngestRunnerErrorBadManifest, @"artifacts[%lu] 不是对象", (unsigned long)i);
            return NO;
        }
        NSDictionary *art = (NSDictionary *)raw;
        NSString *table = NullableString(art[@"table"]);
        NSString *wantTable = expected[i];
        if (![table isEqualToString:wantTable]) {
            if (error) {
                *error = IngestError(IngestRunnerErrorManifestMismatch,
                                           @"artifacts[%lu].table=%@，期望 %@（顺序必须 == build_bundle 顺序）",
                                           (unsigned long)i, table, wantTable);
            }
            return NO;
        }
        NSString *wantLayer = LayerOfTable(table);
        NSString *layer = NullableString(art[@"layer"]);
        if (![layer isEqualToString:wantLayer]) {
            if (error) {
                *error = IngestError(IngestRunnerErrorManifestMismatch, @"artifacts[%lu].layer=%@，期望 %@",
                                           (unsigned long)i, layer, wantLayer);
            }
            return NO;
        }
        // tbl：signal/events 必须 null；metrics 必须等于表名
        id tbl = art[@"tbl"];
        if ([wantLayer isEqualToString:@"metrics"]) {
            if (![NullableString(tbl) isEqualToString:table]) {
                if (error) {
                    *error = IngestError(IngestRunnerErrorManifestMismatch,
                                               @"artifacts[%lu].tbl=%@，metrics 层应为 %@", (unsigned long)i, tbl, table);
                }
                return NO;
            }
        } else if (!IsNull(tbl)) {
            if (error) {
                *error = IngestError(IngestRunnerErrorManifestMismatch,
                                           @"artifacts[%lu].tbl=%@，%@ 层必须为 null", (unsigned long)i, tbl, wantLayer);
            }
            return NO;
        }
        // key
        NSString *wantKey = R2KeyOfTable(table, rid);
        NSString *key = NullableString(art[@"key"]);
        if (![key isEqualToString:wantKey]) {
            if (error) {
                *error = IngestError(IngestRunnerErrorManifestMismatch, @"artifacts[%lu].key=%@，期望 %@",
                                           (unsigned long)i, key, wantKey);
            }
            return NO;
        }
        // version
        NSString *wantVersion = [table isEqualToString:@"signal"]
                                    ? NullableString(record[@"signal_version"])
                                    : [table isEqualToString:@"events"] ? NullableString(record[@"events_version"])
                                                                        : NullableString(record[@"metrics_version"]);
        NSString *version = NullableString(art[@"version"]);
        if (wantVersion != nil && ![version isEqualToString:wantVersion]) {
            if (error) {
                *error = IngestError(IngestRunnerErrorManifestMismatch, @"artifacts[%lu].version=%@，期望 %@",
                                           (unsigned long)i, version, wantVersion);
            }
            return NO;
        }
        // t0 / t_end：取 record 摘要
        for (NSString *field in @[ @"t0", @"t_end" ]) {
            NSString *want = NullableString(record[field]);
            NSString *got = NullableString(art[field]);
            if (want != nil && got != nil && ![got isEqualToString:want]) {
                if (error) {
                    *error = IngestError(IngestRunnerErrorManifestMismatch, @"artifacts[%lu].%@=%@，期望 %@",
                                               (unsigned long)i, field, got, want);
                }
                return NO;
            }
        }
        // rows：signal=n_samples, events=n_rr, metrics=null
        id wantRows = nil;
        if ([table isEqualToString:@"signal"]) wantRows = record[@"n_samples"];
        else if ([table isEqualToString:@"events"]) wantRows = record[@"n_rr"];
        if (wantRows != nil && ![wantRows isKindOfClass:[NSNull class]] && !NumberEquals(art[@"rows"], wantRows)) {
            if (error) {
                *error = IngestError(IngestRunnerErrorManifestMismatch, @"artifacts[%lu].rows=%@，期望 %@",
                                           (unsigned long)i, art[@"rows"], wantRows);
            }
            return NO;
        }
        if ([wantLayer isEqualToString:@"metrics"] && !IsNull(art[@"rows"])) {
            if (error) {
                *error = IngestError(IngestRunnerErrorManifestMismatch, @"artifacts[%lu].rows=%@，metrics 层应为 null",
                                           (unsigned long)i, art[@"rows"]);
            }
            return NO;
        }

        // bytes + 落盘文件 + sha256：FFI 必须真的把产物写出来，且大小/哈希对得上
        NSString *path = [self.outDir stringByAppendingPathComponent:key];
        NSDictionary *attrs = [fm attributesOfItemAtPath:path error:NULL];
        if (attrs == nil) {
            if (error) {
                *error = IngestError(IngestRunnerErrorMissingArtifact, @"产物不存在: %@", path);
            }
            return NO;
        }
        unsigned long long size = [attrs[NSFileSize] unsignedLongLongValue];
        NSNumber *wantBytes = art[@"bytes"];
        if (![wantBytes isKindOfClass:[NSNumber class]] ||
            (unsigned long long)wantBytes.unsignedLongLongValue != size) {
            if (error) {
                *error = IngestError(IngestRunnerErrorManifestMismatch, @"artifacts[%lu].bytes=%@，实际文件 %llu B",
                                           (unsigned long)i, wantBytes, size);
            }
            return NO;
        }
        NSString *wantSha = NullableString(art[@"sha256"]);
        if (wantSha != nil && wantSha.length == 64) {
            NSString *actual = nil;
            if (!SHA256OfFile(path, &actual, error)) return NO;
            if (![[actual lowercaseString] isEqualToString:[wantSha lowercaseString]]) {
                if (error) {
                    *error = IngestError(IngestRunnerErrorManifestMismatch,
                                               @"artifacts[%lu].sha256=%@，实际 %@", (unsigned long)i, wantSha, actual);
                }
                return NO;
            }
        }
        sumBytes += size;
    }

    NSNumber *total = manifest[@"total_bytes"];
    if ([total isKindOfClass:[NSNumber class]] && total.unsignedLongLongValue != sumBytes) {
        if (error) {
            *error = IngestError(IngestRunnerErrorManifestMismatch, @"total_bytes=%@，实际合计 %llu B", total, sumBytes);
        }
        return NO;
    }
    return YES;
}

@end

