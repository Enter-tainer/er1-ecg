/* SyncStore.m —— 见 SyncStore.h 的设计说明。ObjC ARC，iOS 10+/macOS 11+，无第三方依赖。 */

#import "SyncStore.h"

#import <TargetConditionals.h>

#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

NSString *const SyncStoreErrorDomain = @"SyncStore";

// `.dat` 容器常量（er1lib/ecg.py + rust/ecg-core/src/decode.rs 同一份定义）
static const uint32_t kDatMagic = 0xA55A0438u;
/* 这些要当数组长度用：必须是整型常量表达式（static const NSUInteger 在 C 里不是），
   否则 clang 报 -Wgnu-folding-constant（-Werror 下直接失败）。 */
enum {
    kDatHeaderLen = 10,
    kDatTailLen = 20,
    kDatMinLen = kDatHeaderLen + kDatTailLen,
};
/** 单文件上限：24 h 记录约 13 MB；给 64 MB 余量，同时挡住"设备报了个 4 GB"这种病态 size。 */
static const uint32_t kMaxDatBytes = 64u * 1024u * 1024u;
/** 文件头 recTime（秒）合理上限：72 h。真机样本 2820 / 86400。 */
static const uint32_t kMaxRecTimeSec = 72u * 3600u;

static NSError *SyncStoreError(SyncStoreErrorCode code, NSString *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    NSString *msg = [[NSString alloc] initWithFormat:fmt arguments:ap];
    va_end(ap);
    return [NSError errorWithDomain:SyncStoreErrorDomain
                               code:code
                           userInfo:@{NSLocalizedDescriptionKey : msg ?: @"SyncStore 错误"}];
}

/** 文件名来自 BLE 设备的文件列表：只接受 `RYYYYMMDDHHMMSS` / `EYYYYMMDDHHMMSS`。 */
static BOOL SyncStoreNameIsSafe(NSString *name) {
    if (name.length != 15) return NO;
    unichar c0 = [name characterAtIndex:0];
    if (c0 != 'R' && c0 != 'E') return NO;
    for (NSUInteger i = 1; i < name.length; i++) {
        unichar c = [name characterAtIndex:i];
        if (c < '0' || c > '9') return NO;
    }
    return YES;
}

static uint16_t ReadU16LE(const uint8_t *p) {
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}

static uint32_t ReadU32LE(const uint8_t *p) {
    return ((uint32_t)p[0]) | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

/** CRC-16/CCITT-FALSE 增量更新（poly 0x1021, init 0xFFFF, 无反射, xorout 0）。 */
static uint16_t CRC16Update(uint16_t crc, const uint8_t *bytes, size_t length) {
    static uint16_t table[256];
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        for (uint32_t i = 0; i < 256; i++) {
            uint16_t c = (uint16_t)(i << 8);
            for (int b = 0; b < 8; b++) c = (c & 0x8000u) ? (uint16_t)((c << 1) ^ 0x1021u) : (uint16_t)(c << 1);
            table[i] = c;
        }
    });
    if (bytes == NULL) return crc;
    for (size_t i = 0; i < length; i++) crc = (uint16_t)((crc << 8) ^ table[((crc >> 8) ^ bytes[i]) & 0xFFu]);
    return crc;
}

static void SyncStoreSetProtection(NSString *path) {
#if TARGET_OS_IPHONE
    // 后台回读跨锁屏：用 AfterFirstUnlock（Complete 会在锁屏后让后台写盘失败）。
    // 失败不致命（模拟器/无密码设备），只影响数据保护等级。
    [[NSFileManager defaultManager]
        setAttributes:@{NSFileProtectionKey : NSFileProtectionCompleteUntilFirstUserAuthentication}
         ofItemAtPath:path
                error:NULL];
#else
    (void)path;
#endif
}

/** 把 path 排除出 iCloud/iTunes 备份（目录递归生效）。文件级 C 助手：
 *  @implementation 里的 +excludeFromBackup: 只是它的薄包装（供别处复用）。 */
