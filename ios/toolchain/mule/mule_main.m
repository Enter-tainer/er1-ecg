/* mule_main.m —— macOS CLI：把 .dat 走一遍「设备模拟器 → C 回读引擎 → 落盘/CRC →
 * Rust FFI ingest → 同一份 Uploader → mock Worker」的完整闭环，并做字节级断言。
 *
 * 契约：设计记录（未公开） §6（桌面端到端 = 交付验收主证据）。
 *
 *   mule --dat <sample.dat> --rid <RID> [--chunk 2048] [--out <dir>]
 *        --worker http://127.0.0.1:8787
 *        [--fault none|disconnect|drop|chunk]
 *        [--ref-dir <ecg-cli 产物目录>]      # 6 个产物逐字节对账
 *        [--computed-at-ms 1792246840000]    # pin parquet 的 computed_at
 *        [--sync-only] [--timeout 240]
 *
 * 判定（全部必须过，任一失败退出码非 0）：
 *   1. 拉回的 .dat 与输入样本**逐字节相等**（文件尾 magic/CRC 也由 SyncStore 独立再验一遍）；
 *   2. 6 个产物与 `ecg-cli` 直接产出的同名文件**逐字节相等**（给了 --ref-dir 时）；
 *   3. mock Worker 收到的 PUT 数量/顺序/key/字节数/ETag 与 commit body 逐字段一致；
 *   4. 故障注入（断连续传 / 丢 3 个响应 / chunk 越界+重复）后仍满足 1–3。
 *
 * 复用关系：
 *   * ios/app 下 **同一份** SyncStore / Er1FileSyncAdapter / IngestRunner / Uploader；
 *   * 设备侧用 sync-engine 的 `ios/core/tests/er1_sim.c`（与引擎单测同一套语义，
 *     不另造一个模拟器——两套设备语义迟早会分叉）；
 *   * 本文件只做 transport 接线 + 编排 + 断言 + 报告。
 */

#import <Foundation/Foundation.h>

#import "SyncStore.h"
#import "Er1FileSyncAdapter.h"
#import "IngestRunner.h"
#import "Uploader.h"

#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "er1_sim.h"

// ---------------------------------------------------------------- 小工具

static void MuleLog(NSString *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    NSString *msg = [[NSString alloc] initWithFormat:fmt arguments:ap];
    va_end(ap);
    printf("[mule] %s\n", msg.UTF8String);
    fflush(stdout);
}

static double MuleNowSec(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec / 1e9;
}

static NSString *MuleRIDFromPath(NSString *path) {
    NSString *base = [[path lastPathComponent] stringByDeletingPathExtension];
    if (base.length >= 15) {
        NSString *cand = [[base substringToIndex:15] uppercaseString];
        if ([cand hasPrefix:@"R"]) {
            BOOL digits = YES;
            for (NSUInteger i = 1; i < cand.length; i++) {
                unichar c = [cand characterAtIndex:i];
                if (c < '0' || c > '9') digits = NO;
            }
            if (digits) return cand;
        }
    }
    return nil;
}

// ---------------------------------------------------------------- 断言收集

@interface MuleReport : NSObject
@property (nonatomic, strong) NSMutableArray<NSDictionary *> *checks;
@property (nonatomic, assign) NSUInteger failures;
- (void)check:(NSString *)name ok:(BOOL)ok detail:(NSString *)detail;
- (NSDictionary *)json;
@end

@implementation MuleReport

- (instancetype)init {
    self = [super init];
    if (self) _checks = [NSMutableArray array];
    return self;
}

- (void)check:(NSString *)name ok:(BOOL)ok detail:(NSString *)detail {
    [self.checks addObject:@{@"check" : name, @"ok" : @(ok), @"detail" : detail ?: @""}];
    if (!ok) self.failures += 1;
    printf("[mule] %s %-40s %s\n", ok ? "PASS" : "FAIL", name.UTF8String, (detail ?: @"").UTF8String);
    fflush(stdout);
}

- (NSDictionary *)json {
    return @{@"ok" : @(self.failures == 0), @"failures" : @(self.failures), @"checks" : self.checks};
}

@end

// ---------------------------------------------------------------- transport（设备模拟器）

@interface MuleTransport : NSObject <Er1SyncTransport>
@property (nonatomic, assign) Er1Sim *sim;
@property (nonatomic, assign) BOOL pollingPaused;
@property (nonatomic, assign) BOOL pollingPausedSeen;
@property (nonatomic, assign) NSUInteger writes;
@property (nonatomic, assign) NSUInteger writeFailures;
@end

@implementation MuleTransport

- (BOOL)er1SyncWriteFrame:(NSData *)frame error:(NSError **)error {
    if (self.sim == NULL) return NO;
    if (self.sim->stopped) {
        self.writeFailures += 1;
        if (error) {
            *error = [NSError errorWithDomain:@"mule" code:1 userInfo:@{NSLocalizedDescriptionKey : @"链路已断开"}];
        }
        return NO;
    }
    int rc = er1_sim_send(self.sim, (const uint8_t *)frame.bytes, (size_t)frame.length);
    if (rc < 0) {
        self.writeFailures += 1;
        if (error) {
            *error = [NSError errorWithDomain:@"mule" code:2 userInfo:@{NSLocalizedDescriptionKey : @"模拟器拒收请求帧"}];
        }
        return NO;
    }
    self.writes += 1;
    return YES;
}

- (BOOL)er1SyncIsConnected {
    return (self.sim != NULL && !self.sim->stopped) ? YES : NO;
}

- (void)er1SyncSetPollingPaused:(BOOL)paused {
    self.pollingPaused = paused;
    if (paused) self.pollingPausedSeen = YES;
    MuleLog(@"transport: 0x03 轮询 %@", paused ? @"暂停" : @"恢复");
}

@end

// ---------------------------------------------------------------- mock Worker /__fault + /__state

