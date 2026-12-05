/* DemoState.m —— 见 DemoState.h。真机编译后本文件只剩空实现（无 demo 字符串）。 */

#import "DemoState.h"

@implementation DemoState

#if TARGET_OS_SIMULATOR

static DemoScenario gScenario = DemoScenarioNone;
static NSDictionary<NSString *, id> *gSnapshot = nil;
static dispatch_once_t gOnce;

+ (void)loadDemoState {
    dispatch_once(&gOnce, ^{
        NSString *raw = [NSProcessInfo processInfo].environment[@"ER1_DEMO_STATE"];
        if (raw.length == 0) return;
        NSString *v = [raw lowercaseString];
        if ([v isEqualToString:@"empty"]) {
            gScenario = DemoScenarioEmpty;
        } else if ([v isEqualToString:@"connected"]) {
            gScenario = DemoScenarioConnected;
        } else if ([v isEqualToString:@"syncing"]) {
            gScenario = DemoScenarioSyncing;
        } else if ([v isEqualToString:@"done"]) {
            gScenario = DemoScenarioDone;
        } else if ([v isEqualToString:@"error"]) {
            gScenario = DemoScenarioError;
        } else if ([v isEqualToString:@"settings"]) {
            gScenario = DemoScenarioSettings;
        } else if ([v isEqualToString:@"v5"] || [v isEqualToString:@"v5main"]) {
            gScenario = DemoScenarioV5Main;
        } else if ([v isEqualToString:@"v5sync"]) {
            gScenario = DemoScenarioV5Syncing;
        } else if ([v isEqualToString:@"v5upload"]) {
            gScenario = DemoScenarioV5Uploading;
        } else if ([v isEqualToString:@"v5syncfail"]) {
            gScenario = DemoScenarioV5SyncFail;
        } else if ([v isEqualToString:@"v5uploadfail"]) {
            gScenario = DemoScenarioV5UploadFail;
        } else if ([v isEqualToString:@"v5empty"]) {
            gScenario = DemoScenarioV5Empty;
        } else if ([v isEqualToString:@"wifi"] || [v isEqualToString:@"waiting_wifi"]) {
            gScenario = DemoScenarioWaitingWiFi;
        } else {
            return;
        }
        gSnapshot = [self buildSnapshotForScenario:gScenario];
        NSLog(@"[demo] ER1_DEMO_STATE=%@ → scenario=%ld", raw, (long)gScenario);
    });
}

+ (NSDictionary<NSString *, id> *)recordWithRID:(NSString *)rid
                                          bytes:(unsigned long long)bytes
                                      durationH:(double)durationH
                                         status:(NSString *)status
                                       progress:(double)progress {
    return @{
        @"rid" : rid,
        @"bytes" : @(bytes),
        @"durationH" : @(durationH),
        @"status" : status,
        @"progress" : @(progress),
        @"source" : @"device",
    };
}

