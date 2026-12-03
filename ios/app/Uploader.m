/* Uploader.m —— 见 Uploader.h。上传契约 = cf/web/src/{upload,api}.ts，逐字段对齐。 */

#import "Uploader.h"
#import "SyncStore.h"  /* 只为 uploaded.json 打「排除备份」标记 */

#import <Security/Security.h>
#import <TargetConditionals.h>

#include <errno.h>
#include <sys/stat.h>
#include <unistd.h>

NSString *const UploaderErrorDomain = @"Uploader";

// Keychain：service 固定，account 区分两个请求头。名字里带 app id，避免与别的 App 撞。
static NSString *const kKeychainService = @"com.mgt.er1rrbridge.access-service-token";
static NSString *const kKeychainAccountClientId = @"client-id";
static NSString *const kKeychainAccountClientSecret = @"client-secret";

// ---------------------------------------------------------------- 后台会话事件（AppDelegate 转发）

/** 存活的 Uploader（弱引用：App 侧可能随时重建）。 */
static NSHashTable *UploaderLiveInstances(void) {
    static NSHashTable *table;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        table = [NSHashTable weakObjectsHashTable];
    });
    return table;
}
/** identifier → 待消费的后台完成回调（已包成单次闭包）。 */
static NSMutableDictionary<NSString *, void (^)(void)> *UploaderPendingBgHandlers(void) {
    static NSMutableDictionary *dict;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        dict = [NSMutableDictionary dictionary];
    });
    return dict;
}
static NSObject *UploaderBgHandlersLock(void) {
    static NSObject *lock;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        lock = [[NSObject alloc] init];
    });
    return lock;
}

static NSError *UploaderError(UploaderErrorCode code, NSString *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    NSString *msg = [[NSString alloc] initWithFormat:fmt arguments:ap];
    va_end(ap);
    return [NSError errorWithDomain:UploaderErrorDomain
                               code:code
                           userInfo:@{NSLocalizedDescriptionKey : msg ?: @"Uploader 错误"}];
}

/** encodeURIComponent 的等价字符集（unreserved）。逐段编码、保留 `/` 分隔。 */
static NSCharacterSet *UploaderUnreservedSet(void) {
    static NSCharacterSet *set;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        set = [NSCharacterSet characterSetWithCharactersInString:
                                @"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"];
    });
    return set;
}

static NSString *UploaderEncodeSegment(NSString *segment) {
    NSString *enc = [segment stringByAddingPercentEncodingWithAllowedCharacters:UploaderUnreservedSet()];
    return enc ?: segment;
}

/** cf/web: `key.split('/').map(encodeURIComponent).join('/')` */
static NSString *UploaderEncodeKeyPath(NSString *key) {
    NSMutableArray<NSString *> *parts = [NSMutableArray array];
    for (NSString *seg in [key componentsSeparatedByString:@"/"]) {
        [parts addObject:UploaderEncodeSegment(seg)];
    }
    return [parts componentsJoinedByString:@"/"];
}

