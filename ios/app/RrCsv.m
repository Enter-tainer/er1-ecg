#import "RrCsv.h"

#import "Log.h"

/* 单文件上限 5 MB（SPEC §4.5） */
static const unsigned long long kRrCsvMaxBytes = 5ull * 1024ull * 1024ull;

@implementation RrCsv {
    NSFileHandle *_fh;
    NSString *_path;
    unsigned long long _bytes;
    NSDateFormatter *_nameFmt;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _nameFmt = [[NSDateFormatter alloc] init];
        _nameFmt.dateFormat = @"yyyyMMdd_HHmmss";
        _nameFmt.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
    }
    return self;
}

- (NSString *)filePath {
    return _path;
}

- (NSString *)documentsDir {
    NSArray<NSString *> *paths =
        NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES);
    NSString *doc = paths.firstObject;
    return doc.length > 0 ? doc : NSTemporaryDirectory();
}

- (BOOL)openNew {
    [self closeFile];
    NSString *name = [NSString stringWithFormat:@"rr_%@.csv",
                                                [_nameFmt stringFromDate:[NSDate date]]];
    NSString *path = [[self documentsDir] stringByAppendingPathComponent:name];
    NSFileManager *fm = [NSFileManager defaultManager];
    if (![fm fileExistsAtPath:path]) {
        [fm createFileAtPath:path contents:[NSData data] attributes:nil];
    }
    _path = [path copy];
    _fh = [NSFileHandle fileHandleForWritingAtPath:path];
    if (_fh == nil) {
        _path = nil;
        return NO;
    }
    [_fh seekToEndOfFile];
    NSDictionary *attrs = [fm attributesOfItemAtPath:path error:NULL];
    _bytes = (unsigned long long)[attrs fileSize];

    if (_bytes == 0) {
        NSString *header =
            @"t_ms_since_start,unix_ms,rr_ms,hr_bpm,contact,flags,rpeak_index\n";
        NSData *data = [header dataUsingEncoding:NSUTF8StringEncoding];
        @try {
            [_fh writeData:data];
            _bytes += data.length;
        } @catch (NSException *e) {
            return NO;
        }
    }
    [Log info:@"RR CSV 打开：%@", name];
    return YES;
}

- (void)closeFile {
    if (_fh != nil) {
        @try {
            [_fh closeFile];
        } @catch (NSException *e) {
            /* 忽略 */
        }
        _fh = nil;
    }
}

- (void)appendTMs:(double)tMs
           unixMs:(long long)unixMs
             rrMs:(double)rrMs
               hr:(int)hr
          contact:(BOOL)contact
            flags:(int)flags
        peakIndex:(long)peakIndex {
    if (_fh == nil) {
        if (![self openNew]) {
            return;
        }
    }
    NSString *line = [NSString stringWithFormat:@"%.0f,%lld,%.1f,%d,%d,%d,%ld\n",
                                                tMs, unixMs, rrMs, hr,
                                                contact ? 1 : 0, flags, peakIndex];
    NSData *data = [line dataUsingEncoding:NSUTF8StringEncoding];
    @try {
        [_fh writeData:data];
        _bytes += data.length;
    } @catch (NSException *e) {
        _fh = nil;
        return;
    }
    if (_bytes >= kRrCsvMaxBytes) {
        [Log warn:@"RR CSV 达到 5 MB 上限，滚动到新文件"];
        [self openNew];
    }
}

+ (nullable NSString *)latestFilePath {
    NSArray<NSString *> *paths =
        NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES);
    NSString *doc = paths.firstObject;
    if (doc.length == 0) {
        return nil;
    }
    NSArray<NSString *> *files = [[NSFileManager defaultManager] contentsOfDirectoryAtPath:doc
                                                                                    error:NULL];
    NSString *best = nil;
    for (NSString *f in files) {
        if (![f hasPrefix:@"rr_"] || ![f hasSuffix:@".csv"]) {
            continue;
        }
        if (best == nil || [f compare:best] == NSOrderedDescending) {
            best = f;
        }
    }
    return best != nil ? [doc stringByAppendingPathComponent:best] : nil;
}

@end
