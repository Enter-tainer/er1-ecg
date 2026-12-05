/* ContentView.swift —— 主页（#40 v36：与 v35 相同的信息结构，只修「实时数据」卡底部空白）
 *
 * v36 变更（仅一处，见 liveSection 的「状态」行）：
 *   原先「状态」行的内容是裸 `Label(...)`，走默认 LabelStyle 时该行在 List 里被量成
 *   ~166pt（实际只画一行 19pt），导致卡片底部凭空多出 ~147pt 空白。
 *   修法 = 显式 `.labelStyle(.titleAndIcon)`（不加固定高度、不改结构）。
 *   实测数据与前后截图：设计记录（未公开）
 *
 * 结构（系统 List/Form + Section，不自绘卡片/胶囊）：
 *   0 连接     ：设备名 / 状态（已连接·未连接·连接中…）/ 电量 / [连接·断开·连接中…]
 *   1 实时数据 ：大号 HR（72pt monospaced digits，Dynamic Type 全档）+ RR + RMSSD + 测量状态
 *   2 功能     ：对外广播心率（HRS）开关 / 写入健康 App 开关（授权三态，见 AppModel）
 *   3 高级     ：ER1 名称匹配（alert 输入）
 *   工具栏齿轮 ：设置页（sheet）
 *
 * 保留的 v33 行为（不要退化）：
 *   * 连接按钮三态：已连接=红「断开」/ 连接中=灰底+转圈「连接中…」(可点取消) / 未连接=蓝「连接」；
 *   * 健康开关：已授权直开 / 已拒绝弹 alert 引导去设置并回弹 / 未决定才 requestAuthorization；
 *     授权飞行中不被 1s 刷新拨回（AppModel.healthBusy）；
 *   * 无数据时大号 HR 显示小号 secondary「—」，不渲染 72pt 白条。
 * 1s 刷新在 AppModel 里做，且只在值变化时赋值 —— 这里不做任何 Timer/全量刷新。
 */

import SwiftUI
import UIKit

struct ContentView: View {

    @ObservedObject var model: AppModel

    @Environment(\.scenePhase) private var scenePhase
    @State private var showSettings = false
    @State private var showNameAlert = false
    @State private var nameDraft = ""

