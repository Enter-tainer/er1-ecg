/* SleepSettingsView.swift —— 「设置 › 睡眠上传」与「导入历史睡眠」二级页（#66）
 *
 * 为什么拆成二级页
 * ----------------
 *   #66 原先把「一次性配置（地址 + 凭据）」和「日常动作（立即上传 / 导入范围 + 导入）」
 *   铺在同一张 Form section 里，中间还夹一个「保存」按钮：读者分不清哪些只配一次、
 *   哪些每次用，也看不懂 Worker / Access Client ID / Secret 是什么。现在按「用它的顺序」
 *   拆成三段：
 *     1 同步   ：总开关 + 状态（已连接 / 上次上传 / 最新一夜）—— 一眼判断现在通不通
 *     2 服务器 ：Worker 地址 / Client ID / Secret —— 配一次，填好即存，没有「保存」按钮
 *     3 上传   ：立即上传 + 结果；历史导入进二级页（范围 / 进度 / 取消都在那一页）
 *
 * 只用系统组件（Form / Section / TextField / SecureField / Picker / Toggle /
 * ProgressView / LabeledContent / NavigationLink），iOS 16 起可用；浅色深色、Dynamic Type
 * 都交给系统，不自绘 chrome。
 *
 * 状态来源
 * --------
 *   SleepSync 不是 ObservableObject，沿用 App 既有约定：1 s 轮询快照，
 *   只在值变化时写 @State（否则每秒重绘会打断正在输入的 TextField）。
 *
 * 上传语义没变
 * ------------
 *   「立即上传」仍是最近 7 夜的覆盖式上传（服务端按夜 upsert），「导入历史睡眠」仍是
 *   显式动作；首次打开同步**不会**自动全量导入。这里只换信息架构和文案。
 */

import SwiftUI

// MARK: - SleepSync 快照

/// SleepSync 对外状态的只读快照（主线程 1 s 采样一次）。
struct SleepSyncSnapshot: Equatable {
    var configured = false
    var enabled = false
    var syncing = false
    var lastSyncAt: Date?
    var lastNightCount = 0
    var lastNightSummary = ""
    var lastError: String?
    var backfilling = false
    var backfillStatus = ""
    var backfillUploaded = 0

    static func read() -> SleepSyncSnapshot {
        let sync = SleepSync.shared
        return SleepSyncSnapshot(
            configured: sync.configured,
            enabled: sync.enabled,
            syncing: sync.syncing,
            lastSyncAt: sync.lastSyncAt,
            lastNightCount: sync.lastNightCount,
            lastNightSummary: sync.lastNightSummary,
            lastError: sync.lastError,
            backfilling: sync.backfilling,
            backfillStatus: sync.backfillStatus,
            backfillUploaded: sync.backfillUploaded
        )
    }
}

// MARK: - 状态口径

/// 睡眠上传在 UI 上的六种状态。判定优先级：
/// 上传中 > 未配置 > 同步关 > 上次失败 > 有成功记录 > 已配置待传。
/// （「同步关」优先于「上次失败」：用户主动关掉之后，旧错误不该继续当头条。）
enum SleepUIStatus {
    case unconfigured
    case off
    case ready
    case syncing
    /// 健康数据读不出来（授权/HealthKit 不可用）—— 和「上传失败」不是一回事，修法也不同
    case healthUnavailable(String)
    case failed(String)
    case ok

    init(_ snapshot: SleepSyncSnapshot) {
        if snapshot.syncing {
            self = .syncing
        } else if !snapshot.configured {
            self = .unconfigured
        } else if !snapshot.enabled {
            self = .off
        } else if let error = snapshot.lastError, !error.isEmpty {
            self = SleepUIStatus.isHealthReadFailure(error)
                ? .healthUnavailable(error)
                : .failed(error)
        } else if snapshot.lastSyncAt != nil {
            self = .ok
        } else {
            self = .ready
        }
    }

    /// SleepSync 的 lastError 是给人看的字符串：读「健康」失败和上传失败要分开说。
    /// 前缀是 SleepSync.swift 里的固定文案（本仓库内唯一来源），不认识的一律按上传失败。
    private static func isHealthReadFailure(_ error: String) -> Bool {
        error.hasPrefix("读睡眠样本失败")
            || error.hasPrefix("读授权失败")
            || error.hasPrefix("没拿到健康数据读取权限")
            || error.hasPrefix("这台设备不支持 HealthKit")
    }