+ (NSDictionary<NSString *, id> *)buildSnapshotForScenario:(DemoScenario)scenario {
    NSMutableArray *records = [NSMutableArray array];
    NSMutableDictionary *snap = [NSMutableDictionary dictionary];
    NSMutableDictionary *device = [NSMutableDictionary dictionary];
    NSMutableDictionary *sync = [NSMutableDictionary dictionary];
    device[@"name"] = @"ER1 0300";
    device[@"battery"] = @94;
    device[@"charging"] = @NO;
    device[@"curStatus"] = @0;
    device[@"statusText"] = @"空闲";
    device[@"actionTitle"] = @"重连";
    sync[@"progress"] = @(-1.0);
    sync[@"fileIndex"] = @0;
    sync[@"fileTotal"] = @0;
    sync[@"lastSyncText"] = @"今天 03:12";
    snap[@"uploadConfigured"] = @YES;
    snap[@"pending"] = @2;

    switch (scenario) {
        case DemoScenarioEmpty:
            device[@"connected"] = @NO;
            device[@"statusText"] = @"未连接";
            device[@"actionTitle"] = @"连接";
            device[@"battery"] = @(-1);
            sync[@"phase"] = @"notConnected";
            sync[@"detail"] = @"点「连接」开始；连上后会自动同步";
            snap[@"uploadConfigured"] = @NO;
            snap[@"banner"] = @"上传未配置：填 Worker 地址与 Access Token";
            snap[@"pending"] = @0;
            sync[@"lastSyncText"] = @"从未同步";
            break;
        case DemoScenarioConnected:
            device[@"connected"] = @YES;
            sync[@"phase"] = @"idle";
            sync[@"detail"] = @"点「同步」，或等设备连上后自动开始";
            [records addObject:[self recordWithRID:@"R20261018230251" bytes:11747334 durationH:24 status:@"pending" progress:-1]];
            [records addObject:[self recordWithRID:@"R20261017224108" bytes:4820134 durationH:10.7 status:@"pending" progress:-1]];
            break;
        case DemoScenarioSyncing:
            device[@"connected"] = @YES;
            sync[@"phase"] = @"reading";
            sync[@"detail"] = @"同步中 · 第 2/3 条";
            sync[@"progress"] = @0.45;
            sync[@"currentFile"] = @"R20261018230251";
            sync[@"fileIndex"] = @2;
            sync[@"fileTotal"] = @3;
            [records addObject:[self recordWithRID:@"R20261018230251" bytes:11747334 durationH:24 status:@"syncing" progress:0.45]];
            [records addObject:[self recordWithRID:@"R20261017224108" bytes:4820134 durationH:10.7 status:@"pending" progress:-1]];
            [records addObject:[self recordWithRID:@"R20261016082133" bytes:9210344 durationH:19 status:@"pending" progress:-1]];
            snap[@"pending"] = @3;
            break;
        case DemoScenarioDone: {
            device[@"connected"] = @YES;
            sync[@"phase"] = @"done";
            sync[@"detail"] = @"3 条记录已入库，2 条已上传";
            sync[@"progress"] = @1.0;
            [records addObject:[self recordWithRID:@"R20261018230251" bytes:11747334 durationH:24 status:@"uploaded" progress:-1]];
            [records addObject:[self recordWithRID:@"R20261017224108" bytes:4820134 durationH:10.7 status:@"uploaded" progress:-1]];
            [records addObject:[self recordWithRID:@"R20261016082133" bytes:9210344 durationH:19 status:@"synced" progress:-1]];
            snap[@"pending"] = @1;
            break;
        }
        case DemoScenarioError: {
            device[@"connected"] = @YES;
            device[@"charging"] = @YES;
            device[@"statusText"] = @"充电/线缆占用";
            sync[@"phase"] = @"blocked_charging";
            sync[@"detail"] = @"拔掉数据线后会自动同步，或点「稍后重试」";
            sync[@"error"] = @"设备在充电/接电脑，拔线后再同步";
            sync[@"reason"] = @"usb_occupied";
            [records addObject:[self recordWithRID:@"R20261018230251" bytes:11747334 durationH:24 status:@"pending" progress:-1]];
            [records addObject:[self recordWithRID:@"R20261017224108" bytes:4820134 durationH:10.7 status:@"pending" progress:-1]];
            snap[@"pending"] = @2;
            break;
        }
        case DemoScenarioSettings:
            device[@"connected"] = @YES;
            sync[@"phase"] = @"idle";
            sync[@"detail"] = @"点「同步」，或等设备连上后自动开始";
            snap[@"openSettings"] = @YES;
            [records addObject:[self recordWithRID:@"R20261018230251" bytes:11747334 durationH:24 status:@"uploaded" progress:-1]];
            break;
        case DemoScenarioWaitingWiFi: {
            device[@"connected"] = @YES;
            sync[@"phase"] = @"waiting_wifi";
            sync[@"detail"] = @"已同步，连上 Wi-Fi 后自动上传";
            sync[@"lastSyncText"] = @"今天 09:38";
            NSMutableDictionary *w =
                [[self recordWithRID:@"R20261018230251" bytes:11747334 durationH:24
                              status:@"waiting_wifi" progress:-1] mutableCopy];
            w[@"lastError"] = @"等待 Wi-Fi（已开启仅 Wi-Fi 上传）";
            [records addObject:w];
            [records addObject:[self recordWithRID:@"R20261017224108" bytes:4820134 durationH:10.7 status:@"uploaded" progress:-1]];
            snap[@"pending"] = @1;
            break;
        }
/* ---------------------------------------------------------------- v18（UX v5） */
        case DemoScenarioV5Main:
        case DemoScenarioV5Empty:
        case DemoScenarioV5Syncing:
        case DemoScenarioV5Uploading:
        case DemoScenarioV5SyncFail:
        case DemoScenarioV5UploadFail: {
            device[@"connected"] = @YES;
            device[@"charging"] = @NO;
            device[@"statusText"] = @"空闲";
            device[@"actionTitle"] = @"重连";
            sync[@"lastSyncText"] = @"今天 23:10";
            sync[@"lastUploadText"] = @"昨天 22:04";
            snap[@"uploadConfigured"] = @YES;

            /* 四个记录行 = 设计稿 v5 §4 的那四条 */
            {
                if (scenario == DemoScenarioV5Syncing) {
                    [records addObject:[self recordWithRID:@"R20261016093012" bytes:2202009 durationH:6
                                                    status:@"syncing" progress:0.45]];
                    [records addObject:[self recordWithRID:@"R20261017224108" bytes:4820134 durationH:10.7
                                                    status:@"synced" progress:-1]];
                    [records addObject:[self recordWithRID:@"R20261018230251" bytes:11747334 durationH:24
                                                    status:@"uploaded" progress:-1]];
                    [records addObject:[self recordWithRID:@"R20261014071102" bytes:1468006 durationH:3
                                                    status:@"pending" progress:-1]];
                } else if (scenario == DemoScenarioV5Uploading) {
                    [records addObject:[self recordWithRID:@"R20261018230251" bytes:11747334 durationH:24
                                                    status:@"uploading" progress:0.66]];
                    [records addObject:[self recordWithRID:@"R20261017224108" bytes:4820134 durationH:10.7
                                                    status:@"synced" progress:-1]];
                    [records addObject:[self recordWithRID:@"R20261016093012" bytes:2202009 durationH:6
                                                    status:@"pending" progress:-1]];
                    [records addObject:[self recordWithRID:@"R20261014071102" bytes:1468006 durationH:3
                                                    status:@"pending" progress:-1]];
                } else if (scenario == DemoScenarioV5SyncFail) {
                    [records addObject:[self recordWithRID:@"R20261016093012" bytes:2202009 durationH:6
                                                    status:@"pending" progress:-1]];
                    [records addObject:[self recordWithRID:@"R20261017224108" bytes:4820134 durationH:10.7
                                                    status:@"synced" progress:-1]];
                    [records addObject:[self recordWithRID:@"R20261014071102" bytes:1468006 durationH:3
                                                    status:@"pending" progress:-1]];
                    [records addObject:[self recordWithRID:@"R20261018230251" bytes:11747334 durationH:24
                                                    status:@"uploaded" progress:-1]];
                } else if (scenario == DemoScenarioV5UploadFail) {
                    [records addObject:[self recordWithRID:@"R20261017224108" bytes:4820134 durationH:10.7
                                                    status:@"failed" progress:-1]];
                    [records addObject:[self recordWithRID:@"R20261016093012" bytes:2202009 durationH:6
                                                    status:@"pending" progress:-1]];
                    [records addObject:[self recordWithRID:@"R20261014071102" bytes:1468006 durationH:3
                                                    status:@"pending" progress:-1]];
                    [records addObject:[self recordWithRID:@"R20261018230251" bytes:11747334 durationH:24
                                                    status:@"uploaded" progress:-1]];
                } else if (scenario == DemoScenarioV5Main) {
                    [records addObject:[self recordWithRID:@"R20261018230251" bytes:11747334 durationH:24
                                                    status:@"uploaded" progress:-1]];
                    [records addObject:[self recordWithRID:@"R20261017224108" bytes:4820134 durationH:10.7
                                                    status:@"synced" progress:-1]];
                    [records addObject:[self recordWithRID:@"R20261016093012" bytes:2202009 durationH:6
                                                    status:@"pending" progress:-1]];
                    [records addObject:[self recordWithRID:@"R20261014071102" bytes:1468006 durationH:3
                                                    status:@"pending" progress:-1]];
                }
            }

            switch (scenario) {
                case DemoScenarioV5Syncing:
                    sync[@"phase"] = @"reading";
                    sync[@"detail"] = @"同步中第 2 条";
                    sync[@"progress"] = @0.45;
                    sync[@"currentFile"] = @"R20261016093012";
                    sync[@"fileIndex"] = @2;
                    sync[@"fileTotal"] = @2;
                    snap[@"pending"] = @2;
                    break;
                case DemoScenarioV5Uploading:
                    sync[@"phase"] = @"uploading";
                    sync[@"detail"] = @"上传中 4/6 个文件";
                    sync[@"progress"] = @0.66;
                    sync[@"uploading"] = @YES;
                    sync[@"uploadCurrentRID"] = @"R20261018230251";
                    sync[@"uploadDone"] = @4;
                    sync[@"uploadTotal"] = @6;
                    snap[@"pending"] = @2;
                    break;
                case DemoScenarioV5SyncFail:
                    sync[@"phase"] = @"error";
                    sync[@"detail"] = @"同步失败：蓝牙连接中断";
                    sync[@"error"] = @"蓝牙连接中断";
                    snap[@"pending"] = @2;
                    break;
                case DemoScenarioV5UploadFail:
                    sync[@"phase"] = @"error";
                    sync[@"detail"] = @"上传失败：网络错误";
                    sync[@"uploadError"] = @"网络错误，请检查网络后重试";
                    snap[@"pending"] = @2;
                    break;
                case DemoScenarioV5Empty:
                    sync[@"phase"] = @"idle";
                    sync[@"detail"] = @"";
                    snap[@"pending"] = @0;
                    break;
                default: /* DemoScenarioV5Main */
                    sync[@"phase"] = @"idle";
                    sync[@"detail"] = @"";
                    snap[@"pending"] = @2;
                    break;
            }
            break;
        }
        default:
            break;
    }
    snap[@"device"] = device;
    snap[@"sync"] = sync;
    snap[@"records"] = records;
    return snap;
}

+ (BOOL)active {
    [self loadDemoState];
    return gScenario != DemoScenarioNone;
}

+ (DemoScenario)scenario {
    [self loadDemoState];
    return gScenario;
}

+ (NSDictionary<NSString *, id> *)snapshot {
    [self loadDemoState];
    return gSnapshot;
}

#else  /* 真机：空实现，编译期不含任何 demo 字符串 */

+ (BOOL)active {
    return NO;
}
+ (DemoScenario)scenario {
    return DemoScenarioNone;
}
+ (NSDictionary<NSString *, id> *)snapshot {
    return nil;
}

#endif

@end
