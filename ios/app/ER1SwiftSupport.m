/* ER1SwiftSupport.m —— 见 .h（SwiftUI 层的 ObjC 薄封装，不改变任何既有逻辑）。 */

#import "ER1SwiftSupport.h"

#import "Log.h"

void ER1UILogLine(NSString *line) {
    if (line.length == 0) return;
    [Log info:@"%@", line];
}

void ER1UILogWarn(NSString *line) {
    if (line.length == 0) return;
    [Log warn:@"%@", line];
}
