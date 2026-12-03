/* DemoState.h —— **仅模拟器**的 UI 演示状态注入（真机包编译期不含任何 demo 文案）
 *
 * 目的：截图验收要在没有真 ER1、没有真实网络的情况下复现 6 个界面状态。
 * 用法（Mac）：
 *   SIMCTL_CHILD_ER1_DEMO_STATE=connected xcrun simctl launch <device> com.mgt.er1rrbridge
 *
 * 取值：empty | connected | syncing | done | error | settings | wifi
 *       │ v18（UX v5）：v5 | v5sync | v5upload | v5syncfail | v5uploadfail | v5empty
 * 实现约定：整个实现体包在 `#if TARGET_OS_SIMULATOR` 里；真机编译后 active=NO、snapshot=nil，
 * 且 **不包含 ER1_DEMO_STATE 字符串**（build_local.sh 会验证 IPA strings）。
 */
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

typedef NS_ENUM(NSInteger, DemoScenario) {
    DemoScenarioNone = 0,
    DemoScenarioEmpty,     // 首次打开：未配置上传、设备未连接
    DemoScenarioConnected, // 已连接·空闲·2 条待同步
    DemoScenarioSyncing,   // 同步中：回读第 2/3 条 45%
    DemoScenarioDone,      // 记录列表已上传
    DemoScenarioError,     // 阻断态（充电中）
    DemoScenarioSettings,  // 直接打开设置页
    DemoScenarioWaitingWiFi, // 等待 Wi-Fi（仅 Wi-Fi 上传 + 蜂窝网络）
    /* v18（UX v5）四段结构 + 两段进度/失败的截图态 */
    DemoScenarioV5Main,      // 主态：2 条未同步 / 1 条未上传 / 4 条记录（三种 chip）
    DemoScenarioV5Syncing,   // 同步中：第 2 条 · 共 2 条 · 45%
    DemoScenarioV5Uploading, // 上传中：4/6 个文件 · 11.2 MB · 66%
    DemoScenarioV5SyncFail,  // 同步失败（蓝牙连接中断）
    DemoScenarioV5UploadFail,// 上传失败（网络错误）
    DemoScenarioV5Empty,     // 空态：没有待同步/待上传记录
};

@interface DemoState : NSObject

/** YES = 模拟器且设置了 ER1_DEMO_STATE（真机恒 NO）。 */
@property (class, readonly) BOOL active;
@property (class, readonly) DemoScenario scenario;

/** 演示快照（active 时非 nil）：
 *  {device:{connected,name,battery,charging,curStatus,statusText,actionTitle,connecting},
 *   sync:{phase,detail,progress,currentFile,fileIndex,fileTotal,error,reason,uploadDone,uploadTotal},
 *   records:[{rid,bytes,durationH,status,progress,source}], pending:NSNumber,
 *   lastSyncText:NSString, uploadConfigured:BOOL, banner:NSString?, openSettings:BOOL}
 */
@property (class, readonly, nullable) NSDictionary<NSString *, id> *snapshot;

@end

NS_ASSUME_NONNULL_END
