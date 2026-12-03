// #93: versioned, Foundation-only sync state. No HealthKit or UI dependencies.
import Foundation

struct WorkoutRecord: Codable, Equatable, Identifiable {
    let uuid: String
    let startTs: Double
    let endTs: Double
    let activityType: UInt
    let durationS: Double
    let source: String
    let sourceName: String?
    var id: String { uuid }

    var title: String {
        // HKWorkoutActivityType raw values, including legacy and reserved SDK entries.
        switch activityType {
        case 1: return "美式橄榄球"
        case 2: return "射箭"
        case 3: return "澳式橄榄球"
        case 4: return "羽毛球"
        case 5: return "棒球"
        case 6: return "篮球"
        case 7: return "保龄球"
        case 8: return "拳击"
        case 9: return "攀岩"
        case 10: return "板球"
        case 11: return "交叉训练"
        case 12: return "冰壶"
        case 13: return "骑行"
        case 14: return "舞蹈"
        case 15: return "舞蹈健身"
        case 16: return "椭圆机"
        case 17: return "马术"
        case 18: return "击剑"
        case 19: return "钓鱼"
        case 20: return "功能性力量训练"
        case 21: return "高尔夫"
        case 22: return "体操"
        case 23: return "手球"
        case 24: return "徒步"
        case 25: return "曲棍球"
        case 26: return "狩猎"
        case 27: return "长曲棍球"
        case 28: return "武术"
        case 29: return "身心训练"
        case 30: return "混合代谢有氧训练"
        case 31: return "桨类运动"
        case 32: return "体能游戏"
        case 33: return "准备与恢复"
        case 34: return "美式壁球"
        case 35: return "划船"
        case 36: return "英式橄榄球"
        case 37: return "跑步"
        case 38: return "帆船"
        case 39: return "滑冰与滑轮运动"
        case 40: return "雪上运动"
        case 41: return "足球"
        case 42: return "垒球"
        case 43: return "壁球"
        case 44: return "爬楼机"
        case 45: return "冲浪"
        case 46: return "游泳"
        case 47: return "乒乓球"
        case 48: return "网球"
        case 49: return "田径"
        case 50: return "传统力量训练"
        case 51: return "排球"
        case 52: return "步行"
        case 53: return "水中健身"
        case 54: return "水球"
        case 55: return "水上运动"
        case 56: return "摔跤"
        case 57: return "瑜伽"
        case 58: return "芭蕾把杆训练"
        case 59: return "核心训练"
        case 60: return "越野滑雪"
        case 61: return "高山滑雪"
        case 62: return "柔韧性训练"
        case 63: return "高强度间歇训练"
        case 64: return "跳绳"
        case 65: return "自由搏击"
        case 66: return "普拉提"
        case 67: return "单板滑雪"
        case 68: return "爬楼梯"
        case 69: return "踏板训练"
        case 70: return "轮椅步行配速"
        case 71: return "轮椅跑步配速"
        case 72: return "太极拳"
        case 73: return "混合有氧训练"
        case 74: return "手摇自行车"
        case 75: return "飞盘运动"
        case 76: return "健身游戏"
        case 77: return "有氧舞蹈"
        case 78: return "社交舞蹈"
        case 79: return "匹克球"
        case 80: return "整理放松"
        case 82: return "铁人三项"
        case 83: return "转换段"
        case 84: return "水下潜水"
        case 2998: return "休息"
        case 2999: return "组合训练"
        case 3000: return "其他训练"
        default: return "未知训练（\(activityType)）"
        }
    }
}

struct WorkoutOperation: Codable, Equatable {
    let op: String
    let uuid: String
    let capturedAt: Int64
    let workout: WorkoutRecord?
}

struct WorkoutRejection: Codable, Equatable, Identifiable {
    let uuid: String
    let reason: String
    var id: String { uuid }
}

struct WorkoutSkipped: Codable, Equatable, Identifiable {
    let operation: WorkoutOperation
    let reason: String
    var id: String { operation.uuid }
}

struct WorkoutPendingPage: Codable {
    let nextAnchor: Data?
    var operations: [WorkoutOperation]
}

