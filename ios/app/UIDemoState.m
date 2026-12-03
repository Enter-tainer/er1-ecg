/* UIDemoState.m —— 见 .h；仅 DEBUG 构建包含实现。
 *
 * v18（UX v5）：数据形状跟着记录页的四段结构走 ——
 *   deviceCard  = 设备段（名称 / 已连接 / 电量）
 *   syncStatus  = 同步段 + 上传段（phase/progress/fileIndex/fileTotal + upload*）
 *   records     = 记录段（RID / bytes / durationH / status → 阶段 chip）
 */

#import "UIDemoState.h"

@implementation UIDemoState

#if DEBUG

+ (NSString *)phase {
    NSString *v = [[NSUserDefaults standardUserDefaults] stringForKey:@"ER1UIDemoState"];
    if (v.length == 0) return nil;
    NSArray *valid = @[
        @"unconfigured", @"connected", @"reading", @"uploading", @"done", @"blocked_charging", @"waiting_wifi",
        @"error",
        /* v18（UX v5） */
        @"v5", @"v5sync", @"v5upload", @"v5syncfail", @"v5uploadfail", @"v5empty",
    ];
    return [valid containsObject:v] ? v : nil;
}

+ (BOOL)active {
    return [self phase] != nil;
}

+ (BOOL)unconfigured {
    return [[self phase] isEqualToString:@"unconfigured"];
}

+ (NSDictionary<NSString *, id> *)deviceCard {
    NSString *p = [self phase];
    if (p == nil) return nil;
    BOOL connected = ![p isEqualToString:@"unconfigured"] && ![p isEqualToString:@"v5empty"];
    return @{
        @"connected" : @(connected),
        @"connecting" : @NO,
        @"name" : connected ? @"ER1 0300" : @"",
        @"battery" : connected ? @94 : @(-1),
        @"charging" : @([p isEqualToString:@"blocked_charging"]),
        @"curStatus" : @0,
        @"statusText" : connected ? ([p isEqualToString:@"blocked_charging"] ? @"充电/线缆占用" : @"空闲") : @"未连接",
        @"actionTitle" : connected ? @"重连" : @"连接",
    };
}

+ (NSDictionary<NSString *, id> *)syncStatus {
    NSString *p = [self phase] ?: @"unconfigured";
    NSMutableDictionary *d = [NSMutableDictionary dictionary];
    d[@"phase"] = @"idle";
    d[@"detail"] = @"";
    d[@"pending"] = @0;
    d[@"hasListed"] = @(![p isEqualToString:@"unconfigured"]);
    d[@"deviceListCount"] = @([p isEqualToString:@"unconfigured"] ? 0 : 2);
    d[@"lastSyncText"] = [p isEqualToString:@"unconfigured"] ? @"从未同步" : @"今天 23:10";
    d[@"lastUploadText"] = [p isEqualToString:@"unconfigured"] ? @"从未上传" : @"昨天 22:04";
    d[@"progress"] = @(-1.0);
    d[@"currentFile"] = @"";
    d[@"error"] = @"";
    d[@"fileIndex"] = @0;
    d[@"fileTotal"] = @0;
    d[@"uploadDone"] = @0;
    d[@"uploadTotal"] = @0;
    d[@"uploadError"] = @"";
    d[@"uploadCurrentRID"] = @"";

    if ([p isEqualToString:@"connected"]) {
        d[@"phase"] = @"idle";
        d[@"pending"] = @2;
    } else if ([p isEqualToString:@"reading"]) {
        d[@"phase"] = @"reading";
        d[@"detail"] = @"同步中第 2 条";
        d[@"progress"] = @0.45;
        d[@"currentFile"] = @"R20261018230251";
        d[@"fileIndex"] = @2;
        d[@"fileTotal"] = @3;
        d[@"pending"] = @3;
    } else if ([p isEqualToString:@"uploading"]) {
        d[@"phase"] = @"uploading";
        d[@"detail"] = @"上传中 4/6 个文件";
        d[@"progress"] = @0.66;
        d[@"currentFile"] = @"R20261018230251";
        d[@"uploading"] = @YES;
        d[@"uploadCurrentRID"] = @"R20261018230251";
        d[@"uploadDone"] = @4;
        d[@"uploadTotal"] = @6;
        d[@"pending"] = @1;
    } else if ([p isEqualToString:@"done"]) {
        d[@"phase"] = @"done";
        d[@"detail"] = @"同步完成";
        d[@"progress"] = @1.0;
    } else if ([p isEqualToString:@"blocked_charging"]) {
        d[@"phase"] = @"blocked_charging";
        d[@"detail"] = @"拔掉数据线后自动同步";
        d[@"error"] = @"设备正在充电";
        d[@"pending"] = @2;
    } else if ([p isEqualToString:@"waiting_wifi"]) {
        d[@"phase"] = @"waiting_wifi";
        d[@"detail"] = @"等待 Wi-Fi";
        d[@"error"] = @"已开启仅 Wi-Fi 上传";
        d[@"pending"] = @1;
    } else if ([p isEqualToString:@"error"]) {
        d[@"phase"] = @"error";
        d[@"detail"] = @"同步失败：网络错误";
        d[@"error"] = @"网络错误，请检查网络后重试";
        d[@"pending"] = @2;
    } else if ([p isEqualToString:@"v5sync"]) {
        d[@"phase"] = @"reading";
        d[@"detail"] = @"同步中第 2 条";
        d[@"progress"] = @0.45;
        d[@"currentFile"] = @"R20261016093012";
        d[@"fileIndex"] = @2;
        d[@"fileTotal"] = @2;
        d[@"pending"] = @2;
    } else if ([p isEqualToString:@"v5upload"]) {
        d[@"phase"] = @"uploading";
        d[@"detail"] = @"上传中 4/6 个文件";
        d[@"progress"] = @0.66;
        d[@"uploading"] = @YES;
        d[@"uploadCurrentRID"] = @"R20261018230251";
        d[@"uploadDone"] = @4;
        d[@"uploadTotal"] = @6;
        d[@"pending"] = @2;
    } else if ([p isEqualToString:@"v5syncfail"]) {
        d[@"phase"] = @"error";
        d[@"detail"] = @"同步失败：蓝牙连接中断";
        d[@"error"] = @"蓝牙连接中断";
        d[@"pending"] = @2;
    } else if ([p isEqualToString:@"v5uploadfail"]) {
        d[@"phase"] = @"error";
        d[@"detail"] = @"上传失败：网络错误";
        d[@"uploadError"] = @"网络错误，请检查网络后重试";
        d[@"pending"] = @2;
    } else if ([p isEqualToString:@"v5empty"]) {
        d[@"phase"] = @"idle";
        d[@"hasListed"] = @YES;
        d[@"deviceListCount"] = @0;
    } else if ([p isEqualToString:@"v5"]) {
        d[@"phase"] = @"idle";
        d[@"pending"] = @2;
    } else {
        d[@"phase"] = @"notConnected";
        d[@"detail"] = @"连接 ER1 后自动同步";
        d[@"lastSyncText"] = @"从未同步";
        d[@"lastUploadText"] = @"从未上传";
    }
    if (d[@"uploading"] == nil) d[@"uploading"] = @NO;
    return d;
}

