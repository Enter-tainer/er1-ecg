/* SleepSync.swift —— HealthKit 睡眠 → 看板（#66）
 *
 * 干什么
 * ------
 *   读 Apple 健康里的 `sleepAnalysis`（在床 / 清醒 / 未分期 / 浅睡 / 深睡 / REM），
 *   按「睡眠日」归并成一夜一条，POST 到 ECG 看板的 Worker（`/api/sleep/ingest`），
 *   看板再把真实睡眠带叠到 ECG 时间轴上。
 *
 * 为什么只读不推
 * --------------
 *   `设计记录（未公开）` 已经证明单导 ECG 判不出睡眠分期（阴性对照里
 *   HMM 能在 124 bpm 的运动段"睡着" 115 分钟）。所以这里**只把 HealthKit 当标签源**，
 *   一个数都不推导 —— 看板画的每个睡眠区间都能在健康 App 里点到同一条样本。
 *
 * 三条硬规矩
 * ----------
 *   1) **幂等**：每次上传最近 N 夜全量覆盖（服务端按 night upsert）。睡眠样本会被系统
 *      回填修正（戴上表补算分期、删掉误判段），增量游标只会把修正丢掉。
 *   2) **归并只取一个来源**：HealthKit 不去重，同一晚可能同时有 Apple Watch（带分期）、
 *      iPhone（在床/清醒）、第三方 App 的样本且互相重叠。规则：按来源分组 → 各算总睡眠
 *      时长 → 取最长的一组（并列优先带分期的）。一夜只有一个来源，绝不重叠计数。
 *   3) **失败要能看见**：状态（最近上传时间 / 夜数 / 错误）都暴露给 UI，且写日志。
 *      沉默失败等于用户以为在同步、其实三个月没数据。
 *
 * 后台投递
 * --------
 *   HKObserverQuery + enableBackgroundDelivery(.immediate) 是"立刻知道有新睡眠"的正规做法，
 *   但它需要 `com.apple.developer.healthkit.background-delivery` 能力，而当前 Ad Hoc
 *   描述文件不一定带 → 注册失败只记日志、退化为「打开 App 时同步」。
 *   另外挂一条 BGAppRefreshTask（每天一次、尽力而为）做兜底。
 *   `UIBackgroundModes` 因此加了 `fetch`，Info.plist 里登记了任务标识（见 §常量）。
 *
 * 线程模型：状态只在主线程读写（HealthKit 回调统一 dispatch 回主线程）；
 *   与 AppModel 的关系沿用 App 既有约定 —— **1 s 轮询快照**，不做 delegate 全量刷新。
 */

import BackgroundTasks
import Foundation
import HealthKit
import Security
import UIKit

// MARK: - 常量

private enum SLP {
    /// 上传开关（NSUserDefaults）
    static let enabledKey = "sleep.upload.enabled"
    /// Worker 地址（NSUserDefaults 覆盖 Info.plist 的 ER1WorkerBaseURL）
    static let baseURLKey = "sleep.upload.baseURL"
    /// CF Access Service Token 的 Client ID（非机密，可放 NSUserDefaults）
    static let clientIDKey = "sleep.upload.clientID"
    /// Service Token 的 Client Secret（**机密 → Keychain**）
    static let keychainService = "com.mgt.er1rrbridge.sleep"
    static let keychainAccount = "cf-access-client-secret"
    /// BGTaskScheduler 标识（必须与 Info.plist 的 BGTaskSchedulerPermittedIdentifiers 一致）
    static let bgTaskID = "com.mgt.er1rrbridge.sleep-sync"
    /// 每次上传覆盖最近多少夜（含今夜；7 天足够吸收"周末没开 App"）
    static let lookbackNights = 7
    /// 历史导入：一次 HealthKit 查询覆盖多少天（避免一口气拉几年样本把内存打满）
    static let backfillChunkDays = 30
    /// 历史导入：每凑够多少夜 POST 一次。Worker 侧上限是 31 夜 / 512 KB，
    /// 20 夜 ≈ 120 KB，留足余量（分段多的夜也不会顶到 body 上限）。
    static let backfillBatchNights = 20
    /// 历史导入的最早一天：Worker 会拒绝早于 2020-01-01 的夜（客户端算错睡眠日的护栏）
    static let earliestYmd = "2020-01-01"
    /// 单夜最多上报多少段（Worker 侧硬上限 400，见 设计记录（未公开） §3）
    static let maxSegments = 400
    /// **自动**同步的最小间隔（秒）—— 后台投递 / 回前台 / BGAppRefresh 三者共用。
    ///
    /// 为什么要节流：每次同步都会把「最近 7 夜」整批重新 POST（实测 ≈ 7.3 KB），
    /// 而 HealthKit 的睡眠数据一天只变几次。原来切前台一次就传一次，
    /// 一个下午来回切十次就是十次无意义的读 + 写（D1 每夜都会被 upsert 一遍）。
    /// 手动「立即上传」和「导入历史睡眠」**不受**这个限制。
    /// 1 小时的理由（2026-11-10 按产品要求从 30 min 调成 1 h）：早上数据到达后最晚晚一小时，
    /// 但能把"来回切前台"这种无意义重传压到最低；再长（一天一次）会把午睡和
    /// Watch 延迟同步进来的分期修正压到第二天才上板。真想更省改这一个常量即可。
    static let minAutoSyncInterval: TimeInterval = 60 * 60
    /// 时区：看板是固定 +8（SH_OFFSET_MS），这里必须一致
    static let tz = "Asia/Shanghai"
}

/// 分段类型 —— 与 Worker/看板的 k 值一一对应（设计记录（未公开） §3）
private enum SleepKind: Int {
    case inBed = 0
    case asleepUnspecified = 1
    case awake = 2
    case core = 3
    case deep = 4
    case rem = 5

    var isAsleep: Bool { self == .asleepUnspecified || self == .core || self == .deep || self == .rem }
    var isStaged: Bool { self == .core || self == .deep || self == .rem }
}

// MARK: - 睡眠条目（内部用；对外只出卖给 UI 的字符串/数字）

private struct SleepSample {
    let kind: SleepKind
    let start: Date
    let end: Date
    let sourceKey: String      // bundleIdentifier|productType
    let sourceName: String     // "Apple Watch" / "iPhone" …
}