    var title: String {
        switch self {
        case .unconfigured: return "未配置"
        case .off: return "同步未开启"
        case .ready: return "已配置"
        case .syncing: return "正在上传…"
        case .healthUnavailable: return "无法读取「健康」数据"
        case .failed: return "上次上传失败"
        case .ok: return "已连接"
        }
    }

    /// 状态下面那句解释（失败时是真实错误原文）
    var detail: String? {
        switch self {
        case .unconfigured: return "填好下面的服务器地址和凭据，就能开始上传。"
        case .off: return "打开上面的开关后才会读取和上传。"
        case .ready: return "还没有成功上传过。"
        case .syncing: return "正在读取「健康」里的睡眠。"
        // 原始错误（含英文系统文案）已经由 SleepSync 写进 er1bridge.log，这里只给人话
        case .healthUnavailable(let message): return SleepUIStatus.healthHint(message)
        case .failed(let message): return message
        case .ok: return nil
        }
    }

    /// 读不到「健康」时的一句话结论（判定依据是 SleepSync 里的固定文案前缀）
    private static func healthHint(_ error: String) -> String {
        if error.contains("Authorization not determined") || error.contains("没拿到健康数据读取权限") {
            return "还没允许读取「健康」数据。"
        }
        if error.contains("不支持 HealthKit") {
            return "这台设备不支持「健康」数据。"
        }
        return "暂时读不到「健康」数据，稍后重试。"
    }

    var symbol: String {
        switch self {
        case .unconfigured: return "circle.dashed"
        case .off: return "pause.circle"
        case .ready: return "checkmark.circle"
        case .syncing: return "arrow.triangle.2.circlepath"
        case .healthUnavailable: return "heart.slash"
        case .failed: return "exclamationmark.triangle.fill"
        case .ok: return "checkmark.circle.fill"
        }
    }

    var tint: Color {
        switch self {
        case .unconfigured, .off: return .secondary
        case .ready, .syncing: return .accentColor
        case .healthUnavailable, .failed: return .orange
        case .ok: return .green
        }
    }
}

// MARK: - 时间文案

enum SleepTimeText {
    private static let clock: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_CN")
        f.dateFormat = "HH:mm"
        return f
    }()

    private static let day: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_CN")
        f.dateFormat = "M月d日"
        return f
    }()

    /// "今天 07:12 · 7 夜" / "11月7日 07:12"
    static func uploaded(_ date: Date, nights: Int) -> String {
        let calendar = Calendar.current
        let dayText: String
        if calendar.isDateInToday(date) {
            dayText = "今天"
        } else if calendar.isDateInYesterday(date) {
            dayText = "昨天"
        } else {
            dayText = day.string(from: date)
        }
        var text = "\(dayText) \(clock.string(from: date))"
        if nights > 0 { text += " · \(nights) 夜" }
        return text
    }
}

extension SleepSyncSnapshot {
    /// 设置首页那一行底下的说明：一句话能扫读，不重复二级页的内容
    var summaryLine: String {
        switch SleepUIStatus(self) {
        case .unconfigured: return "未配置"
        case .off: return "已配置 · 同步未开启"
        case .ready: return "已配置 · 等待首次上传"
        case .syncing: return "正在上传…"
        case .healthUnavailable: return "无法读取「健康」数据"
        case .failed: return "上传失败，点开看原因"
        case .ok:
            guard let at = lastSyncAt else { return "已连接" }
            return "已连接 · 上次上传 " + SleepTimeText.uploaded(at, nights: lastNightCount)
        }
    }
}

// MARK: - 睡眠上传（二级页）

struct SleepSettingsView: View {

    @State private var snapshot = SleepSyncSnapshot.read()
    @State private var baseURL = ""
    @State private var clientID = ""
    @State private var secret = ""
    @State private var note: ActionNote?
    @State private var alertMessage: String?
    @State private var enableBusy = false
    /// 开关请求在飞时先停在这里，避免 1 s 轮询把它拨回去（与 AppModel 的 sleepBusy 同款）
    @State private var enableDraft: Bool?
    @FocusState private var focused: Field?

    private enum Field: Hashable {
        case baseURL, clientID, secret
    }

    private struct ActionNote: Equatable {
        var text: String
        var isError: Bool
    }

