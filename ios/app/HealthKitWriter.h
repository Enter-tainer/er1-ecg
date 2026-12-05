/* HealthKitWriter.h —— 把桥接出来的数据写进 Apple Health
 *
 * 写三类（都是 Rust 核算完的结果，本文件只负责搬运与节流）：
 *
 *   1. heartRate                    —— 心率，节流到每 60 秒最多一条
 *   2. heartRateVariabilitySDNN     —— HRV SDNN（ms），每 300 秒写一条
 *                                      （值本身是最近 1 分钟窗口算出来的）
 *   3. heartbeatSeries              —— 逐搏 RR（秒），Apple 的"心跳序列"。
 *                                      **默认关闭**，理由见下。
 *
 * 为什么逐拍心跳序列默认关：
 *   每 30 s 收尾一条 sample，连续佩戴就是 **2880 条/天**（一年约 70 万条），
 *   是 HR 的 2 倍、SDNN 的 10 倍。而 Health App 里没有条目能看到它，
 *   我们自己的分析链路（CSV → parquet → 云端）也从不读回 HealthKit ——
 *   等于把已经有更好副本的数据再冗余存一份，还拖累 Health 库的查询与同步。
 *   需要给第三方 HRV App 喂逐搏数据时，界面上把开关打开即可。
 *
 * 两条硬规矩：
 *   - **门控不过就不写**：只有 bridge 判定"可广播 RR"的拍才会到这里，
 *     宁可不写也不往 Health 里塞噪声（噪声会永久污染健康数据）。
 *   - **幂等**：写样本时带 HKMetadataKeySyncIdentifier/SyncVersion，
 *     重连补写同一时间段时系统按新版覆盖，不会重复堆叠。
 */

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

/** 写入权限的系统状态（v24 D：开关必须先看这个，再决定「直接开 / 请求 / 引导去设置」）。
 *
 *  为什么需要它：`requestAuthorizationToShareTypes:` 只有在**从未决定过**时才弹框；
 *  一旦用户拒绝过（或早就授权），系统既不弹框，回调也可能不按预期回来 ——
 *  表现就是用户说的「点了开启没反应」。所以先查 `authorizationStatusForType:`。 */
typedef NS_ENUM(NSInteger, ER1HealthWriteStatus) {
    ER1HealthWriteStatusUnavailable = 0, /* 本机没有 HealthKit 数据（模拟器/iPad 特殊情形） */
    ER1HealthWriteStatusNotDetermined,   /* 从未询问过：可以请求 */
    ER1HealthWriteStatusAuthorized,      /* 已授权写入：直接开 */
    ER1HealthWriteStatusDenied,          /* 已被拒绝：系统不会再弹框，只能引导去设置 */
};

/** 「主页健康开关」点下去之后的最终结论（v33 三态授权逻辑的输出，供 UI（v34 起是 SwiftUI）上屏）。
 *
 *  只在 UI 层用：开关的**回弹**由调用方负责（值没变成 YES 就是回弹），
 *  这里只回答「为什么没开」。 */
typedef NS_ENUM(NSInteger, ER1HealthToggleResult) {
    ER1HealthToggleResultOn = 0,        /* 已开启（系统早已授权 / 刚授权成功） */
    ER1HealthToggleResultOff,           /* 用户主动关 */
    ER1HealthToggleResultUnavailable,   /* 本机不能写健康数据（iPad 特殊情形/无 HealthKit） */
    ER1HealthToggleResultDenied,        /* 系统已明确拒绝过：只能引导去设置 */
    ER1HealthToggleResultFailed,        /* 请求被拒/报错：message 是人话原因 */
};

@interface HealthKitWriter : NSObject

+ (instancetype)shared;

/** 是否写逐搏心跳序列（默认 NO：数据量大且 Health App 里看不到）。 */
@property (nonatomic, assign) BOOL writesHeartbeatSeries;

/** 设备是否支持 HealthKit（iPhone 恒为 YES，iPad 也支持）。 */
- (BOOL)isAvailable;

/** 写入权限的当前系统状态（不弹框、不阻塞，纯查询）。 */
- (ER1HealthWriteStatus)writeAuthorizationStatus;

/** 请求写入授权（只需一次，系统会记住）。callback 在主线程。
 *
 *  v24 语义：先查 `writeAuthorizationStatus` ——
 *    已授权 → 立刻回调 YES（不再调用系统 API）；
 *    已拒绝 → 立刻回调 NO（系统不会弹框，调用方负责引导去设置）；
 *    未决定 → 调 requestAuthorizationToShareTypes，返回后用状态复核真实结果
 *             （系统的 success 只表示「流程跑完」，不代表用户点了允许）。
 */
- (void)requestAuthorizationWithCompletion:(void (^)(BOOL granted, NSError *_Nullable error))cb;

/** 主页「写入健康 App」开关的完整判断（v33 的 healthChanged 逻辑原样搬到这里，供 SwiftUI 调）。
 *
 *  顺序（与 v33 完全一致，不要改）：
 *    关        → 直接关，回调 Off；
 *    无 Health → Unavailable（调用方回弹）；
 *    已授权    → 直接开，**不再** 走 requestAuthorizationToShareTypes（它不会再弹框）；
 *    已拒绝    → Denied（系统不会再弹框，调用方引导去设置 + 回弹）；
 *    未决定    → requestAuthorization，回来按真实结果定（On / Failed）。
 *
 *  @note 回调一律在主线程。授权「飞行中」冻结开关是 UI 的责任（不能在 1s 刷新里被拨回）。
 */
- (void)setWritesHeartbeatSeriesFromUI:(BOOL)on
                            completion:(void (^_Nullable)(ER1HealthToggleResult result,
                                                          NSString *_Nullable message))completion;

/** 写入一个已确认的拍（RR 已过噪声门控）。
 *
 *  @param rrMs     RR 间期（毫秒）
 *  @param hrBpm    瞬时心率
 *  @param date     本拍的绝对时间（由握手时间 + 样本序号换算而来）
 *  @param nnValid  是否计入 HRV（NN 过滤后的有效拍）
 */
- (void)addBeatWithRR:(double)rrMs
                   hr:(double)hrBpm
                 date:(NSDate *)date
              nnValid:(BOOL)nnValid;

/** 写入一次 SDNN（5 分钟窗）。`nnCount` 是该窗参与计算的 NN 条数。 */
- (void)addSDNN:(double)sdnnMs date:(NSDate *)date nnCount:(NSInteger)nnCount;

/** 把攒着的 heartbeat series 收尾（切后台/停止时调用）。 */
- (void)flush;

@end

NS_ASSUME_NONNULL_END
