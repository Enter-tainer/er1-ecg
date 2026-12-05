// #93: HealthKit workout metadata -> existing Access-protected dashboard.
// State is owned by the main queue. A candidate HK anchor is committed only after
// every sub-batch is acknowledged (or explicitly quarantined by the user).
import BackgroundTasks
import Combine
import CryptoKit
import Foundation
import HealthKit
import UIKit

final class WorkoutSync: ObservableObject {
    static let shared = WorkoutSync()
    static let bgTaskID = "com.mgt.er1rrbridge.workout-sync"
    @Published private(set) var enabled = UserDefaults.standard.bool(forKey: "workout.sync.enabled")
    @Published private(set) var syncing = false
    @Published private(set) var status = "尚未同步"
    @Published private(set) var state = WorkoutDiskState()
    @Published private(set) var backgroundDelivery = false
    @Published private(set) var configured = false

    private let store = HKHealthStore()
    private let type = HKObjectType.workoutType()
    private var observer: HKObserverQuery?
    private var appBackgroundObserver: NSObjectProtocol?
    private var bgRegistered = false
    private var authorizationRequested = false
    @Published private(set) var authorizing = false
    private var query: HKAnchoredObjectQuery?
    private var uploadTask: URLSessionDataTask?
    private var completion: ((Bool, String?) -> Void)?
    private var runID = 0
    private var runUpserted = 0
    private var runDeleted = 0
    private var runRead = 0
    private var target = ""
    private var stateURL: URL?
    private var connection: Connection?

    private struct Connection {
        let base: String
        let clientID: String
        let secret: String
    }

    private init() { refreshConnection() }

    private func readConnection() throws -> Connection {
        // Reuse the existing defaults and Keychain service; no credential migration.
        let sleep = SleepSync.shared
        let raw = sleep.baseURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var parts = URLComponents(string: raw), let host = parts.host, !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.scheme?.lowercased() == "https" ||
                (parts.scheme?.lowercased() == "http" && ["localhost", "127.0.0.1", "::1"].contains(host.lowercased())) else {
            throw WorkoutSyncError.message("先到「睡眠上传 › 连接设置」填写有效的 HTTPS 看板地址。")
        }
        parts.scheme = parts.scheme?.lowercased()
        parts.host = host.lowercased()
        if parts.scheme == "https", parts.port == 443 { parts.port = nil }
        while parts.path.hasSuffix("/") { parts.path.removeLast() }
        guard let base = parts.string, !sleep.clientID.isEmpty, !sleep.clientSecret.isEmpty else {
            throw WorkoutSyncError.message("先到「睡眠上传 › 连接设置」填写 Access 凭据。")
        }
        return Connection(base: base, clientID: sleep.clientID, secret: sleep.clientSecret)
    }

    func refreshConnection() {
        configured = (try? readConnection()) != nil
    }

    private func loadTarget(_ base: String) throws {
        guard target != base || stateURL == nil else { return }
        let fm = FileManager.default
        let support = try fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        var dir = support.appendingPathComponent("WorkoutSync-v1", isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true,
                               attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try dir.setResourceValues(values)
        let digest = SHA256.hash(data: Data(base.utf8)).map { String(format: "%02x", $0) }.joined()
        let file = dir.appendingPathComponent(digest + ".json")
        let loaded: WorkoutDiskState
        if fm.fileExists(atPath: file.path) {
            do {
                loaded = try JSONDecoder().decode(WorkoutDiskState.self, from: Data(contentsOf: file))
                guard loaded.version == 1 else { throw WorkoutSyncError.message("同步状态版本不兼容。") }
            } catch {
                throw WorkoutSyncError.message("无法读取锻炼同步进度，已保留原文件：\(error.localizedDescription)")
            }
        } else { loaded = WorkoutDiskState() }
        target = base
        stateURL = file
        state = loaded
    }

    /// Assign in-memory state only after the atomic write succeeds.
    private func persist(_ next: WorkoutDiskState) throws {
        guard let url = stateURL else { throw WorkoutSyncError.message("同步目标尚未初始化。") }
        let data = try JSONEncoder().encode(next)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        state = next
    }

    func prepareForDisplay() {
        refreshConnection()
        guard !syncing else { return }
        do {
            let c = try readConnection()
            try loadTarget(c.base)
        } catch { status = error.localizedDescription }
    }

    func setEnabled(_ on: Bool) {
        guard !authorizing else { return }
        if !on {
            enabled = false
            UserDefaults.standard.set(false, forKey: "workout.sync.enabled")
            cancel()
            if let observer { store.stop(observer); self.observer = nil }
            store.disableBackgroundDelivery(for: type) { _, _ in }
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.bgTaskID)
            backgroundDelivery = false
            status = "同步已关闭，已上传历史仍保留"
            return
        }
        do { _ = try readConnection() } catch { showError(error.localizedDescription); return }
        guard HKHealthStore.isHealthDataAvailable() else { showError("这台设备不支持健康数据。"); return }
        let enable = {
            self.enabled = true
            UserDefaults.standard.set(true, forKey: "workout.sync.enabled")
            self.startObserving()
            self.scheduleBackgroundRefresh()
            self.syncNow()
        }
        if authorizationRequested { enable(); return }
        authorizing = true
        status = "正在请求读取训练记录…"
        store.requestAuthorization(toShare: [], read: [type]) { [weak self] success, error in
            DispatchQueue.main.async {
                guard let self else { return }
                self.authorizing = false
                guard success, error == nil else {
                    self.showError("读取授权流程失败：\(error?.localizedDescription ?? "未完成")")
                    return
                }
                // A completed permission sheet is not proof of read access.
                self.authorizationRequested = true
                enable()
            }
        }
    }