    /// 大号 HR 随 Dynamic Type 缩放（等价 v33 的 UIFontMetrics(.largeTitle) scaledFont）
    @ScaledMetric(relativeTo: .largeTitle) private var hrFontSize: CGFloat = 72

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                List {
                    connectionSection
                    liveSection
                    featuresSection
                    advancedSection
                }
                .listStyle(.insetGrouped)
                .onAppear {
                    model.startTicker()
                    model.bootstrapSleep()
                    handleSimulatorShotHooks()
                    scrollToBottomForShot(proxy)
                }
                .onDisappear {
                    model.stopTicker()
                }
                // 回前台补一次睡眠同步（onAppear 对常驻根视图只触发一次，
                // 靠它当"每次回前台"用是不成立的）
                .onChange(of: scenePhase) { phase in
                    if phase == .active { model.bootstrapSleep() }
                }
            }
            .navigationTitle("ER1 RR 桥")
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        showSettings = true
                    } label: {
                        Image(systemName: "gearshape")
                    }
                    .accessibilityLabel("设置")
                }
            }
            .sheet(isPresented: $showSettings) {
                SettingsView()
            }
            .alert("ER1 名称匹配", isPresented: $showNameAlert) {
                TextField("ER1", text: $nameDraft)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                Button("取消", role: .cancel) {}
                Button("保存") { model.setName(nameDraft) }
            } message: {
                Text("填写设备广播名里的子串（默认 ER1）")
            }
            .alert(
                "未获得健康数据权限",
                isPresented: Binding(
                    get: { model.healthAlertMessage != nil },
                    set: { if !$0 { model.healthAlertMessage = nil } }
                )
            ) {
                Button("去设置") {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                }
                Button("好", role: .cancel) {}
            } message: {
                Text(model.healthAlertMessage ?? "")
            }
            .alert(
                "同步睡眠",
                isPresented: Binding(
                    get: { model.sleepAlertMessage != nil },
                    set: { if !$0 { model.sleepAlertMessage = nil } }
                )
            ) {
                Button("好", role: .cancel) {}
            } message: {
                Text(model.sleepAlertMessage ?? "")
            }
        }
    }

    // MARK: - 连接

    private var connectionSection: some View {
        Section("连接") {
            LabeledContent(deviceTitle) {
                Text(statusText)
                    .foregroundStyle(statusTint)
            }
            .accessibilityLabel(deviceTitle)
            .accessibilityValue(statusText)

            LabeledContent("电量") {
                Text(batteryText)
                    .foregroundStyle(batteryTint)
            }
            .accessibilityLabel("电量")
            .accessibilityValue(batteryText)

            connectButton
        }
    }

    @ViewBuilder private var connectButton: some View {
        if model.connecting && !model.connected {
            // 连接中：灰底 + 系统转圈；仍可点（轻点=取消），避免卡在「连接中…」没路可退
            Button {
                model.toggleConnection()
            } label: {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("连接中…")
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered)
            .tint(.gray)
            .controlSize(.large)
            .accessibilityLabel("连接中…")
            .accessibilityHint("正在连接 ER1，轻点取消")
        } else if model.connected {
            Button {
                model.toggleConnection()
            } label: {
                Text("断开").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .tint(.red)
            .controlSize(.large)
            .accessibilityLabel("断开")
            .accessibilityHint("断开并停止 ER1 连接")
        } else {
            Button {
                model.toggleConnection()
            } label: {
                Text("连接").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .accessibilityLabel("连接")
            .accessibilityHint("连接 ER1")
        }
    }

    // MARK: - 实时数据

    private var liveSection: some View {
        Section("实时数据") {
            VStack(alignment: .leading, spacing: 2) {
                Text(hrText)
                    .font(hrFont)
                    .foregroundStyle(model.hr > 0 ? Color.primary : Color.secondary)
                    .contentTransition(.numericText())
                    .animation(.easeInOut(duration: 0.25), value: model.hr)
                    .lineLimit(1)
                    .minimumScaleFactor(0.35)
                Text(model.hr > 0 ? "bpm · 实时心率" : "暂无数据")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 4)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(model.hr > 0 ? "实时心率 \(model.hr) bpm" : "实时心率暂无数据")

            LabeledContent("RR 间期") {
                Text(rrText).font(.body.monospacedDigit().weight(.semibold))
            }
            .accessibilityLabel("RR 间期 \(rrText)")

            LabeledContent("RMSSD") {
                Text(rmssdText).font(.body.monospacedDigit().weight(.semibold))
            }
            .accessibilityLabel("RMSSD \(rmssdText)")

            LabeledContent("状态") {
                // 【v36 修】必须显式写 labelStyle(.titleAndIcon)。
                // 不写（走默认 style）时，本行在 List 里被按「折行后的竖向排布」测高：
                //   Label 自身绘制是 19.3pt 高（一行），但 LabeledContent 量到 166.3pt，
                //   多出的 ~147pt 就是卡片「状态」下面那块空白（模拟器 breadcrumb 见
                //   设计记录（未公开））。
                // 显式 titleAndIcon 后行高 19.7pt，空白消失；字号/颜色/换行行为不变。
                Label(model.phase.text, systemImage: model.phase.symbol)
                    .labelStyle(.titleAndIcon)
                    .foregroundStyle(phaseTint)
            }
            .accessibilityLabel("状态：\(model.phase.text)")
        }
    }

    // MARK: - 功能

    private var featuresSection: some View {
        Section {
            Toggle("对外广播心率（HRS）", isOn: Binding(
                get: { model.hrsEnabled },
                set: { model.setHRS($0) }
            ))
            .accessibilityLabel("对外广播心率")

            Toggle("写入健康 App（HR/SDNN/HRV）", isOn: Binding(
                get: { model.healthEnabled },
                set: { model.setHealth($0) }
            ))
            .accessibilityLabel("写入健康 App")

            // #66：把 HealthKit 的睡眠分期上传到 ECG 看板（开关默认关）
            Toggle("同步睡眠到看板", isOn: Binding(
                get: { model.sleepEnabled },
                set: { model.setSleep($0) }
            ))
            .disabled(model.sleepBusy)
            .accessibilityLabel("同步睡眠到看板")

            if model.sleepEnabled {
                VStack(alignment: .leading, spacing: 2) {
                    if !model.sleepConfigured {
                        Text("未配置服务器与 Access 凭据")
                        Text("到「设置 › 睡眠上传」填好看板地址与 Access 令牌，再回来打开这个开关")
                            .font(.footnote)
                    } else if !model.sleepStatusText.isEmpty {
                        Text(model.sleepStatusText)
                            .font(.footnote)
                            .foregroundStyle(model.sleepStatusText.hasPrefix("失败") ? Color.orange : .secondary)
                    }
                }
                .foregroundStyle(.secondary)
                .accessibilityElement(children: .combine)
            }

            if model.healthDenied {
                VStack(alignment: .leading, spacing: 2) {
                    Text("未获得健康数据权限")
                    Text("到「设置 › 隐私与安全性 › 健康」里开启写入")
                        .font(.footnote)
                }
                .foregroundStyle(.secondary)
                .accessibilityElement(children: .combine)
                .accessibilityLabel("未获得健康数据权限，到系统设置里开启写入")
            }
        } header: {
            Text("功能")
        } footer: {
            Text("对外广播：其它设备/App 能按标准心率服务（0x180D）收到你的心率。\n同步睡眠：把「健康」里的睡眠分期传到 ECG 看板，只读不写。")
        }
    }

    // MARK: - 高级

    private var advancedSection: some View {
        Section("高级") {
            Button {
                nameDraft = model.nameSubstring
                showNameAlert = true
            } label: {
                HStack {
                    Text("ER1 名称匹配").foregroundStyle(.primary)
                    Spacer(minLength: 8)
                    Text(model.nameSubstring).foregroundStyle(.secondary)
                    Image(systemName: "chevron.right")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
            }
            .buttonStyle(.plain)
            .id("advanced")
            .accessibilityLabel("ER1 名称匹配 \(model.nameSubstring)")
            .accessibilityAddTraits(.isButton)
        }
    }

    // MARK: - 文案 / 语义色

    private var deviceTitle: String { model.deviceName }

    private var statusText: String {
        if model.connected { return "已连接" }
        if model.connecting { return "连接中…" }
        return "未连接"
    }

    private var statusTint: Color {
        if model.connected { return .green }
        if model.connecting { return .blue }
        return .secondary
    }

    private var batteryText: String {
        model.battery >= 0 ? "\(model.battery)%" : "—"
    }

    private var batteryTint: Color {
        (model.battery >= 0 && model.battery < 20) ? .orange : .secondary
    }

    private var hrText: String {
        model.hr > 0 ? "\(model.hr)" : "—"
    }

    private var hrFont: Font {
        model.hr > 0
            ? .system(size: hrFontSize, weight: .bold).monospacedDigit()
            : .title2
    }

    private var rrText: String { model.rrMs > 0 ? "\(model.rrMs) ms" : "—" }

    private var rmssdText: String { model.rmssd > 0 ? "\(model.rmssd) ms" : "—" }

    private var phaseTint: Color {
        switch model.phase {
        case .notConnected: return .secondary
        case .idle: return .blue
        case .leadOff: return .orange
        case .streaming, .degraded, .other: return .green
        }
    }

    // MARK: - 模拟器截图钩子（仅模拟器 DEBUG 包；真机不含）

    /// 与 v33 的 SceneDelegate 钩子等价：
    ///   ER1_SIM_OPEN_SETTINGS=1 或 ER1_DEMO_STATE=settings → 启动后自动弹设置页（截图用）。
    private func handleSimulatorShotHooks() {
        #if targetEnvironment(simulator)
        let env = ProcessInfo.processInfo.environment
        let wantsSettings = env["ER1_SIM_OPEN_SETTINGS"] == "1" || DemoState.scenario == .settings
        guard wantsSettings else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
            showSettings = true
        }
        #endif
    }

    /// 截图钩子（仅模拟器）：ER1_SIM_SCROLL_BOTTOM=1 → 滚到「高级」那一行，
    /// 用于证明「功能/高级」两段在 SwiftUI 里也完整存在（v33 同名钩子）。
    private func scrollToBottomForShot(_ proxy: ScrollViewProxy) {
        #if targetEnvironment(simulator)
        guard ProcessInfo.processInfo.environment["ER1_SIM_SCROLL_BOTTOM"] == "1" else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
            withAnimation(.easeInOut(duration: 0.3)) {
                proxy.scrollTo("advanced", anchor: .bottom)
            }
        }
        #endif
    }
}