static BOOL SyncStoreExcludeFromBackup(NSString *path, NSError **error);

static void SyncStoreExcludeTreeFromBackup(NSString *root) {
    if (root.length == 0) return;
    SyncStoreExcludeFromBackup(root, NULL);
    NSDirectoryEnumerator *en = [[NSFileManager defaultManager] enumeratorAtPath:root];
    for (NSString *rel in en) {
        SyncStoreExcludeFromBackup([root stringByAppendingPathComponent:rel], NULL);
    }
}

static BOOL SyncStoreExcludeFromBackup(NSString *path, NSError **error) {
    if (path.length == 0) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"excludeFromBackup 收到空路径");
        return NO;
    }
    NSURL *url = [NSURL fileURLWithPath:path];
    NSError *e = nil;
    // NSURLIsExcludedFromBackupKey：目录会递归排除其内容；iOS 5.1+/macOS 10.8+。
    if (![url setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:&e]) {
        if (error) {
            *error = SyncStoreError(SyncStoreErrorIO, @"把 %@ 排除出备份失败: %@", path,
                                    e.localizedDescription ?: @"unknown");
        }
        return NO;
    }
    return YES;
}

@interface SyncStore () {
    int _fd;             // 当前正在追加的 .partial 句柄（-1 = 未打开）
    NSString *_fdName;   // 句柄对应的文件名
    uint32_t _fdOffset;  // 该文件已落盘字节数（与 fd 同步维护）
    uint32_t _lastFsyncOffset;  // v31：上一次 fsync 时的 _fdOffset（每 256 KB 落一次盘）
    unsigned long long _bytesAppended;
}
@property (nonatomic, copy, readwrite) NSString *rootDir;
@property (nonatomic, copy, readwrite) NSString *partialDir;
@end

@implementation SyncStore

+ (instancetype)defaultStoreWithError:(NSError **)error {
#if TARGET_OS_IPHONE
    NSString *base = [NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES) firstObject];
#else
    NSString *base = [NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES)
        firstObject];
    if (base.length == 0) base = [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support"];
#endif
    if (base.length == 0) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"拿不到沙箱目录，无法建立 er1sync");
        return nil;
    }
    SyncStore *store = [[SyncStore alloc] initWithRootDir:[base stringByAppendingPathComponent:@"er1sync"]];
    if (![store prepareWithError:error]) return nil;
    return store;
}

+ (BOOL)excludeFromBackup:(NSString *)path error:(NSError **)error {
    return SyncStoreExcludeFromBackup(path, error);
}

+ (void)excludeTreeFromBackup:(NSString *)path {
    if (path.length == 0) return;
    SyncStoreExcludeTreeFromBackup(path);
}

- (instancetype)initWithRootDir:(NSString *)rootDir {
    self = [super init];
    if (self) {
        _fd = -1;
        _fdName = nil;
        _fdOffset = 0;
    _lastFsyncOffset = _fdOffset;  /* v31：换文件/重开时基线对齐 */
    _lastFsyncOffset = _fdOffset;  /* v31：换文件/重开时基线对齐 */
        _rootDir = [[rootDir stringByExpandingTildeInPath] copy];
        _partialDir = [[_rootDir stringByAppendingPathComponent:@".partial"] copy];
    }
    return self;
}

- (void)dealloc {
    if (_fd >= 0) {
        fsync(_fd);
        close(_fd);
        _fd = -1;
    }
}

- (unsigned long long)bytesAppended {
    return _bytesAppended;
}

// ---------------------------------------------------------------- 目录