    /// 设置页自己的 1 s 心跳（SleepSync 的状态在主线程异步更新）
    private let ticker = Timer.publish(every: 1, on: .main, in: .common).autoconnect()

    // MARK: 视图

    var body: some View {
        Form {
            syncSection
            serverSection
            uploadSection
        }
        .navigationTitle("睡眠上传")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            #if targetEnvironment(simulator)
            SimSleepFixture.applyIfRequested()
            #endif
            loadFields()
            refresh()
        }
        .onReceive(ticker) { _ in refresh() }
        // Form 即改即存：没有「保存」按钮，输入变化就落盘（Secret 进钥匙串的路径不变）
        .onChange(of: baseURL) { _ in applyChanges() }
        .onChange(of: clientID) { _ in applyChanges() }
        .onChange(of: secret) { _ in applyChanges() }
        .onChange(of: focused) { _ in applyChanges() }
        .onDisappear { applyChanges() }
        .alert("睡眠上传", isPresented: Binding(
            get: { alertMessage != nil },
            set: { if !$0 { alertMessage = nil } }
        )) {
            Button("好", role: .cancel) {}
        } message: {
            Text(alertMessage ?? "")
        }
    }

    // MARK: 同步（总开关 + 状态）

    private var syncSection: some View {
        Section {
            Toggle("同步睡眠到看板", isOn: enableBinding)
                .disabled(enableBusy)
                .accessibilityLabel("同步睡眠到看板")
                .accessibilityHint("打开后读取「健康」里的睡眠并自动上传")

            statusRow

            if let at = snapshot.lastSyncAt {
                LabeledContent("上次上传") {
                    Text(SleepTimeText.uploaded(at, nights: snapshot.lastNightCount))
                        .foregroundStyle(.secondary)
                }
                .accessibilityLabel("上次上传")
                .accessibilityValue(SleepTimeText.uploaded(at, nights: snapshot.lastNightCount))

                if !snapshot.lastNightSummary.isEmpty {
                    LabeledContent("最新一夜", value: snapshot.lastNightSummary)
                        .accessibilityLabel("最新一夜")
                        .accessibilityValue(snapshot.lastNightSummary)
                }
            }
        } header: {
            Text("同步")
        } footer: {
            Text(syncFooter)
        }
    }

    /// 读不到「健康」时，footer 直接给出去哪儿开权限（比只报错有用）
    private var syncFooter: String {
        if case .healthUnavailable = SleepUIStatus(snapshot) {
            return "到「设置 › 健康 › 数据访问与设备」里允许「ER1 RR 桥」读取睡眠，再回来重试。"
        }
        return "只读取「健康」里的睡眠分期，上传到你自己的服务器；首次打开会请求「健康」读取权限。"
    }

    private var statusRow: some View {
        let status = SleepUIStatus(snapshot)
        return HStack(alignment: .top, spacing: 10) {
            Group {
                if snapshot.syncing {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: status.symbol)
                        .font(.body)   // 跟状态标题一起按 Dynamic Type 缩放
                        .foregroundStyle(status.tint)
                }
            }
            // 不写死宽度：AX 字号下图标会变大，写死 22pt 会压到标题上
            .frame(minWidth: 22, alignment: .leading)
            .padding(.top, 1)

            VStack(alignment: .leading, spacing: 3) {
                Text(status.title)
                    .font(.body.weight(.semibold))
                if let detail = status.detail {
                    Text(detail)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("状态：\(status.title)")
        .accessibilityValue(status.detail ?? "")
    }

    // MARK: 服务器（一次性配置）

    private var serverSection: some View {
        Section {
            fieldGroup(
                title: "Worker 地址",
                helper: "看板所在 Worker 的根地址，结尾不要带 /api。"
            ) {
                TextField("https://xxx.workers.dev", text: $baseURL)
                    .textContentType(.URL)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.next)
                    .focused($focused, equals: .baseURL)
                    .onSubmit { focused = .clientID }
                    .accessibilityLabel("Worker 地址")
                    .accessibilityHint("看板所在 Worker 的根地址，结尾不要带 /api")
            }

            fieldGroup(
                title: "Access Client ID",
                helper: "Cloudflare Access 服务令牌的 Client ID，在 Zero Trust › Access › Service Auth 里生成。"
            ) {
                // 空值时没有占位符 = 一行看不见的输入框（截图里只剩标签和解释，像漏了控件），
                // 所以占位符给的是「动作」而不是重复标签
                TextField("粘贴 Client ID", text: $clientID)
                    .keyboardType(.asciiCapable)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.next)
                    .focused($focused, equals: .clientID)
                    .onSubmit { focused = .secret }
                    .accessibilityLabel("Access Client ID")
                    .accessibilityHint("Cloudflare Access 服务令牌的 Client ID")
            }

            fieldGroup(
                title: "Access Client Secret",
                helper: "同一个服务令牌的 Secret，只保存在这台手机的钥匙串里。"
            ) {
                SecureField("粘贴 Client Secret", text: $secret)
                    .keyboardType(.asciiCapable)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .focused($focused, equals: .secret)
                    .onSubmit { focused = nil }
                    .accessibilityLabel("Access Client Secret")
                    .accessibilityHint("服务令牌的 Secret，只保存在钥匙串里")
            }
        } header: {
            Text("服务器")
        } footer: {
            Text("填写后立即生效，不需要点保存；Secret 只进钥匙串，不会写进日志。")
        }
    }

    /// 字段 = 小标题 + 输入框 + 一句人话解释（同一个 Form 行，避免长地址被标签挤窄）
    private func fieldGroup<Content: View>(
        title: String,
        helper: String,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title)
                .font(.subheadline.weight(.semibold))
            content()
            Text(helper)
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 3)
    }

    // MARK: 上传（日常动作）

    private var uploadSection: some View {
        Section {
            Button {
                uploadNow()
            } label: {
                HStack(spacing: 8) {
                    Text(snapshot.syncing ? "正在上传…" : "立即上传")
                    Spacer(minLength: 8)
                    if snapshot.syncing {
                        ProgressView().controlSize(.small)
                    }
                }
                .contentShape(Rectangle())
            }
            .disabled(!canUpload)
            .accessibilityLabel(snapshot.syncing ? "正在上传" : "立即上传")
            .accessibilityHint("把最近 7 夜的睡眠重新上传到看板")

            if let note {
                Label(note.text, systemImage: note.isError ? "exclamationmark.triangle" : "info.circle")
                    .font(.footnote)
                    .foregroundStyle(note.isError ? Color.orange : .secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel(note.text)
            }

            NavigationLink(value: SettingsRoute.backfill) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("导入历史睡眠")
                    Text("补传更早的睡眠，可随时取消")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 2)
                .accessibilityElement(children: .combine)
                .accessibilityLabel("导入历史睡眠")
                .accessibilityValue("补传更早的睡眠，可随时取消")
            }
        } header: {
            Text("上传")
        } footer: {
            Text(uploadFooter)
        }
    }

    private var uploadFooter: String {
        if !snapshot.configured { return "先填好上面的服务器地址和凭据。" }
        if !snapshot.enabled { return "先打开上面的「同步睡眠到看板」开关。" }
        return "立即上传会重新上传最近 7 夜；看板按夜覆盖，重复上传不会产生重复记录。"
    }

    private var canUpload: Bool {
        snapshot.configured && snapshot.enabled && !snapshot.syncing && !snapshot.backfilling
    }

    // MARK: 开关

    private var enableBinding: Binding<Bool> {
        Binding(
            get: { enableDraft ?? snapshot.enabled },
            set: { on in setEnabled(on) }
        )
    }

    private func setEnabled(_ on: Bool) {
        guard !enableBusy else { return }
        if on && !snapshot.configured {
            alertMessage = "先填好下面的服务器地址和凭据，再打开同步。"
            return
        }
        enableBusy = true
        enableDraft = on
        SleepSync.shared.setEnabled(on) { ok, message in
            Task { @MainActor in
                enableBusy = false
                enableDraft = nil
                refresh()
                // on=false 的 completion 也回 ok=false（不算错误），只在「打开失败」时提示
                if on, !ok, let message, !message.isEmpty {
                    alertMessage = message
                }
            }
        }
    }

    // MARK: 动作

    private func uploadNow() {
        applyChanges(forceSecret: true)
        note = nil
        guard snapshot.configured else {
            note = ActionNote(text: "先填好服务器地址和凭据。", isError: false)
            return
        }
        guard snapshot.enabled else {
            note = ActionNote(text: "先打开上面的「同步睡眠到看板」。", isError: false)
            return
        }
        SleepSync.shared.syncNowManually { ok, message in
            Task { @MainActor in
                refresh()
                if ok {
                    // SleepSync 在「没有可上传的数据」时也回成功 + 原因，必须照原样说出来
                    if let message, !message.isEmpty {
                        note = ActionNote(text: message, isError: false)
                    } else {
                        let nights = SleepSync.shared.lastNightCount
                        note = ActionNote(text: nights > 0 ? "已上传 \(nights) 夜" : "上传成功", isError: false)
                    }
                } else {
                    note = ActionNote(text: "失败：\(message ?? "未知原因")", isError: true)
                }
            }
        }
    }

    // MARK: 数据

    private func loadFields() {
        let sync = SleepSync.shared
        baseURL = sync.baseURLString
        clientID = sync.clientID
        secret = sync.clientSecret
        snapshot = SleepSyncSnapshot.read()
    }

    private func refresh() {
        let next = SleepSyncSnapshot.read()
        if next != snapshot { snapshot = next }
    }

    /// 把草稿写回 SleepSync（同样的 setter，Secret 仍走 Keychain）
    /// - Parameter forceSecret: 点动作前调用，保证刚粘贴进 Secret 框、还没失焦的值也落盘
    private func applyChanges(forceSecret: Bool = false) {
        let sync = SleepSync.shared
        let wasConfigured = sync.configured
        let url = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = clientID.trimmingCharacters(in: .whitespacesAndNewlines)
        let sec = secret.trimmingCharacters(in: .whitespacesAndNewlines)
        if url != sync.baseURLString { sync.baseURLString = url }
        if id != sync.clientID { sync.clientID = id }
        // Secret 每敲一个字符都写一次钥匙串没必要（每次都是 SecItem 读+写）：
        // 只在离开这个输入框、离开页面、或点动作时提交；清空则立即落盘（用户就是要删）
        let leavingSecret = forceSecret || focused != .secret || sec.isEmpty
        if leavingSecret, sec != sync.clientSecret { sync.clientSecret = sec }
        if sync.configured != wasConfigured {
            ER1UILogLine("设置：睡眠上传配置\(sync.configured ? "已填全" : "不完整")（地址=\(sync.baseURLString.isEmpty ? "空" : "已填")）")
            refresh()
        }
    }
}