struct WorkoutDiskState: Codable {
    var version = 1
    var anchor: Data?
    var pending: WorkoutPendingPage?
    var skipped: [WorkoutSkipped] = []
    var rejections: [WorkoutRejection] = []
    var recent: [WorkoutRecord] = []
    var lastSyncAt: Date?
    var lastUpserted = 0
    var lastDeleted = 0
    var lastError: String?

    mutating func acknowledge(_ operations: [WorkoutOperation], response: WorkoutIngestResponse) throws {
        try response.validate(operations)
        let rejected = Set(response.rejected.map(\.uuid))
        let accepted = operations.filter { !rejected.contains($0.uuid) }
        let acceptedIDs = Set(accepted.map(\.uuid))
        pending?.operations.removeAll { acceptedIDs.contains($0.uuid) }
        rejections.removeAll { acceptedIDs.contains($0.uuid) || rejected.contains($0.uuid) }
        rejections.append(contentsOf: response.rejected)
        for op in accepted {
            recent.removeAll { $0.uuid == op.uuid }
            if op.op == "upsert", let record = op.workout { recent.append(record) }
        }
        recent = Array(recent.sorted { $0.startTs == $1.startTs ? $0.uuid < $1.uuid : $0.startTs > $1.startTs }.prefix(10))
    }

    mutating func skipRejected(_ uuid: String) throws {
        guard let reason = rejections.first(where: { $0.uuid == uuid }),
              let op = pending?.operations.first(where: { $0.uuid == uuid }), op.op == "upsert" else {
            throw WorkoutSyncError.message("删除操作不能跳过，或此条已不在待同步队列。")
        }
        skipped.removeAll { $0.id == uuid }
        skipped.append(WorkoutSkipped(operation: op, reason: reason.reason))
        pending?.operations.removeAll { $0.uuid == uuid }
        rejections.removeAll { $0.uuid == uuid }
    }

    mutating func commitPage() throws {
        guard let page = pending, page.operations.isEmpty else {
            throw WorkoutSyncError.message("仍有未确认操作，不能推进同步游标。")
        }
        anchor = page.nextAnchor
        pending = nil
    }
}

struct WorkoutIngestBody: Encodable {
    let version = 1
    let operations: [WorkoutOperation]
}

struct WorkoutIngestResponse: Decodable {
    let ok: Bool
    let accepted: Int
    let upserted: Int
    let deleted: Int
    let unchanged: Int
    let rejected: [WorkoutRejection]

    func validate(_ operations: [WorkoutOperation]) throws {
        let sent = Set(operations.map(\.uuid))
        let rejectedIDs = Set(rejected.map(\.uuid))
        let acceptedOps = operations.filter { !rejectedIDs.contains($0.uuid) }
        let limit = operations.count
        guard ok, (0...limit).contains(accepted), (0...limit).contains(upserted),
              (0...limit).contains(deleted), (0...limit).contains(unchanged),
              accepted + rejected.count == limit,
              accepted == upserted + deleted + unchanged,
              rejectedIDs.count == rejected.count,
              rejectedIDs.isSubset(of: sent),
              upserted <= acceptedOps.filter({ $0.op == "upsert" }).count,
              deleted <= acceptedOps.filter({ $0.op == "delete" }).count else {
            throw WorkoutSyncError.message("服务器同步回执不完整，已保留本页等待重试。")
        }
    }
}

enum WorkoutSyncError: LocalizedError {
    case message(String)
    var errorDescription: String? {
        switch self { case .message(let text): return text }
    }
}

/// Keep the persisted pending page intact; select only a bounded network sub-batch.
func workoutUploadBatch(_ operations: [WorkoutOperation]) throws -> (operations: [WorkoutOperation], data: Data) {
    var batch = Array(operations.prefix(100))
    let encoder = JSONEncoder()
    while !batch.isEmpty {
        let data = try encoder.encode(WorkoutIngestBody(operations: batch))
        if data.count <= 256 * 1024 { return (batch, data) }
        batch.removeLast()
    }
    throw WorkoutSyncError.message("单条训练超过上传大小上限，已保留待处理记录。")
}