- (BOOL)prepareWithError:(NSError **)error {
    NSFileManager *fm = [NSFileManager defaultManager];
    for (NSString *dir in @[ self.rootDir, self.partialDir ]) {
        NSError *e = nil;
        if (![fm createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:&e]) {
            BOOL isDir = NO;
            if ([fm fileExistsAtPath:dir isDirectory:&isDir] && isDir) continue;
            if (error) {
                *error = SyncStoreError(SyncStoreErrorIO, @"建目录失败 %@: %@", dir,
                                        e.localizedDescription ?: @"unknown");
            }
            return NO;
        }
        SyncStoreSetProtection(dir);
    }
    // 健康数据不进 iCloud 备份：根目录 + 每个 item 都打标（verifier 会逐项检查 xattr）。
    SyncStoreExcludeTreeFromBackup(self.rootDir);
    return YES;
}

- (NSString *)partialPathNamed:(NSString *)name {
    return [self.partialDir stringByAppendingPathComponent:[name stringByAppendingPathExtension:@"part"]];
}

- (NSString *)datPathNamed:(NSString *)name {
    return [self.rootDir stringByAppendingPathComponent:[name stringByAppendingPathExtension:@"dat"]];
}

- (BOOL)hasFinalDatNamed:(NSString *)name {
    if (!SyncStoreNameIsSafe(name)) return NO;
    return [[NSFileManager defaultManager] fileExistsAtPath:[self datPathNamed:name]];
}

// ---------------------------------------------------------------- .partial

- (BOOL)closePartialHandleFlushing:(BOOL)flush error:(NSError **)error {
    if (_fd < 0) return YES;
    BOOL ok = YES;
    NSError *e = nil;
    if (flush && fsync(_fd) != 0) {
        ok = NO;
        e = SyncStoreError(SyncStoreErrorIO, @"fsync 失败 %@: %s", _fdName, strerror(errno));
    }
    if (close(_fd) != 0 && ok) {
        ok = NO;
        e = SyncStoreError(SyncStoreErrorIO, @"close 失败 %@: %s", _fdName, strerror(errno));
    }
    _fd = -1;
    _fdName = nil;
    _fdOffset = 0;
    _lastFsyncOffset = _fdOffset;  /* v31：换文件/重开时基线对齐 */
    if (!ok && error) *error = e;
    return ok;
}

- (BOOL)openPartialNamed:(NSString *)name error:(NSError **)error {
    if (!SyncStoreNameIsSafe(name)) {
        if (error) *error = SyncStoreError(SyncStoreErrorBadName, @"非法文件名: %@", name);
        return NO;
    }
    if (_fd >= 0 && [_fdName isEqualToString:name]) return YES;
    if (![self closePartialHandleFlushing:YES error:error]) return NO;
    if (![self prepareWithError:error]) return NO;

    NSString *path = [self partialPathNamed:name];
    int fd = open(path.fileSystemRepresentation, O_WRONLY | O_CREAT, 0644);
    if (fd < 0) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"打开 %@ 失败: %s", path, strerror(errno));
        return NO;
    }
    struct stat st;
    if (fstat(fd, &st) != 0) {
        int saved = errno;
        close(fd);
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"fstat %@ 失败: %s", path, strerror(saved));
        return NO;
    }
    if (st.st_size < 0 || (uint64_t)st.st_size > kMaxDatBytes) {
        close(fd);
        if (error) {
            *error = SyncStoreError(SyncStoreErrorTooLarge, @"%@ 已有 %lld B，超出上限 %u B", path,
                                    (long long)st.st_size, kMaxDatBytes);
        }
        return NO;
    }
    _fd = fd;
    _fdName = [name copy];
    _fdOffset = (uint32_t)st.st_size;
    _lastFsyncOffset = _fdOffset;  /* v31：换文件/重开时基线对齐 */
    SyncStoreSetProtection(path);
    return YES;
}

