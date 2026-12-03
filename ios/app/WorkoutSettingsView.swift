import SwiftUI

/// Settings owns the UI only; the singleton survives dismissing this page.
struct WorkoutSettingsView: View {
    @ObservedObject private var sync = WorkoutSync.shared

    var body: some View {
        Form {
            Section {
                Toggle("同步锻炼到看板", isOn: Binding(
                    get: { sync.enabled || sync.authorizing },
                    set: { sync.setEnabled($0) }
                ))
                .disabled(sync.authorizing)
                .accessibilityIdentifier("workout-sync-toggle")
            } footer: {
                Text("首次开启会分批同步「健康」中可读取的全部历史训练类型、起止时间和来源。只读取，不改动健康记录；心率仍以贴片 ECG 为准。")
            }
            statusSection
            Section {
                if sync.syncing {
                    Button("暂停同步") { sync.cancel() }
                } else {
                    Button("立即同步") { sync.syncNow() }
                        .disabled(!sync.enabled)
                    Button("重新读取历史") { sync.rereadHistory() }
                        .disabled(!sync.enabled || sync.state.pending != nil)
                }
            } footer: {
                Text("暂停后可继续。关闭同步只停止后续上传，已上传历史仍保留。补开健康读取权限后，可用「重新读取历史」补齐记录。")
            }
            if !sync.state.rejections.isEmpty { rejectionSection }
            if !sync.state.skipped.isEmpty { skippedSection }
            recentSection
            Section {
                NavigationLink("服务器与 Access 凭据") { SleepSettingsView() }
            } footer: {
                Text("与睡眠上传共用连接配置；两项同步的开关和进度独立。")
            }
        }
        .navigationTitle("锻炼同步")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { sync.prepareForDisplay() }
    }

    private var statusSection: some View {
        Section("同步状态") {
            if sync.syncing {
                HStack {
                    ProgressView()
                    Text(sync.status).font(.subheadline)
                }
            } else {
                Text(sync.status).font(.subheadline)
            }
            if let at = sync.state.lastSyncAt {
                LabeledContent("最近成功", value: Self.time(at))
                LabeledContent("最近一轮", value: "新增或更新 \(sync.state.lastUpserted) · 删除 \(sync.state.lastDeleted)")
            }
            if let error = sync.state.lastError {
                Text(error).font(.footnote).foregroundStyle(.red).textSelection(.enabled)
            }
            if sync.enabled {
                Text(sync.backgroundDelivery ? "后台自动同步已启用" : "打开 App 时同步，系统后台刷新兜底")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if !sync.configured {
                Text("请先配置服务器与 Access 凭据").font(.footnote).foregroundStyle(.secondary)
            }
        }
    }

    private var rejectionSection: some View {
        Section {
            ForEach(sync.state.rejections) { rejection in
                VStack(alignment: .leading, spacing: 6) {
                    Text(rejection.reason).font(.subheadline)
                    Text(rejection.uuid).font(.caption2).foregroundStyle(.secondary).textSelection(.enabled)
                    if sync.state.pending?.operations.contains(where: { $0.uuid == rejection.uuid && $0.op == "upsert" }) == true {
                        Button("跳过此条并保留待修复记录") { sync.skipRejected(rejection.uuid) }
                            .font(.footnote).disabled(sync.syncing || !sync.enabled)
                    }
                }
            }
        } header: {
            Text("未完成的记录")
        } footer: {
            Text("其余记录可能已经上传，此页进度尚未提交。可立即重试；跳过的训练会保留在本机待修复队列。删除操作不能跳过。")
        }
    }

    private var skippedSection: some View {
        Section {
            ForEach(sync.state.skipped) { item in
                VStack(alignment: .leading, spacing: 3) {
                    Text(item.operation.workout?.title ?? item.id)
                    Text(item.reason).font(.footnote).foregroundStyle(.secondary)
                }
            }
            Button("重试未同步记录（\(sync.state.skipped.count) 条）") { sync.retrySkipped() }
                .disabled(sync.syncing || !sync.enabled || sync.state.pending != nil)
        } header: { Text("待修复记录") }
    }

    private var recentSection: some View {
        Section {
            if sync.state.recent.isEmpty {
                Text("尚未读取到训练记录").foregroundStyle(.secondary)
                Text("没有记录也可能是尚未允许读取。可在系统设置的健康权限中检查。")
                    .font(.footnote).foregroundStyle(.secondary)
            } else {
                ForEach(sync.state.recent) { workout in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(workout.title).font(.headline)
                        Text("\(Self.time(Date(timeIntervalSince1970: workout.startTs))) → \(Self.time(Date(timeIntervalSince1970: workout.endTs)))")
                            .font(.footnote)
                        Text("\(workout.sourceName ?? workout.source) · \(Int(workout.durationS / 60)) min")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 3)
                }
            }
        } header: { Text("最近读取并提交的训练（最多 10 条）") }
        footer: { Text("时间按看板的上海时区显示。训练起止包含暂停；这里只显示摘要，不读取手表心率。") }
    }

    private static func time(_ date: Date) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_CN")
        f.timeZone = TimeZone(identifier: "Asia/Shanghai")
        f.dateFormat = "MM-dd HH:mm:ss"
        return f.string(from: date)
    }
}
