/* Er1FileSyncAdapter.h —— CoreBluetooth ↔ C 回读引擎的薄适配层（ObjC ARC）
 *
 * 契约：设计记录（未公开） §4（C 引擎 ABI）、§5（本文件职责）。
 *
 * 分工（**逻辑一律不在 ObjC 里**）：
 *   * 帧构造/解析、回读状态机、offset 推进、重发/退避/预算、断连续传 —— 全在
 *     `ios/core/er1_file_sync.c`（可移植 C99，由 sync-engine 交付）。
 *   * 本类只做三件事：
 *       1. 把 CoreBluetooth `didUpdateValue` 的字节喂 `er1_sync_feed()`；
 *       2. 把引擎 `send` 回调的帧写到 write 特征（经 `Er1SyncTransport`）；
 *       3. 实现引擎 `Er1SyncIO` 的落盘/持久化/校验回调，
 *          其中文件系统部分委托给 `SyncStore`（.partial 追加 / rename / state.json / CRC 校验）。
 *   * HR notify 周期（或任何定时器）调 `-tick` → `er1_sync_tick()`（超时重发/预算）。
 *
 * 为什么用 `Er1SyncTransport` 协议而不是直接拿 CBCentralManager：
 *   1. 本仓库的 `Er1Central` 是"实时波形桥"的中央设备管理器，**没有**对外暴露
 *      peripheral/characteristic 的写接口；要在回读期间复用同一条 BLE 连接，只能
 *      由它的 owner 加 3 个方法（见下）来桥接。不越权改别人文件，所以定成协议。
 *   2. 同一份适配层要在 macOS mule 里复用（那里没有真蓝牙），transport 换成
 *      "设备模拟器"即可——**回读逻辑零分叉**。
 *
 * `Er1Central` 侧需要补的最小实现（3 个方法，1 行转发，属 Er1Central 的 scope）：
 *
 *     - (BOOL)er1SyncWriteFrame:(NSData *)frame error:(NSError **)error {
 *         return [self writeToWriteCharacteristic:frame error:error];   // write-without-response 优先
 *     }
 *     - (BOOL)er1SyncIsConnected { return self.state == Er1LinkStateConnected; }
 *     - (void)er1SyncSetPollingPaused:(BOOL)paused { self.rtPollPaused = paused; }
 *
 * 回读期间**必须**暂停 0x03（GET_RT_DATA）轮询：BLE 链路一次只能有一个在飞的事务，
 * 0x03 的 200 ms 轮询会和 0xF3 抢带宽并把响应交错进拆包器（引擎有 CRC 重同步，
 * 但会白白丢包）。`-start` 时置 YES，`-stop`/DONE/ERROR 时置 NO。
 *
 * 线程模型：所有方法都在**同一个串行队列**上调用（iOS 上是 Er1Central 的 BLE 队列；
 * mule 是主线程）。回调默认在调用线程上**同步**执行；若设置了 `callbackQueue` 则
 * 异步投递到该队列（iOS 上给主队列即可）。
 */

#import <Foundation/Foundation.h>

#import "SyncStore.h"

NS_ASSUME_NONNULL_BEGIN

@class Er1FileSyncAdapter;

/** 适配层需要 owner 提供的 BLE 能力（Er1Central / mule 的设备模拟器实现）。 */
@protocol Er1SyncTransport <NSObject>
/** 写一帧到 write 特征。成功返回 YES。允许异步真正发出（引擎靠超时重发兜底）。 */
- (BOOL)er1SyncWriteFrame:(NSData *)frame error:(NSError *_Nullable *_Nullable)error;
/** 链路是否已连接（断开时引擎不该继续等响应）。 */
- (BOOL)er1SyncIsConnected;
/** 回读期间暂停 0x03 实时轮询（YES=暂停）。 */
- (void)er1SyncSetPollingPaused:(BOOL)paused;
@end

