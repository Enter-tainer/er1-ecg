/* SyncStore.h —— ER1 回读落盘/持久化（ObjC ARC，iOS + macOS 通用）
 *
 * 契约：设计记录（未公开） §5（SyncStore 行）。
 *
 * 职责边界（重要）：
 *   * 这里**只做文件系统**：`Documents/er1sync` 目录、`.partial` 追加/查询大小/rename/
 *     丢弃、`state.json` 原子写、`.dat` 的 CRC-16/CCITT-FALSE 完整性校验、文件保护属性。
 *   * 状态机/重发/退避/预算全在 C 引擎 `ios/core/er1_file_sync.c` 里；本类只实现它
 *     `Er1SyncIO` 的 `partial_* / state_* / data_verify` 回调（由
 *     `Er1FileSyncAdapter.m` 接线）。
 *   * 不碰蓝牙、不碰网络。
 *
 * 目录布局（与引擎的语义对齐）：
 *
 *     <root>/                        Documents/er1sync（iOS）/ App Support/er1sync（macOS）
 *       state.json                   引擎原样给的 JSON（原子写：tmp → fsync → rename → fsync dir）
 *       state.json.tmp               写中间态（崩溃时残留可忽略）
 *       .partial/<name>.part         下载中的字节（append-only）
 *       <name>.dat                   完成并校验过的文件（<name> = RYYYYMMDDHHMMSS）
 *
 * `.dat` 容器（er1lib/ecg.py 已用 3 个真机文件证实；L = 文件长度）：
 *
 *     [0,10)      10B 头：[0]=fileVersion, [1]=fileType, [2,8)=未知, [8,10)=deviceModel u16 LE
 *     [10,L-20)   样本区（每字节 1 个差分编码点）
 *     [L-20,L)    20B 尾：recTime u32 LE | dataCrc u16 LE | reserved[10] | magic u32 LE
 *     magic == 0xA55A0438（文件末 4 字节 38 04 5A A5）
 *     dataCrc == CRC-16/CCITT-FALSE( 文件 [0, L-20) )   poly 0x1021 init 0xFFFF 无反射 xorout 0
 *
 * 安全/健壮性：
 *   * `name` 只允许 `^[RE][0-9]{14}$`（引擎契约：只回读 R* 与可选 E*），任何带
 *     `/`、`\`、`..`、空串的名字一律拒绝——文件名来自 BLE 设备，不能当路径用。
 *   * 追加/rename/state 全部走"失败即回滚 + 明确 NSError"，绝不写半截状态。
 *   * iOS 上把 root 与最终 .dat 设成 NSFileProtectionCompleteUntilFirstUserAuthentication
 *     （后台断连重连时文件仍可读；Complete 会在锁屏后让后台写入失败）。
 */

#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

extern NSString *const SyncStoreErrorDomain;

typedef NS_ENUM(NSInteger, SyncStoreErrorCode) {
    SyncStoreErrorBadName = 1,
    SyncStoreErrorIO = 2,
    SyncStoreErrorTooLarge = 3,
    SyncStoreErrorVerify = 4,
};

@interface SyncStore : NSObject

/** 根目录（`<root>/er1sync` 这一层）。 */
@property (nonatomic, readonly, copy) NSString *rootDir;
/** `.partial` 子目录。 */
@property (nonatomic, readonly, copy) NSString *partialDir;

/** iOS: Documents/er1sync；macOS: ~/Library/Application Support/er1sync。 */
+ (instancetype)defaultStoreWithError:(NSError **)error;
/** 测试/mule 用：显式指定根目录。 */
- (instancetype)initWithRootDir:(NSString *)rootDir NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;

/** 建目录 + 设文件保护。可重复调用。 */
- (BOOL)prepareWithError:(NSError **)error;

// ---------------------------------------------------------------- .partial（引擎回调后端）

/** 追加一段字节到 `<partialDir>/<name>.part`（不存在则创建；已存在则续写末尾）。
 *  返回 NO 时 error 必非 nil。 */