- (BOOL)appendPartialNamed:(NSString *)name
                     bytes:(const void *)bytes
                    length:(NSUInteger)length
                     error:(NSError **)error {
    if (![self openPartialNamed:name error:error]) return NO;
    if (length == 0) return YES;
    if (bytes == NULL) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"appendPartial 收到 NULL 缓冲");
        return NO;
    }
    if ((uint64_t)_fdOffset + (uint64_t)length > (uint64_t)kMaxDatBytes) {
        if (error) {
            *error = SyncStoreError(SyncStoreErrorTooLarge, @"%@ 追加后超出上限 %u B（当前 %u + %lu）", name,
                                    kMaxDatBytes, _fdOffset, (unsigned long)length);
        }
        return NO;
    }
    const uint8_t *p = (const uint8_t *)bytes;
    NSUInteger written = 0;
    while (written < length) {
        ssize_t n = write(_fd, p + written, length - written);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (error) {
                *error = SyncStoreError(SyncStoreErrorIO, @"写 %@ 失败（off=%u）: %s", name, _fdOffset + (uint32_t)written,
                                        strerror(errno));
            }
            return NO;
        }
        if (n == 0) {
            if (error) *error = SyncStoreError(SyncStoreErrorIO, @"写 %@ 返回 0 字节", name);
            return NO;
        }
        written += (NSUInteger)n;
    }
    _fdOffset += (uint32_t)length;
    _bytesAppended += (unsigned long long)length;
    /* v31：`.partial` 以前从不 fsync —— state.json 每次都 fsync 而数据没有，
       重装/被系统杀/掉电时会出现「state 说 15%、磁盘只有 11%」，续传只能以磁盘为准 → 进度倒退。
       每累计 256 KB fsync 一次（几 ms，相对 4 KB/块的 BLE 节奏可忽略）。 */
    if (_fdOffset - _lastFsyncOffset >= 256u * 1024u) {
        if (fsync(_fd) == 0) _lastFsyncOffset = _fdOffset;
    }
    return YES;
}

- (uint32_t)partialSizeNamed:(NSString *)name {
    if (!SyncStoreNameIsSafe(name)) return 0;
    if (_fd >= 0 && [_fdName isEqualToString:name]) return _fdOffset;
    struct stat st;
    if (stat([self partialPathNamed:name].fileSystemRepresentation, &st) != 0) return 0;
    if (st.st_size < 0) return 0;
    if ((uint64_t)st.st_size > kMaxDatBytes) return kMaxDatBytes;
    return (uint32_t)st.st_size;
}

- (BOOL)finalizePartialNamed:(NSString *)name error:(NSError **)error {
    if (!SyncStoreNameIsSafe(name)) {
        if (error) *error = SyncStoreError(SyncStoreErrorBadName, @"非法文件名: %@", name);
        return NO;
    }
    NSString *dat = [self datPathNamed:name];
    NSString *part = [self partialPathNamed:name];
    // 幂等：已经 finalize 过（例如引擎重试 VERIFY）直接成功。
    if ([[NSFileManager defaultManager] fileExistsAtPath:dat]) {
        if (![self closePartialHandleFlushing:NO error:NULL]) {
            // 关不掉句柄也别让它拖住后续文件
        }
        [[NSFileManager defaultManager] removeItemAtPath:part error:NULL];
        SyncStoreExcludeFromBackup(dat, NULL);  /* 健康数据：.dat 不進 iCloud 备份 */
        return YES;
    }
    if (![self closePartialHandleFlushing:YES error:error]) return NO;

    if (rename(part.fileSystemRepresentation, dat.fileSystemRepresentation) != 0) {
        int saved = errno;
        if (saved == ENOENT && [[NSFileManager defaultManager] fileExistsAtPath:dat]) return YES;
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"rename %@ → %@ 失败: %s", part, dat, strerror(saved));
        return NO;
    }
    SyncStoreSetProtection(dat);
    SyncStoreExcludeFromBackup(dat, NULL);  /* 健康数据：.dat 不進 iCloud 备份 */

    // fsync 目录：保证 rename 本身在掉电/崩溃后可见（否则"下完了但重启又没了"）。
    int dfd = open(self.rootDir.fileSystemRepresentation, O_RDONLY);
    if (dfd >= 0) {
        fsync(dfd);
        close(dfd);
    }
    return YES;
}