    func bootstrapIfEnabled() {
        refreshConnection()
        guard enabled else { return }
        startObserving()
        scheduleBackgroundRefresh()
        syncNow(automatic: true)
    }

    func syncNow(automatic: Bool = false, done: @escaping (Bool, String?) -> Void = { _, _ in }) {
        guard enabled else { done(false, "同步未开启"); return }
        guard !syncing, !authorizing else { done(false, "正在同步或授权"); return }
        do {
            let c = try readConnection()
            try loadTarget(c.base)
            if automatic, state.pending == nil, state.lastError == nil,
               let last = state.lastSyncAt, Date().timeIntervalSince(last) < 3600 {
                done(true, nil)
                return
            }
            connection = c
        } catch {
            showError(error.localizedDescription)
            done(false, error.localizedDescription)
            return
        }
        syncing = true
        runID += 1
        runUpserted = 0
        runDeleted = 0
        runRead = 0
        completion = done
        status = "正在读取训练记录…"
        processNext(runID)
    }

    func cancel() {
        guard syncing else { return }
        finish(false, "已暂停，已确认的进度已保留")
    }

    func rereadHistory() {
        guard !syncing else { return }
        do {
            let current = try readConnection()
            try loadTarget(current.base)
            guard state.pending == nil else { throw WorkoutSyncError.message("请先重试或处理当前未完成页，再重新读取历史。") }
            var next = state
            next.anchor = nil
            next.lastSyncAt = nil
            try persist(next)
            syncNow()
        } catch { showError(error.localizedDescription) }
    }

    func skipRejected(_ uuid: String) {
        guard !syncing else { return }
        do {
            let current = try readConnection()
            try loadTarget(current.base)
            var next = state
            try next.skipRejected(uuid)
            try persist(next)
            syncNow()
        } catch { showError(error.localizedDescription) }
    }

    func retrySkipped() {
        guard !syncing else { return }
        do {
            let current = try readConnection()
            try loadTarget(current.base)
            guard state.pending == nil else { throw WorkoutSyncError.message("请先处理当前未完成页。") }
            guard !state.skipped.isEmpty else { return }
            var next = state
            // Preserve the current anchor: this is a replay queue, not a fresh HK page.
            next.pending = WorkoutPendingPage(nextAnchor: next.anchor, operations: next.skipped.map(\.operation))
            next.skipped = []
            next.rejections = []
            try persist(next)
            syncNow()
        } catch { showError(error.localizedDescription) }
    }

    private func active(_ id: Int) -> Bool {
        guard syncing, id == runID else { return false }
        guard enabled, let current = try? readConnection(), current.base == connection?.base else {
            finish(false, "连接设置已改变，请重新同步")
            return false
        }
        return true
    }

