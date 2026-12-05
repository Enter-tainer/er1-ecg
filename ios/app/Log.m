#import "Log.h"

#import <TargetConditionals.h>

#include <arpa/inet.h>
#include <errno.h>
#include <netdb.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

/* 环形缓冲行数：UI 只看尾 15 行，但导出时要有点上下文，留 400 行 */
static const NSUInteger kLogRingLines = 400;
/* 单文件上限 2 MB（SPEC/契约） */
static const unsigned long long kLogMaxBytes = 2ull * 1024ull * 1024ull;

/* 日志里有心率/导联/设备细节（健康相关）：给日志文件设数据保护等级，
 * 与 er1sync 目录一致（CompleteUntilFirstUserAuthentication：后台唤醒时仍可写，
 * 锁屏且未解锁期间不可读）。macOS（mule/桌面）没有文件保护键，直接跳过。 */
static void LogSetFileProtection(NSString *path) {
#if TARGET_OS_IPHONE
    [[NSFileManager defaultManager]
        setAttributes:@{NSFileProtectionKey : NSFileProtectionCompleteUntilFirstUserAuthentication}
         ofItemAtPath:path
                error:NULL];
#else
    (void)path;
#endif
}

@implementation Log {
    NSMutableArray<NSString *> *_ring;
    NSFileHandle *_fh;
    unsigned long long _bytesWritten;
    NSDateFormatter *_fmt;
    /* UDP */
    int _sock;
    struct sockaddr_in _addr;
    BOOL _udpOn;
    /* 是否写日志文件（默认 YES；关掉只停写文件，环形缓冲/onLine 照旧） */
    BOOL _fileLoggingOn;
}

+ (instancetype)shared {
    static Log *shared = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        shared = [[Log alloc] initPrivate];
    });
    return shared;
}

- (instancetype)initPrivate {
    self = [super init];
    if (self) {
        _ring = [NSMutableArray arrayWithCapacity:kLogRingLines];
        _fmt = [[NSDateFormatter alloc] init];
        _fmt.dateFormat = @"HH:mm:ss.SSS";
        _sock = -1;
        _udpOn = NO;
        _fileLoggingOn = YES;
        [self openLogFile];
    }
    return self;
}

- (instancetype)init {
    return [Log shared];
}

#pragma mark - 文件

- (NSString *)documentsDir {
    NSArray<NSString *> *paths =
        NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES);
    NSString *doc = paths.firstObject;
    if (doc.length == 0) {
        doc = NSTemporaryDirectory();
    }
    return doc;
}

- (NSString *)logFilePath {
    return [[self documentsDir] stringByAppendingPathComponent:@"er1bridge.log"];
}

- (void)openLogFile {
    NSString *path = [self logFilePath];
    NSFileManager *fm = [NSFileManager defaultManager];
    if (![fm fileExistsAtPath:path]) {
        [fm createFileAtPath:path contents:[NSData data] attributes:nil];
    }
    LogSetFileProtection(path);  /* 每次打开都设一遍：新建/轮转/被外部改属性都能纠回 */
    _fh = [NSFileHandle fileHandleForWritingAtPath:path];
    [_fh seekToEndOfFile];
    NSDictionary *attrs = [fm attributesOfItemAtPath:path error:NULL];
    _bytesWritten = (unsigned long long)[attrs fileSize];
    if (_bytesWritten >= kLogMaxBytes) {
        [self rotate];
    }
}

- (void)rotate {
    NSFileManager *fm = [NSFileManager defaultManager];
    NSString *path = [self logFilePath];
    NSString *old = [path stringByAppendingPathExtension:@"1"];
    [_fh closeFile];
    _fh = nil;
    [fm removeItemAtPath:old error:NULL];
    [fm moveItemAtPath:path toPath:old error:NULL];
    [fm createFileAtPath:path contents:[NSData data] attributes:nil];
    LogSetFileProtection(path);            /* 新文件重新设保护 */
    LogSetFileProtection(old);             /* 轮转备份同样设（里面有旧健康日志） */
    _fh = [NSFileHandle fileHandleForWritingAtPath:path];
    _bytesWritten = 0;
}