+ (NSArray<NSDictionary<NSString *, id> *> *)records {
    NSString *p = [self phase];
    if (p == nil || [p isEqualToString:@"unconfigured"] || [p isEqualToString:@"v5empty"]) return @[];

    /* v18（UX v5）：与设计稿同四条；p 决定其中一条的阶段（其余保持稳定，便于对比截图） */
    NSString *first = @"uploaded";      /* R…251 11.2 MB 24h */
    NSString *second = @"synced";       /* R…108 4.6 MB 10.7h */
    NSString *third = @"pending";       /* R…012 2.1 MB 6h */
    NSString *fourth = @"pending";      /* R…102 1.4 MB 3h */
    double progress = -1;
    if ([p isEqualToString:@"reading"] || [p isEqualToString:@"v5sync"]) {
        third = @"syncing";
        progress = 0.45;
    } else if ([p isEqualToString:@"uploading"] || [p isEqualToString:@"v5upload"]) {
        first = @"uploading";
        progress = 0.66;
    } else if ([p isEqualToString:@"v5syncfail"] || [p isEqualToString:@"error"]) {
        /* pending 行在同步失败时显示「同步失败」 */
    } else if ([p isEqualToString:@"v5uploadfail"]) {
        second = @"failed";
    } else if ([p isEqualToString:@"waiting_wifi"]) {
        second = @"waiting_wifi";
    } else if ([p isEqualToString:@"connected"]) {
        first = @"pending";
        second = @"pending";
    }
    return @[
        @{ @"rid" : @"R20261018230251", @"bytes" : @11747334, @"durationH" : @24, @"status" : first,
           @"progress" : @(progress) },
        @{ @"rid" : @"R20261017224108", @"bytes" : @4820134, @"durationH" : @10.7, @"status" : second,
           @"progress" : @(-1) },
        @{ @"rid" : @"R20261016093012", @"bytes" : @2202009, @"durationH" : @6, @"status" : third,
           @"progress" : @(-1) },
        @{ @"rid" : @"R20261014071102", @"bytes" : @1468006, @"durationH" : @3, @"status" : fourth,
           @"progress" : @(-1) },
    ];
}

#endif

@end