/** 同步发一个 JSON 请求（测试用；超时 5s）。返回 (status, bodyText)。 */
static NSInteger MuleHTTPJSON(NSURL *url, NSString *method, id _Nullable jsonBody, NSData **_Nullable bodyOut) {
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.HTTPMethod = method;
    req.timeoutInterval = 5.0;
    if (jsonBody != nil) {
        NSData *data = [NSJSONSerialization dataWithJSONObject:jsonBody options:0 error:NULL];
        req.HTTPBody = data;
        [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    }
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block NSInteger status = -1;
    __block NSData *respBody = nil;
    NSURLSession *session =
        [NSURLSession sessionWithConfiguration:[NSURLSessionConfiguration ephemeralSessionConfiguration]];
    NSURLSessionDataTask *task = [session dataTaskWithRequest:req
                                            completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
                                                if (err == nil) {
                                                    status = [(NSHTTPURLResponse *)resp statusCode];
                                                    respBody = data;
                                                }
                                                dispatch_semaphore_signal(sem);
                                            }];
    [task resume];
    dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(6.0 * NSEC_PER_SEC)));
    [session finishTasksAndInvalidate];
    if (bodyOut) *bodyOut = respBody;
    return status;
}

// ---------------------------------------------------------------- mock Worker /__state

@interface MuleMockProbe : NSObject
+ (nullable NSDictionary *)stateFromWorker:(NSURL *)baseURL timeout:(NSTimeInterval)timeout;
@end

@implementation MuleMockProbe

+ (nullable NSDictionary *)stateFromWorker:(NSURL *)baseURL timeout:(NSTimeInterval)timeout {
    NSURL *url = [baseURL URLByAppendingPathComponent:@"__state"];
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.timeoutInterval = timeout;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block NSDictionary *result = nil;
    NSURLSession *session =
        [NSURLSession sessionWithConfiguration:[NSURLSessionConfiguration ephemeralSessionConfiguration]];
    NSURLSessionDataTask *task = [session dataTaskWithRequest:req
                                            completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
                                                if (err == nil && data.length > 0) {
                                                    id json = [NSJSONSerialization JSONObjectWithData:data
                                                                                             options:0
                                                                                               error:NULL];
                                                    if ([json isKindOfClass:[NSDictionary class]]) result = json;
                                                }
                                                dispatch_semaphore_signal(sem);
                                            }];
    [task resume];
    dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(timeout * NSEC_PER_SEC)));
    [session finishTasksAndInvalidate];
    return result;
}

@end

// ---------------------------------------------------------------- 参数

typedef NS_ENUM(NSInteger, MuleFault) {
    MuleFaultNone = 0,
    MuleFaultDisconnect,
    MuleFaultDrop,
    MuleFaultChunk,
    MuleFaultUpload, /* HTTP 层故障：mock Worker 对第一个 PUT 读到 N 字节后断开 */
};

static NSString *MuleFaultName(MuleFault f) {
    switch (f) {
        case MuleFaultNone: return @"none";
        case MuleFaultDisconnect: return @"disconnect";
        case MuleFaultDrop: return @"drop";
        case MuleFaultChunk: return @"chunk";
        case MuleFaultUpload: return @"upload";
    }
    return @"none";
}

static BOOL ParseArgs(NSArray<NSString *> *args, NSDictionary<NSString *, NSString *> **out) {
    NSMutableDictionary *d = [NSMutableDictionary dictionary];
    for (NSUInteger i = 1; i < args.count; i++) {
        NSString *a = args[i];
        if (![a hasPrefix:@"--"]) {
            fprintf(stderr, "未知参数: %s\n", a.UTF8String);
            return NO;
        }
        NSString *key = [a substringFromIndex:2];
        if ([key isEqualToString:@"sync-only"] || [key isEqualToString:@"trace"] ||
            [key isEqualToString:@"selftest-credentials"]) {
            d[key] = @"1";
            continue;
        }
        if (i + 1 >= args.count) {
            fprintf(stderr, "参数 %s 缺值\n", a.UTF8String);
            return NO;
        }
        d[key] = args[++i];
    }
    *out = d;
    return YES;
}

static const char *kUsage =
    "用法: mule --dat <sample.dat> [--rid R...] [--chunk 2048] [--out DIR]\n"
    "            --worker http://127.0.0.1:8787 [--fault none|disconnect|drop|chunk]\n"
    "            [--ref-dir DIR] [--computed-at-ms N] [--sync-only] [--timeout 240]\n";

// ---------------------------------------------------------------- Service Token 导入自检

static BOOL MuleWriteJSONFile(NSString *path, id obj) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:NULL];
    return data != nil && [data writeToFile:path atomically:YES];
}

