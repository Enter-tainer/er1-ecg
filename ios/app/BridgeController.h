/* BridgeController：状态机 + 流水线装配
 *
 *   Er1Central ──RtParam+125Hz 波形──► IndexAligner ──► RPeakDetector ──► HrPeripheral
 *        ▲                                    │                │
 *        └── 200ms 轮询 GET_RT_DATA            └─ 缺口→mark_gap   └─ 每拍 1 个 RR(0x2A37)
 *
 * 状态机（SPEC §4.2）：idle → scanning → connecting → streaming(RR) ↔ degraded(仅 HR)
 *                      → reconnecting → error
 *
 * 降级判据（对齐 bridge/main.py:513-540，全部按"时间"而不是块数）：
 *   * wave_timeout_s   = 3.0 s：这么久没有可用波形 → 降级
 *   * no_peak_timeout_s= 5.0 s：波形在但这么久没检出 R 峰 → 降级
 *   * 恢复：又有可用波形且检出峰 → 立刻回到 RR
 *
 * 线程：全部在主队列（CoreBluetooth 回调、定时器、core 调用都不加锁）。
 */
#import <Foundation/Foundation.h>

#import "er1_proto.h"

NS_ASSUME_NONNULL_BEGIN

typedef NS_ENUM(NSInteger, BridgeMode) {
    BridgeModeIdle = 0, /* 未开始 */
    BridgeModeScanning, /* 扫描中 */
    BridgeModeConnecting, /* 连接中 */
    BridgeModeStreaming, /* 桥接中(RR) */
    BridgeModeDegraded, /* 降级(仅 HR) */
    BridgeModeReconnecting, /* 重连中 */
    BridgeModeError, /* 错误 */
    /* 已连接但设备没在测量（curStatus 0/3/4/5）。
       这时不该显示「降级(仅 HR)」—— 那是"在测量但波形跟不上"的语义，
       而这里是压根没在测。 */
    BridgeModeNotMeasuring,
};

/* 导联状态：由 ER1 的 `curStatus` 推导，**不要**用 sysFlag 的位去判断。
 *
 * 口径来源（三处官方证据 + 真机实测，见 webble/app.js:399-411 与 docs/ble-protocol.md:290）：
 *   官方 VTMBLEStruct.h:248 / LepuDemo README:1104 给出 curStatus 枚举：
 *     0 空闲待机（官方定义里就含"导联脱落"）  1 测量准备  2 记录中  3 分析存储中
 *     4 已存储成功  5 少于 30s 未保存  6 复测  7 导联脱落(lead off)
 *   官方 ER1 SDK 的 RtParam 解析**不解析 sysFlag bit3**；真机实测贴合与离体该位都是 0，
 *   是无效位。
 *
 * 所以「正常」只给 1/2/6（真的在测量）；0 明说「未在测量」而不是谎报正常；
 * 3/4/5 是测量后的收尾状态，同样不报正常。 */
typedef NS_ENUM(NSInteger, BridgeLeadState) {
    BridgeLeadUnknown = 0, /* 还没收到数据 */
    BridgeLeadMeasuring,   /* 测量中（curStatus 1/2/6）：导联才有意义 */
    BridgeLeadOff,         /* 设备主动报导联脱落（curStatus=7） */
    BridgeLeadIdle,        /* 空闲待机（curStatus=0，官方定义含导联脱落） */
    BridgeLeadFinishing,   /* 收尾状态（curStatus 3/4/5） */
};

@interface BridgeStats : NSObject
@property (nonatomic) unsigned long long chunks;      /* 块 */
@property (nonatomic) unsigned long long waveSamples; /* 波形样本 */
@property (nonatomic) unsigned long long peaks;       /* R峰 */
@property (nonatomic) unsigned long long rrNotified;  /* 已发 RR */
@property (nonatomic) unsigned long long droppedChunks; /* 丢块 */
@property (nonatomic) unsigned long long waveGaps;    /* 波形缺口次数 */
@property (nonatomic) unsigned long long hrOnlyNotified;
@property (nonatomic) unsigned long long rrGated;   /* 被 rpd_signal_usable 门控拦下的 RR */
@property (nonatomic) unsigned long long reconnects;  /* 重连 */
@property (nonatomic) unsigned crcErrors;             /* CRC错 */
@property (nonatomic) unsigned long long notifyDrops;
@property (nonatomic) unsigned long long notifyErrors;
@property (nonatomic) NSUInteger maxNotifyLength;
@property (nonatomic) unsigned partialBytes;
- (NSString *)countLine; /* SPEC §4.3 固定计数行 */
@end

@class BridgeController;

@protocol BridgeControllerDelegate <NSObject>
@optional
- (void)bridgeDidUpdate:(BridgeController *)c;
@end

@interface BridgeController : NSObject

@property (nonatomic, weak, nullable) id<BridgeControllerDelegate> delegate;

@property (nonatomic, readonly, getter=isRunning) BOOL running;
@property (nonatomic, readonly) BridgeMode mode;
@property (nonatomic, readonly, copy) NSString *modeText;
@property (nonatomic, readonly, copy) NSString *deviceText;
@property (nonatomic, readonly) BridgeStats *stats;