private struct Seg {
    var kind: SleepKind
    var start: TimeInterval   // epoch 秒
    var end: TimeInterval
}

/// 历史导入的范围。放在类外是因为 SettingsView 要直接绑定它（同模块，internal 即可）。
enum SleepBackfillRange: Int, CaseIterable, Identifiable {
    case last30
    case last90
    case last365
    case all

    var id: Int { rawValue }

    var title: String {
        switch self {
        case .last30: return "最近 30 天"
        case .last90: return "最近 90 天"
        case .last365: return "最近 1 年"
        case .all: return "全部（2020-01-01 起）"
        }
    }
}

/// 服务端逐夜校验的拒绝项（`POST /api/sleep/ingest` 的 `rejected[]`）。
/// 原先只读 `x-sleep-rejected` 计数，界面写「详见日志」但日志里只有一个数字 —— 这里把
/// night + reason 一起带出来，日志和界面才真的能定位（2026-11-09 实测踩到）。
struct SleepNightRejection: Equatable {
    let night: String
    let reason: String

    /// 给人看的一句话：`2026-10-22 被拒：segments[7] 与上一段分期重叠`
    static func message(_ rejects: [SleepNightRejection]) -> String {
        guard let first = rejects.first else { return "" }
        if rejects.count == 1 { return "\(first.night) 被拒：\(first.reason)" }
        return "\(rejects.count) 夜被拒（\(first.night)：\(first.reason) 等）"
    }
}

// MARK: - SleepSync

/// 健康 App 睡眠 → 看板。进程内单例（与 Log / HealthKitWriter 同款用法）。
final class SleepSync {

    static let shared = SleepSync()

    // MARK: 对外状态（主线程读写；UI 1 s 轮询）

    /// 用户是否打开了「同步睡眠到看板」
    private(set) var enabled: Bool = false
    /// 本进程内是否成功走完过读授权流程（读权限本身查询不到，见 plan §8）
    private(set) var authorizationRequested: Bool = false
    /// 正在上传
    private(set) var syncing: Bool = false
    /// 最近一次成功上传的时刻（跨启动保留）
    private(set) var lastSyncAt: Date?
    /// 最近一次上传的夜数
    private(set) var lastNightCount: Int = 0
    /// 最近一次上传里最新的一夜（"11-08 · 6h42m"）
    private(set) var lastNightSummary: String = ""
    /// 最近一次错误（nil = 没错误）
    private(set) var lastError: String?
    /// 后台投递是否可用（决定 UI 文案「后台自动上传」还是「打开 App 时上传」）
    private(set) var backgroundDelivery: Bool = false
    /// 是否已配置服务器地址 + 凭据
    private(set) var configured: Bool = false

    // MARK: 历史导入状态（UI 1 s 轮询）

    /// 正在导入历史
    private(set) var backfilling: Bool = false
    /// 进度/结果一行字（"读取 2025-06-01 起 30 天…（3/13）" / "已取消（已导入 120 夜）"）
    private(set) var backfillStatus: String = ""
    /// 本次导入已成功写入的夜数
    private(set) var backfillUploaded: Int = 0
    private var backfillCancelled = false

    // MARK: 内部

    private let store = HKHealthStore()
    private let sleepType = HKObjectType.categoryType(forIdentifier: .sleepAnalysis)!
    private var observer: HKObserverQuery?
    private var observerStarted = false
    private var bgRegistered = false
    private var bgObserver: NSObjectProtocol?
    /// 观察者触发去抖：一次夜间唤醒可能连发好几个 update，60 s 内只同步一次
    private var lastTriggerAt: Date = .distantPast