    private func processNext(_ id: Int) {
        guard active(id) else { return }
        if let page = state.pending {
            if !page.operations.isEmpty { uploadPage(id); return }
            do {
                var next = state
                try next.commitPage()
                try persist(next)
            } catch { finish(false, error.localizedDescription); return }
        }
        let anchor: HKQueryAnchor?
        do {
            if let data = state.anchor {
                guard let decoded = try NSKeyedUnarchiver.unarchivedObject(ofClass: HKQueryAnchor.self, from: data) else {
                    throw WorkoutSyncError.message("同步游标无法解码，请重新读取历史。")
                }
                anchor = decoded
            } else { anchor = nil }
        } catch { finish(false, error.localizedDescription); return }
        status = "正在读取训练记录…（本轮已读取 \(runRead) 条）"
        let q = HKAnchoredObjectQuery(type: type, predicate: nil, anchor: anchor, limit: 100) {
            [weak self] _, samples, deleted, newAnchor, error in
            DispatchQueue.main.async {
                guard let self, self.active(id) else { return }
                self.query = nil
                if let error { self.finish(false, "读取训练失败：\(error.localizedDescription)"); return }
                guard let newAnchor else { self.finish(false, "健康数据未返回同步游标"); return }
                do {
                    let anchorData = try NSKeyedArchiver.archivedData(withRootObject: newAnchor, requiringSecureCoding: true)
                    let workouts = (samples ?? []).compactMap { $0 as? HKWorkout }
                    let removed = deleted ?? []
                    var operations: [String: WorkoutOperation] = [:]
                    let capturedAt = Int64((Date().timeIntervalSince1970 * 1000).rounded(.down))
                    for w in workouts {
                        let uuid = w.uuid.uuidString.lowercased()
                        let source = w.sourceRevision.source
                        let record = WorkoutRecord(uuid: uuid, startTs: w.startDate.timeIntervalSince1970,
                            endTs: w.endDate.timeIntervalSince1970, activityType: w.workoutActivityType.rawValue,
                            durationS: w.duration, source: source.bundleIdentifier, sourceName: source.name)
                        operations[uuid] = WorkoutOperation(op: "upsert", uuid: uuid, capturedAt: capturedAt, workout: record)
                    }
                    for d in removed {
                        let uuid = d.uuid.uuidString.lowercased()
                        operations[uuid] = WorkoutOperation(op: "delete", uuid: uuid, capturedAt: capturedAt, workout: nil)
                    }
                    self.runRead += workouts.count + removed.count
                    var next = self.state
                    next.pending = WorkoutPendingPage(nextAnchor: anchorData,
                        operations: operations.values.sorted { $0.uuid < $1.uuid })
                    try self.persist(next)
                    if workouts.isEmpty && removed.isEmpty {
                        var committed = self.state
                        try committed.commitPage()
                        try self.persist(committed)
                        self.finish(true, nil)
                    } else { self.processNext(id) }
                } catch { self.finish(false, "保存训练同步进度失败：\(error.localizedDescription)") }
            }
        }
        query = q
        store.execute(q)
    }