// MARK: - 导入历史睡眠（三级页）

struct SleepBackfillView: View {

    @State private var range: SleepBackfillRange = .last90
    @State private var snapshot = SleepSyncSnapshot.read()

    private let ticker = Timer.publish(every: 1, on: .main, in: .common).autoconnect()

    var body: some View {
        Form {
            Section {
                Picker("导入范围", selection: $range) {
                    ForEach(SleepBackfillRange.allCases) { item in
                        Text(item.title).tag(item)
                    }
                }
                .disabled(snapshot.backfilling)
                .accessibilityLabel("导入范围")
            } header: {
                Text("范围")
            } footer: {
                Text("日常同步只覆盖最近 7 夜；第一次接上看板时用这里补历史。看板按夜覆盖，已传过的夜不会重复。")
            }

            Section {
                if snapshot.backfilling {
                    progressRows
                } else {
                    Button("开始导入") { start() }
                        .disabled(!canStart)
                        .accessibilityHint(canStart ? "开始导入\(range.title)的睡眠" : (startBlockReason ?? ""))

                    if let result = resultInfo {
                        Label(result.text, systemImage: result.symbol)
                            .font(.footnote)
                            .foregroundStyle(result.tint)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityLabel(result.text)
                    }
                }
            } header: {
                // 只有真的在导入时才叫「进度」；空闲时这一段就是「开始导入」这一行
                if snapshot.backfilling { Text("进度") }
            } footer: {
                Text(footerText)
            }
        }
        .navigationTitle("导入历史睡眠")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            refresh()
        }
        .onReceive(ticker) { _ in refresh() }
    }

    @ViewBuilder private var progressRows: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let value = windowProgress(snapshot.backfillStatus) {
                ProgressView(value: value)
            } else {
                ProgressView()
            }
            Text(snapshot.backfillStatus)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Text("已上传 \(snapshot.backfillUploaded) 夜")
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("正在导入，已上传 \(snapshot.backfillUploaded) 夜")
        .accessibilityValue(snapshot.backfillStatus)

        Button("取消导入", role: .destructive) {
            SleepSync.shared.cancelBackfill()
            refresh()
        }
        .disabled(snapshot.backfillStatus == "正在取消…")
        .accessibilityLabel("取消导入")
        .accessibilityHint("已上传的夜会保留")
    }

    // MARK: 动作

    private func start() {
        guard canStart else { return }
        ER1UILogLine("设置：开始导入历史睡眠（\(range.title)）")
        SleepSync.shared.backfill(range: range) { _, _ in
            Task { @MainActor in
                refresh()
            }
        }
    }

    private var canStart: Bool {
        snapshot.configured && snapshot.enabled && !snapshot.backfilling && !snapshot.syncing
    }

    /// 不能开始时的原因（同时放在按钮旁边和 footer，禁用按钮不会没头没脑）
    private var startBlockReason: String? {
        if !snapshot.configured { return "先回「睡眠上传」填好服务器地址和凭据。" }
        if !snapshot.enabled { return "先回「睡眠上传」打开「同步睡眠到看板」开关。" }
        if snapshot.syncing { return "正在上传，等这次完成后再导入。" }
        return nil
    }

    private var footerText: String {
        if snapshot.backfilling { return "导入中可以随时取消；已上传的夜会保留。" }
        if let reason = startBlockReason { return reason }
        return "一次读取 30 天、每 20 夜上传一批；取消后已上传的夜会保留。"
    }

    /// 最近一次导入的结果（SleepSync 的 backfillStatus 在结束后仍保留）
    /// 注意 SleepSync 失败时直接放原始错误（不带「失败」前缀），所以只有两种成功文案，
    /// 其余终止态一律按失败呈现。
    private var resultInfo: (text: String, symbol: String, tint: Color)? {
        let status = snapshot.backfillStatus
        guard !status.isEmpty else { return nil }
        if status.hasPrefix("导入完成") { return (status, "checkmark.circle", .green) }
        if status.hasPrefix("已取消") { return (status, "xmark.circle", .secondary) }
        return (status, "exclamationmark.triangle", .orange)
    }

    /// 从 "读取 2025-06-01 起 30 天…（3/13）" 里取窗口进度；解析不到就退回不确定进度条
    private func windowProgress(_ status: String) -> Double? {
        guard let open = status.range(of: "（", options: .backwards),
              let close = status.range(of: "）", options: .backwards),
              open.upperBound < close.lowerBound
        else { return nil }
        let parts = status[open.upperBound..<close.lowerBound].split(separator: "/")
        guard parts.count == 2,
              let done = Int(parts[0]),
              let total = Int(parts[1]),
              total > 0
        else { return nil }
        return min(1, max(0, Double(done) / Double(total)))
    }

    private func refresh() {
        let next = SleepSyncSnapshot.read()
        if next != snapshot { snapshot = next }
    }
}

