/* SettingsView.swift —— 设置页（#40 v34 的信息结构；#66 把「睡眠上传」拆成二级页）
 *
 * 信息结构：
 *   0 健康数据：睡眠上传 → 二级页（同步开关 / 状态 / 服务器凭据 / 立即上传 / 导入历史）
 *   1 诊断    ：导出日志（沿用原实现：Documents/er1bridge.log + UIActivityViewController）
 *   2 关于    ：版本 / 构建时间（Info.plist 的 ER1BuildTime，没有就显示「—」，不编造）
 *
 * 为什么把睡眠上传挪走（#66 的产品反馈）：
 *   「一次性配置（Worker 地址 / Client ID / Secret）」和「日常动作（立即上传 / 导入历史）」
 *   原先平铺在同一张 Form section 里，还夹着一个「保存」按钮 —— 分不清哪些配一次、
 *   哪些每次用，英文名词也没有一句解释。现在首页只留一行入口 + 当前状态，
 *   细节按「用它的顺序」放进 SleepSettingsView.swift。
 *
 * 呈现：主页齿轮 → sheet（自带「完成」关闭），sheet 内用 NavigationStack 下钻。
 */

import SwiftUI
import Combine
import UIKit

/// 设置 sheet 内部的导航目标
enum SettingsRoute: Hashable {
    case sleep
    case backfill
    case workout
}

struct SettingsView: View {

    @Environment(\.dismiss) private var dismiss
    @State private var showNoLogAlert = false
    @State private var path: [SettingsRoute] = []
    @State private var sleep = SleepSyncSnapshot.read()

    /// 设置页自己的 1 s 心跳：SleepSync 的状态在后台线程更新，这里只负责刷新首页那行说明
    private let statusTicker = Timer.publish(every: 1, on: .main, in: .common).autoconnect()

    // MARK: - 数据

    /// Documents/er1bridge.log（不存在 → nil）
    private var logURL: URL? {
        guard let doc = NSSearchPathForDirectoriesInDomains(.documentDirectory, .userDomainMask, true).first
        else { return nil }
        let path = (doc as NSString).appendingPathComponent("er1bridge.log")
        return FileManager.default.fileExists(atPath: path) ? URL(fileURLWithPath: path) : nil
    }

    private var versionText: String {
        let info = Bundle.main.infoDictionary
        let version = (info?["CFBundleShortVersionString"] as? String) ?? "?"
        let build = (info?["CFBundleVersion"] as? String) ?? ""
        return build.isEmpty ? version : "\(version) (\(build))"
    }

    private var buildTimeText: String {
        let value = (Bundle.main.infoDictionary?["ER1BuildTime"] as? String) ?? ""
        return value.isEmpty ? "—" : value
    }

    // MARK: - 视图

    var body: some View {
        NavigationStack(path: $path) {
            Form {
                sleepEntrySection

                Section("诊断") {
                    Button {
                        exportLog()
                    } label: {
                        Text("导出日志")
                    }
                    .accessibilityHint("分享 er1bridge.log")
                }

                Section("关于") {
                    LabeledContent("版本", value: versionText)
                        .accessibilityLabel("版本")
                        .accessibilityValue(versionText)
                    LabeledContent("构建时间", value: buildTimeText)
                        .accessibilityLabel("构建时间")
                        .accessibilityValue(buildTimeText)
                }
            }
            .navigationTitle("设置")
            .navigationDestination(for: SettingsRoute.self) { route in
                switch route {
                case .sleep:
                    SleepSettingsView()
                case .backfill:
                    SleepBackfillView()
                case .workout:
                    WorkoutSettingsView()
                }
            }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .onAppear {
                #if targetEnvironment(simulator)
                SimSleepFixture.applyIfRequested()
                openSleepPageForScreenshotIfNeeded()
                #endif
                refresh()
            }
            .onReceive(statusTicker) { _ in refresh() }
            .alert("没有日志", isPresented: $showNoLogAlert) {
                Button("好", role: .cancel) {}
            } message: {
                Text("还没有生成日志文件")
            }
        }
    }

    // MARK: - 健康数据（睡眠上传入口）

    private var sleepEntrySection: some View {
        Section {
            NavigationLink(value: SettingsRoute.sleep) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("睡眠上传")
                    Text(sleep.summaryLine)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.vertical, 2)
                .accessibilityElement(children: .combine)
                .accessibilityLabel("睡眠上传")
                .accessibilityValue(sleep.summaryLine)
            }
            NavigationLink(value: SettingsRoute.workout) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("锻炼同步")
                    Text("把训练类型与时间标注到 ECG 日图")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                .accessibilityIdentifier("workout-settings-entry")
            }
        } header: {
            Text("健康数据")
        } footer: {
            Text("把「健康」里的睡眠分期与训练摘要传到你自己部署的看板；只读取，不改动健康数据。")
        }
    }

    private func refresh() {
        let next = SleepSyncSnapshot.read()
        if next != sleep { sleep = next }
    }

    // MARK: - 截图钩子（仅模拟器编译，真机不存在）

    #if targetEnvironment(simulator)
    /// ER1_SIM_SLEEP_PAGE=sleep|backfill：设置页弹出后自动下钻到对应二级页（截图用）。
    private func openSleepPageForScreenshotIfNeeded() {
        guard let page = ProcessInfo.processInfo.environment["ER1_SIM_SLEEP_PAGE"], !page.isEmpty
        else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
            path = page == "workout" ? [.workout] : (page == "backfill" ? [.sleep, .backfill] : [.sleep])
        }
    }
    #endif

    // MARK: - 动作（沿用 v33 的导出实现：Documents/er1bridge.log + 系统分享面板）

    private func exportLog() {
        guard let url = logURL else {
            showNoLogAlert = true
            return
        }
        ER1UILogLine("设置：导出日志")
        let activity = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        guard let root = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .flatMap({ $0.windows })
            .first(where: { $0.isKeyWindow })?.rootViewController
        else { return }
        var top = root
        while let presented = top.presentedViewController { top = presented }
        if let popover = activity.popoverPresentationController {
            popover.sourceView = top.view
            popover.sourceRect = CGRect(x: top.view.bounds.midX, y: top.view.bounds.midY, width: 1, height: 1)
        }
        top.present(activity, animated: true)
    }
}
