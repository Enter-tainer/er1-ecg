/* AppModel.swift —— SwiftUI 与 ObjC 业务层的唯一数据桥（#40 v34）
 *
 * 职责只有「读快照 + 转动作」，不碰任何 BLE / HealthKit / 日志逻辑：
 *   BridgeController（ObjC，同一个实例，SceneDelegate 传进来）
 *        ├─ deviceCardInfo / lastHr / lastRrMs / rmssd / mode / contact / bridgeEnabled
 *        ├─ start / stop
 *        └─ nameSubstring
 *   HealthKitWriter.shared()（ObjC 单例）
 *        ├─ writesHeartbeatSeries
 *        └─ setWritesHeartbeatSeriesFromUI:completion:   ← v33 的健康开关三态授权逻辑
 *
 * 刷新策略（这是 v33 真机「跳两下」的教训，v34 必须保持）：
 *   * **不用** BridgeControllerDelegate 直接全量刷新 —— BLE 每秒会来好几次回调，
 *     直接 objectWillChange 会让整个 List 每秒重算（滚动抖动、开关被拨回、VoiceOver 被打断）；
 *   * 这里固定 1s 采样一次，并且 **只在值真的变化时** 才写 @Published（setIfChanged）；
 *   * 健康授权「飞行中」冻结健康开关（healthBusy），1s 刷新不许把它拨回去。
 */

import Combine
import Foundation
import UIKit

/// 实时数据区的呈现阶段（决定状态文案 / SF Symbol / 语义色，口径与 v33 一致）
enum ER1LivePhase: Equatable {
    /// 未连接
    case notConnected
    /// 已连接但没开始（stop 状态）
    case idle
    /// 未贴合（curStatus 判定 contact=NO）
    case leadOff
    /// 测量中 · RR 实时
    case streaming
    /// 降级 · 仅心率
    case degraded
    /// 其它（直接用 BridgeController.modeText 兜底）
    case other(String)

    var text: String {
        switch self {
        case .notConnected: return "未连接"
        case .idle: return "已连接 · 未开始"
        case .leadOff: return "未贴合 · 检查电极"
        case .streaming: return "测量中 · RR 实时"
        case .degraded: return "降级 · 仅心率"
        case .other(let text): return text
        }
    }

    var symbol: String {
        switch self {
        case .notConnected: return "bolt.slash"
        case .idle: return "pause.circle"
        case .leadOff: return "hand.raised"
        case .streaming, .degraded, .other: return "waveform.path.ecg"
        }
    }
}

@MainActor
final class AppModel: ObservableObject {

    // MARK: - 与 ObjC 层共享的实例

    /// **必须是 SceneDelegate 里那个 BridgeController**（同一个实例），否则 BLE 状态不通。
    let bridge: BridgeController
    private let health = HealthKitWriter.shared()

    // MARK: - 连接卡

    @Published private(set) var deviceName: String = "ER1"
    @Published private(set) var connected: Bool = false
    @Published private(set) var connecting: Bool = false
    /// -1 = 未知（未连接 / 还没收到 RT 帧）→ UI 显示「—」
    @Published private(set) var battery: Int = -1

    // MARK: - 实时数据

    @Published private(set) var hr: Int = 0
    @Published private(set) var rrMs: Int = 0
    @Published private(set) var rmssd: Int = 0
    @Published private(set) var phase: ER1LivePhase = .notConnected

    // MARK: - 功能开关

    @Published private(set) var hrsEnabled: Bool = true
    @Published private(set) var healthEnabled: Bool = false
    /// 只有「系统明确拒绝过」才多显示一行引导（未决定 / 已授权 / 无 HealthKit 都不加）
    @Published private(set) var healthDenied: Bool = false
    /// 健康授权请求在飞：这段时间内 1s 刷新不许改写 healthEnabled
    @Published private(set) var healthBusy: Bool = false
    /// 非 nil → 主页弹「未获得健康数据权限」alert（引导去系统设置）
    @Published var healthAlertMessage: String?

    // MARK: - 高级

    @Published private(set) var nameSubstring: String = "ER1"

    // MARK: - 睡眠上传（#66；状态来自 SleepSync，1 s 轮询）

    @Published private(set) var sleepEnabled: Bool = false
    @Published private(set) var sleepConfigured: Bool = false
    @Published private(set) var sleepStatusText: String = ""
    /// 开关在飞（授权/上传中），这段时间不跟随轮询回弹
    @Published private(set) var sleepBusy: Bool = false
    /// 非 nil → 主页弹睡眠相关 alert
    @Published var sleepAlertMessage: String?

    // MARK: - 内部

    private var ticker: AnyCancellable?

