/* ER1 RR 桥 —— 启动打点与崩溃捕获（实现）
 *
 * 背景：App 在 LiveContainer 里"黑屏一闪就退回桌面"，没有任何日志可看。
 * 为了在真机上把"崩在哪一步"变成可读的信息，这里做三件事：
 *
 *   1. 启动打点：每到一个关键阶段就往 Documents/boot.log 追加一行（带毫秒时间戳）。
 *      写文件用 write(2) 直接落盘，不依赖 ObjC 运行时，进程被 SIGKILL 前也能留下痕迹。
 *   2. 未捕获 ObjC 异常：记下异常名、原因、调用栈符号。
 *   3. 致命信号（SIGSEGV/SIGBUS/SIGILL/SIGFPE/SIGTRAP）：记下信号名后再按默认行为死掉，
 *      详细位置由系统 .ips 崩溃日志补（本文件只负责"最后走到哪一步"）。
 *      SIGABRT 不接管：iOS 的异常终止由系统生成 .ips，接管反而可能丢信息。
 */
#import "Diag.h"

#import <Foundation/Foundation.h>

#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

/* 单文件上限，超过就重新开始（诊断用，不需要滚动） */
static const off_t kBootLogMaxBytes = 256 * 1024;
/* 异步信号安全：只用一个预先打开的 fd，handler 里不做任何 ObjC 调用 */
static int g_boot_fd = -1;

static NSString *er1_documents_dir(void) {
    NSArray<NSString *> *paths =
        NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES);
    NSString *doc = paths.firstObject;
    if (doc.length == 0) {
        doc = NSTemporaryDirectory();
    }
    return doc;
}

NSString *er1_diag_log_path(void) {
    return [er1_documents_dir() stringByAppendingPathComponent:@"boot.log"];
}

/* 格式化一行 "HH:MM:SS.mmm stage" 并 append。 */
static void er1_diag_append(const char *stage) {
    if (g_boot_fd < 0) {
        return;
    }
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    struct tm tmv;
    localtime_r(&ts.tv_sec, &tmv);

    char line[1024];
    int n = snprintf(line, sizeof(line), "%02d:%02d:%02d.%03ld %s\n",
                     tmv.tm_hour, tmv.tm_min, tmv.tm_sec,
                     (long)(ts.tv_nsec / 1000000L), stage ? stage : "(null)");
    if (n > 0) {
        ssize_t ignored = write(g_boot_fd, line, (size_t)n);
        (void)ignored;
    }
}

static void er1_diag_signal_handler(int sig) {
    const char *name = "SIGNAL (unknown)";
    switch (sig) {
        case SIGSEGV: name = "SIGNAL SIGSEGV (野指针/越界)"; break;
        case SIGBUS:  name = "SIGNAL SIGBUS"; break;
        case SIGILL:  name = "SIGNAL SIGILL"; break;
        case SIGFPE:  name = "SIGNAL SIGFPE"; break;
        case SIGTRAP: name = "SIGNAL SIGTRAP"; break;
        default: break;
    }
    if (g_boot_fd >= 0) {
        ssize_t ignored = write(g_boot_fd, name, strlen(name));
        ignored = write(g_boot_fd, "\n", 1);
        (void)ignored;
    }
    /* 恢复默认处理并重新抛出，保留系统 .ips 崩溃日志 */
    signal(sig, SIG_DFL);
    raise(sig);
}

static void er1_diag_uncaught_exception(NSException *exception) {
    NSString *msg = [NSString stringWithFormat:
        @"\n=== 未捕获 ObjC 异常 ===\nname: %@\nreason: %@\ncallStack:\n%@\n",
        exception.name, exception.reason,
        [exception.callStackSymbols componentsJoinedByString:@"\n"]];
    er1_diag_append(msg.UTF8String);
    fprintf(stderr, "%s", msg.UTF8String);
    fflush(stderr);
}

void er1_diag_install(void) {
    NSString *path = er1_diag_log_path();

    struct stat st;
    if (stat(path.fileSystemRepresentation, &st) == 0 && st.st_size > kBootLogMaxBytes) {
        unlink(path.fileSystemRepresentation);
    }
    g_boot_fd = open(path.fileSystemRepresentation, O_WRONLY | O_CREAT | O_APPEND, 0644);

    /* 每次启动先打分隔线，方便区分多次启动 */
    er1_diag_append("========== boot ==========");

    NSSetUncaughtExceptionHandler(&er1_diag_uncaught_exception);
    signal(SIGSEGV, er1_diag_signal_handler);
    signal(SIGBUS, er1_diag_signal_handler);
    signal(SIGILL, er1_diag_signal_handler);
    signal(SIGFPE, er1_diag_signal_handler);
    signal(SIGTRAP, er1_diag_signal_handler);
}

void er1_diag_mark(const char *stage) {
    er1_diag_append(stage);
    /* 同时打 stderr：连着 Xcode / Console.app 时可直接看到 */
    fprintf(stderr, "[boot] %s\n", stage ? stage : "(null)");
    fflush(stderr);
}