- (BOOL)discardPartialNamed:(NSString *)name error:(NSError **)error {
    if (!SyncStoreNameIsSafe(name)) {
        if (error) *error = SyncStoreError(SyncStoreErrorBadName, @"非法文件名: %@", name);
        return NO;
    }
    if (_fd >= 0 && [_fdName isEqualToString:name]) {
        [self closePartialHandleFlushing:NO error:NULL];
    }
    NSString *part = [self partialPathNamed:name];
    if (unlink(part.fileSystemRepresentation) != 0 && errno != ENOENT) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"删除 %@ 失败: %s", part, strerror(errno));
        return NO;
    }
    return YES;
}

// ---------------------------------------------------------------- state.json

- (NSString *)statePath {
    return [self.rootDir stringByAppendingPathComponent:@"state.json"];
}

- (BOOL)saveStateJSON:(NSString *)json error:(NSError **)error {
    if (json == nil) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"saveStateJSON 收到 nil");
        return NO;
    }
    if (![self prepareWithError:error]) return NO;
    NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
    if (data == nil) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"state JSON 不是合法 UTF-8");
        return NO;
    }
    NSString *tmp = [[self statePath] stringByAppendingPathExtension:@"tmp"];
    SyncStoreSetProtection(tmp);
    int fd = open(tmp.fileSystemRepresentation, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"打开 %@ 失败: %s", tmp, strerror(errno));
        return NO;
    }
    const uint8_t *p = data.bytes;
    NSUInteger total = data.length, written = 0;
    while (written < total) {
        ssize_t n = write(fd, p + written, total - written);
        if (n < 0) {
            if (errno == EINTR) continue;
            int saved = errno;
            close(fd);
            unlink(tmp.fileSystemRepresentation);
            if (error) *error = SyncStoreError(SyncStoreErrorIO, @"写 %@ 失败: %s", tmp, strerror(saved));
            return NO;
        }
        written += (NSUInteger)n;
    }
    if (fsync(fd) != 0) {
        int saved = errno;
        close(fd);
        unlink(tmp.fileSystemRepresentation);
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"fsync %@ 失败: %s", tmp, strerror(saved));
        return NO;
    }
    close(fd);
    if (rename(tmp.fileSystemRepresentation, [self statePath].fileSystemRepresentation) != 0) {
        int saved = errno;
        unlink(tmp.fileSystemRepresentation);
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"rename state.json 失败: %s", strerror(saved));
        return NO;
    }
    int dfd = open(self.rootDir.fileSystemRepresentation, O_RDONLY);
    if (dfd >= 0) {
        fsync(dfd);
        close(dfd);
    }
    SyncStoreExcludeFromBackup([self statePath], NULL);  /* 续传状态也不进备份 */
    return YES;
}

- (nullable NSString *)loadStateJSONWithMaxBytes:(NSUInteger)maxBytes error:(NSError **)error {
    NSString *path = [self statePath];
    struct stat st;
    if (stat(path.fileSystemRepresentation, &st) != 0) {
        if (errno == ENOENT) return nil;  // 首次运行：不是错误
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"stat state.json 失败: %s", strerror(errno));
        return nil;
    }
    if (st.st_size < 0 || (uint64_t)st.st_size > (uint64_t)maxBytes) {
        if (error) {
            *error = SyncStoreError(SyncStoreErrorTooLarge, @"state.json 大小 %lld B 超出上限 %lu B",
                                    (long long)st.st_size, (unsigned long)maxBytes);
        }
        return nil;
    }
    NSError *e = nil;
    NSData *data = [NSData dataWithContentsOfFile:path options:0 error:&e];
    if (data == nil) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"读 state.json 失败: %@", e.localizedDescription);
        return nil;
    }
    NSString *s = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    if (s == nil) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"state.json 不是合法 UTF-8");
        return nil;
    }
    // 引擎写的是 C 字符串（NUL 结尾）；落盘时可能带上了 NUL，读回时剥掉。
    while (s.length > 0 && [s characterAtIndex:s.length - 1] == 0) {
        s = [s substringToIndex:s.length - 1];
    }
    return s;
}

