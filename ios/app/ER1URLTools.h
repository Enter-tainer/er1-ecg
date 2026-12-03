/* ER1URLTools.h —— URL path 拼接的纯函数（#40 v18 真机 bug 修复）
 *
 * 病症（v17 真机）：设置页「测试连接」偶发报「Worker 地址不是合法 URL」，但地址是好的。
 * 根因：`NSURLComponents.path` 在 base 没有路径时是 `@""`，而
 *
 *     [@"" stringByAppendingPathComponent:@"api/records"]  ==  @"api/records"   // 缺前导 "/"
 *
 * 于是 `components.URL` 变成 `https://hostapi/records`（host 与 path 粘在一起），
 * NSURL 解析失败 → nil → UI 误报「不是合法 URL」。
 *
 * 契约（ER1URLJoinPath）：
 *   * 结果永远以 "/" 开头（空 base 也给 "/api/records"）；
 *   * base 的尾斜杠与 component 的前斜杠都归一，不产生 "//"；
 *   * 空 component / 空 base 都不崩，等价于只做归一化；
 *   * 纯字符串运算（不解码、不转义），与 `设计记录（未公开）` 的 URL 形状一致。
 *
 * 放在头文件里做成 static inline：App 与宿主机自测可以**跑同一份实现**
 * （`ios/toolchain/sim_shots_v18.sh` 前置的 URL 自测就是这么验证的）。
 *
 * 仅 Foundation，可用于 iOS App 与 macOS host 测试。
 */
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

static inline NSString *ER1URLJoinPath(NSString * _Nullable basePath, NSString * _Nullable component) {
    NSMutableArray<NSString *> *parts = [NSMutableArray array];
    for (NSString *src in @[ basePath ?: @"", component ?: @"" ]) {
        for (NSString *piece in [src componentsSeparatedByString:@"/"]) {
            if (piece.length > 0) [parts addObject:piece];
        }
    }
    return [NSString stringWithFormat:@"/%@", [parts componentsJoinedByString:@"/"]];
}

NS_ASSUME_NONNULL_END