/** 去掉 `W/` 与引号；R2 的 httpEtag 带引号，JSON body 里的 etag 不带。 */
static NSString *UploaderNormalizeETag(NSString *raw) {
    if (raw.length == 0) return nil;
    NSString *s = [raw stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if ([s hasPrefix:@"W/"] || [s hasPrefix:@"w/"]) s = [s substringFromIndex:2];
    if (s.length >= 2 && [s hasPrefix:@"\""] && [s hasSuffix:@"\""]) {
        s = [s substringWithRange:NSMakeRange(1, s.length - 2)];
    }
    return s.length > 0 ? s : nil;
}

static NSString *UploaderLayerOfTable(NSString *table) {
    if ([table isEqualToString:@"signal"]) return @"signal";
    if ([table isEqualToString:@"events"]) return @"events";
    return @"metrics";
}

static BOOL UploaderIsNull(id v) {
    return v == nil || v == [NSNull null];
}

static id UploaderJSONValue(id v) {
    return v == nil ? [NSNull null] : v;
}

#pragma mark - 凭据

@implementation UploaderCredentials

+ (instancetype)credentialsWithClientId:(NSString *)clientId clientSecret:(NSString *)clientSecret {
    UploaderCredentials *c = [[UploaderCredentials alloc] init];
    c.clientId = clientId;
    c.clientSecret = clientSecret;
    return c;
}

@end

@implementation UploaderCredentials (Keychain)

+ (nullable instancetype)loadFromKeychainWithError:(NSError **)error {
    NSString *cid = nil;
    NSString *secret = nil;
    BOOL gotId = [self _readAccount:kKeychainAccountClientId value:&cid error:error];
    if (!gotId && error != NULL && *error != nil) return nil;
    BOOL gotSecret = [self _readAccount:kKeychainAccountClientSecret value:&secret error:error];
    if (!gotSecret && error != NULL && *error != nil) return nil;
    if (cid.length == 0 || secret.length == 0) {
        if (error) *error = UploaderError(UploaderErrorKeychain, @"Keychain 里没有 Access Service Token（先在设置页填一次）");
        return nil;
    }
    return [UploaderCredentials credentialsWithClientId:cid clientSecret:secret];
}

+ (BOOL)_readAccount:(NSString *)account value:(NSString **)out error:(NSError **)error {
    NSDictionary *query = @{
        (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService : kKeychainService,
        (__bridge id)kSecAttrAccount : account,
        (__bridge id)kSecReturnData : @YES,
        (__bridge id)kSecMatchLimit : (__bridge id)kSecMatchLimitOne,
    };
    CFTypeRef result = NULL;
    OSStatus st = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
    if (st == errSecItemNotFound) {
        *out = nil;
        return NO;  // 没配置不算错误，交给上层判断
    }
    if (st != errSecSuccess) {
        if (error) *error = UploaderError(UploaderErrorKeychain, @"Keychain 读 %@ 失败（OSStatus=%d）", account, (int)st);
        return NO;
    }
    NSData *data = (__bridge_transfer NSData *)result;
    *out = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    return *out != nil;
}

- (BOOL)saveToKeychainWithError:(NSError **)error {
    if (self.clientId.length == 0 || self.clientSecret.length == 0) {
        if (error) *error = UploaderError(UploaderErrorKeychain, @"clientId/clientSecret 不能为空");
        return NO;
    }
    return [[self class] _writeAccount:kKeychainAccountClientId value:self.clientId error:error] &&
           [[self class] _writeAccount:kKeychainAccountClientSecret value:self.clientSecret error:error];
}

+ (BOOL)_writeAccount:(NSString *)account value:(NSString *)value error:(NSError **)error {
    // 先删后加：SecItemAdd 撞 duplicate 是常见错误，删掉重写最简单且幂等。
    NSDictionary *del = @{
        (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService : kKeychainService,
        (__bridge id)kSecAttrAccount : account,
    };
    OSStatus delSt = SecItemDelete((__bridge CFDictionaryRef)del);
    if (delSt != errSecSuccess && delSt != errSecItemNotFound) {
        if (error) *error = UploaderError(UploaderErrorKeychain, @"Keychain 删除旧 %@ 失败（OSStatus=%d）", account, (int)delSt);
        return NO;
    }
    NSMutableDictionary *add = [@{
        (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService : kKeychainService,
        (__bridge id)kSecAttrAccount : account,
        (__bridge id)kSecValueData : [value dataUsingEncoding:NSUTF8StringEncoding],
    } mutableCopy];
#if TARGET_OS_IPHONE
    // 后台（设备解锁过一次之后）也要能读；见 Uploader.h 说明。
    add[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleAfterFirstUnlock;
#endif
    OSStatus st = SecItemAdd((__bridge CFDictionaryRef)add, NULL);
    if (st != errSecSuccess) {
        if (error) *error = UploaderError(UploaderErrorKeychain, @"Keychain 写 %@ 失败（OSStatus=%d）", account, (int)st);
        return NO;
    }
    return YES;
}

+ (BOOL)deleteFromKeychainWithError:(NSError **)error {
    BOOL ok = YES;
    for (NSString *account in @[ kKeychainAccountClientId, kKeychainAccountClientSecret ]) {
        NSDictionary *del = @{
            (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService : kKeychainService,
            (__bridge id)kSecAttrAccount : account,
        };
        OSStatus st = SecItemDelete((__bridge CFDictionaryRef)del);
        if (st != errSecSuccess && st != errSecItemNotFound) {
            ok = NO;
            if (error) *error = UploaderError(UploaderErrorKeychain, @"Keychain 删除 %@ 失败（OSStatus=%d）", account, (int)st);
        }
    }
    return ok;
}
// ---------------------------------------------------------------- 一次性导入（真机零改码入口）

/** 把文件权限收紧到 0600，并在 iOS 上设文件保护属性。 */
static BOOL UploaderHardenSecretFile(NSString *path) {
    if (chmod(path.fileSystemRepresentation, 0600) != 0) {
        return NO;
    }
#if TARGET_OS_IPHONE
    [[NSFileManager defaultManager]
        setAttributes:@{NSFileProtectionKey : NSFileProtectionCompleteUntilFirstUserAuthentication}
         ofItemAtPath:path
                error:NULL];
#endif
    return YES;
}

+ (nullable instancetype)loadOrImportOnceFromDirectory:(NSString *)rootDir
                                                source:(NSString *_Nullable *_Nullable)sourceOut
                                                 error:(NSError **)error {
    if (sourceOut) *sourceOut = nil;

    // 1) Keychain（正常路径）
    NSError *kcErr = nil;
    UploaderCredentials *cred = [self loadFromKeychainWithError:&kcErr];
    if (cred != nil) {
        if (sourceOut) *sourceOut = @"keychain";
        return cred;
    }
    if (kcErr != nil) {
        // Keychain 读取本身失败（不是"没配置"）：记下来但继续尝试导入
        if (error) *error = kcErr;
    }

    // 2) 环境变量：**只编进 DEBUG 构建**（Release 里这段代码不存在，只有 Keychain /
    //    service-token.json 两条路）。日志只写"来源=env"，绝不打印 id/secret 的值。
#if DEBUG
    NSDictionary<NSString *, NSString *> *env = [NSProcessInfo processInfo].environment;
    NSString *envId = env[@"ER1_ACCESS_CLIENT_ID"];
    NSString *envSecret = env[@"ER1_ACCESS_CLIENT_SECRET"];
    if (envId.length > 0 && envSecret.length > 0) {
        UploaderCredentials *c = [UploaderCredentials credentialsWithClientId:envId clientSecret:envSecret];
        NSError *saveErr = nil;
        if (![c saveToKeychainWithError:&saveErr]) {
            // 存不进 Keychain 也先用（本次会话可用）；来源照实标出来
            if (sourceOut) *sourceOut = @"env(未写入 Keychain)";
            return c;
        }
        if (sourceOut) *sourceOut = @"env";
        return c;
    }
#endif

    // 3) <rootDir>/service-token.json 一次性导入
    if (rootDir.length > 0) {
        NSString *path = [rootDir stringByAppendingPathComponent:@"service-token.json"];
        struct stat st;
        if (stat(path.fileSystemRepresentation, &st) == 0) {
            if (!S_ISREG(st.st_mode) || st.st_size <= 0 || st.st_size > 4096) {
                if (error) {
                    *error = UploaderError(UploaderErrorKeychain,
                                           @"service-token.json 必须是普通文件且 ≤4096 B（实际 %lld B）",
                                           (long long)st.st_size);
                }
                return nil;
            }
            // 权限收紧到 0600（更宽就改；改不动则拒绝读，避免把 token 读成"已知不安全"状态）
            if ((st.st_mode & 077) != 0) {
                if (!UploaderHardenSecretFile(path)) {
                    if (error) {
                        *error = UploaderError(UploaderErrorKeychain,
                                               @"service-token.json 权限不是 0600 且 chmod 失败（errno=%d）", errno);
                    }
                    return nil;
                }
            }
            NSData *data = [NSData dataWithContentsOfFile:path options:0 error:NULL];
            id json = data.length > 0 ? [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL] : nil;
            if (![json isKindOfClass:[NSDictionary class]]) {
                if (error) *error = UploaderError(UploaderErrorKeychain, @"service-token.json 不是合法 JSON 对象");
                return nil;
            }
            NSDictionary *d = (NSDictionary *)json;
            NSString *cid = d[@"client_id"] ?: d[@"clientId"] ?: d[@"CF-Access-Client-Id"];
            NSString *secret = d[@"client_secret"] ?: d[@"clientSecret"] ?: d[@"CF-Access-Client-Secret"];
            if (![cid isKindOfClass:[NSString class]] || ![secret isKindOfClass:[NSString class]] ||
                cid.length == 0 || secret.length == 0) {
                if (error) {
                    *error = UploaderError(UploaderErrorKeychain,
                                           @"service-token.json 缺 client_id/client_secret（或不是字符串）");
                }
                return nil;
            }
            UploaderCredentials *c = [UploaderCredentials credentialsWithClientId:cid clientSecret:secret];
            NSError *saveErr = nil;
            BOOL saved = [c saveToKeychainWithError:&saveErr];
            if (saved) {
                // 明文文件用完即删（token 只留在 Keychain）
                [[NSFileManager defaultManager] removeItemAtPath:path error:NULL];
                if (sourceOut) *sourceOut = @"service-token.json（已写入 Keychain 并删除明文文件）";
            } else {
                // 写不进 Keychain：本次会话仍可用，但明文文件保留（下次还能再导）
                if (sourceOut) *sourceOut = @"service-token.json（写入 Keychain 失败，明文文件保留）";
            }
            return c;
        }
    }

    if (error) {
        *error = UploaderError(UploaderErrorKeychain,
                               @"没有 Access Service Token：Keychain 为空、无环境变量、也没有 %@/service-token.json",
                               rootDir.length > 0 ? rootDir : @"<Documents>/er1sync");
    }
    return nil;
}

@end

#pragma mark - 结果

@implementation UploaderResult

- (instancetype)init {
    self = [super init];
    if (self) {
        _objects = @[];
        _files = @[];
    }
    return self;
}

@end

#pragma mark - Uploader

@interface Uploader () <NSURLSessionDataDelegate>
@property (nonatomic, strong) NSURL *baseURL;
@property (nonatomic, strong) NSURLSession *session;
@property (nonatomic, strong) NSOperationQueue *delegateQueue;
/** 内部串行域：所有上传流程状态机都在这条队列上跑。 */
@property (nonatomic, strong) dispatch_queue_t workQueue;
/** taskIdentifier → 完成回调（在 workQueue 上调用）。 */
@property (nonatomic, strong) NSMutableDictionary<NSNumber *, void (^)(NSData *, NSURLResponse *, NSError *)> *handlers;
@property (nonatomic, strong) NSMutableDictionary<NSNumber *, NSMutableData *> *buffers;
@property (nonatomic, assign) BOOL invalidated;
@end

@implementation Uploader

+ (NSURLSessionConfiguration *)backgroundSessionConfigurationWithIdentifier:(NSString *)identifier {
    return [NSURLSessionConfiguration backgroundSessionConfigurationWithIdentifier:identifier];
}

- (instancetype)initWithBaseURL:(NSURL *)baseURL configuration:(nullable NSURLSessionConfiguration *)config {
    self = [super init];
    if (self) {
        _baseURL = baseURL;
        _maxAttempts = 3;
        _retryDelays = @[ @0.5, @1.0, @2.0 ];
        _handlers = [NSMutableDictionary dictionary];
        _buffers = [NSMutableDictionary dictionary];
        _workQueue = dispatch_queue_create("er1.uploader", DISPATCH_QUEUE_SERIAL);
        _delegateQueue = [[NSOperationQueue alloc] init];
        _delegateQueue.maxConcurrentOperationCount = 1;
        _delegateQueue.name = @"er1.uploader.delegate";
        NSURLSessionConfiguration *cfg = config ?: [NSURLSessionConfiguration ephemeralSessionConfiguration];
        // 凭据是我们自己加的请求头，别让系统再弹 CFNetwork 的认证 UI
        cfg.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
        cfg.URLCache = nil;
        _session = [NSURLSession sessionWithConfiguration:cfg delegate:self delegateQueue:_delegateQueue];
        @synchronized(UploaderBgHandlersLock()) {
            [UploaderLiveInstances() addObject:self];
        }
    }
    return self;
}

+ (void)handleBackgroundSessionEventsForIdentifier:(NSString *)identifier
                                 completionHandler:(void (^)(void))completionHandler {
    if (completionHandler == nil) return;
    // 单次闭包：delegate 正常消费、或兜底超时，两条路径都只真正调用一次。
    __block BOOL called = NO;
    NSObject *lock = UploaderBgHandlersLock();
    void (^once)(void) = ^{
        @synchronized(lock) {
            if (called) return;
            called = YES;
        }
        completionHandler();
    };
    if (identifier.length == 0) {
        once();
        return;
    }
    BOOL haveLive = NO;
    @synchronized(lock) {
        for (Uploader *u in UploaderLiveInstances()) {
            NSString *ident = u.session.configuration.identifier;
            if (ident.length > 0 && [ident isEqualToString:identifier]) {
                haveLive = YES;
                break;
            }
        }
        if (haveLive) {
            UploaderPendingBgHandlers()[identifier] = once;
        }
    }
    if (!haveLive) {
        // 冷启动/没有存活会话：没有谁会来消费，立刻放行系统
        once();
        return;
    }
    // 兜底：会话僵住（或 identifier 配错）时 10s 后也要消费，避免系统降级后台唤醒
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(10.0 * NSEC_PER_SEC)),
                   dispatch_get_main_queue(), ^{
                       void (^pending)(void) = nil;
                       @synchronized(lock) {
                           pending = UploaderPendingBgHandlers()[identifier];
                           [UploaderPendingBgHandlers() removeObjectForKey:identifier];
                       }
                       if (pending != nil) pending();
                   });
}

- (void)invalidateAndFinish {
    dispatch_async(self.workQueue, ^{
        if (self.invalidated) return;
        self.invalidated = YES;
        [self.session finishTasksAndInvalidate];
    });
}

- (void)cancel {
    dispatch_async(self.workQueue, ^{
        if (self.invalidated) return;
        self.invalidated = YES;
        [self log:@"取消上传（中断在飞任务，已成功的对象留在断点里）"];
        [self.session invalidateAndCancel];
    });
}

- (void)log:(NSString *)fmt, ... {
    if (self.logHandler == nil) return;
    va_list ap;
    va_start(ap, fmt);
    NSString *msg = [[NSString alloc] initWithFormat:fmt arguments:ap];
    va_end(ap);
    self.logHandler(msg);
}

// ---------------------------------------------------------------- 低层请求（PUT / POST）

/** 发一个 upload-task（fromFile，后台会话也支持），拿到 (body, response, error)。 */
- (void)performUpload:(NSURLRequest *)request
              filePath:(NSString *)filePath
            completion:(void (^)(NSData *_Nullable data, NSURLResponse *_Nullable response, NSError *_Nullable error))completion {
    /* 防御：后台会话遇到 nil URL / 不存在的文件会抛 ObjC 异常（模拟器真路径崩溃栈即此），
       统一转成 NSError，交给上层重试/报错，不让进程 abort。 */
    if (request.URL == nil || filePath.length == 0 ||
        ![[NSFileManager defaultManager] fileExistsAtPath:filePath]) {
        completion(nil, nil, UploaderError(UploaderErrorIO,
                                           @"上传文件不存在或 URL 无效：%@", filePath ?: @"(nil)"));
        return;
    }
    NSURLSessionUploadTask *task = nil;
    @try {
        task = [self.session uploadTaskWithRequest:request fromFile:[NSURL fileURLWithPath:filePath]];
    } @catch (NSException *e) {
        completion(nil, nil, UploaderError(UploaderErrorIO, @"创建上传任务失败：%@", e.reason ?: e.name));
        return;
    }
    if (task == nil) {
        completion(nil, nil, UploaderError(UploaderErrorIO, @"创建上传任务失败（task=nil）"));
        return;
    }
    NSNumber *key = @(task.taskIdentifier);
    @synchronized(self.handlers) {
        self.handlers[key] = [completion copy];
        self.buffers[key] = [NSMutableData data];
    }
    [task resume];
}

- (void)URLSession:(NSURLSession *)session
              task:(NSURLSessionTask *)task
    didCompleteWithError:(nullable NSError *)error {
    NSNumber *key = @(task.taskIdentifier);
    void (^handler)(NSData *, NSURLResponse *, NSError *);
    NSData *body = nil;
    @synchronized(self.handlers) {
        handler = self.handlers[key];
        [self.handlers removeObjectForKey:key];
        NSMutableData *buf = self.buffers[key];
        [self.buffers removeObjectForKey:key];
        body = buf.length > 0 ? [buf copy] : [NSData data];
    }
    if (handler == nil) return;
    dispatch_async(self.workQueue, ^{
        handler(body, task.response, error);
    });
}

- (void)URLSession:(NSURLSession *)session
          dataTask:(NSURLSessionDataTask *)dataTask
    didReceiveData:(NSData *)data {
    NSNumber *key = @(dataTask.taskIdentifier);
    @synchronized(self.handlers) {
        NSMutableData *buf = self.buffers[key];
        if (buf != nil) [buf appendData:data];
    }
}

// 后台会话事件处理完毕：消费 AppDelegate 转进来的 completionHandler（必须且只能调一次）。
- (void)URLSessionDidFinishEventsForBackgroundURLSession:(NSURLSession *)session {
    NSString *ident = session.configuration.identifier ?: @"";
    void (^pending)(void) = nil;
    @synchronized(UploaderBgHandlersLock()) {
        pending = UploaderPendingBgHandlers()[ident];
        if (pending != nil) {
            [UploaderPendingBgHandlers() removeObjectForKey:ident];
        }
    }
    [self log:@"后台会话事件处理完毕（%@）%@", ident.length > 0 ? ident : @"(无 identifier)",
                pending != nil ? @"，已放行 completionHandler" : @""];
    if (pending != nil) pending();
}

/** 5xx / 429 / 网络错误可重试；4xx 直接失败（重试也不会变好）。 */
static BOOL UploaderRetryableStatus(NSInteger status) {
    return status == 408 || status == 425 || status == 429 || (status >= 500 && status <= 599);
}

/** 由"已编码"的相对路径拼 URL。
 *  不能用 URLByAppendingPathComponent：那会把 key 段里已编码的 `%3D` 再编码成 `%253D`
 *  （真实 Worker 会拿到 `record_id%3D...` 直接 400）。这里直接拼字符串。 */
- (nullable NSURL *)urlForEncodedPath:(NSString *)encodedPath {
    NSString *base = self.baseURL.absoluteString;
    if (base.length == 0) return nil;
    while ([base hasSuffix:@"/"]) base = [base substringToIndex:base.length - 1];
    NSString *full = [encodedPath hasPrefix:@"/"] ? [base stringByAppendingString:encodedPath]
                                                  : [base stringByAppendingFormat:@"/%@", encodedPath];
    return [NSURL URLWithString:full];
}

- (void)putObjectWithKey:(NSString *)key
                    path:(NSString *)filePath
              completion:(void (^)(NSString *_Nullable etag, NSError *_Nullable error))completion {
    [self attempt:1
              key:key
             path:filePath
       completion:completion];
}

- (void)attempt:(NSUInteger)attempt
            key:(NSString *)key
           path:(NSString *)filePath
     completion:(void (^)(NSString *_Nullable etag, NSError *_Nullable error))completion {
    NSURL *url = [self urlForEncodedPath:[NSString stringWithFormat:@"/api/obj/%@", UploaderEncodeKeyPath(key)]];
    if (url == nil) {
        completion(nil, UploaderError(UploaderErrorConfig, @"baseURL 非法: %@", self.baseURL));
        return;
    }
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.HTTPMethod = @"PUT";
    [req setValue:@"application/octet-stream" forHTTPHeaderField:@"Content-Type"];
    [self applyAuthHeaders:req];

    unsigned long long size = [[[NSFileManager defaultManager] attributesOfItemAtPath:filePath error:NULL][NSFileSize]
        unsignedLongLongValue];
    [self log:@"PUT %@ (%llu B) 尝试 %lu/%@", url.absoluteString, size, (unsigned long)attempt, @(self.maxAttempts)];

    [self performUpload:req
               filePath:filePath
             completion:^(NSData *data, NSURLResponse *response, NSError *error) {
                 if (error != nil) {
                     [self retryOrFail:attempt key:key path:filePath error:error retryable:YES completion:completion];
                     return;
                 }
                 NSHTTPURLResponse *http = [response isKindOfClass:[NSHTTPURLResponse class]] ? (NSHTTPURLResponse *)response : nil;
                 NSInteger status = http != nil ? http.statusCode : 0;
                 NSString *bodyText = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
                 if (status >= 200 && status < 300) {
                     NSString *etag = [self etagFromResponse:http body:data];
                     [self log:@"PUT %@ → %ld，ETag=%@", key, (long)status, etag ?: @"(无)"];
                     completion(etag, nil);
                     return;
                 }
                 // 复现 Worker 的错误形状 {ok:false,error,code}
                 NSError *httpErr = UploaderError(UploaderErrorPut, @"PUT %@ → HTTP %ld %@", key, (long)status,
                                                  [bodyText substringToIndex:MIN(bodyText.length, (NSUInteger)300)]);
                 [self retryOrFail:attempt key:key path:filePath error:httpErr retryable:UploaderRetryableStatus(status)
                        completion:completion];
             }];
}

- (NSString *_Nullable)etagFromResponse:(NSHTTPURLResponse *_Nullable)http body:(NSData *)body {
    // 1) 响应头（真实 Worker 不设，mock 会设；R2 原生 ETag 也是头）
    if (http != nil) {
        for (id rawKey in http.allHeaderFields) {
            if ([[rawKey description] caseInsensitiveCompare:@"ETag"] == NSOrderedSame) {
                NSString *e = UploaderNormalizeETag(http.allHeaderFields[rawKey]);
                if (e.length > 0) return e;
            }
        }
    }
    // 2) 退化：JSON body 的 etag 字段（真实 Worker：{ok:true,key,size,etag,...}）
    if (body.length > 0) {
        id json = [NSJSONSerialization JSONObjectWithData:body options:0 error:NULL];
        if ([json isKindOfClass:[NSDictionary class]]) {
            NSString *e = UploaderNormalizeETag([json[@"etag"] description]);
            if (e.length > 0 && ![e isEqualToString:@"<null>"]) return e;
        }
    }
    return nil;
}

- (void)retryOrFail:(NSUInteger)attempt
                key:(NSString *)key
               path:(NSString *)filePath
              error:(NSError *)error
          retryable:(BOOL)retryable
         completion:(void (^)(NSString *_Nullable etag, NSError *_Nullable error))completion {
    if (!retryable || attempt >= self.maxAttempts) {
        completion(nil, error);
        return;
    }
    NSTimeInterval delay = 0.5;
    if (attempt - 1 < self.retryDelays.count) delay = self.retryDelays[attempt - 1].doubleValue;
    [self log:@"%@ 失败（%@），%.1fs 后重试", key, error.localizedDescription, delay];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delay * NSEC_PER_SEC)), self.workQueue, ^{
        [self attempt:attempt + 1 key:key path:filePath completion:completion];
    });
}

- (void)applyAuthHeaders:(NSMutableURLRequest *)req {
    UploaderCredentials *cred = self.credentials;
    if (cred == nil) return;
    [req setValue:cred.clientId forHTTPHeaderField:@"CF-Access-Client-Id"];
    [req setValue:cred.clientSecret forHTTPHeaderField:@"CF-Access-Client-Secret"];
}

// ---------------------------------------------------------------- uploaded.json

- (NSString *)statePathForDir:(NSString *)dir {
    return self.uploadedStatePath.length > 0 ? self.uploadedStatePath :
                                                [dir stringByAppendingPathComponent:@"uploaded.json"];
}

- (NSMutableDictionary<NSString *, NSDictionary *> *)loadStateAtPath:(NSString *)path {
    NSData *data = [NSData dataWithContentsOfFile:path];
    if (data.length == 0) return [NSMutableDictionary dictionary];
    id json = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
    if (![json isKindOfClass:[NSDictionary class]]) return [NSMutableDictionary dictionary];
    NSMutableDictionary *out = [NSMutableDictionary dictionary];
    [(NSDictionary *)json enumerateKeysAndObjectsUsingBlock:^(id k, id v, BOOL *stop) {
        if ([k isKindOfClass:[NSString class]] && [v isKindOfClass:[NSDictionary class]]) out[k] = v;
    }];
    return out;
}

- (BOOL)saveState:(NSDictionary *)state atPath:(NSString *)path error:(NSError **)error {
    NSData *data = [NSJSONSerialization dataWithJSONObject:state options:NSJSONWritingPrettyPrinted error:error];
    if (data == nil) return NO;
    NSString *tmp = [path stringByAppendingString:@".tmp"];
    if (![data writeToFile:tmp options:NSDataWritingAtomic error:error]) return NO;
    if ([[NSFileManager defaultManager] fileExistsAtPath:path]) {
        [[NSFileManager defaultManager] removeItemAtPath:path error:NULL];
    }
    BOOL ok = [[NSFileManager defaultManager] moveItemAtPath:tmp toPath:path error:error];
    if (ok) [SyncStore excludeFromBackup:path error:NULL];  /* uploaded.json 是健康数据索引 */
    return ok;
}

// ---------------------------------------------------------------- 主流程

- (void)uploadManifest:(NSDictionary<NSString *, id> *)manifest
          artifactsDir:(NSString *)artifactsDir
            completion:(void (^)(UploaderResult *_Nullable, NSError *_Nullable))completion {
    dispatch_async(self.workQueue, ^{
        NSError *err = nil;
        NSString *rid = nil;
        NSDictionary *record = nil;
        NSArray *artifacts = nil;
        if (![self prepareManifest:manifest rid:&rid record:&record artifacts:&artifacts error:&err]) {
            if (completion) completion(nil, err);
            return;
        }
        NSString *statePath = [self statePathForDir:artifactsDir];
        __block NSMutableDictionary *state = [self loadStateAtPath:statePath];
        NSMutableArray<NSDictionary *> *files = [NSMutableArray array];
        NSMutableArray<NSDictionary *> *objects = [NSMutableArray array];
        __block NSUInteger putCount = 0;
        __block NSError *failure = nil;
        // 逐个对象串行上传：step 递归调度下一个。用 __weak + 局部强引用打破 block 自捕获
        // （否则 clang 报 -Warc-retain-cycles；这不是真环，但保持零警告更干净）。
        __block __weak void (^weakStep)(NSUInteger);
        __block void (^step)(NSUInteger);
        step = ^(NSUInteger idx) {
            void (^next)(NSUInteger) = weakStep;
            if (failure != nil) {
                if (completion) completion(nil, failure);
                return;
            }
            /* 「停止上传」：会话已被 cancel → 立刻收尾，不再排下一个对象
               （否则会在失效的 session 上连续创建任务，刷一串报错）。 */
            if (self.invalidated) {
                if (completion) {
                    completion(nil, UploaderError(UploaderErrorIO, @"上传已取消"));
                }
                return;
            }
            if (idx >= artifacts.count) {
                if (self.progressHandler != nil) {
                    self.progressHandler(artifacts.count, artifacts.count, @"");
                }
                [self commitRecord:record
                               rid:rid
                             files:files
                           objects:objects
                          putCount:putCount
                        completion:^(UploaderResult *res, NSError *commitErr) {
                            if (completion) completion(commitErr != nil ? nil : res, commitErr);
                        }];
                return;
            }
            NSDictionary *art = artifacts[idx];
            NSString *table = [art[@"table"] description];
            NSString *key = [art[@"key"] description];
            NSString *layer = [art[@"layer"] description];
            NSError *verr = nil;
            if (![self validateArtifact:art table:table key:key layer:layer error:&verr]) {
                failure = verr;
                next(idx + 1);
                return;
            }
            NSString *filePath = [artifactsDir stringByAppendingPathComponent:key];
            NSDictionary *attrs = [[NSFileManager defaultManager] attributesOfItemAtPath:filePath error:NULL];
            if (attrs == nil) {
                failure = UploaderError(UploaderErrorIO, @"产物文件不存在: %@", filePath);
                next(idx + 1);
                return;
            }
            unsigned long long bytes = [attrs[NSFileSize] unsignedLongLongValue];
            NSNumber *manifestBytes = [art[@"bytes"] isKindOfClass:[NSNumber class]] ? art[@"bytes"] : nil;
            if (manifestBytes != nil && manifestBytes.unsignedLongLongValue != bytes) {
                failure = UploaderError(UploaderErrorManifest, @"%@.bytes=%@，磁盘上 %llu B", key, manifestBytes, bytes);
                next(idx + 1);
                return;
            }
            // 断点：已传过且大小一致 → 跳过 PUT，但仍进 commit（etag 用记下来的）
            NSDictionary *doneState = [state[key] isKindOfClass:[NSDictionary class]] ? state[key] : nil;
            if (doneState != nil && [doneState[@"bytes"] unsignedLongLongValue] == bytes && doneState[@"etag"] != nil) {
                NSString *etag = UploaderNormalizeETag([doneState[@"etag"] description]);
                [files addObject:[self fileEntry:art record:record bytes:bytes etag:etag table:table layer:layer]];
                [objects addObject:@{
                    @"key" : key,
                    @"bytes" : @(bytes),
                    @"etag" : etag ?: [NSNull null],
                    @"action" : @"skipped"
                }];
                [self log:@"跳过（uploaded.json 已记录）%@", key];
                next(idx + 1);
                return;
            }
            putCount += 1;
            if (self.progressHandler != nil) {
                self.progressHandler(files.count, artifacts.count, key);
            }
            [self putObjectWithKey:key
                              path:filePath
                        completion:^(NSString *etag, NSError *putErr) {
                            if (putErr != nil) {
                                failure = putErr;
                                next(idx + 1);
                                return;
                            }
                            NSMutableDictionary *entry = [NSMutableDictionary dictionary];
                            entry[@"bytes"] = @(bytes);
                            if (etag != nil) entry[@"etag"] = etag;
                            entry[@"at"] = @((long long)([[NSDate date] timeIntervalSince1970] * 1000));
                            NSMutableDictionary *state2 = [state mutableCopy];
                            state2[key] = entry;
                            state = state2;
                            NSError *saveErr = nil;
                            if (![self saveState:state atPath:statePath error:&saveErr]) {
                                [self log:@"uploaded.json 保存失败（不致命，只影响下次断点）：%@", saveErr.localizedDescription];
                            }
                            [files addObject:[self fileEntry:art record:record bytes:bytes etag:etag table:table layer:layer]];
                            [objects addObject:@{
                                @"key" : key,
                                @"bytes" : @(bytes),
                                @"etag" : etag ?: [NSNull null],
                                @"action" : @"put"
                            }];
                            next(idx + 1);
                        }];
        };
        weakStep = step;
        step(0);
    });
}

- (BOOL)prepareManifest:(NSDictionary<NSString *, id> *)manifest
                    rid:(NSString **)ridOut
                 record:(NSDictionary **)recordOut
              artifacts:(NSArray **)artifactsOut
                  error:(NSError **)error {
    if (![manifest isKindOfClass:[NSDictionary class]]) {
        if (error) *error = UploaderError(UploaderErrorManifest, @"manifest 不是 JSON 对象");
        return NO;
    }
    NSString *rid = [manifest[@"rid"] description];
    NSDictionary *record = manifest[@"record"];
    NSArray *artifacts = manifest[@"artifacts"];
    if (rid.length == 0) {
        if (error) *error = UploaderError(UploaderErrorManifest, @"manifest 缺 rid");
        return NO;
    }
    if (![record isKindOfClass:[NSDictionary class]]) {
        if (error) *error = UploaderError(UploaderErrorManifest, @"manifest.record 必须是对象（commit 的 record 字段）");
        return NO;
    }
    if (![artifacts isKindOfClass:[NSArray class]] || artifacts.count == 0) {
        if (error) *error = UploaderError(UploaderErrorManifest, @"manifest.artifacts 必须是非空数组");
        return NO;
    }
    *ridOut = rid;
    *recordOut = record;
    *artifactsOut = artifacts;
    return YES;
}

/** upload.ts::fileEntry 的 tbl/layer 规则自检（Worker 也会校验，这里提前失败给出可读原因）。 */
- (BOOL)validateArtifact:(NSDictionary *)art
                   table:(NSString *)table
                     key:(NSString *)key
                   layer:(NSString *)layer
                   error:(NSError **)error {
    if (table.length == 0 || key.length == 0) {
        if (error) *error = UploaderError(UploaderErrorManifest, @"artifact 缺 table/key");
        return NO;
    }
    NSString *wantLayer = UploaderLayerOfTable(table);
    if (![layer isEqualToString:wantLayer]) {
        if (error) {
            *error = UploaderError(UploaderErrorManifest, @"%@.layer=%@，由表推导应为 %@", table, layer, wantLayer);
        }
        return NO;
    }
    // key 必须与表推导的 R2 key 同构（rid 段从 key 里取，避免 manifest.rid 与 key 不一致）
    NSArray<NSString *> *seg = [key componentsSeparatedByString:@"/"];
    NSString *wantPrefix = [NSString stringWithFormat:@"data/%@/", [layer isEqualToString:@"metrics"] ? @"metrics" : layer];
    if (![key hasPrefix:wantPrefix]) {
        if (error) *error = UploaderError(UploaderErrorManifest, @"%@.key=%@ 与 layer=%@ 不匹配", table, key, layer);
        return NO;
    }
    id rawTbl = art[@"tbl"];
    NSString *tbl = UploaderIsNull(rawTbl) ? nil : [rawTbl description];
    if ([layer isEqualToString:@"metrics"]) {
        if (![tbl isEqualToString:table]) {
            if (error) {
                *error = UploaderError(UploaderErrorManifest, @"%@.tbl=%@，metrics 层应为表名 %@", key, rawTbl, table);
            }
            return NO;
        }
        if (seg.count != 5) {
            if (error) *error = UploaderError(UploaderErrorManifest, @"metrics key 段数应为 5: %@", key);
            return NO;
        }
    } else {
        if (tbl != nil) {
            if (error) *error = UploaderError(UploaderErrorManifest, @"%@.tbl=%@，%@ 层必须为 null", key, rawTbl, layer);
            return NO;
        }
        if (seg.count != 4) {
            if (error) *error = UploaderError(UploaderErrorManifest, @"%@ key 段数应为 4: %@", table, key);
            return NO;
        }
    }
    return YES;
}

// ---------------------------------------------------------------- commit

- (void)commitRecord:(NSDictionary *)record
                 rid:(NSString *)rid
               files:(NSArray<NSDictionary *> *)files
             objects:(NSArray<NSDictionary *> *)objects
            putCount:(NSUInteger)putCount
          completion:(void (^)(UploaderResult *_Nullable, NSError *_Nullable))completion {
    NSError *err = nil;
    NSDictionary *body = @{@"record" : record, @"files" : files};
    NSData *json = [NSJSONSerialization dataWithJSONObject:body options:0 error:&err];
    if (json == nil) {
        if (completion) {
            completion(nil, UploaderError(UploaderErrorManifest, @"commit body 序列化失败: %@",
                                          err.localizedDescription ?: @"unknown"));
        }
        return;
    }
    NSString *tmp = [NSTemporaryDirectory() stringByAppendingPathComponent:
                                         [NSString stringWithFormat:@"er1-commit-%@-%d.json", rid, (int)getpid()]];
    if (![json writeToFile:tmp options:NSDataWritingAtomic error:&err]) {
        if (completion) {
            completion(nil, UploaderError(UploaderErrorIO, @"写 commit 临时文件失败: %@", err.localizedDescription));
        }
        return;
    }
    [self log:@"commit %@（%lu files，body %lu B）", rid, (unsigned long)files.count, (unsigned long)json.length];
    [self postCommitRid:rid
               jsonFile:tmp
                attempt:1
             completion:^(NSDictionary *resp, NSError *commitErr) {
                 [[NSFileManager defaultManager] removeItemAtPath:tmp error:NULL];
                 if (commitErr != nil) {
                     if (completion) completion(nil, commitErr);
                     return;
                 }
                 UploaderResult *res = [[UploaderResult alloc] init];
                 res.objects = [objects copy];
                 res.putCount = putCount;
                 res.files = [files copy];
                 res.commitResponse = resp;
                 if (completion) completion(res, nil);
             }];
}
- (void)postCommitRid:(NSString *)rid
             jsonFile:(NSString *)jsonFile
              attempt:(NSUInteger)attempt
           completion:(void (^)(NSDictionary *_Nullable, NSError *_Nullable))completion {
    NSURL *url = [self urlForEncodedPath:
                             [NSString stringWithFormat:@"/api/records/%@/commit", UploaderEncodeSegment(rid)]];
    if (url == nil) {
        completion(nil, UploaderError(UploaderErrorConfig, @"baseURL 非法: %@", self.baseURL));
        return;
    }
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.HTTPMethod = @"POST";
    [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    [self applyAuthHeaders:req];
    [self log:@"POST %@（attempt %lu/%lu）", url.absoluteString, (unsigned long)attempt, (unsigned long)self.maxAttempts];

    [self performUpload:req
               filePath:jsonFile
             completion:^(NSData *data, NSURLResponse *response, NSError *error) {
                 if (error != nil) {
                     [self retryCommit:rid jsonFile:jsonFile attempt:attempt error:error retryable:YES completion:completion];
                     return;
                 }
                 NSHTTPURLResponse *http = [response isKindOfClass:[NSHTTPURLResponse class]] ? (NSHTTPURLResponse *)response : nil;
                 NSInteger status = http != nil ? http.statusCode : 0;
                 NSString *text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
                 if (status >= 200 && status < 300) {
                     id json = data.length ? [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL] : nil;
                     [self log:@"commit 成功：HTTP %ld %@", (long)status, text.length > 200 ? [text substringToIndex:200] : text];
                     completion([json isKindOfClass:[NSDictionary class]] ? json : @{}, nil);
                     return;
                 }
                 NSError *httpErr = UploaderError(UploaderErrorCommit, @"commit %@ → HTTP %ld %@", rid, (long)status,
                                                  [text substringToIndex:MIN(text.length, (NSUInteger)300)]);
                 [self retryCommit:rid jsonFile:jsonFile attempt:attempt error:httpErr
                          retryable:UploaderRetryableStatus(status)
                         completion:completion];
             }];
}

- (void)retryCommit:(NSString *)rid
           jsonFile:(NSString *)jsonFile
            attempt:(NSUInteger)attempt
              error:(NSError *)error
          retryable:(BOOL)retryable
         completion:(void (^)(NSDictionary *_Nullable, NSError *_Nullable))completion {
    if (!retryable || attempt >= self.maxAttempts) {
        completion(nil, error);
        return;
    }
    NSTimeInterval delay = 0.5;
    if (attempt - 1 < self.retryDelays.count) delay = self.retryDelays[attempt - 1].doubleValue;
    [self log:@"commit 失败（%@），%.1fs 后重试", error.localizedDescription, delay];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delay * NSEC_PER_SEC)), self.workQueue, ^{
        [self postCommitRid:rid jsonFile:jsonFile attempt:attempt + 1 completion:completion];
    });
}