// ---------------------------------------------------------------- CRC / 校验

+ (uint16_t)crc16CCITTFalse:(const uint8_t *)bytes length:(NSUInteger)length {
    return CRC16Update(0xFFFFu, bytes, length);
}

+ (nullable NSDictionary<NSString *, id> *)datTailInfoAtPath:(NSString *)path error:(NSError **)error {
    struct stat st;
    if (stat(path.fileSystemRepresentation, &st) != 0) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"stat %@ 失败: %s", path, strerror(errno));
        return nil;
    }
    if ((uint64_t)st.st_size < (uint64_t)kDatMinLen) {
        if (error) *error = SyncStoreError(SyncStoreErrorVerify, @"%@ 只有 %lld B，不足 .dat 最小长度 %lu", path,
                                           (long long)st.st_size, (unsigned long)kDatMinLen);
        return nil;
    }
    if ((uint64_t)st.st_size > (uint64_t)kMaxDatBytes) {
        if (error) *error = SyncStoreError(SyncStoreErrorTooLarge, @"%@ 有 %lld B，超出上限 %u B", path,
                                           (long long)st.st_size, kMaxDatBytes);
        return nil;
    }
    int fd = open(path.fileSystemRepresentation, O_RDONLY);
    if (fd < 0) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"打开 %@ 失败: %s", path, strerror(errno));
        return nil;
    }
    uint8_t head[kDatHeaderLen];
    uint8_t tail[kDatTailLen];
    BOOL ok = YES;
    if (pread(fd, head, sizeof(head), 0) != (ssize_t)sizeof(head)) ok = NO;
    if (ok && pread(fd, tail, sizeof(tail), (off_t)(st.st_size - (off_t)kDatTailLen)) != (ssize_t)sizeof(tail)) ok = NO;
    close(fd);
    if (!ok) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"读 %@ 头/尾失败", path);
        return nil;
    }
    return @{
        @"size" : @((unsigned long long)st.st_size),
        @"version" : @(head[0]),
        @"file_type" : [NSString stringWithFormat:@"0x%02X", head[1]],
        @"device_model" : @(ReadU16LE(head + 8)),
        @"rec_time" : @(ReadU32LE(tail + 0)),
        @"data_crc" : @(ReadU16LE(tail + 4)),
        @"magic" : [NSString stringWithFormat:@"0x%08X", ReadU32LE(tail + 16)],
        @"reserved_is_zero" : @(ReadU16LE(tail + 6) == 0 && ReadU32LE(tail + 8) == 0 &&
                                 ReadU32LE(tail + 12) == 0),
    };
}

