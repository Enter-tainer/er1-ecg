/* ER1 RR 桥 —— 启动打点与崩溃捕获（诊断用，正式运行也保留）
 *
 * 接口很小：启动时 er1_diag_install() 一次，之后各处 er1_diag_mark("阶段名")。
 * 记录写进 Documents/boot.log，导出日志时跟 er1bridge.log 一起带走。
 */
#import <Foundation/Foundation.h>

#ifdef __cplusplus
extern "C" {
#endif

/** 安装打点文件、未捕获异常处理器与致命信号处理器。必须在 main() 最开头调用。 */
void er1_diag_install(void);

/** 追加一条启动打点（UTF-8，建议用英文/ASCII 短标签）。 */
void er1_diag_mark(const char *stage);

/** boot.log 的绝对路径。 */
NSString *er1_diag_log_path(void);

#ifdef __cplusplus
}
#endif