// ---------------------------------------------------------------- fileEntry（逐字段 = upload.ts）

- (NSDictionary *)fileEntry:(NSDictionary *)art
                     record:(NSDictionary *)record
                      bytes:(unsigned long long)bytes
                       etag:(NSString *_Nullable)etag
                      table:(NSString *)table
                      layer:(NSString *)layer {
    // rows：signal → n_samples；events → n_rr；metrics → null（照 upload.ts）
    id rows = [NSNull null];
    if ([table isEqualToString:@"signal"]) {
        rows = UploaderJSONValue(art[@"rows"] ?: record[@"n_samples"]);
    } else if ([table isEqualToString:@"events"]) {
        rows = UploaderJSONValue(art[@"rows"] ?: record[@"n_rr"]);
    }
    // tbl：metrics → 表名；signal/events → null
    id tbl = [layer isEqualToString:@"metrics"] ? table : [NSNull null];
    // version：signal→signal_version；events→events_version；metrics→metrics_version
    id version = art[@"version"];
    if (UploaderIsNull(version)) {
        version = [table isEqualToString:@"signal"]
                      ? record[@"signal_version"]
                      : [table isEqualToString:@"events"] ? record[@"events_version"] : record[@"metrics_version"];
    }
    id t0 = art[@"t0"] ?: record[@"t0"];
    id tEnd = art[@"t_end"] ?: record[@"t_end"];
    return @{
        @"key" : art[@"key"] ?: [NSNull null],
        @"layer" : layer,
        @"tbl" : tbl,
        @"rows" : rows,
        @"bytes" : @(bytes),
        @"t0" : UploaderJSONValue(t0),
        @"t_end" : UploaderJSONValue(tEnd),
        @"version" : UploaderJSONValue(version),
        @"etag" : UploaderJSONValue(etag),
    };
}

@end