- (BOOL)verifyDatAtPath:(NSString *)path error:(NSError **)error {
    // 先过长度/上限/头尾可读（datTailInfo 内做），再逐项验 magic / recTime / CRC。
    NSDictionary *info = [SyncStore datTailInfoAtPath:path error:error];
    if (info == nil) return NO;
    (void)info;

    struct stat st;
    if (stat(path.fileSystemRepresentation, &st) != 0) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"stat %@ 失败: %s", path, strerror(errno));
        return NO;
    }
    int fd = open(path.fileSystemRepresentation, O_RDONLY);
    if (fd < 0) {
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"打开 %@ 失败: %s", path, strerror(errno));
        return NO;
    }
    uint8_t tail[kDatTailLen];
    BOOL ok = pread(fd, tail, sizeof(tail), (off_t)(st.st_size - (off_t)kDatTailLen)) == (ssize_t)sizeof(tail);
    if (!ok) {
        close(fd);
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"读 %@ 尾部失败", path);
        return NO;
    }
    uint32_t fileMagic = ReadU32LE(tail + 16);
    uint16_t storedCrc = ReadU16LE(tail + 4);
    uint32_t recTime = ReadU32LE(tail + 0);

    // 1) magic
    if (fileMagic != kDatMagic) {
        close(fd);
        if (error) {
            // 诊断：把真实大小与末尾 8 字节一起报出来（"少了 2 字节"这种问题一眼能定位）
            uint8_t tail8[8] = {0};
            int fd2 = open(path.fileSystemRepresentation, O_RDONLY);
            if (fd2 >= 0) {
                if ((uint64_t)st.st_size >= 8) pread(fd2, tail8, 8, (off_t)(st.st_size - 8));
                close(fd2);
            }
            NSMutableString *hex = [NSMutableString string];
            for (int i = 0; i < 8; i++) [hex appendFormat:@"%02X ", tail8[i]];
            *error = SyncStoreError(SyncStoreErrorVerify,
                                    @"%@ .dat magic=0x%08X，应为 0x%08X（末尾 38 04 5A A5；实际 %lld B，末尾8B=%s）",
                                    path, fileMagic, kDatMagic, (long long)st.st_size, hex.UTF8String);
        }
        return NO;
    }
    // 2) recTime 合理性
    if (recTime == 0 || recTime > kMaxRecTimeSec) {
        close(fd);
        if (error) {
            *error = SyncStoreError(SyncStoreErrorVerify, @"%@ recTime=%u s 不合理（应在 1..%u）", path, recTime,
                                    kMaxRecTimeSec);
        }
        return NO;
    }
    // 3) CRC-16/CCITT-FALSE over [0, L-20)
    uint64_t bodyLen = (uint64_t)st.st_size - (uint64_t)kDatTailLen;
    uint8_t *buf = (uint8_t *)malloc(256 * 1024);
    if (buf == NULL) {
        close(fd);
        if (error) *error = SyncStoreError(SyncStoreErrorIO, @"分配 CRC 缓冲失败");
        return NO;
    }
    uint16_t crc = 0xFFFFu;
    uint64_t remaining = bodyLen;
    uint64_t offset = 0;
    while (remaining > 0) {
        size_t want = (size_t)MIN((uint64_t)(256 * 1024), remaining);
        ssize_t n = pread(fd, buf, want, (off_t)offset);
        if (n <= 0) {
            free(buf);
            close(fd);
            if (error) *error = SyncStoreError(SyncStoreErrorIO, @"读 %@ 正文失败（off=%llu）", path, offset);
            return NO;
        }
        crc = CRC16Update(crc, buf, (size_t)n);
        offset += (uint64_t)n;
        remaining -= (uint64_t)n;
    }
    free(buf);
    close(fd);

    if (crc != storedCrc) {
        if (error) {
            *error = SyncStoreError(SyncStoreErrorVerify, @"%@ CRC 不符：算出 0x%04X，文件尾写的是 0x%04X（%llu B 正文）",
                                    path, crc, storedCrc, bodyLen);
        }
        return NO;
    }
    return YES;
}

- (BOOL)verifyDatNamed:(NSString *)name error:(NSError **)error {
    if (!SyncStoreNameIsSafe(name)) {
        if (error) *error = SyncStoreError(SyncStoreErrorBadName, @"非法文件名: %@", name);
        return NO;
    }
    // 优先验最终文件；还没 rename 时验 .part（引擎的 data_verify 可能在 finalize 前后被调）。
    NSString *dat = [self datPathNamed:name];
    if ([[NSFileManager defaultManager] fileExistsAtPath:dat]) {
        return [self verifyDatAtPath:dat error:error];
    }
    return [self verifyDatAtPath:[self partialPathNamed:name] error:error];
}

@end