- (void)appendLine:(NSString *)line {
    NSString *stamped = [NSString stringWithFormat:@"%@ %@\n", [_fmt stringFromDate:[NSDate date]], line];

    [_ring addObject:stamped];
    while (_ring.count > kLogRingLines) {
        [_ring removeObjectAtIndex:0];
    }

    /* 线程归口：日志可能来自 HealthKit 的回调线程（HKHealthStore 的 completion 跑在
       任意后台队列）。UI 的 onLine 回调会去改 UITextView，一旦在后台线程触发
       AutoLayout 就会抛 NSInternalInconsistencyException("Modifications to the
       layout engine must not be performed from a background thread")，
       真机上表现就是"打开一会儿就闪退"。所以这里强制回主线程。 */
    if (self.onLine != nil) {
        void (^cb)(NSString *) = self.onLine;
        if ([NSThread isMainThread]) {
            cb(stamped);
        } else {
            dispatch_async(dispatch_get_main_queue(), ^{
                cb(stamped);
            });
        }
    }

    if (!_fileLoggingOn) {
        return; /* 省电：只停写文件，内存缓冲与界面回调已在上面处理 */
    }

    if (_fh == nil) {
        [self openLogFile];
        if (_fh == nil) {
            return;
        }
    }
    NSData *data = [stamped dataUsingEncoding:NSUTF8StringEncoding];
    @synchronized (self) {
        @try {
            [_fh writeData:data];
            _bytesWritten += data.length;
        } @catch (NSException *e) {
            _fh = nil; /* 下一次 append 时重开 */
        }
    }
    if (_bytesWritten >= kLogMaxBytes) {
        [self rotate];
    }
}

+ (void)info:(NSString *)fmt, ... {
    va_list args;
    va_start(args, fmt);
    NSString *msg = [[NSString alloc] initWithFormat:fmt arguments:args];
    va_end(args);
    [[Log shared] appendLine:msg];
}

+ (void)warn:(NSString *)fmt, ... {
    va_list args;
    va_start(args, fmt);
    NSString *msg = [[NSString alloc] initWithFormat:fmt arguments:args];
    va_end(args);
    [[Log shared] appendLine:[@"WARN " stringByAppendingString:msg]];
}

+ (BOOL)debugEnabled {
    return [[NSUserDefaults standardUserDefaults] boolForKey:@"er1Debug"];
}

+ (void)setDebugEnabled:(BOOL)enabled {
    [[NSUserDefaults standardUserDefaults] setBool:enabled forKey:@"er1Debug"];
    [Log info:@"DEBUG 日志 %@", enabled ? @"开启" : @"关闭"];
}

+ (void)debug:(NSString *)fmt, ... {
    if (![Log debugEnabled]) {
        return;
    }
    va_list args;
    va_start(args, fmt);
    NSString *msg = [[NSString alloc] initWithFormat:fmt arguments:args];
    va_end(args);
    [[Log shared] appendLine:[@"DBG " stringByAppendingString:msg]];
}

+ (BOOL)fileLoggingEnabled {
    return [Log shared]->_fileLoggingOn;
}

+ (void)setFileLoggingEnabled:(BOOL)enabled {
    Log *l = [Log shared];
    if (l->_fileLoggingOn == enabled) {
        return;
    }
    if (!enabled) {
        /* 先把"关闭"这一行写进文件，再停写，日志里才看得出何时停的 */
        [Log info:@"写日志文件 → 关（之后只留内存与界面）"];
        l->_fileLoggingOn = NO;
        return;
    }
    l->_fileLoggingOn = YES;
    [Log info:@"写日志文件 → 开"];
}

+ (NSArray<NSString *> *)tail:(NSUInteger)n {
    Log *l = [Log shared];
    NSUInteger count = l->_ring.count;
    if (n == 0 || count == 0) {
        return @[];
    }
    if (n >= count) {
        return [l->_ring copy];
    }
    return [l->_ring subarrayWithRange:NSMakeRange(count - n, n)];
}

