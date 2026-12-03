/* RrCsv：逐拍 RR 落盘（SPEC §4.5，本项目的"真用途"）
 *
 * 文件：Documents/rr_<yyyyMMdd_HHmmss>.csv，表头固定：
 *   t_ms_since_start,unix_ms,rr_ms,hr_bpm,contact,flags,rpeak_index
 * 单文件上限 5 MB（超了就换新文件，不删旧文件）；停桥不删文件。
 * 用途：用户把 CSV 直接丢进仓库的 nk2/ 分析流水线做 HRV/形态学分析。
 */
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface RrCsv : NSObject

/** 当前写入的文件路径（未打开时为 nil）。 */
@property (nonatomic, readonly, copy, nullable) NSString *filePath;

/** 新建一个 CSV 文件并写表头。返回是否成功。 */
- (BOOL)openNew;

/** 追加一行（每拍调用一次）。 */
- (void)appendTMs:(double)tMs
           unixMs:(long long)unixMs
             rrMs:(double)rrMs
               hr:(int)hr
          contact:(BOOL)contact
            flags:(int)flags
        peakIndex:(long)peakIndex;

/** 关闭文件句柄（文件保留）。 */
- (void)closeFile;

/** Documents 下最新（按文件名时间戳）的 rr_*.csv；没有则 nil。 */
+ (nullable NSString *)latestFilePath;

@end

NS_ASSUME_NONNULL_END