    /// ISO8601（+08:00）。格式化器创建很贵，进程内复用一个。
    private static let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.timeZone = TimeZone(identifier: SLP.tz)
        f.formatOptions = [.withInternetDateTime]   // 2026-11-09T06:58:00+08:00
        return f
    }()

    /// 睡眠日（YYYY-MM-DD，Asia/Shanghai）
    private static let dayFormatter: DateFormatter = {
        let f = DateFormatter()
        f.timeZone = TimeZone(identifier: SLP.tz)
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    private init() {        let d = UserDefaults.standard
        enabled = d.bool(forKey: SLP.enabledKey)
        if let t = d.object(forKey: "sleep.upload.lastSyncAt") as? Date { lastSyncAt = t }
        lastNightCount = d.integer(forKey: "sleep.upload.lastNightCount")
        lastNightSummary = d.string(forKey: "sleep.upload.lastNightSummary") ?? ""
        refreshConfigured()
    }

    // MARK: - 配置

    /// 服务器地址：NSUserDefaults 优先，其次 Info.plist（ER1WorkerBaseURL）
    var baseURLString: String {
        get {
            let saved = UserDefaults.standard.string(forKey: SLP.baseURLKey) ?? ""
            if !saved.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return saved }
            return (Bundle.main.object(forInfoDictionaryKey: "ER1WorkerBaseURL") as? String) ?? ""
        }
        set {
            UserDefaults.standard.set(newValue.trimmingCharacters(in: .whitespacesAndNewlines), forKey: SLP.baseURLKey)
            refreshConfigured()
        }
    }

    var clientID: String {
        get {
            let saved = UserDefaults.standard.string(forKey: SLP.clientIDKey) ?? ""
            if !saved.isEmpty { return saved }
            return (Bundle.main.object(forInfoDictionaryKey: "ER1AccessClientID") as? String) ?? ""
        }
        set {
            UserDefaults.standard.set(newValue.trimmingCharacters(in: .whitespacesAndNewlines), forKey: SLP.clientIDKey)
            refreshConfigured()
        }
    }

    /// Service Token 的 Secret —— 只进 Keychain，绝不落 NSUserDefaults / Info.plist
    var clientSecret: String {
        get { (Self.keychainRead(account: SLP.keychainAccount) ?? "") }
        set {
            Self.keychainWrite(account: SLP.keychainAccount, value: newValue.trimmingCharacters(in: .whitespacesAndNewlines))
            refreshConfigured()
        }
    }

    private func refreshConfigured() {
        configured = !baseURLString.isEmpty && !clientID.isEmpty && !clientSecret.isEmpty
    }

    // MARK: - 开 / 关

    /// 打开开关：请求读授权 → 注册观察者/后台投递 → 立刻同步一次。
    /// completion 一律在主线程回调；message 是给人看的原因（成功为 nil）。
    func setEnabled(_ on: Bool, completion: @escaping (Bool, String?) -> Void) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.setEnabled(on, completion: completion) }
            return
        }
        if !on {
            enabled = false
            UserDefaults.standard.set(false, forKey: SLP.enabledKey)
            stopObserving()
            ER1UILogLine("睡眠：同步关（观察者与后台投递已停）")
            completion(false, nil)   // on=false 不算错误：调用方按 `enabled` 判断
            return
        }
        guard HKHealthStore.isHealthDataAvailable() else {
            completion(false, "这台设备不支持 HealthKit。")
            return
        }
        if !configured {
            completion(false, "先到「设置 › 睡眠上传」填服务器地址与 Access 凭据。")
            return
        }

        // 真正把开关落下：授权成功、或本进程已经请求过授权之后都走这里
        let finishEnable = {
            self.enabled = true
            UserDefaults.standard.set(true, forKey: SLP.enabledKey)
            self.startObservingIfNeeded()
            self.scheduleBackgroundRefresh()
            ER1UILogLine("睡眠：同步开（后台投递=\(self.backgroundDelivery ? "可用" : "不可用")）")
            self.syncNow(reason: "开启") { ok, message in
                completion(true, ok ? nil : message)
            }
        }

        // 本进程已请求过授权就不再走一遍系统流程：
        // 系统在「已决定」时不保证 completion 按预期回来（HealthKitWriter.m 里记过同一个坑）。
        if authorizationRequested {
            finishEnable()
            return
        }
        store.requestAuthorization(toShare: [], read: [sleepType]) { [weak self] success, error in
            DispatchQueue.main.async {
                guard let self else { return }
                self.authorizationRequested = true
                if let error {
                    ER1UILogWarn("睡眠：读授权失败 \(error.localizedDescription)")
                    self.lastError = "读授权失败：\(error.localizedDescription)"
                    completion(false, self.lastError)
                    return
                }
                guard success else {
                    self.lastError = "没拿到健康数据读取权限。"
                    completion(false, self.lastError)
                    return
                }
                finishEnable()
            }
        }
    }

    /// 关掉开关时把后台的东西全部撤掉：observer / background delivery / BGTask 预约。
    /// 不撤的话系统还会继续唤醒 App（白耗电，而且状态显示"关"却还在跑）。
    private func stopObserving() {
        if let query = observer {
            store.stop(query)
            observer = nil
        }
        store.disableBackgroundDelivery(for: sleepType) { _, _ in }
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: SLP.bgTaskID)
    }

    /// App 启动/回前台时调用：开关开着就把观察者与兜底调度接上，并补一次同步。
    /// 注意：**不在这里注册 BGTask handler**（必须更早，见 registerLaunchHandler()）。
    func bootstrapIfEnabled() {
        // 启动时设备可能还没解锁（Keychain 读不到），这里重算一次「是否已配置」
        refreshConfigured()
        guard enabled else { return }
        startObservingIfNeeded()
        scheduleBackgroundRefresh()
        syncNow(reason: "启动/回前台", auto: true) { _, _ in }
    }

    /// 手动「立即上传」（设置页按钮）
    func syncNowManually(completion: @escaping (Bool, String?) -> Void) {
        guard enabled else {
            completion(false, "先打开「同步睡眠到看板」开关。")
            return
        }
        syncNow(reason: "手动") { ok, message in completion(ok, message) }
    }

    // MARK: - 观察者 / 后台投递

    private func startObservingIfNeeded() {
        if observer == nil {
            let query = HKObserverQuery(sampleType: sleepType, predicate: nil) { [weak self] _, completionHandler, error in
                guard let self else { completionHandler(); return }
                if let error {
                    ER1UILogWarn("睡眠：观察者回调错误 \(error.localizedDescription)")
                    completionHandler()
                    return
                }
                DispatchQueue.main.async {
                    // 系统可能连发多个 update：60 s 内只跑一次。
                    // completionHandler 放在同步真正结束之后再调 —— 提前调等于告诉系统
                    // "我干完了"，后台会被立刻挂起，上传就断在半路。
                    if Date().timeIntervalSince(self.lastTriggerAt) < 60 {
                        completionHandler()
                        return
                    }
                    self.lastTriggerAt = Date()
                    self.syncNow(reason: "后台投递", auto: true) { _, _ in completionHandler() }
                }
            }
            store.execute(query)
            observer = query
            observerStarted = true
            ER1UILogLine("睡眠：HKObserverQuery 已注册")
        }
        // 后台投递能力：缺 entitlement 时这里会报错 —— 只降级，不打扰用户
        store.enableBackgroundDelivery(for: sleepType, frequency: .immediate) { [weak self] success, error in
            DispatchQueue.main.async {
                guard let self else { return }
                self.backgroundDelivery = success
                if success {
                    ER1UILogLine("睡眠：后台投递已启用（immediate）")
                } else {
                    ER1UILogWarn("睡眠：后台投递不可用（\(error?.localizedDescription ?? "未知原因")），退化为前台/兜底调度")
                }
            }
        }
        if bgObserver == nil {
            bgObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
            ) { [weak self] _ in
                self?.scheduleBackgroundRefresh()
            }
        }
    }

    /// 注册 BGTask launch handler。**只能在 didFinishLaunching 里调一次**（见 AppEntry.swift）。
    ///
    /// 为什么不能懒注册：BGTaskScheduler 要求所有 launch handler 在 application
    /// 启动完成前注册好，晚调会抛 NSInternalInconsistencyException（用户第二次启动就崩），
    /// 后台冷启动时也找不到 handler。
    func registerLaunchHandler() {
        guard !bgRegistered else { return }
        bgRegistered = true
        let ok = BGTaskScheduler.shared.register(forTaskWithIdentifier: SLP.bgTaskID, using: nil) { [weak self] task in
            // 这个 handler 跑在系统给队列上（不是主队列）：状态与日志都先回主线程，
            // 与「状态只在主线程读写」的约定保持一致。
            DispatchQueue.main.async {
                guard let self, let refresh = task as? BGAppRefreshTask else {
                    task.setTaskCompleted(success: false)
                    return
                }
                self.handleBackgroundRefresh(refresh)
            }
        }
        if !ok {
            ER1UILogWarn("睡眠：BGAppRefresh 注册被拒（Info.plist 的 BGTaskSchedulerPermittedIdentifiers 是否含 \(SLP.bgTaskID)？）")
        }
    }

    /// 排下一次兜底刷新：6 h 后（系统自己决定真正跑的时刻，尽力而为）
    private func scheduleBackgroundRefresh() {
        guard enabled else { return }
        let request = BGAppRefreshTaskRequest(identifier: SLP.bgTaskID)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 6 * 3600)
        do {
            try BGTaskScheduler.shared.submit(request)
        } catch {
            ER1UILogWarn("睡眠：兜底调度提交失败 \(error.localizedDescription)")
        }
    }

    private func handleBackgroundRefresh(_ task: BGAppRefreshTask) {
        ER1UILogLine("睡眠：BGAppRefresh 触发")
        scheduleBackgroundRefresh()   // 先排下一次，避免本次失败后再也不跑
        var finished = false
        let done: (Bool) -> Void = { ok in
            guard !finished else { return }
            finished = true
            task.setTaskCompleted(success: ok)
        }
        // expirationHandler 由系统在任意队列调用；`done` 里的 finished 与 setTaskCompleted
        // 都只在主队列上跑，避免两个线程同时收尾（会让系统认为任务没正常结束）。
        task.expirationHandler = { DispatchQueue.main.async { done(false) } }
        syncNow(reason: "兜底调度", auto: true) { ok, _ in done(ok) }
    }

    // MARK: - 取数 + 归并

    /// 拉最近 N 天样本 → 归并 → 上传。completion 在主线程。
    ///
    /// - Parameter auto: 自动触发（后台投递 / 回前台 / 兜底调度）→ 受
    ///   `SLP.minAutoSyncInterval` 节流；手动上传与历史导入传 false。
    private func syncNow(reason: String, auto: Bool = false, completion: @escaping (Bool, String?) -> Void) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.syncNow(reason: reason, auto: auto, completion: completion) }
            return
        }
        guard enabled else {
            completion(false, "同步未开启")
            return
        }
        guard configured else {
            lastError = "未配置服务器地址或 Access 凭据"
            completion(false, lastError)
            return
        }
        guard !syncing else {
            completion(false, "正在上传中")
            return
        }
        // 节流：刚传过就跳过（只节流自动触发；上一次是失败的话不节流，好让重试立刻发生）
        if auto, lastError == nil, let last = lastSyncAt {
            let elapsed = Date().timeIntervalSince(last)
            if elapsed < SLP.minAutoSyncInterval {
                let mins = Int(elapsed / 60)
                ER1UILogLine("睡眠：跳过自动同步（\(reason)，距上次上传 \(mins) 分钟 < \(Int(SLP.minAutoSyncInterval / 60)) 分钟）")
                completion(true, "刚上传过，跳过")
                return
            }
        }
        syncing = true
        lastError = nil

        let end = Date()
        let start = end.addingTimeInterval(-Double(SLP.lookbackNights + 1) * 24 * 3600)
        fetchNights(from: start, to: end) { [weak self] nights, error in
            guard let self else { return }
            if let error {
                self.syncing = false
                self.lastError = error
                ER1UILogWarn("睡眠：\(error)")
                completion(false, error)
                return
            }
            self.upload(nights: nights, reason: reason, completion: completion)
        }
    }

    /// 取 `[start, end)` 的 sleepAnalysis 样本并归并成夜。**永不抛错**：失败给 nil + 原因。
    ///
    /// 归并放在主队列：ISO8601/DateFormatter 不是线程安全的，主线程是我们自己的
    /// 串行上下文（`syncing` 也保证同一时刻只有一次请求）。工作量与一夜 100–300 段同量级。
    private func fetchNights(
        from start: Date,
        to end: Date,
        completion: @escaping ([[String: Any]], String?) -> Void
    ) {
        let predicate = HKQuery.predicateForSamples(withStart: start, end: end, options: .strictStartDate)
        let query = HKSampleQuery(
            sampleType: sleepType,
            predicate: predicate,
            limit: HKObjectQueryNoLimit,
            sortDescriptors: [NSSortDescriptor(key: HKSampleSortIdentifierStartDate, ascending: true)]
        ) { [weak self] _, samples, error in
            guard let self else { return }
            if let error {
                DispatchQueue.main.async {
                    completion([], "读睡眠样本失败：\(error.localizedDescription)")
                }
                return
            }
            DispatchQueue.main.async {
                let mapped = Self.mapSamples(samples ?? [])
                completion(Self.buildNights(from: mapped, now: end), nil)
            }
        }
        store.execute(query)
    }

    // MARK: - 历史导入（backfill）

    /// 把一段时间的历史睡眠一次性补进看板（可取消）。
    ///
    /// 为什么需要它：日常同步只覆盖最近 7 夜 —— 那是为了"每次上传都很小、系统回填修正能覆盖"。
    /// 但第一次接上看板时，过去几个月/几年的睡眠都还不在库里，得有一个显式的补历史入口。
    ///
    /// 自己分块，因为两端都有硬上限：
    ///   * HealthKit 一次查几年样本太重 → 每 30 天查一次；
    ///   * Worker 一次最多 31 夜 / 512 KB → 每 20 夜 POST 一次。
    /// 中间任何一批失败就停（不硬撑），已写入的夜保留（服务端按 night upsert，重跑是幂等的）。
    func backfill(range: SleepBackfillRange, completion: @escaping (Bool, String?) -> Void) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.backfill(range: range, completion: completion) }
            return
        }
        guard enabled else {
            completion(false, "先打开「同步睡眠到看板」开关。")
            return
        }
        guard configured else {
            completion(false, "先到「设置 › 睡眠上传」填服务器地址与 Access 凭据。")
            return
        }
        guard !backfilling, !syncing else {
            completion(false, "正在同步/导入中，稍后再试。")
            return
        }

        let now = Date()
        let earliest = Self.date(fromYmd: SLP.earliestYmd) ?? now.addingTimeInterval(-3650 * 24 * 3600)
        let span: TimeInterval
        switch range {
        case .last30: span = 30 * 24 * 3600
        case .last90: span = 90 * 24 * 3600
        case .last365: span = 365 * 24 * 3600
        case .all: span = now.timeIntervalSince(earliest)
        }
        let start = max(earliest, now.addingTimeInterval(-span))
        guard start < now else {
            completion(false, "HealthKit 里没有可导入的历史。")
            return
        }

        backfilling = true
        backfillCancelled = false
        backfillUploaded = 0
        backfillStatus = "准备中…"
        lastError = nil

        // 先把区间切成 30 天一段（最后一段可能不满）
        var windows: [(Date, Date)] = []
        var cursor = start
        while cursor < now {
            let end = min(now, cursor.addingTimeInterval(Double(SLP.backfillChunkDays) * 24 * 3600))
            windows.append((cursor, end))
            cursor = end
        }

        var pending: [[String: Any]] = []
        var seen = Set<String>()
        var newestNight: String = ""
        var newestTst: Int = 0
        /// 整次导入里被服务端拒掉的夜（同一夜跨窗口只算一次）
        var rejected: [SleepNightRejection] = []

        func finish(_ ok: Bool, _ message: String?) {
            backfilling = false
            if ok {
                // 部分夜被拒 ≠ 导入失败：好夜已经进库，剩下的要说清是哪一夜、为什么
                if rejected.isEmpty {
                    backfillStatus = "导入完成：\(backfillUploaded) 夜"
                } else {
                    backfillStatus = "导入完成：\(backfillUploaded) 夜（\(SleepNightRejection.message(rejected))）"
                }
            } else {
                backfillStatus = message ?? "导入失败"
            }
            if ok && backfillUploaded > 0 {
                noteUploadSuccess(
                    nights: pending,
                    count: backfillUploaded,
                    newestNight: newestNight,
                    newestTstMin: newestTst
                )
            }
            completion(ok, message)
        }

        func flush(then: @escaping () -> Void) {
            guard !pending.isEmpty else {
                then()
                return
            }
            let batch = pending
            pending.removeAll()
            postNights(batch, reason: "历史导入", quiet: true) { [weak self] ok, message, rejects in
                guard let self else { return }
                // 只有「整批没进」才算失败；单夜被拒继续导后面的窗口
                if !ok && rejects.isEmpty {
                    finish(false, message ?? "上传失败")
                    return
                }
                self.backfillUploaded += batch.count - rejects.count
                rejected.append(contentsOf: rejects)
                then()
            }
        }

        func step(_ index: Int) {
            if backfillCancelled {
                flush { [weak self] in
                    guard let self else { return }
                    finish(false, "已取消（已导入 \(backfillUploaded) 夜）")
                }
                return
            }
            if index >= windows.count {
                flush { [weak self] in
                    guard let self else { return }
                    finish(true, nil)
                }
                return
            }
            let (winStart, winEnd) = windows[index]
            let winFromYmd = Self.ymd(winStart)
            let winToYmd = Self.ymd(winEnd)
            backfillStatus = "读取 \(winFromYmd) 起 \(SLP.backfillChunkDays) 天…（\(index + 1)/\(windows.count)）"
            // 往前多查 26 h：一夜的分段可能从前一天 23:00 开始，不补会丢前半夜
            fetchNights(from: winStart.addingTimeInterval(-26 * 3600), to: winEnd) { [weak self] nights, error in
                guard let self else { return }
                if let error {
                    finish(false, error)
                    return
                }
                for night in nights {
                    guard let key = night["night"] as? String else { continue }
                    // 只收本窗口的夜（跨窗口边界的同一夜会被两边各查一次）
                    if key < winFromYmd || key >= winToYmd { continue }
                    if !seen.insert(key).inserted { continue }
                    pending.append(night)
                    if let tst = night["tstMin"] as? Int, key > newestNight {
                        newestNight = key
                        newestTst = tst
                    }
                }
                if pending.count >= SLP.backfillBatchNights {
                    flush { step(index + 1) }
                } else {
                    step(index + 1)
                }
            }
        }

        ER1UILogLine("睡眠：开始导入历史（\(range.title)，\(windows.count) 个窗口）")
        step(0)
    }

    /// 取消历史导入：当前这一批会传完，之后不再继续（已写入的夜保留，重跑幂等）
    func cancelBackfill() {
        guard backfilling else { return }
        backfillCancelled = true
        backfillStatus = "正在取消…"
        ER1UILogLine("睡眠：取消历史导入")
    }

    /// HKCategorySample → SleepSample（只认 sleepAnalysis 的六个值）
    private static func mapSamples(_ samples: [HKSample]) -> [SleepSample] {
        var out: [SleepSample] = []
        for case let s as HKCategorySample in samples {
            // 查询本身已按 sleepAnalysis 过滤，这里不再比 categoryType
            // （HKObjectType 的 == 依赖 NSObject 桥接，少一处不确定的比较）
            // 注意：rawValue 初始化返回 Optional，必须先解包再 switch
            // （直接 switch Optional 时 Swift 只允许 .some(.inBed) 的写法，容易写错）。
            guard let value = HKCategoryValueSleepAnalysis(rawValue: s.value) else { continue }
            let kind: SleepKind
            switch value {
            case .inBed: kind = .inBed
            case .asleepUnspecified: kind = .asleepUnspecified
            case .awake: kind = .awake
            case .asleepCore: kind = .core
            case .asleepDeep: kind = .deep
            case .asleepREM: kind = .rem
            @unknown default: continue
            }
            let source = s.sourceRevision.source
            let product = s.sourceRevision.productType ?? ""
            let key = "\(source.bundleIdentifier)|\(product)"
            out.append(SleepSample(kind: kind, start: s.startDate, end: s.endDate, sourceKey: key, sourceName: source.name))
        }
        return out
    }

    /// 归并成「一夜一条」，口径见 设计记录（未公开） §4
    private static func buildNights(from samples: [SleepSample], now: Date) -> [[String: Any]] {
        /// 睡眠日 = 本地时间 +12h 后的日历日（中午 12:00 换日）
        func night(of date: Date) -> String {
            dayFormatter.string(from: date.addingTimeInterval(12 * 3600))
        }

        // night -> sourceKey -> (name, segs)
        var grouped: [String: [String: (name: String, segs: [Seg])]] = [:]
        for s in samples {
            let n = night(of: s.start)
            let seg = Seg(kind: s.kind, start: s.start.timeIntervalSince1970, end: s.end.timeIntervalSince1970)
            guard seg.end > seg.start else { continue }
            grouped[n, default: [:]][s.sourceKey, default: (s.sourceName, [])].segs.append(seg)
        }

        let capturedAt = Int(now.timeIntervalSince1970)
        var out: [[String: Any]] = []
        for (nightKey, bySource) in grouped.sorted(by: { $0.key < $1.key }) {
            // 选来源：总睡眠最长的一组；并列时优先带分期的
            var chosen: (key: String, name: String, segs: [Seg])?
            var chosenScore: (asleep: TimeInterval, staged: Int) = (0, -1)
            for (key, group) in bySource {
                let asleep = unionLength(group.segs.filter { $0.kind.isAsleep })
                let staged = group.segs.contains { $0.kind.isStaged } ? 1 : 0
                if asleep > chosenScore.asleep || (asleep == chosenScore.asleep && staged > chosenScore.staged) {
                    // key 一起带上：靠 name 反查会在「同一个 App 装在两台设备上」时取错
                    chosen = (key, group.name, group.segs)
                    chosenScore = (asleep, staged)
                }
            }
            guard let group = chosen, chosenScore.asleep > 0 else { continue }   // 没有真睡眠的夜不建行

            // HealthKit 不保证「同一夜的分期互斥」：实测 2026-10-22 有 1 分钟级的
            // asleepCore/asleepDeep 重叠，Worker 按契约会拒整夜（"与上一段分期重叠"）。
            // 所以先做一次「先到先得」裁剪，保证 k≠0 之间、k=0 之间都不重叠。
            // 指标也一律从裁剪后的分段算，避免「图上一个样、数字另一个样」。
            let normalized = Self.normalizeSegments(group.segs)
            let segs = normalized.isEmpty ? group.segs : normalized

            let asleepSegs = segs.filter { $0.kind.isAsleep }
            let sleepStart = asleepSegs.map(\.start).min() ?? 0
            let sleepEnd = asleepSegs.map(\.end).max() ?? 0
            let inBedSegs = segs.filter { $0.kind == .inBed }
            let inBedStart = inBedSegs.map(\.start).min() ?? sleepStart
            let inBedEnd = inBedSegs.map(\.end).max() ?? sleepEnd
            let awakeInWindow = unionLength(
                segs.filter { $0.kind == .awake }.map {
                    Seg(kind: .awake, start: max($0.start, sleepStart), end: min($0.end, sleepEnd))
                }.filter { $0.end > $0.start }
            )
            let inBedLen = max(inBedEnd - inBedStart, 0)
            // 显式标注 Optional：`cond ? Double : nil` 在无上下文时类型推断会失败
            let efficiency: Double? = inBedLen > 0 ? unionLength(asleepSegs) / inBedLen : nil
            let reported = Self.capSegments(segs)
            var wire = Self.wireSegments(reported)
            if wire.count > SLP.maxSegments {
                // 极少见：一夜几百段且都是超长段。截断而不是整夜 reject（至少前半夜能画）。
                ER1UILogWarn("睡眠：\(nightKey) 分段 \(wire.count) 段超过上限 \(SLP.maxSegments)，已截断")
                wire = Array(wire.prefix(SLP.maxSegments))
            }

            var dict: [String: Any] = [
                "night": nightKey,
                "inBedStart": Self.iso(inBedStart),
                "inBedEnd": Self.iso(inBedEnd),
                "sleepStart": Self.iso(sleepStart),
                "sleepEnd": Self.iso(sleepEnd),
                "tstMin": Int((chosenScore.asleep / 60).rounded()),
                "wasoMin": Int((awakeInWindow / 60).rounded()),
                "deepMin": Int((unionLength(segs.filter { $0.kind == .deep }) / 60).rounded()),
                "coreMin": Int((unionLength(segs.filter { $0.kind == .core }) / 60).rounded()),
                "remMin": Int((unionLength(segs.filter { $0.kind == .rem }) / 60).rounded()),
                "unspecifiedMin": Int((unionLength(segs.filter { $0.kind == .asleepUnspecified }) / 60).rounded()),
                "awakeMin": Int((unionLength(segs.filter { $0.kind == .awake }) / 60).rounded()),
                "staged": chosenScore.staged == 1,
                "source": group.key,
                "sourceName": group.name,
                "segments": wire,
                "tz": SLP.tz,
                "capturedAt": capturedAt,
            ]
            if let efficiency { dict["efficiency"] = efficiency } else { dict["efficiency"] = NSNull() }
            out.append(dict)
        }
        return out
    }

    /// 把同一夜的分段裁成 Worker 契约要求的形态：
    ///   * `k≠0`（asleep* / awake）之间互不重叠，`k=0`（inBed）之间也互不重叠；
    ///   * `k=0` 允许包住 `k≠0`（inBed 是「床区间」，分期是床内事件）。
    ///
    /// 规则是「先到先得」：后一段的起点落在前一段里就推到前一段终点；被完全盖住的段直接丢掉。
    /// 依据：2026-11-09 实测 HealthKit 会给出 1 分钟级的 `asleepCore`/`asleepDeep` 重叠，
    /// 服务端按契约拒整夜（`与上一段分期重叠`），结果整整一夜的睡眠进不了看板 ——
    /// 宁可裁掉 1 分钟，也不要丢一夜。
    private static func normalizeSegments(_ input: [Seg]) -> [Seg] {
        guard !input.isEmpty else { return [] }
        // 同起点时短的在前：长段先占位会把同起点的短段整段吃掉
        let sorted = input.sorted { $0.start == $1.start ? $0.end < $1.end : $0.start < $1.start }
        var out: [Seg] = []
        var stagedEnd: TimeInterval = 0
        var inBedEnd: TimeInterval = 0
        for var s in sorted {
            guard s.end > s.start else { continue }
            if s.kind == .inBed {
                if s.start < inBedEnd { s.start = inBedEnd }
                guard s.end > s.start else { continue }
                inBedEnd = s.end
            } else {
                if s.start < stagedEnd { s.start = stagedEnd }
                guard s.end > s.start else { continue }
                stagedEnd = s.end
            }
            out.append(s)
        }
        return out
    }

    /// 分段压缩：同类相邻/重叠先无损合并；仍超上限就把同类间隔也并进来（有损，仅兜底）
    private static func capSegments(_ input: [Seg]) -> [Seg] {
        var segs = Coalescer.coalesce(input, gap: 0)
        for gap in [60.0, 240.0, 900.0, 3600.0] where segs.count > SLP.maxSegments {
            segs = Coalescer.coalesce(input, gap: gap)
        }
        return segs
    }

    /// 内部 Seg → 上传用的 `[k, a, b]`（epoch 秒整数）。
    ///
    /// 两个必须的修正，否则会被 Worker 整夜拒（而 App 那边看起来"上传成功"）：
    ///   * **单段 ≤ 12 h**：Worker 有硬校验。赖床一次 22:30→11:30 的 inBed 就 13 h，
    ///     直接超标 → 切成 `12h - 1min` 的块；看板上颜色连续，视觉上没有差别。
    ///   * **取整后 b > a**：亚秒段向下取整会变成 0 长，Worker 判"时长必须为正"。
    private static func wireSegments(_ input: [Seg]) -> [[Int]] {
        var out: [[Int]] = []
        let maxLen: TimeInterval = 12 * 3600 - 60
        for s in input {
            var a = s.start
            repeat {
                let b = min(s.end, a + maxLen)
                let ia = Int(a.rounded(.down))
                var ib = Int(b.rounded(.up))
                if ib <= ia { ib = ia + 1 }
                out.append([s.kind.rawValue, ia, ib])
                a = b
            } while a < s.end
        }
        return out
    }

    private static func iso(_ epoch: TimeInterval) -> String {
        isoFormatter.string(from: Date(timeIntervalSince1970: epoch))
    }

    /// Date → 'YYYY-MM-DD'（Asia/Shanghai）。历史导入按这个粒度切窗口。
    private static func ymd(_ date: Date) -> String {
        dayFormatter.string(from: date)
    }

    /// 'YYYY-MM-DD' → 当天 00:00（Asia/Shanghai）
    private static func date(fromYmd ymd: String) -> Date? {
        dayFormatter.date(from: ymd)
    }

    // MARK: - 上传

    /// 日常同步的入口：空批次要单独处理（"没有新数据"是正常结论，不是错误）。
    private func upload(nights: [[String: Any]], reason: String, completion: @escaping (Bool, String?) -> Void) {
        guard !nights.isEmpty else {
            syncing = false
            lastNightCount = 0
            lastNightSummary = ""
            lastError = nil
            ER1UILogLine("睡眠：没有可上传的睡眠数据（\(reason)）")
            completion(true, "没有可上传的睡眠数据")
            return
        }
        postNights(nights, reason: reason, quiet: false) { ok, message, _ in
            // 日常同步：单夜被拒时 message 已是「2026-10-22 被拒：<原因>」，直接透出
            completion(ok, message)
        }
    }

    /// 真正 POST 一批夜。`quiet` = 历史导入用：不逐批写"最近上传"，由导入结束时统一记。
    ///
    /// 完成回调第三项是**逐夜被拒明细**（`rejected[]`）：单夜坏数据不影响其它夜入库，
    /// 调用方据此决定"部分成功"怎么呈现（日常同步报错、历史导入累计后继续）。
    private func postNights(
        _ nights: [[String: Any]],
        reason: String,
        quiet: Bool,
        completion: @escaping (Bool, String?, [SleepNightRejection]) -> Void
    ) {
        // 用字符串拼接而不是 URL(string:relativeTo:)：
        // 后者在 base 带路径（如 https://x.dev/ecg）时会把路径当文件名替换掉，行为反直觉。
        let trimmed = baseURLString.trimmingCharacters(in: CharacterSet(charactersIn: "/ "))
        guard !trimmed.isEmpty, let url = URL(string: trimmed + "/api/sleep/ingest") else {
            syncing = false
            lastError = "服务器地址不合法：\(baseURLString)"
            completion(false, lastError, [])
            return
        }
        let body: [String: Any] = [
            "version": 1,
            "device": Self.deviceTag(),
            "nights": nights,
        ]
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 30
        request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        // Cloudflare Access Service Token：Access 校验后仍注入 Cf-Access-Jwt-Assertion，
        // 所以 Worker 侧 requireAccess 一行都不用改（见 plan §6）
        request.setValue(clientID, forHTTPHeaderField: "CF-Access-Client-Id")
        request.setValue(clientSecret, forHTTPHeaderField: "CF-Access-Client-Secret")

        do {
            request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [])
        } catch {
            syncing = false
            lastError = "序列化失败：\(error.localizedDescription)"
            completion(false, lastError, [])
            return
        }

        let bytes = request.httpBody?.count ?? 0
        ER1UILogLine("睡眠：上传 \(nights.count) 夜 / \(bytes) B（\(reason)）")
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            DispatchQueue.main.async {
                guard let self else { return }
                self.syncing = false
                if let error {
                    self.lastError = "网络错误：\(error.localizedDescription)"
                    ER1UILogWarn("睡眠：\(self.lastError ?? "")")
                    completion(false, self.lastError, [])
                    return
                }
                guard let http = response as? HTTPURLResponse else {
                    self.lastError = "响应不是 HTTP"
                    completion(false, self.lastError, [])
                    return
                }
                if http.statusCode == 401 || http.statusCode == 403 {
                    self.lastError = "Access 拒绝（\(http.statusCode)）：检查 Service Token"
                    ER1UILogWarn("睡眠：\(self.lastError ?? "")")
                    completion(false, self.lastError, [])
                    return
                }
                guard (200..<300).contains(http.statusCode) else {
                    // 截断响应体做错误信息（避免把整页 HTML 塞进状态栏）
                    let raw = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                    let snippet = String(raw.prefix(200))
                    self.lastError = "HTTP \(http.statusCode)：\(snippet)"
                    ER1UILogWarn("睡眠：\(self.lastError ?? "")")
                    completion(false, self.lastError, [])
                    return
                }

                // Worker 对坏夜回 200（好夜照写），坏夜在 `rejected[{night,reason}]` 里。
                // 必须把原因取出来：只报条数的话界面写「详见日志」而日志里只有一个数字。
                let rejects = Self.parseRejections(data)
                for r in rejects {
                    ER1UILogWarn("睡眠：\(r.night) 被服务端拒绝：\(r.reason)")
                }
                if !quiet {
                    self.noteUploadSuccess(nights: nights)
                }
                guard !rejects.isEmpty else {
                    completion(true, nil, [])
                    return
                }
                let message = SleepNightRejection.message(rejects)
                self.lastError = message
                completion(false, message, rejects)
            }
        }.resume()
    }

    /// 从 `{"ok":true,…,"rejected":[{"night":"…","reason":"…"}]}` 里取逐夜被拒明细。
    /// 解析失败就当没有明细（仍由 `x-sleep-rejected` 头兜底报条数）。
    private static func parseRejections(_ data: Data?) -> [SleepNightRejection] {
        guard let data,
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let raw = obj["rejected"] as? [[String: Any]]
        else { return [] }
        return raw.compactMap { item in
            guard let night = item["night"] as? String else { return nil }
            let reason = (item["reason"] as? String) ?? "未知原因"
            return SleepNightRejection(night: night, reason: reason)
        }
    }
    /// 记一次成功上传。
    ///
    /// - 日常同步：传 `nights`，取最后一条当"最新一夜"。
    /// - 历史导入：传 `count` + 最新一夜（`newestNight`/`newestTstMin`），因为一个批次里
    ///   的 nights 不是"整批都算最近上传"，而且导入可能分很多批。
    private func noteUploadSuccess(
        nights: [[String: Any]]? = nil,
        count: Int? = nil,
        newestNight: String? = nil,
        newestTstMin: Int? = nil
    ) {
        let now = Date()
        lastSyncAt = now
        lastError = nil
        lastNightCount = count ?? nights?.count ?? 0

        var nightKey = newestNight
        var tst = newestTstMin
        if nightKey == nil, let last = nights?.last {
            nightKey = last["night"] as? String
            tst = last["tstMin"] as? Int
        }
        if let key = nightKey, let minutes = tst {
            lastNightSummary = "\(key.suffix(5)) · \(Self.hm(minutes))"
        } else {
            lastNightSummary = ""
        }

        let d = UserDefaults.standard
        d.set(now, forKey: "sleep.upload.lastSyncAt")
        d.set(lastNightCount, forKey: "sleep.upload.lastNightCount")
        d.set(lastNightSummary, forKey: "sleep.upload.lastNightSummary")
        ER1UILogLine("睡眠：上传成功 \(lastNightCount) 夜，最新 \(lastNightSummary)")
    }

    // MARK: - 小工具

    private static func hm(_ minutes: Int) -> String {
        minutes >= 60 ? "\(minutes / 60)h\(String(format: "%02d", minutes % 60))m" : "\(minutes)m"
    }

    private static func deviceTag() -> String {
        // 只用于排障（"这条夜是谁上传的"），不取 UIDevice.name（那是用户起的手机名，算 PII）
        let model = UIDevice.current.model
        let ver = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "?"
        return "\(model)/ER1RRBridge \(ver)"
    }

    // MARK: - Keychain（Service Token 的 Secret）

    private static func keychainQuery(account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: SLP.keychainService,
            kSecAttrAccount as String: account,
        ]
    }

    private static func keychainRead(account: String) -> String? {
        var q = keychainQuery(account: account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private static func keychainWrite(account: String, value: String) {
        let q = keychainQuery(account: account)
        if value.isEmpty {
            let status = SecItemDelete(q as CFDictionary)
            if status != errSecSuccess && status != errSecItemNotFound {
                ER1UILogWarn("睡眠：钥匙串删除失败（OSStatus \(status)）")
            }
            return
        }
        let data = Data(value.utf8)
        let attrs: [String: Any] = [kSecValueData as String: data]
        let update = SecItemUpdate(q as CFDictionary, attrs as CFDictionary)
        if update == errSecItemNotFound {
            var add = q
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock   // 后台投递时也能读
            let status = SecItemAdd(add as CFDictionary, nil)
            if status != errSecSuccess {
                // 首次启动未解锁时可能 errSecInteractionNotAllowed：记日志，让用户下一次能看见
                ER1UILogWarn("睡眠：钥匙串写入失败（OSStatus \(status)）")
            }
        } else if update != errSecSuccess {
            ER1UILogWarn("睡眠：钥匙串更新失败（OSStatus \(update)）")
        }
    }
}

// MARK: - 区间工具

private enum Coalescer {
    /// 合并同 type 的相邻/重叠区间；`gap` 为额外的容许间隔（秒），0 = 严格无损
    static func coalesce(_ input: [Seg], gap: TimeInterval) -> [Seg] {
        guard !input.isEmpty else { return [] }
        let sorted = input.sorted { $0.start < $1.start }
        var out: [Seg] = [sorted[0]]
        for s in sorted.dropFirst() {
            var last = out[out.count - 1]
            if last.kind == s.kind && s.start - last.end <= gap {
                last.end = max(last.end, s.end)
                out[out.count - 1] = last
            } else {
                out.append(s)
            }
        }
        return out
    }
}

/// 区间并集长度（重叠只算一次——同来源里 inBed 与 asleep 可能互相包含）
private func unionLength(_ segs: [Seg]) -> TimeInterval {
    guard !segs.isEmpty else { return 0 }
    let sorted = segs.sorted { $0.start < $1.start }
    var total: TimeInterval = 0
    var curStart = sorted[0].start
    var curEnd = sorted[0].end
    for s in sorted.dropFirst() {
        if s.start > curEnd {
            total += curEnd - curStart
            curStart = s.start
            curEnd = s.end
        } else if s.end > curEnd {
            curEnd = s.end
        }
    }
    total += curEnd - curStart
    return max(total, 0)
}