    /// 模拟器截图用的 demo 注入（`ER1_UX_LIVE_DEMO=1`，真机编译期恒 false，与 v33 语义一致）
    private static let liveDemo: Bool = {
        #if targetEnvironment(simulator)
        return ProcessInfo.processInfo.environment["ER1_UX_LIVE_DEMO"] == "1"
        #else
        return false
        #endif
    }()

    // MARK: - 生命周期

    init(bridge: BridgeController) {
        self.bridge = bridge
        refresh()
    }

    /// 1s 采样驱动。Timer 在主 RunLoop 上发；回调里切回主 actor 再读快照。
    func startTicker() {
        guard ticker == nil else { return }
        ticker = Timer.publish(every: 1.0, on: .main, in: .common)
            .autoconnect()
            .sink { [weak self] _ in
                guard let self else { return }
                Task { @MainActor in self.refresh() }
            }
    }

    func stopTicker() {
        ticker?.cancel()
        ticker = nil
    }

    // MARK: - 读快照

    /// 把 ObjC 的一帧快照读成 SwiftUI 状态；**只有变化才写 @Published**。
    func refresh() {
        let info = bridge.deviceCardInfo

        // 连接
        let demo = Self.liveDemo
        let isConnected = demo || ((info["connected"] as? Bool) ?? false)
        var isConnecting = (info["connecting"] as? Bool) ?? false
        if !isConnecting && !demo && bridge.isRunning && !isConnected { isConnecting = true }
        let name = ((info["name"] as? String) ?? "").isEmpty
            ? (demo ? "ER1 0300" : "ER1")
            : (info["name"] as? String ?? "ER1")
        var batteryValue = (info["battery"] as? Int) ?? -1
        if demo && batteryValue < 0 { batteryValue = 94 }

        // 实时数据（demo 注入时给一份可读的数字，避免大号 HR 旁边写「暂无数据」）
        let hrValue = (demo && bridge.lastHr == 0) ? 72 : Int(bridge.lastHr)
        let rrValue = (demo && bridge.lastRrMs <= 0) ? 833 : Int(bridge.lastRrMs.rounded())
        let rmssdValue = (demo && bridge.rmssd <= 0) ? 41 : Int(bridge.rmssd.rounded())

        var livePhase: ER1LivePhase
        if demo {
            livePhase = .streaming
        } else if !isConnected {
            livePhase = .notConnected
        } else if !bridge.isRunning {
            livePhase = .idle
        } else if !bridge.contact {
            livePhase = .leadOff
        } else if bridge.mode == .streaming {
            livePhase = .streaming
        } else if bridge.mode == .degraded {
            livePhase = .degraded
        } else {
            livePhase = .other(bridge.modeText)
        }

        setIfChanged(\.connected, isConnected)
        setIfChanged(\.connecting, isConnecting)
        setIfChanged(\.deviceName, name)
        setIfChanged(\.battery, isConnected ? batteryValue : -1)
        setIfChanged(\.hr, hrValue)
        setIfChanged(\.rrMs, rrValue)
        setIfChanged(\.rmssd, rmssdValue)
        setIfChanged(\.phase, livePhase)

        // 功能开关：HRS 直接跟随 controller；健康开关在授权飞行中冻结
        setIfChanged(\.hrsEnabled, bridge.bridgeEnabled)
        if !healthBusy {
            setIfChanged(\.healthEnabled, health.writesHeartbeatSeries)
        }
        setIfChanged(\.healthDenied, health.writeAuthorizationStatus() == .denied)

        // 高级
        let sub = bridge.nameSubstring
        setIfChanged(\.nameSubstring, sub.isEmpty ? "ER1" : sub)

        // 睡眠上传：只读快照。开关"在飞"时不许把开拨回（与健康开关同款教训）
        let sleep = SleepSync.shared
        if !sleepBusy {
            setIfChanged(\.sleepEnabled, sleep.enabled)
        }
        setIfChanged(\.sleepConfigured, sleep.configured)
        setIfChanged(\.sleepStatusText, Self.sleepStatusText(sleep))
    }

    /// 睡眠区的一行状态：能说清「发生了什么」而不是只报绿灯红灯
    private static func sleepStatusText(_ sleep: SleepSync) -> String {
        if sleep.syncing { return "正在上传…" }
        if let err = sleep.lastError, !err.isEmpty { return "失败：\(err)" }
        guard sleep.enabled else { return "" }
        guard let at = sleep.lastSyncAt else { return "还没上传过" }
        let f = DateFormatter()
        f.dateFormat = "HH:mm"
        var text = "最近上传 \(f.string(from: at)) · \(sleep.lastNightCount) 夜"
        if !sleep.lastNightSummary.isEmpty { text += " · \(sleep.lastNightSummary)" }
        if !sleep.backgroundDelivery { text += " · 仅前台/兜底" }
        return text
    }