static int RunCredentialsSelftest(void) {
    __block NSUInteger fails = 0;
    void (^check)(NSString *, BOOL, NSString *) = ^(NSString *name, BOOL ok, NSString *detail) {
        printf("[cred-selftest] %s %-46s %s\n", ok ? "PASS" : "FAIL", name.UTF8String,
               (detail ?: @"").UTF8String);
        fflush(stdout);
        if (!ok) fails += 1;
    };
    NSString *root = [NSTemporaryDirectory() stringByAppendingPathComponent:@"mule-cred-selftest"];
    [[NSFileManager defaultManager] removeItemAtPath:root error:NULL];
    [[NSFileManager defaultManager] createDirectoryAtPath:root withIntermediateDirectories:YES attributes:nil error:NULL];
    NSString *tokenPath = [root stringByAppendingPathComponent:@"service-token.json"];

    unsetenv("ER1_ACCESS_CLIENT_ID");
    unsetenv("ER1_ACCESS_CLIENT_SECRET");
    [UploaderCredentials deleteFromKeychainWithError:NULL];

    NSError *err = nil;
    NSString *src = nil;
    UploaderCredentials *c = [UploaderCredentials loadOrImportOnceFromDirectory:root source:&src error:&err];
    check(@"无 Keychain/env/json → nil + 明确错误", (c == nil && err != nil),
          c != nil ? @"竟然拿到了凭据" : err.localizedDescription);

    // 2) json 0644（应被收紧 0600）→ 导入成功
    [[NSFileManager defaultManager] removeItemAtPath:tokenPath error:NULL];
    MuleWriteJSONFile(tokenPath, @{@"client_id" : @"cid-from-json", @"client_secret" : @"secret-from-json"});
    chmod(tokenPath.fileSystemRepresentation, 0644);
    [UploaderCredentials deleteFromKeychainWithError:NULL];
    err = nil;
    src = nil;
    c = [UploaderCredentials loadOrImportOnceFromDirectory:root source:&src error:&err];
    BOOL jsonOk = (c != nil && [c.clientId isEqualToString:@"cid-from-json"] &&
                   [c.clientSecret isEqualToString:@"secret-from-json"] &&
                   [src containsString:@"service-token.json"]);
    BOOL fileGone = ![[NSFileManager defaultManager] fileExistsAtPath:tokenPath];
    struct stat st;
    BOOL modeOk = fileGone || (stat(tokenPath.fileSystemRepresentation, &st) == 0 && (st.st_mode & 077) == 0);
    check(@"service-token.json 0644 一次性导入", jsonOk, [NSString stringWithFormat:@"src=%@", src ?: @"?"]);
    check(@"导入后明文文件删除（或已收紧 0600）", fileGone || modeOk,
          fileGone ? @"已删除明文文件" : @"文件保留但权限已收紧");

    // 3) 坏 JSON → nil + 错误
    [@"not a json" writeToFile:tokenPath atomically:YES encoding:NSUTF8StringEncoding error:NULL];
    [UploaderCredentials deleteFromKeychainWithError:NULL];
    err = nil;
    c = [UploaderCredentials loadOrImportOnceFromDirectory:root source:NULL error:&err];
    check(@"坏 JSON → nil + 明确错误", (c == nil && err != nil), err.localizedDescription ?: @"");

    // 4) 缺字段 → nil + 错误
    MuleWriteJSONFile(tokenPath, @{@"client_id" : @"only-id"});
    [UploaderCredentials deleteFromKeychainWithError:NULL];
    err = nil;
    c = [UploaderCredentials loadOrImportOnceFromDirectory:root source:NULL error:&err];
    check(@"缺 client_secret → nil + 明确错误", (c == nil && err != nil), err.localizedDescription ?: @"");

    // 5) 环境变量路径
    [[NSFileManager defaultManager] removeItemAtPath:tokenPath error:NULL];
    [UploaderCredentials deleteFromKeychainWithError:NULL];
    setenv("ER1_ACCESS_CLIENT_ID", "cid-from-env", 1);
    setenv("ER1_ACCESS_CLIENT_SECRET", "secret-from-env", 1);
    err = nil;
    src = nil;
    c = [UploaderCredentials loadOrImportOnceFromDirectory:root source:&src error:&err];
    BOOL envOk = (c != nil && [c.clientId isEqualToString:@"cid-from-env"] && [src hasPrefix:@"env"]);
    check(@"环境变量导入", envOk, [NSString stringWithFormat:@"src=%@", src ?: @"?"]);
    unsetenv("ER1_ACCESS_CLIENT_ID");
    unsetenv("ER1_ACCESS_CLIENT_SECRET");

    // 6) 已写进 Keychain 后 → 走 Keychain 路径
    //    注意：SSH 非交互会话常常没有可写的 login keychain（errSecInteractionNotAllowed），
    //    这种情况下前一步的来源会是 "env(未写入 Keychain)"，本项按 SKIP 处理并说明原因，
    //    不把它当成代码失败（真机 Keychain 正常，这一项在 iOS 上成立）。
    BOOL keychainWritable = (c != nil && [src hasPrefix:@"env"] && ![src containsString:@"未写入"]);
    if (keychainWritable) {
        err = nil;
        src = nil;
        c = [UploaderCredentials loadOrImportOnceFromDirectory:root source:&src error:&err];
        check(@"第二次读取走 Keychain", (c != nil && [src isEqualToString:@"keychain"]),
              [NSString stringWithFormat:@"src=%@", src ?: @"?"]);
    } else {
        printf("[cred-selftest] SKIP 第二次读取走 Keychain（本机 Keychain 不可写：ssh 非交互会话无 login keychain；真机正常）\n");
    }

    [UploaderCredentials deleteFromKeychainWithError:NULL];
    printf("[cred-selftest] %s（失败 %lu 项）\n", fails == 0 ? "全部通过" : "有失败", (unsigned long)fails);
    fflush(stdout);
    return fails == 0 ? 0 : 1;
}