+ (nullable NSString *)exportCopy {
    Log *l = [Log shared];
    NSString *src = [l logFilePath];
    NSString *ts = [NSString stringWithFormat:@"%.0f", [[NSDate date] timeIntervalSince1970]];
    NSString *dst = [NSTemporaryDirectory() stringByAppendingPathComponent:
                                              [NSString stringWithFormat:@"er1bridge-%@.txt", ts]];
    NSData *data = [NSData dataWithContentsOfFile:src];
    if (data == nil) {
        data = [@"" dataUsingEncoding:NSUTF8StringEncoding];
    }
    [data writeToFile:dst atomically:YES];
    return dst;
}

+ (void)clear {
    Log *l = [Log shared];
    [l->_ring removeAllObjects];
    [l->_fh truncateFileAtOffset:0];
    [l->_fh seekToFileOffset:0];
    l->_bytesWritten = 0;
    if (l.onLine != nil) {
        l.onLine(@"");
    }
}

#pragma mark - UDP 遥测

+ (BOOL)udpEnabled {
    return [Log shared]->_udpOn;
}

+ (void)setUdpEnabled:(BOOL)enabled hostPort:(NSString *)hostPort {
    Log *l = [Log shared];
    l->_udpOn = NO;
    if (l->_sock >= 0) {
        close(l->_sock);
        l->_sock = -1;
    }
    if (!enabled) {
        return;
    }
    NSString *hp = [hostPort stringByTrimmingCharactersInSet:
                                 [NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (hp.length == 0) {
        [Log warn:@"UDP 遥测已请求开启但地址为空，忽略"];
        return;
    }
    NSRange colon = [hp rangeOfString:@":" options:NSBackwardsSearch];
    if (colon.location == NSNotFound) {
        [Log warn:@"UDP 遥测地址 %@ 缺少端口（应形如 <your-host>:9999）", hp];
        return;
    }
    NSString *host = [hp substringToIndex:colon.location];
    int port = [[hp substringFromIndex:colon.location + 1] intValue];
    if (port <= 0 || port > 65535) {
        [Log warn:@"UDP 遥测端口非法：%@", hp];
        return;
    }

    memset(&l->_addr, 0, sizeof(l->_addr));
    l->_addr.sin_family = AF_INET;
    l->_addr.sin_port = htons((uint16_t)port);
    if (inet_pton(AF_INET, host.UTF8String, &l->_addr.sin_addr) != 1) {
        /* 不是 IPv4 字面量：尝试解析主机名（可能是 IPv6，这里只支持 IPv4） */
        struct addrinfo hints;
        struct addrinfo *res = NULL;
        memset(&hints, 0, sizeof(hints));
        hints.ai_family = AF_INET;
        hints.ai_socktype = SOCK_DGRAM;
        if (getaddrinfo(host.UTF8String, NULL, &hints, &res) != 0 || res == NULL) {
            [Log warn:@"UDP 遥测解析主机失败：%@", host];
            return;
        }
        l->_addr.sin_addr = ((struct sockaddr_in *)res->ai_addr)->sin_addr;
        freeaddrinfo(res);
    }

    l->_sock = socket(AF_INET, SOCK_DGRAM, 0);
    if (l->_sock < 0) {
        [Log warn:@"UDP socket 创建失败：%s", strerror(errno)];
        return;
    }
    l->_udpOn = YES;
    [Log info:@"UDP 遥测已开启 → %@:%d", host, port];
}

+ (void)telemetry:(NSString *)fmt, ... {
    Log *l = [Log shared];
    if (!l->_udpOn || l->_sock < 0) {
        return;
    }
    va_list args;
    va_start(args, fmt);
    NSString *msg = [[NSString alloc] initWithFormat:fmt arguments:args];
    va_end(args);
    NSData *data = [msg dataUsingEncoding:NSUTF8StringEncoding];
    if (data.length == 0 || data.length > 1400) {
        return;
    }
    ssize_t sent = sendto(l->_sock, data.bytes, data.length, 0,
                          (const struct sockaddr *)&l->_addr,
                          (socklen_t)sizeof(l->_addr));
    if (sent < 0) {
        /* 一次失败不关闭通道（Wi-Fi 抖动很常见），下次继续尝试 */
        static unsigned long long fails = 0;
        fails++;
        if (fails == 1 || fails % 100 == 0) {
            [Log warn:@"UDP 发送失败 #%llu：%s", fails, strerror(errno)];
        }
    }
}

@end