    /// 只在值变化时赋值（避免无谓重绘 / 打断滚动与开关动画）
    private func setIfChanged<Value: Equatable>(
        _ keyPath: ReferenceWritableKeyPath<AppModel, Value>,
        _ value: Value
    ) {
        if self[keyPath: keyPath] != value {
            self[keyPath: keyPath] = value
        }
    }

    // MARK: - 动作：连接

    /// 按钮语义与 v33 一致：运行中 = 停 / 未运行 = 启。
    /// 连接中（扫描/连接）点它也是取消，不会出现「永远连接中… 没按钮可按」。
    func toggleConnection() {
        if bridge.isRunning {
            ER1UILogLine("主页：断开（stop）")
            bridge.stop()
        } else {
            ER1UILogLine("主页：连接（start）")
            bridge.start()
        }
        refresh()
    }

    // MARK: - 动作：对外广播心率

    func setHRS(_ enabled: Bool) {
        bridge.bridgeEnabled = enabled
        ER1UILogLine("主页：对外广播心率 \(enabled ? "开" : "关")")
        refresh()
    }

    // MARK: - 动作：写入健康 App

    /// 三态授权逻辑完整复用 ObjC（见 HealthKitWriter -setWritesHeartbeatSeriesFromUI:completion:）：
    ///   已授权 → 直接开；已拒绝 → 回弹 + 引导去设置；未决定 → 请求授权；飞行中不回拨。
    func setHealth(_ enabled: Bool) {
        guard !healthBusy else { return }

        if !enabled {
            health.writesHeartbeatSeries = false
            ER1UILogLine("主页：写入健康 关")
            refresh()
            return
        }

        healthBusy = true   // 冻结 1s 刷新对开关的改写（v33：「点了没反应」的根因）
        health.setWritesHeartbeatSeriesFromUI(true) { [weak self] result, message in
            Task { @MainActor in
                guard let self else { return }
                self.healthBusy = false
                switch result {
                case .on:
                    self.healthAlertMessage = nil
                case .off:
                    break
                case .unavailable:
                    self.healthAlertMessage = message ?? "这台设备不能写入健康数据。"
                case .denied:
                    self.healthAlertMessage = message
                        ?? "之前拒绝过健康数据写入。请到「设置 › 隐私与安全性 › 健康 › ER1 RR 桥」里打开权限。"
                case .failed:
                    self.healthAlertMessage = message
                        ?? "未获得健康数据写入权限。请到「设置 › 隐私与安全性 › 健康 › ER1 RR 桥」里打开。"
                @unknown default:
                    break
                }
                self.refresh()
            }
        }
    }

    // MARK: - 动作：ER1 名称匹配

    func setName(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let value = trimmed.isEmpty ? "ER1" : trimmed
        bridge.nameSubstring = value
        ER1UILogLine("主页：ER1 名称匹配 → \(value)")
        refresh()
    }

    // MARK: - 动作：睡眠上传（#66）

    /// App 启动/回前台：开关开着就把观察者、后台投递、兜底调度接上并补一次同步
    func bootstrapSleep() {
        SleepSync.shared.bootstrapIfEnabled()
        WorkoutSync.shared.bootstrapIfEnabled()
        refresh()
    }

    /// 打开时会先请求「读健康数据」授权；被拒/未配置都把原因弹出来（绝不静默）
    func setSleep(_ on: Bool) {
        guard !sleepBusy else { return }
        if !on {
            SleepSync.shared.setEnabled(false) { _, _ in }
            sleepEnabled = false
            ER1UILogLine("主页：同步睡眠 关")
            refresh()
            return
        }
        // 乐观置位：开关先停在 ON，只有真的失败才回弹。
        // （v33 的教训：等授权回调再置位，用户会看到开关"闪回"一次；sleepBusy 期间
        //   1 s 刷新也不会把它拨回去。）
        sleepBusy = true
        sleepEnabled = true
        SleepSync.shared.setEnabled(true) { [weak self] ok, message in
            Task { @MainActor in
                guard let self else { return }
                self.sleepBusy = false
                if !ok {
                    self.sleepEnabled = false
                    self.sleepAlertMessage = message ?? "开启失败"
                }
                self.refresh()
            }
        }
    }

    /// 设置页「立即上传」
    func syncSleepNow(_ done: @escaping (Bool, String?) -> Void) {
        SleepSync.shared.syncNowManually { ok, message in
            Task { @MainActor in
                self.refresh()
                done(ok, message)
            }
        }
    }
}