typedef NS_ENUM(NSInteger, Er1FileSyncAdapterState) {
    Er1FileSyncAdapterStateIdle = 0,
    Er1FileSyncAdapterStateRunning,
    Er1FileSyncAdapterStateBackoff,
    Er1FileSyncAdapterStateDone,
    Er1FileSyncAdapterStateError,
};

@interface Er1FileSyncAdapter : NSObject

- (instancetype)initWithStore:(SyncStore *)store NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

@property (nonatomic, strong, readonly) SyncStore *store;
@property (nonatomic, weak, nullable) id<Er1SyncTransport> transport;
/** nil（默认）= 调用线程同步回调；非 nil = 异步投递。 */
@property (nonatomic, strong, nullable) dispatch_queue_t callbackQueue;

/** 状态机事件：{@"event": @"state", @"state": <名字>, @"name": ..., @"offset": @, @"size": @} */
@property (nonatomic, copy, nullable) void (^eventHandler)(NSDictionary<NSString *, id> *event);
/** 一个文件完成且通过 CRC 校验：name + 最终 .dat 路径（引擎传 NULL，由 SyncStore 决定路径）。 */
@property (nonatomic, copy, nullable) void (^fileDoneHandler)(NSString *name, NSString *datPath);
@property (nonatomic, copy, nullable) void (^logHandler)(NSString *message);
/** 引擎进入 DONE / ERROR（一轮回读结束）。 */
@property (nonatomic, copy, nullable) void (^finishHandler)(Er1FileSyncAdapterState state, NSString *_Nullable error);

// ---------------------------------------------------------------- 生命周期

/** 幂等：会由引擎内部 state_load 续传（断连重连后**不从头下**）。会置 pollingPaused=YES。 */
- (void)start;
/** 优雅取消：引擎发 0xF4，恢复 0x03 轮询。 */
- (void)stop;
/** 断连通知（CoreBluetooth centralManager:didDisconnectPeripheral:）：仅记录状态，
 *  真正的续传由重连后的 `-start` 触发（引擎会重新 LIST 并按已落盘 offset 续）。 */
- (void)noteDisconnected:(NSString *)reason;
/** 重连成功：等价于再 `-start`（幂等）。 */
- (void)noteConnected;

// ---------------------------------------------------------------- 数据入口

/** CoreBluetooth `didUpdateValueForCharacteristic` 收到的 notify 字节。 */
- (void)feedNotifyBytes:(NSData *)data;
/** HR notify / 周期性看门狗（建议 250 ms 一次）：驱动超时重发与会话预算。 */
- (void)tick;
/** 充电闸门（0xE4 的 state 由引擎自己解析；这里给 App 侧从 RT param
 *  `battery_state`(bit6-7) 得到的状态）：非 0 视为充电/线缆占用。 */
- (void)noteBatteryState:(uint8_t)batteryState;

// ---------------------------------------------------------------- 状态

@property (nonatomic, readonly) Er1FileSyncAdapterState state;
/** 引擎终态原因（契约 §4 诊断 `er1_sync_reason`）：complete / no_files / budget /
 *  verify_failed / cancelled / charging_gate / device_occupied / send_failed…；运行中 nil。 */
@property (nonatomic, readonly, copy, nullable) NSString *lastReason;

/** **只 LIST**（下拉刷新语义）：调用引擎 `er1_sync_start_list_only` —— 本次会话只发 0xE4/0xF1，
 *  LIST 成功即 finish("listed")，**不发 0xF2**；不 OPEN/READ、不写 .dat、不影响续传状态。
 *  完成后回调 `[{name, done}]`（done 取自 er1_sync_is_done）。超时 3s。 */
- (void)refreshListWithCompletion:(void (^)(NSArray<NSDictionary *> *_Nullable list,
                                            NSError *_Nullable error))completion;
/** 可 JSON 序列化的状态快照（进度/计数/最近错误），给 UI 或 mule 打印。 */
- (NSDictionary<NSString *, id> *)statusJSON;
- (nullable NSString *)statusJSONString;

@end

NS_ASSUME_NONNULL_END