@property (nonatomic, readonly) int lastHr;
@property (nonatomic, readonly) double lastRrMs;
@property (nonatomic, readonly) NSArray<NSNumber *> *recentRR; /* 最近 5 个 RR(ms) */
@property (nonatomic, readonly) double rmssd;
@property (nonatomic, readonly) double sdnn;
@property (nonatomic, readonly) int rrCount;
@property (nonatomic, readonly) int battery;
@property (nonatomic, readonly) NSUInteger subscriberCount;
@property (nonatomic, readonly) int lastFlags;
/* 电极接触（ER1 RT_DATA 帧里的 contact 位）。只在 streaming/degraded 时才有意义，
   收到第一块数据之前是 YES 的初值，不要直接拿去显示。 */
@property (nonatomic, readonly) BOOL contact;

/* ER1 原始 curStatus（0~7，见 BridgeLeadState 的说明）。 */
@property (nonatomic, readonly) int curStatus;
/* 由 curStatus 推导的导联状态。**UI 显示导联请用这个，不要用 contact。** */
@property (nonatomic, readonly) BridgeLeadState leadState;
/* 导联状态的中文短标签（直接上屏） */
@property (nonatomic, readonly, copy) NSString *leadText;
@property (nonatomic, readonly) double uptime;
@property (nonatomic, readonly) NSString *csvPath;

/** ER1 名字匹配子串（运行中修改会在下次重连时生效）。 */
@property (nonatomic, copy) NSString *nameSubstring;
/** 对外广播标准 BLE 心率服务 0x180D（HRS 桥接）。默认 YES；关掉后只写 CSV / Health。 */
@property (nonatomic) BOOL bridgeEnabled;

- (void)start;
- (void)stop;
- (void)reconnectNow;

// ---------------------------------------------------------------- #40 文件回读

/** 开始回读 ER1 的 R* 记录文件（.dat），复用当前 BLE 连接；期间自动暂停 0x03 实时轮询。
 *  幂等：断连/重连后再调一次，会先 LIST 再按已落盘 offset 续传，不会从头重下。
 *  回读结束（每个文件）后自动跑 ingest（Rust FFI）并尝试上传（需配置 Worker 地址+Token）。 */
- (void)startFileSync;
/** 优雅取消回读（发 0xF4）并恢复 0x03 轮询。 */
- (void)stopFileSync;
/** 回读状态快照（JSON 可序列化）；nil 表示还没初始化。 */
@property (nonatomic, readonly, nullable) NSDictionary<NSString *, id> *fileSyncStatus;

// ---------------------------------------------------------------- 产品 UI 数据源（#40 UX 规格 §2/§3/§4）
//
// 记录页/设置页只读这里的数据，不自己维护状态。所有持久化走 NSUserDefaults / Keychain。

/** 设备卡：{connected, connecting, name, battery(NSNumber,-1 未知), charging, curStatus,
 *  statusText, actionTitle}。 */
@property (nonatomic, readonly) NSDictionary<NSString *, id> *deviceCardInfo;

/** 同步卡状态机快照：
 *  {phase: idle|notConnected|blocked_charging|blocked_recording|listing|reading|verifying|
 *          ingesting|uploading|done|error,
 *   detail: 一行文案, progress: 0..1 或 -1=不确定, currentFile, fileIndex(1 基), fileTotal,
 *   lastSyncAt: NSDate/NSNull, lastSyncText, pending: N, error: 人话原因, reason: 原始 reason,
 *   uploadPhase: 一行文案, uploadDone/uploadTotal: 对象数, uploadError: 上传段人话原因,
 *   uploading: BOOL, uploadCurrentRID: 正在上传的 RID, lastUploadText: 上次上传,
 *   autoUpload: BOOL}
 *
 *  注意：`phase` 是**整条流水线**的状态（回读+上传共用）。记录页要把两段分开上屏时：
 *    * 同步段忙 = phase ∈ {listing, reading, verifying, ingesting}
 *    * 上传段忙 = phase == uploading
 *    * 上传段失败 = phase == error && uploadError 非空
 *    * 同步段失败 = phase == error && uploadError 为空 */
@property (nonatomic, readonly) NSDictionary<NSString *, id> *recordSyncStatus;

/** 记录列表（设备 LIST + 本地历史合并，按 RID 倒序）：
 *  [{rid, bytes, durationH, completedAt, uploadedAt, status: pending|syncing|synced|uploading|uploaded|failed,
 *    progress(0..1 或 -1), source: device|local|both}] */
@property (nonatomic, readonly) NSArray<NSDictionary<NSString *, id> *> *mergedRecords;

/** 同步历史（rid → {bytes,durationH,completedAt,uploadedAt,status,lastError}）。 */
- (nullable NSDictionary<NSString *, id> *)syncHistoryForRID:(NSString *)rid;

/** 上次成功同步时间（nil = 从未）。 */
@property (nonatomic, readonly, nullable) NSDate *lastSyncAt;