- (BOOL)appendPartialNamed:(NSString *)name
                     bytes:(const void *)bytes
                    length:(NSUInteger)length
                     error:(NSError **)error;

/** 已落盘大小（字节）。文件不存在返回 0。**不会**因打开失败而抛异常。 */
- (uint32_t)partialSizeNamed:(NSString *)name;

/** fsync + rename → `<root>/<name>.dat` + 设文件保护。若最终文件已存在则视为成功（幂等）。 */
- (BOOL)finalizePartialNamed:(NSString *)name error:(NSError **)error;

/** 关闭句柄并删除 `.part`（最终文件不动）。不存在也算成功。 */
- (BOOL)discardPartialNamed:(NSString *)name error:(NSError **)error;

- (NSString *)partialPathNamed:(NSString *)name;
- (NSString *)datPathNamed:(NSString *)name;
- (BOOL)hasFinalDatNamed:(NSString *)name;

// ---------------------------------------------------------------- state.json

/** 原子写（tmp → fsync → rename → fsync 目录）。json 为引擎给的 UTF-8 文本，原样存。 */
- (BOOL)saveStateJSON:(NSString *)json error:(NSError **)error;

/** 读回 state.json；文件不存在返回 nil 且 *error == nil（首次运行）。超过 maxBytes 报错。 */
- (nullable NSString *)loadStateJSONWithMaxBytes:(NSUInteger)maxBytes error:(NSError **)error;

// ---------------------------------------------------------------- 校验

/** 校验 `<root>/<name>.dat`（magic + CRC16 + recTime 合理性）。失败时 error 说明具体哪一项。 */
- (BOOL)verifyDatNamed:(NSString *)name error:(NSError **)error;
/** 同上，任意路径（data_verify 回调里名字可能还没 finalize，用 .part 也能验）。 */
- (BOOL)verifyDatAtPath:(NSString *)path error:(NSError **)error;

/** 只读头/尾的元信息（调试/断言用）：{size, version, file_type, device_model, rec_time, data_crc, magic}。 */
+ (nullable NSDictionary<NSString *, id> *)datTailInfoAtPath:(NSString *)path
                                                       error:(NSError **)error;

/** CRC-16/CCITT-FALSE（poly 0x1021, init 0xFFFF, refin/refout=NO, xorout 0）。 */
+ (uint16_t)crc16CCITTFalse:(const uint8_t *)bytes length:(NSUInteger)length;

/** 统计：本进程累计写入 `.partial` 的字节数（诊断用）。 */
@property (nonatomic, readonly) unsigned long long bytesAppended;

/** 把 path 排除出 iCloud/iTunes 备份（`NSURLIsExcludedFromBackupKey`）。
 *
 *  为什么：er1sync 里是**健康数据**（.dat 原始记录、6 个产物、state.json、日志），
 *  按 Apple 的 HealthKit 数据规范不该进 iCloud 备份（也避免备份把 13 MB/条放大）。
 *  目录级的排除会递归作用于其内容，所以只需要对根目录设一次；
 *  但每个新建的产物根目录（`out/<rid>/`）也单独设一次更稳妥（有可能被单独创建/移动）。
 *  best-effort：失败不阻断回读，返回 NO 由调用方决定是否记日志。 */
+ (BOOL)excludeFromBackup:(NSString *)path error:(NSError **)error;

/** 递归把整棵目录树（含其中每个文件/子目录）排除出 iCloud/iTunes 备份。
 *
 *  目录级 `NSURLIsExcludedFromBackupKey` 对 backupd 是递归生效的，但**校验工具/系统备份
 *  列表**会逐个 item 检查 xattr；健康数据（.dat/产物/state.json/uploaded.json/.partial）
 *  必须每一项都带标记才算合规。目录不大（单条 13MB/几十个文件），开回读时走一遍即可。 */
+ (void)excludeTreeFromBackup:(NSString *)path;

@end

NS_ASSUME_NONNULL_END