    private func uploadPage(_ id: Int) {
        guard active(id), let c = connection, let pending = state.pending else { return }
        do {
            let batch = try workoutUploadBatch(pending.operations)
            guard let url = URL(string: c.base + "/api/workouts/ingest") else { throw WorkoutSyncError.message("服务器地址不合法") }
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.httpBody = batch.data
            request.timeoutInterval = 25
            request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
            request.setValue(c.clientID, forHTTPHeaderField: "CF-Access-Client-Id")
            request.setValue(c.secret, forHTTPHeaderField: "CF-Access-Client-Secret")
            status = "正在上传 \(batch.operations.count) 条变更…（本轮已读取 \(runRead) 条）"
            let task = URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
                DispatchQueue.main.async {
                    guard let self, self.active(id) else { return }
                    self.uploadTask = nil
                    if let error { self.finish(false, "网络错误：\(error.localizedDescription)"); return }
                    guard let http = response as? HTTPURLResponse else { self.finish(false, "服务器未返回 HTTP 回执"); return }
                    if http.statusCode == 401 || http.statusCode == 403 {
                        self.finish(false, "Access 拒绝（\(http.statusCode)），请检查连接凭据")
                        return
                    }
                    guard http.statusCode == 200, let data else {
                        self.finish(false, "上传失败（HTTP \(http.statusCode)），本页将重试")
                        return
                    }
                    do {
                        let result = try JSONDecoder().decode(WorkoutIngestResponse.self, from: data)
                        var next = self.state
                        try next.acknowledge(batch.operations, response: result)
                        try self.persist(next)
                        self.runUpserted += result.upserted
                        self.runDeleted += result.deleted
                        if let first = result.rejected.first {
                            self.finish(false, "\(result.rejected.count) 条被拒：\(first.reason)")
                        } else { self.processNext(id) }
                    } catch { self.finish(false, "同步回执或进度保存失败：\(error.localizedDescription)") }
                }
            }
            uploadTask = task
            task.resume()
        } catch { finish(false, error.localizedDescription) }
    }

    private func finish(_ ok: Bool, _ message: String?) {
        guard syncing else { return }
        runID += 1
        if let query { store.stop(query); self.query = nil }
        uploadTask?.cancel()
        uploadTask = nil
        var next = state
        next.lastUpserted = runUpserted
        next.lastDeleted = runDeleted
        next.lastError = ok ? nil : message
        if ok { next.lastSyncAt = Date() }
        var failure = message
        do { try persist(next) } catch { failure = "保存同步状态失败：\(error.localizedDescription)" }
        syncing = false
        let succeeded = ok && failure == nil
        status = succeeded ? (runRead == 0 ? "同步完成，本轮没有读取到训练变更" : "同步完成：新增或更新 \(runUpserted) 条，删除 \(runDeleted) 条") : (failure ?? "同步失败")
        if !succeeded { state.lastError = failure }
        ER1UILogLine("锻炼：\(status)")
        let done = completion
        completion = nil
        done?(succeeded, failure)
    }

    private func showError(_ text: String) {
        state.lastError = text
        status = text
        ER1UILogWarn("锻炼：\(text)")
    }

    private func startObserving() {
        guard observer == nil else { return }
        let q = HKObserverQuery(sampleType: type, predicate: nil) { [weak self] _, complete, error in
            guard let self else { complete(); return }
            if let error { ER1UILogWarn("锻炼：观察者错误 \(error.localizedDescription)"); complete(); return }
            DispatchQueue.main.async {
                guard self.enabled, !self.syncing else { complete(); return }
                var finished = false
                let done = { if !finished { finished = true; complete() } }
                self.syncNow(automatic: true) { _, _ in done() }
                let id = self.runID
                DispatchQueue.main.asyncAfter(deadline: .now() + 25) {
                    if !finished {
                        if self.syncing, self.runID == id { self.cancel() }
                        done()
                    }
                }
            }
        }
        observer = q
        store.execute(q)
        store.enableBackgroundDelivery(for: type, frequency: .immediate) { [weak self] success, error in
            DispatchQueue.main.async {
                guard let self, self.enabled else { return }
                self.backgroundDelivery = success
                if let error { ER1UILogWarn("锻炼：后台投递不可用，使用前台/兜底：\(error.localizedDescription)") }
            }
        }
        if appBackgroundObserver == nil {
            appBackgroundObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
            ) { [weak self] _ in self?.scheduleBackgroundRefresh() }
        }
    }

    func registerLaunchHandler() {
        guard !bgRegistered else { return }
        bgRegistered = true
        let registered = BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.bgTaskID, using: nil) { [weak self] task in
            DispatchQueue.main.async {
                guard let self, let refresh = task as? BGAppRefreshTask else { task.setTaskCompleted(success: false); return }
                self.scheduleBackgroundRefresh()
                var finished = false
                let done: (Bool) -> Void = { ok in
                    guard !finished else { return }
                    finished = true
                    refresh.setTaskCompleted(success: ok)
                }
                let wasRunning = self.syncing
                self.syncNow(automatic: true) { ok, _ in done(ok) }
                let id = self.runID
                let ownsRun = !wasRunning && self.syncing && !finished
                refresh.expirationHandler = {
                    DispatchQueue.main.async {
                        guard !finished else { return }
                        if ownsRun, self.syncing, self.runID == id { self.cancel() }
                        done(false)
                    }
                }
            }
        }
        if !registered { ER1UILogWarn("锻炼：后台兜底注册失败") }
    }

    private func scheduleBackgroundRefresh() {
        guard enabled else { return }
        let request = BGAppRefreshTaskRequest(identifier: Self.bgTaskID)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 6 * 3600)
        do { try BGTaskScheduler.shared.submit(request) }
        catch { ER1UILogWarn("锻炼：后台预约失败 \(error.localizedDescription)") }
    }
}