/** 上次成功上传时间（nil = 从未）；由历史里 uploadedAt 取最大值，不额外存时间戳。 */
@property (nonatomic, readonly, nullable) NSDate *lastUploadAt;

/** 配置（持久化；默认 自动同步=开 / 同步后自动上传=开 / 仅 Wi-Fi=关 / 通知=开）。 */
@property (nonatomic) BOOL autoSyncEnabled;
/** 「同步后自动上传」（默认开）。关掉后：回读/入库完成的记录停在「未上传」，
 *  由记录页的「上传」按钮手动推；所有自动补传路径都受这个开关约束。 */
@property (nonatomic) BOOL autoUploadAfterSync;
@property (nonatomic) BOOL wifiOnlyUpload;
@property (nonatomic) BOOL notifyOnFinish;
/** Worker 地址：UserDefaults 覆盖 → Info.plist ER1WorkerBaseURL → nil（未配置）。 */
@property (nonatomic, copy, nullable) NSString *workerBaseURL;

/** 手动同步（忽略"自动同步"开关，但仍要求已连接且不充电/不录制）。 */
- (void)syncNowManual;
/** 只停回读；ingest/上传继续（UX §2.3）。 */
- (void)cancelSyncOnly;
/** 下拉刷新：**只 LIST**（引擎 list_only 会话，不发 0xF2、不回读、不上传；未连接则给原因）。 */
- (void)refreshDeviceListWithCompletion:(nullable void (^)(NSString *_Nullable note))completion;
/** 刷新云端 catalog（GET /api/records），用于判断记录是否已上传（含电脑/网页上传）。 */
- (void)refreshCloudRecordsWithCompletion:(nullable void (^)(NSString *_Nullable note))completion;

/** 「稍后重试」：清掉自动同步节流/退避，立刻重跑一次闸门判断（不满足则更新 UI 原因）。 */
- (void)retryBlockedSyncNow;
/** 「重试上传」：把 waiting_wifi/synced 的产物立刻再传一次（Wi-Fi 已就绪时用）。 */
- (void)retryUploadsIfAny;
/** 「上传」（记录页上传段的主按钮）：立刻补传「未上传」的产物。
 *  不受「同步后自动上传」开关和 2s 补传节流限制（用户显式动作）。 */
- (void)uploadPendingNow;
/** 「停止」（记录页上传段）：取消在飞的上传，不再排新 RID；已发出的对象留在断点里，
 *  下次只补缺失的。记录退回「未上传」，不写失败态。 */
- (void)cancelUploadsNow;
/** 「停止等待」：本轮不再自动触发（手动仍可）；前台/重连后恢复。 */
- (void)suppressAutoSyncThisSession;
/** 是否处于"本轮已停止等待"（UI 用来把按钮显示成「立即同步」）。 */
@property (nonatomic, readonly) BOOL autoSyncSuppressed;

/** 阻断/失败原因的人话解释（last_reason → 中文）。 */
- (NSString *)humanTextForReason:(nullable NSString *)reason;

/** 存储占用：{datBytes, artifactBytes, logBytes, totalBytes}。 */
@property (nonatomic, readonly) NSDictionary<NSString *, NSNumber *> *storageUsage;
/** v24（A）起：每条记录**上传成功（commit 完成）后自动删除该 RID 的本机文件**
 *  （`<rid>.dat` + `ingest/<rid>/` 产物），历史行保留（status=uploaded、字节/时长），
 *  记录页仍显示「已上传」。删除失败只记日志，不影响上传成功状态。
 *
 *  这个方法是**兜底**：清理升级到 v24 之前遗留的「已上传但本机还留着」的旧数据
 *  （以及极端情况下自动删除失败的那几条）。保留未上传的 .dat/产物。回调释放字节数。 */
- (void)clearUploadedLocalCacheWithCompletion:(void (^)(unsigned long long freedBytes, NSError *_Nullable error))completion;

/** 上传配置是否齐全（Worker 地址 + Token），UI banner 用。 */
@property (nonatomic, readonly) BOOL uploadConfigured;
/** 未配置上传的原因（人话）；已配置返回 nil。 */
@property (nonatomic, readonly, copy, nullable) NSString *uploadConfigProblem;

/** 凭证来源（keychain / env / service-token.json / nil）。 */
@property (nonatomic, readonly, copy, nullable) NSString *credentialSource;
/** 清除 Keychain 里的 Access Service Token。 */
- (BOOL)clearUploadCredentialsWithError:(NSError **)error;
/** 保存 Token 到 Keychain（设置页用）。 */
- (BOOL)saveUploadCredentialsClientId:(NSString *)clientId
                         clientSecret:(NSString *)secret
                                error:(NSError **)error;

/** 设置页「测试连接」：GET {base}/api/records?limit=1。 */
- (void)testUploadConnectionWithCompletion:(void (^)(BOOL ok, NSString *message))completion;

/** 由 UI 调用：刷新一次（列表/状态），并做自动同步检查（前台/6h）。 */
- (void)uiRefresh;

@end

NS_ASSUME_NONNULL_END
