/* Er1Central：CBCentralManager —— 扫描 / 连接 / 发现 / 订阅 / 200ms 轮询 / 重连
 *
 * ER1 私有 GATT（仓库已验证，见 ios/SPEC.md §2）：
 *   Service 14839ac4-7d7e-415c-9a42-167340cf2339
 *   Write   8B00ACE7-EB0B-49B0-BBE9-9AEE0A26E1A3（write-without-response 优先）
 *   Notify  0734594A-A8E7-4B1A-A6B1-CD5243059A57
 *
 * 关键点
 * ------
 * * iOS 没有 requestMtu（也拿不到 MAC 地址），所以「快」只能靠
 *   write-without-response：每 200 ms 发一帧 GET_RT_DATA（9 字节），
 *   等 notify 回来解析。若 canSendWriteWithoutResponse == NO，就退回
 *   with-response 或等 peripheralIsReadyToWriteWithoutResponse 回调。
 * * 名字匹配：App 不用 ScanFilter，按广播名子串匹配（默认 "ER1"，界面可改）；
 *   同时兜底匹配 ER1S/ER1-S/ER1-H/ER1-W/ER1-L/VBeat/HHM1 这些别名。
 * * 断连自动重扫，指数退避 0.5s → 1s 封顶（SPEC §4.2）。
 * * 所有 CoreBluetooth 回调都排在主队列；未授权/蓝牙关闭时只报状态，不崩。
 */
#import <CoreBluetooth/CoreBluetooth.h>
#import <Foundation/Foundation.h>

#import "Er1FileSyncAdapter.h" /* Er1SyncTransport（#40 文件回读） */
#import "er1_proto.h"

NS_ASSUME_NONNULL_BEGIN

typedef NS_ENUM(NSInteger, Er1LinkState) {
    Er1LinkStateIdle = 0,
    Er1LinkStateScanning,
    Er1LinkStateConnecting,
    Er1LinkStateConnected,
    Er1LinkStateBackoff,     /* 断连后退避重扫 */
    Er1LinkStateUnavailable, /* 蓝牙关闭/未授权/不支持 */
};

@class Er1Central;

@protocol Er1CentralDelegate <NSObject>
@optional
- (void)er1Central:(Er1Central *)c stateChanged:(Er1LinkState)state text:(NSString *)text;
- (void)er1Central:(Er1Central *)c connected:(NSString *)deviceName;
- (void)er1Central:(Er1Central *)c disconnected:(NSString *)reason;
/* mv 指向内部缓冲，只在回调期间有效；调用方必须立即处理或拷贝。 */
- (void)er1Central:(Er1Central *)c
             chunk:(Er1RtParam)param
              wave:(const float *)mv
             count:(int)n
           invalid:(int)nInvalid;
- (void)er1Central:(Er1Central *)c nativeHr:(int)hr;
- (void)er1Central:(Er1Central *)c log:(NSString *)msg;
@end

/* #40 文件回读（见 设计记录（未公开） §5）：
 *
 * 本类**直接实现** `Er1SyncTransport`（下面 3 个方法），因此
 * `Er1FileSyncAdapter.transport` 可以直接指向一个 Er1Central 实例——回读复用同一条
 * BLE 连接，不需要第二个 CBCentralManager：
 *
 *   1) `-er1SyncWriteFrame:error:`  → 把引擎构造的 0xF2/0xF3/0xF4 写进 write 特征
 *      （write-without-response 优先；写队列满时返回 NO，让引擎靠超时重发）
 *   2) `-er1SyncIsConnected`        → 链路是否 Connected（断开时引擎不空等）
 *   3) `-er1SyncSetPollingPaused:`  → 回读期间**暂停 0x03 实时轮询**（同一条链路一次只
 *      能有一个在飞事务；0x03 的 200 ms 轮询会和 0xF3 抢带宽、把响应交错进拆包器）
 *
 * 回读适配层需要的另外两个钩子（Ack 不想轮询/没有定时器，就由本类驱动）：
 *   * `rawNotifyHandler`：notify 特征上的**原始字节**（含 0xE4/0xF1–0xF4 响应），
 *     适配层拿它喂 `er1_sync_feed()`；桥接解析（RT_DATA）照旧。
 *   * `heartbeatHandler`：看门狗每秒心跳一次，适配层拿它调 `er1_sync_tick()`
 *     （驱动响应超时重发、会话预算）。
 */
@interface Er1Central : NSObject <Er1SyncTransport>

@property (nonatomic, weak, nullable) id<Er1CentralDelegate> delegate;

/** 名字匹配子串（默认 "ER1"）。 */
@property (nonatomic, copy) NSString *nameSubstring;

@property (nonatomic, readonly) Er1LinkState state;
@property (nonatomic, readonly, copy, nullable) NSString *deviceName;
@property (nonatomic, readonly) unsigned crcErrors;
@property (nonatomic, readonly) unsigned droppedBytes;
/* 真机排障三件套：解析器里残留的未成帧字节 / 见过的最大通知长度 / 帧总数 */
@property (nonatomic, readonly) unsigned partialBytes;
@property (nonatomic, readonly) NSUInteger maxNotifyLength;
@property (nonatomic, readonly) unsigned long long frames;
@property (nonatomic, readonly) int lastHr;
@property (nonatomic, readonly) int battery;
@property (nonatomic, readonly) NSUInteger reconnects;
@property (nonatomic, readonly) unsigned long long chunks;
@property (nonatomic, readonly) unsigned timeouts;

/* 观察值：连接后打印 maximumWriteValueLengthForType（写方向，仅供参考；
 * iOS 不能手动 requestMtu，读方向 MTU 由系统协商）。 */
@property (nonatomic, readonly) NSUInteger maxWriteLength;

- (void)start;
- (void)stop;
- (void)reconnectNow;

// ---------------------------------------------------------------- #40 文件回读

/** 回读期间 0x03 实时轮询是否已暂停（默认 NO）。 */
@property (nonatomic, readonly) BOOL pollingPaused;
/** notify 特征原始字节（含 0xE4/0xF1–0xF4 响应）。适配层用来喂 er1_sync_feed。 */
@property (nonatomic, copy, nullable) void (^rawNotifyHandler)(NSData *data);
/** 看门狗 1 Hz 心跳。适配层用来驱动 er1_sync_tick（超时重发/会话预算）。 */
@property (nonatomic, copy, nullable) void (^heartbeatHandler)(void);

@end

NS_ASSUME_NONNULL_END