// MARK: - 模拟器截图夹具（仅模拟器编译；真机代码里不存在）

#if targetEnvironment(simulator)
/// 用**真实的 SleepSync setter** 写入一组明显是样例的值，让「已配置」分支真的成立。
/// 只在 `ER1_SIM_SLEEP_SEED=1` 时动作；只填空字段，不覆盖截图脚本用 defaults 预置的值。
/// 真机包里这个 enum 根本不存在（`#if targetEnvironment(simulator)`）。
enum SimSleepFixture {
    static func applyIfRequested() {
        let env = ProcessInfo.processInfo.environment
        let sync = SleepSync.shared
        // 截图脚本拍「首次配置」前清空：Secret 走真实 setter，连带删掉钥匙串里的那条
        if env["ER1_SIM_SLEEP_RESET"] == "1" {
            sync.baseURLString = ""
            sync.clientID = ""
            sync.clientSecret = ""
            ER1UILogLine("截图钩子：已清空睡眠上传配置（仅模拟器）")
        }
        guard env["ER1_SIM_SLEEP_SEED"] == "1" else { return }
        var wrote = false
        if sync.baseURLString.isEmpty {
            sync.baseURLString = "https://er1-ecg.example.workers.dev"
            wrote = true
        }
        if sync.clientID.isEmpty {
            sync.clientID = "SIM-EXAMPLE-CLIENT-ID.access"
            wrote = true
        }
        if sync.clientSecret.isEmpty {
            sync.clientSecret = "sim-example-secret"
            wrote = true
        }
        if wrote {
            ER1UILogLine("截图钩子：已写入睡眠上传样例配置（仅模拟器）")
        }
    }
}
#endif