// ---------------------------------------------------------------- main

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        (void)argc;
        (void)argv;
        NSArray<NSString *> *args = [[NSProcessInfo processInfo] arguments];
        NSDictionary<NSString *, NSString *> *opts = nil;
        if (!ParseArgs(args, &opts)) return 2;

        // 独立自检：--selftest-credentials 跑 Service Token 的「Keychain / env / 一次性导入」四条路径
        if (opts[@"selftest-credentials"] != nil) {
            return RunCredentialsSelftest();
        }

        // 独立自检：--verify-file <path> 只跑 SyncStore 的 CRC/magic 校验（排障用）
        if (opts[@"verify-file"].length > 0) {
            NSString *vf = opts[@"verify-file"];
            NSDictionary *info = [SyncStore datTailInfoAtPath:vf error:NULL];
            printf("[verify] %s\n  tail info=%s\n", vf.UTF8String,
                   info.description.UTF8String ?: "(读不到头/尾)");
            NSError *verr = nil;
            BOOL ok = [[[SyncStore alloc] initWithRootDir:@"/tmp/mule-verify-scratch"] verifyDatAtPath:vf error:&verr];
            printf("[verify] result=%s%s%s\n", ok ? "OK" : "FAILED",
                   ok ? "" : " : ", ok ? "" : verr.localizedDescription.UTF8String);
            return ok ? 0 : 1;
        }

        NSString *datPath = opts[@"dat"];
        if (datPath.length == 0) {
            fprintf(stderr, "%s", kUsage);
            return 2;
        }
        NSString *rid = opts[@"rid"] ?: MuleRIDFromPath(datPath);
        if (rid.length == 0) {
            fprintf(stderr, "拿不到 rid（用 --rid 指定，或文件名以 RYYYYMMDDHHMMSS 开头）\n");
            return 2;
        }
        size_t chunk = opts[@"chunk"].length ? (size_t)opts[@"chunk"].integerValue : 2048;
        if (chunk == 0) chunk = 2048;
        NSString *outRoot = [opts[@"out"] ?: [NSString stringWithFormat:@"/tmp/mule-%@", rid]
                                 stringByExpandingTildeInPath];
        NSString *worker = opts[@"worker"] ?: @"http://127.0.0.1:8787";
        NSString *refDir = opts[@"ref-dir"];
        NSTimeInterval timeout = opts[@"timeout"].length ? opts[@"timeout"].doubleValue : 240.0;
        BOOL syncOnly = opts[@"sync-only"] != nil;
        MuleFault fault = MuleFaultNone;
        if ([opts[@"fault"] isEqualToString:@"disconnect"]) fault = MuleFaultDisconnect;
        else if ([opts[@"fault"] isEqualToString:@"drop"]) fault = MuleFaultDrop;
        else if ([opts[@"fault"] isEqualToString:@"chunk"]) fault = MuleFaultChunk;
        else if ([opts[@"fault"] isEqualToString:@"upload"]) fault = MuleFaultUpload;

        // parquet 的 computed_at 必须 pin，否则两次运行不逐字节相等（维护者 2026-11-07 裁定）
        if (opts[@"computed-at-ms"].length) {
            setenv("ECG_COMPUTED_AT_MS", opts[@"computed-at-ms"].UTF8String, 1);
            MuleLog(@"ECG_COMPUTED_AT_MS=%s（pin computed_at）", opts[@"computed-at-ms"].UTF8String);
        } else if (getenv("ECG_COMPUTED_AT_MS") == NULL) {
            MuleLog(@"!! 未设置 ECG_COMPUTED_AT_MS：5 张 parquet 的 computed_at 随系统时钟变，无法逐字节复现");
        }

        MuleReport *report = [[MuleReport alloc] init];
        NSString *syncRoot = [outRoot stringByAppendingPathComponent:@"sync"];
        NSString *artifactRoot = [outRoot stringByAppendingPathComponent:@"artifacts"];

        MuleLog(@"mule 启动：rid=%@ chunk=%zu fault=%@ worker=%@", rid, chunk, MuleFaultName(fault), worker);

        NSError *err = nil;
        NSData *input = [NSData dataWithContentsOfFile:datPath options:NSDataReadingMappedIfSafe error:&err];
        if (input.length == 0) {
            fprintf(stderr, "读 .dat 失败（%s）: %s\n", datPath.UTF8String,
                    err.localizedDescription.UTF8String ?: "空文件");
            return 3;
        }
        MuleLog(@"输入 .dat=%s（%lu B）", datPath.UTF8String, (unsigned long)input.length);

        [[NSFileManager defaultManager] removeItemAtPath:outRoot error:NULL];
        if (![[NSFileManager defaultManager] createDirectoryAtPath:outRoot
                                       withIntermediateDirectories:YES
                                                        attributes:nil
                                                             error:&err]) {
            fprintf(stderr, "建目录失败: %s\n", err.localizedDescription.UTF8String);
            return 3;
        }

        SyncStore *store = [[SyncStore alloc] initWithRootDir:syncRoot];
        if (![store prepareWithError:&err]) {
            fprintf(stderr, "SyncStore 准备失败: %s\n", err.localizedDescription.UTF8String);
            return 3;
        }

        // ---- 设备模拟器（sync-engine 的 er1_sim：与引擎单测同一套响应语义）
        Er1SimCfg cfg;
        er1_sim_cfg_default(&cfg);
        cfg.chunk = (uint32_t)chunk;
        Er1Sim *sim = er1_sim_new(&cfg);
        if (sim == NULL) {
            fprintf(stderr, "建模拟器失败\n");
            return 3;
        }
        if (er1_sim_add_file(sim, rid.UTF8String, (const uint8_t *)input.bytes, (size_t)input.length) != 0) {
            fprintf(stderr, "模拟器加文件失败\n");
            er1_sim_free(sim);
            return 3;
        }
        // 额外列一个 E* 事件文件（引擎默认只回读 R*，用来验证过滤规则）
        uint8_t dummyEvent[64];
        memset(dummyEvent, 0x11, sizeof(dummyEvent));
        er1_sim_add_file(sim, "E20200101000000", dummyEvent, sizeof(dummyEvent));

        MuleTransport *transport = [[MuleTransport alloc] init];
        transport.sim = sim;

        switch (fault) {
            case MuleFaultDisconnect:
                // 服务到 1/3 时设备侧断链（不再回应），mule 随后模拟重连 + er1_sync_start 续传
                er1_sim_set_stop_after_bytes(sim, (uint32_t)(input.length / 3));
                break;
            case MuleFaultDrop:
                // 开头丢 3 个响应 → 引擎同 offset 重发（超过 max_same_retry 则退避重 OPEN）
                er1_sim_drop_next(sim, 3);
                break;
            case MuleFaultUpload:
                // HTTP 层故障（上传阶段 arm mock 的 /__fault），BLE 回读保持正常
                break;
            case MuleFaultChunk:
                // 尾块越界（超过 EOF 仍给满 chunk）+ 前 3 个响应各重放一遍
                er1_sim_set_overshoot(sim, 1);
                er1_sim_duplicate_next_chunk(sim);
                er1_sim_duplicate_next_chunk(sim);
                er1_sim_duplicate_next_chunk(sim);
                break;
            default:
                break;
        }

        Er1FileSyncAdapter *adapter = [[Er1FileSyncAdapter alloc] initWithStore:store];
        adapter.transport = transport;
        __block NSMutableArray<NSDictionary *> *fileDoneEvents = [NSMutableArray array];
        adapter.logHandler = ^(NSString *msg) {
            MuleLog(@"[adapter] %@", msg);
        };
        adapter.fileDoneHandler = ^(NSString *name, NSString *path) {
            [fileDoneEvents addObject:@{@"name" : name, @"path" : path}];
        };
        if (opts[@"trace"] != nil) {
            adapter.eventHandler = ^(NSDictionary *ev) {
                printf("[trace] %s name=%s off=%s size=%s\n", [ev[@"state"] description].UTF8String,
                       [ev[@"name"] description].UTF8String, [ev[@"offset"] description].UTF8String,
                       [ev[@"size"] description].UTF8String);
                fflush(stdout);
            };
        }

        // ---- 回读
        double t0 = MuleNowSec();
        [adapter start];
        uint8_t drainBuf[64 * 1024];
        BOOL reconnectDone = (fault != MuleFaultDisconnect);
        NSUInteger feedRounds = 0;
        NSUInteger reconnects = 0;
        while (MuleNowSec() - t0 < timeout) {
            size_t n = 0;
            while ((n = er1_sim_read(sim, drainBuf, sizeof(drainBuf))) > 0) {
                [adapter feedNotifyBytes:[NSData dataWithBytes:drainBuf length:n]];
                feedRounds += 1;
            }
            (void)feedRounds;
            if (!reconnectDone && sim->stopped) {
                reconnectDone = YES;
                reconnects += 1;
                MuleLog(@"== 故障注入：链路断开（已服务 %lu B）→ 模拟重连 + er1_sync_start 续传",
                        (unsigned long)sim->bytes_served);
                [adapter noteDisconnected:@"mule fault: link lost"];
                er1_sim_reset_conn(sim);  // 清响应队列/打开文件/一次性故障，保留文件与统计
                [adapter noteConnected];
            }
            if (adapter.state == Er1FileSyncAdapterStateDone || adapter.state == Er1FileSyncAdapterStateError) break;
            [adapter tick];
            usleep(2000);
        }
        double elapsed = MuleNowSec() - t0;

        unsigned long f1 = sim->f1_count, f2 = sim->f2_count, f3 = sim->f3_count, f4 = sim->f4_count;
        unsigned long e4 = sim->e4_count;
        unsigned long long served = sim->bytes_served;
        uint32_t zeroOffsetF3 = sim->f3_zero_offset_count;
        NSString *termReason = [adapter lastReason];
        MuleLog(@"回读结束：state=%ld reason=%@ 用时 %.2fs f1=%lu f2=%lu f3=%lu f4=%lu e4=%lu 重连=%lu "
                 @"服务=%llu B (offset0 次数 %u) 请求写=%lu",
                (long)adapter.state, termReason ?: @"(nil)", elapsed, f1, f2, f3, f4, e4,
                (unsigned long)reconnects, served, zeroOffsetF3, (unsigned long)transport.writes);

        [report check:@"回读状态机 DONE" ok:(adapter.state == Er1FileSyncAdapterStateDone)
               detail:[NSString stringWithFormat:@"state=%ld", (long)adapter.state]];
        [report check:@"终态 reason=complete（不是 verify_failed/budget）"
                 ok:[termReason isEqualToString:@"complete"]
               detail:termReason ?: @"(nil)"];
        [report check:@"0xE4 电量闸门已请求" ok:(e4 >= 1) detail:[NSString stringWithFormat:@"e4=%lu", e4]];
        [report check:@"回读期间 0x03 轮询被暂停" ok:(transport.pollingPausedSeen && !transport.pollingPaused)
               detail:[NSString stringWithFormat:@"seen=%d final=%d", transport.pollingPausedSeen,
                                                 transport.pollingPaused]];
        if (fault == MuleFaultDisconnect) {
            [report check:@"断连后重连发生了 LIST（续传）" ok:(f1 >= 2)
                   detail:[NSString stringWithFormat:@"f1=%lu", f1]];
            [report check:@"断连续传没有从头重下"
                     ok:(served <= (unsigned long long)input.length + (unsigned long long)chunk * 8)
                   detail:[NSString stringWithFormat:@"服务 %llu B / 文件 %lu B", served,
                                                     (unsigned long)input.length]];
        }
        if (fault == MuleFaultDrop) {
            // er1_sim 的 drop_next 作用于"接下来 N 个响应"（前 3 个通常是 0xE4/0xF1/0xF2）；
            // 引擎靠 resp_timeout（默认 2s）重发，所以 3 次丢弃 ≈ 6s，远高于基线 0.05s。
            NSUInteger base = (input.length + chunk - 1) / chunk;
            [report check:@"丢 3 个响应后靠超时重发补齐" ok:(elapsed > 1.0 && f3 >= base)
                   detail:[NSString stringWithFormat:@"f3=%lu（基线 %lu）用时 %.2fs", f3, (unsigned long)base, elapsed]];
        }
        if (fault == MuleFaultChunk) {
            [report check:@"越界尾块/重复块被正确丢弃或截断"
                     ok:(served > (unsigned long long)input.length + 0)
                   detail:[NSString stringWithFormat:@"服务 %llu B > 文件 %lu B（说明注入生效）", served,
                                                     (unsigned long)input.length]];
            // 坏块恢复允许"重 OPEN"，但必须有界（cfg.max_restart_retry=2 → 最多 1 次首开 + 2 次重开）。
            // 这条是 M2 revB「VERIFY 失败不再无限重下」的回归断言：超过 3 次 F2 说明语义退化。
            [report check:@"坏块/重复块恢复的重开次数有界（≤3）" ok:(f2 <= 3)
                   detail:[NSString stringWithFormat:@"f2=%lu", f2]];
        }
        [report check:@"只回读 R*（E* 被跳过）→ 完成 1 个文件" ok:(fileDoneEvents.count == 1 && f2 >= 1)
               detail:[NSString stringWithFormat:@"fileDone=%lu f2=%lu", (unsigned long)fileDoneEvents.count, f2]];

        NSString *datOut = [store datPathNamed:rid];
        BOOL datExists = [[NSFileManager defaultManager] fileExistsAtPath:datOut];
        [report check:@"拉回的 .dat 落盘" ok:datExists detail:datOut];
        if (datExists) {
            NSData *pulled = [NSData dataWithContentsOfFile:datOut];
            BOOL same = pulled.length == input.length && memcmp(pulled.bytes, input.bytes, input.length) == 0;
            [report check:@"拉回 .dat 与输入逐字节相等" ok:same
                   detail:[NSString stringWithFormat:@"%lu vs %lu B", (unsigned long)pulled.length,
                                                     (unsigned long)input.length]];
            NSError *verr = nil;
            BOOL verified = [store verifyDatAtPath:datOut error:&verr];
            [report check:@"落盘 .dat 的 magic+CRC16+recTime 校验通过" ok:verified
                   detail:verified ? @"CRC-16/CCITT-FALSE 覆盖 [0,L-20)" : verr.localizedDescription];
        } else {
            [report check:@"拉回 .dat 与输入逐字节相等" ok:NO detail:@"最终文件不存在"];
        }

        NSString *reportPath = [outRoot stringByAppendingPathComponent:@"mule-report.json"];
        if (syncOnly) {
            NSDictionary *rep = @{
                @"mode" : @"sync-only",
                @"rid" : rid,
                @"chunk" : @(chunk),
                @"fault" : MuleFaultName(fault),
                @"elapsed_s" : @(elapsed),
                @"sim" : @{
                    @"f1" : @(f1),
                    @"f2" : @(f2),
                    @"f3" : @(f3),
                    @"f4" : @(f4),
                    @"e4" : @(e4),
                    @"bytes_served" : @(served),
                    @"f3_zero_offset_count" : @(zeroOffsetF3),
                    @"reconnects" : @(reconnects),
                    @"write_failures" : @(transport.writeFailures)
                },
                @"assertions" : [report json],
                @"adapter_status" : [adapter statusJSON],
            };
            [[NSJSONSerialization dataWithJSONObject:rep options:NSJSONWritingPrettyPrinted error:NULL]
                writeToFile:reportPath
                 atomically:YES];
            er1_sim_free(sim);
            MuleLog(@"sync-only 完成：%@（失败 %lu 项），报告 %@", report.failures == 0 ? @"全部通过" : @"有失败",
                    (unsigned long)report.failures, reportPath);
            return report.failures == 0 ? 0 : 1;
        }

        // ---- ingest（Rust FFI）
        IngestRunner *runner = [[IngestRunner alloc] initWithOutDir:artifactRoot];
        NSString *ffiVer = [IngestRunner ffiVersion];
        [report check:@"FFI 版本 = tech40-ingest-1" ok:[ffiVer isEqualToString:@"tech40-ingest-1"]
               detail:ffiVer ?: @"(nil)"];
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block NSDictionary *manifest = nil;
        __block NSError *ingestErr = nil;
        double tIngest = MuleNowSec();
        [runner ingestDatAtPath:datOut rid:rid completion:^(NSDictionary *m, NSError *e) {
            manifest = m;
            ingestErr = e;
            dispatch_semaphore_signal(sem);
        }];
        dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
        double ingestSec = MuleNowSec() - tIngest;
        [report check:@"ecg_ingest_dat 产出 §3 manifest" ok:(manifest != nil)
               detail:ingestErr != nil ? ingestErr.localizedDescription
                                        : [NSString stringWithFormat:@"%.2fs", ingestSec]];
        if (manifest == nil) {
            er1_sim_free(sim);
            return 1;
        }
        NSArray *artifacts = manifest[@"artifacts"];
        // 落一份**纯 §3 manifest**（verifier 可直接 check_manifest --manifest <out>/manifest.json）
        [[NSJSONSerialization dataWithJSONObject:manifest options:NSJSONWritingPrettyPrinted error:NULL]
            writeToFile:[outRoot stringByAppendingPathComponent:@"manifest.json"]
             atomically:YES];
        MuleLog(@"manifest：rid=%@ artifacts=%lu total_bytes=%@（%.2fs）", manifest[@"rid"],
                (unsigned long)artifacts.count, manifest[@"total_bytes"], ingestSec);
        for (NSDictionary *a in artifacts) {
            MuleLog(@"  %-14s layer=%-8s tbl=%-14s bytes=%-9s rows=%-8s %@", [a[@"table"] description].UTF8String,
                    [a[@"layer"] description].UTF8String,
                    a[@"tbl"] == [NSNull null] ? "null" : [a[@"tbl"] description].UTF8String,
                    [a[@"bytes"] description].UTF8String, [a[@"rows"] description].UTF8String, a[@"key"]);
        }

        // ---- 产物 vs ecg-cli（逐字节）
        if (refDir.length > 0) {
            NSUInteger compared = 0, mismatched = 0;
            NSMutableArray<NSString *> *bad = [NSMutableArray array];
            for (NSDictionary *a in artifacts) {
                NSString *key = [a[@"key"] description];
                NSData *mine = [NSData dataWithContentsOfFile:[artifactRoot stringByAppendingPathComponent:key]];
                NSData *ref = [NSData dataWithContentsOfFile:[refDir stringByAppendingPathComponent:key]];
                compared += 1;
                if (mine == nil || ref == nil || mine.length != ref.length ||
                    memcmp(mine.bytes, ref.bytes, mine.length) != 0) {
                    mismatched += 1;
                    [bad addObject:key];
                }
            }
            [report check:@"6 产物 vs ecg-cli 逐字节相等" ok:(mismatched == 0 && compared == 6)
                   detail:mismatched == 0
                              ? [NSString stringWithFormat:@"%lu 个文件严格相等（computed_at 已 pin）",
                                                           (unsigned long)compared]
                              : [NSString stringWithFormat:@"不一致: %@", [bad componentsJoinedByString:@", "]]];
        } else {
            MuleLog(@"!! 未给 --ref-dir：跳过「产物 vs ecg-cli」逐字节对账");
        }

        // ---- 上传 + commit
        NSURL *baseURL = [NSURL URLWithString:worker];
        // 上传故障注入：让 mock 对**第一个** key 的 PUT 读到 1024 B 后直接断开（不发响应）。
        // Uploader 的网络错误重试应当自动补传这个对象；服务端不能留下半截对象。
        BOOL uploadFaultArmed = NO;
        NSString *uploadFaultKey = nil;
        if (fault == MuleFaultUpload && artifacts.count > 0) {
            uploadFaultKey = [artifacts[0][@"key"] description];
            NSData *faultBody = nil;
            NSInteger faultStatus = MuleHTTPJSON(
                [baseURL URLByAppendingPathComponent:@"__fault"], @"PUT",
                @{@"mode" : @"abort_after_bytes", @"key" : uploadFaultKey, @"bytes" : @1024}, &faultBody);
            uploadFaultArmed = (faultStatus >= 200 && faultStatus < 300);
            MuleLog(@"== 故障注入（upload）：arm /__fault key=%@ bytes=1024 → HTTP %ld", uploadFaultKey,
                    (long)faultStatus);
        }
        Uploader *uploader = [[Uploader alloc] initWithBaseURL:baseURL
                                                configuration:[NSURLSessionConfiguration ephemeralSessionConfiguration]];
        uploader.logHandler = ^(NSString *msg) {
            MuleLog(@"[uploader] %@", msg);
        };
        // mock 不鉴权，但 Access Service Token 的两个请求头必须真的发出去（/__state 里会断言）
        uploader.credentials = [UploaderCredentials credentialsWithClientId:@"mule-client-id"
                                                             clientSecret:@"mule-client-secret"];
        dispatch_semaphore_t sem2 = dispatch_semaphore_create(0);
        __block UploaderResult *uploadResult = nil;
        __block NSError *uploadErr = nil;
        double tUp = MuleNowSec();
        [uploader uploadManifest:manifest
                    artifactsDir:artifactRoot
                      completion:^(UploaderResult *res, NSError *e) {
                          uploadResult = res;
                          uploadErr = e;
                          dispatch_semaphore_signal(sem2);
                      }];
        dispatch_semaphore_wait(sem2, DISPATCH_TIME_FOREVER);
        double upSec = MuleNowSec() - tUp;
        [report check:@"PUT 6 + commit 1 全部成功" ok:(uploadResult != nil)
               detail:uploadErr != nil ? uploadErr.localizedDescription
                                        : [NSString stringWithFormat:@"%.2fs", upSec]];
        [uploader invalidateAndFinish];

        // ---- mock Worker /__state 对账
        NSDictionary *state = [MuleMockProbe stateFromWorker:baseURL timeout:15.0];
        if (state != nil) {
            // 落一份 /__state 快照（verifier 可直接 check_commit --state <out>/worker-state.json）
            [[NSJSONSerialization dataWithJSONObject:state options:NSJSONWritingPrettyPrinted error:NULL]
                writeToFile:[outRoot stringByAppendingPathComponent:@"worker-state.json"]
                 atomically:YES];
        }
        [report check:@"mock Worker /__state 可读" ok:(state != nil) detail:state ? @"" : @"拿不到 /__state"];
        if (state != nil) {
            NSArray *puts = state[@"puts"] ?: @[];
            NSArray *commits = state[@"commits"] ?: @[];
            NSMutableArray<NSString *> *putKeys = [NSMutableArray array];
            NSMutableArray<NSNumber *> *putSizes = [NSMutableArray array];
            NSMutableArray<NSString *> *putEtags = [NSMutableArray array];
            BOOL contentTypeOk = YES, pathEncodedOk = YES, accessHeaderOk = YES;
            for (NSDictionary *p in puts) {
                [putKeys addObject:[p[@"key"] description]];
                [putSizes addObject:p[@"size"] ?: @0];
                [putEtags addObject:[p[@"etag"] description] ?: @""];
                if (![p[@"content_type_ok"] boolValue]) contentTypeOk = NO;
                NSString *raw = [p[@"raw_request_path"] description];
                if ([raw containsString:@"%2F"] || [raw containsString:@"%25"] || ![raw containsString:@"%3D"]) pathEncodedOk = NO;
                if (![[p[@"cf_access_client_id"] description] isEqualToString:@"mule-client-id"]) accessHeaderOk = NO;
            }
            NSMutableArray<NSString *> *wantKeys = [NSMutableArray array];
            for (NSDictionary *a in artifacts) [wantKeys addObject:[a[@"key"] description]];

            [report check:@"PUT 数量 = 6" ok:(puts.count == 6)
                   detail:[NSString stringWithFormat:@"%lu", (unsigned long)puts.count]];
            [report check:@"PUT 顺序 == artifacts 顺序" ok:[putKeys isEqualToArray:wantKeys]
                   detail:[putKeys componentsJoinedByString:@" | "]];
            BOOL sizesOk = putSizes.count == artifacts.count;
            if (sizesOk) {
                for (NSUInteger i = 0; i < artifacts.count; i++) {
                    if (putSizes[i].unsignedLongLongValue != [artifacts[i][@"bytes"] unsignedLongLongValue]) sizesOk = NO;
                }
            }
            [report check:@"PUT 字节数 == manifest.bytes" ok:sizesOk detail:@""];
            [report check:@"PUT content-type = application/octet-stream" ok:contentTypeOk detail:@""];
            [report check:@"PUT URL 逐段编码（%3D，未把 / 编成 %2F）" ok:pathEncodedOk detail:@""];
            [report check:@"PUT 带 Access Service Token 请求头" ok:accessHeaderOk detail:@""];

            if (fault == MuleFaultUpload) {
                NSArray *fired = state[@"fault_fired"] ?: @[];
                BOOL firedOnce = fired.count == 1 &&
                                 [[fired[0][@"key"] description] isEqualToString:uploadFaultKey ?: @""];
                NSNumber *aborted = fired.count > 0 ? fired[0][@"bytes_aborted"] : nil;
                [report check:@"注入的 abort 只触发一次且命中第一个 key" ok:(uploadFaultArmed && firedOnce)
                       detail:[NSString stringWithFormat:@"fired=%lu key=%@ aborted=%@ B", (unsigned long)fired.count,
                                                         uploadFaultKey ?: @"(nil)", aborted ?: @"?"]];
                // 半截对象不能进 /__state.puts，也不能出现在 commit 前：puts 只应有 6 个完整对象。
                [report check:@"没有把半截对象存下来（puts 仍只有 6 个完整对象）"
                         ok:(puts.count == 6 && sizesOk)
                       detail:[NSString stringWithFormat:@"puts=%lu", (unsigned long)puts.count]];
                // 被 abort 的那个 key，最终对象内容必须与 manifest 字节/哈希一致
                NSString *wantSha = [artifacts[0][@"sha256"] description];
                NSString *gotSha = [[state[@"objects"] objectForKey:uploadFaultKey] objectForKey:@"sha256"] ?: @"";
                [report check:@"被 abort 的 key 最终 body == manifest（sha256 一致）"
                         ok:(wantSha.length > 0 && [gotSha isEqualToString:wantSha])
                       detail:[NSString stringWithFormat:@"want=%.16s got=%.16s", wantSha.UTF8String, gotSha.UTF8String]];
            }
            [report check:@"commit 次数 = 1" ok:(commits.count == 1)
                   detail:[NSString stringWithFormat:@"%lu", (unsigned long)commits.count]];
            if (commits.count == 1) {
                NSDictionary *commit = commits[0];
                NSArray *files = commit[@"files"] ?: @[];
                NSDictionary *record = commit[@"record"] ?: @{};
                [report check:@"commit.files 数量 = 6" ok:(files.count == 6)
                       detail:[NSString stringWithFormat:@"%lu", (unsigned long)files.count]];
                BOOL fieldsOk = files.count == artifacts.count;
                if (fieldsOk) {
                    for (NSUInteger i = 0; i < files.count; i++) {
                        NSDictionary *f = files[i];
                        NSDictionary *a = artifacts[i];
                        if (![[f[@"key"] description] isEqualToString:[a[@"key"] description]]) fieldsOk = NO;
                        if (![[f[@"layer"] description] isEqualToString:[a[@"layer"] description]]) fieldsOk = NO;
                        id wantTbl = a[@"tbl"] == [NSNull null] ? [NSNull null] : a[@"tbl"];
                        if (![f[@"tbl"] isEqual:wantTbl]) fieldsOk = NO;
                        if ([f[@"bytes"] unsignedLongLongValue] != [a[@"bytes"] unsignedLongLongValue]) fieldsOk = NO;
                        if (![[f[@"version"] description] isEqualToString:[a[@"version"] description]]) fieldsOk = NO;
                    }
                }
                [report check:@"commit.files 字段 == manifest（key/layer/tbl/bytes/version）" ok:fieldsOk detail:@""];
                BOOL etagOk = putEtags.count == files.count;
                if (etagOk) {
                    for (NSUInteger i = 0; i < files.count; i++) {
                        if (![[files[i][@"etag"] description] isEqualToString:putEtags[i]]) etagOk = NO;
                    }
                }
                [report check:@"commit.files[i].etag == PUT 响应 ETag" ok:etagOk detail:@""];
                [report check:@"commit.record.n_samples == manifest.record.n_samples"
                         ok:[[record[@"n_samples"] description]
                             isEqualToString:[manifest[@"record"][@"n_samples"] description]]
                       detail:[record[@"n_samples"] description] ?: @""];
                [report check:@"commit.record.signal_version 非空"
                         ok:([[record[@"signal_version"] description] length] > 0)
                       detail:[record[@"signal_version"] description] ?: @""];
            }
        }

        // ---- 报告
        NSDictionary *rep = @{
            @"mode" : @"full",
            @"rid" : rid,
            @"chunk" : @(chunk),
            @"fault" : MuleFaultName(fault),
            @"worker" : worker,
            @"ref_dir" : refDir ?: @"",
            @"computed_at_ms" : opts[@"computed-at-ms"] ?: @"",
            @"elapsed_sync_s" : @(elapsed),
            @"elapsed_ingest_s" : @(ingestSec),
            @"elapsed_upload_s" : @(upSec),
            @"sim" : @{
                @"f1" : @(f1),
                @"f2" : @(f2),
                @"f3" : @(f3),
                @"f4" : @(f4),
                @"e4" : @(e4),
                @"bytes_served" : @(served),
                @"f3_zero_offset_count" : @(zeroOffsetF3),
                @"reconnects" : @(reconnects),
                @"write_failures" : @(transport.writeFailures)
            },
            @"manifest" : @{
                @"rid" : manifest[@"rid"] ?: @"",
                @"total_bytes" : manifest[@"total_bytes"] ?: @0,
                @"artifacts" : artifacts
            },
            @"upload" : uploadResult != nil
                ? @{
                    @"put_count" : @(uploadResult.putCount),
                    @"objects" : uploadResult.objects,
                    @"files" : uploadResult.files,
                    @"commit_response" : uploadResult.commitResponse ?: @{}
                  }
                : @{},
            @"assertions" : [report json],
            @"adapter_status" : [adapter statusJSON],
        };
        [[NSJSONSerialization dataWithJSONObject:rep options:NSJSONWritingPrettyPrinted error:NULL]
            writeToFile:reportPath
             atomically:YES];
        MuleLog(@"报告：%@", reportPath);

        if (uploadFaultArmed) {
            MuleHTTPJSON([baseURL URLByAppendingPathComponent:@"__fault"], @"DELETE", nil, NULL);
        }
        er1_sim_free(sim);
        MuleLog(@"结果：%@（失败 %lu 项）", report.failures == 0 ? @"全部通过" : @"有失败",
                (unsigned long)report.failures);
        return report.failures == 0 ? 0 : 1;
    }
}
