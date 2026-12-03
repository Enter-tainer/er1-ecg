import Foundation

var checks = 0
func check(_ condition: @autoclosure () -> Bool, _ text: String) {
    checks += 1
    if !condition() { fatalError("FAIL: \(text)") }
}
func expectFailure(_ text: String, _ work: () throws -> Void) {
    do { try work(); fatalError("FAIL: \(text)") }
    catch { checks += 1 }
}
func response(_ accepted: Int, _ upserted: Int, _ deleted: Int, _ unchanged: Int,
              _ rejects: [WorkoutRejection] = []) throws -> WorkoutIngestResponse {
    let data = try JSONSerialization.data(withJSONObject: ["ok": true, "accepted": accepted,
        "upserted": upserted, "deleted": deleted, "unchanged": unchanged,
        "rejected": rejects.map { ["uuid": $0.uuid, "reason": $0.reason] }])
    return try JSONDecoder().decode(WorkoutIngestResponse.self, from: data)
}
func record(_ id: String, _ start: Double = 100) -> WorkoutRecord {
    WorkoutRecord(uuid: id, startTs: start, endTs: start + 3600.25,
                  activityType: 37, durationS: 3500, source: "test", sourceName: "测试")
}
func upsert(_ id: String, _ start: Double = 100) -> WorkoutOperation {
    WorkoutOperation(op: "upsert", uuid: id, capturedAt: 1234567890000, workout: record(id, start))
}

let a = upsert("a")
let b = upsert("b", 200)
let removal = WorkoutOperation(op: "delete", uuid: "a", capturedAt: 1234567890001, workout: nil)
let nextAnchor = Data([1, 2, 3])
var state = WorkoutDiskState()
state.pending = WorkoutPendingPage(nextAnchor: nextAnchor, operations: [a, b])
expectFailure("cannot commit before ACK") { try state.commitPage() }
let crashCopy = try JSONDecoder().decode(WorkoutDiskState.self, from: JSONEncoder().encode(state))
check(crashCopy.anchor == nil && crashCopy.pending?.operations == [a, b], "persist pending before advancing anchor")
try state.acknowledge([a, b], response: response(1, 1, 0, 0, [WorkoutRejection(uuid: "b", reason: "坏条")]))
check(state.pending?.operations == [b], "persist accepted subset, retain rejected operations")
check(state.anchor == nil && state.rejections.count == 1, "partial success never commits anchor")
check(state.recent.map(\.uuid) == ["a"], "only ACKed entries enter recent cache")
try state.skipRejected("b")
check(state.skipped.map(\.id) == ["b"] && state.pending?.operations.isEmpty == true, "explicit skip durable quarantine")
try state.commitPage()
check(state.anchor == nextAnchor && state.pending == nil, "commit anchor once entire page resolved")
state.pending = WorkoutPendingPage(nextAnchor: nextAnchor, operations: [removal])
state.rejections = [WorkoutRejection(uuid: "a", reason: "删除失败")]
expectFailure("cannot skip deletion") { try state.skipRejected("a") }
try state.acknowledge([removal], response: response(1, 0, 1, 0))
check(state.recent.isEmpty, "ACKed deletion removes recent entry")
try state.commitPage()
expectFailure("reject incomplete reply") { try response(0, 0, 0, 0).validate([a]) }
expectFailure("reject invalid counts") { try response(1, 2, 0, 0).validate([a]) }
expectFailure("reject foreign rejection UUID") {
    try response(0, 0, 0, 0, [WorkoutRejection(uuid: "foreign", reason: "bad")]).validate([a])
}
expectFailure("reject duplicate rejection UUIDs") {
    try response(0, 0, 0, 0, [WorkoutRejection(uuid: "a", reason: "bad"), WorkoutRejection(uuid: "a", reason: "bad")]).validate([a, b])
}
expectFailure("reject delete count for upsert") { try response(1, 0, 1, 0).validate([a]) }
expectFailure("reject claimed upsert when only delete was accepted") {
    let removeB = WorkoutOperation(op: "delete", uuid: "b", capturedAt: 1234567890001, workout: nil)
    try response(1, 1, 0, 0, [WorkoutRejection(uuid: "a", reason: "bad")]).validate([a, removeB])
}
expectFailure("reject overflowing response counts") { try response(Int.max, Int.max, Int.max, Int.max).validate([a]) }
let ops = (0..<220).map { upsert("\($0)", Double($0)) }
let batch = try workoutUploadBatch(ops)
check(batch.operations.count == 100 && batch.data.count <= 256 * 1024, "network batch bounds")
check(ops.count == 220, "sub-batching does not mutate persisted full page")
let huge = WorkoutRecord(uuid: "huge", startTs: 1, endTs: 2, activityType: 999,
    durationS: 1, source: "test", sourceName: String(repeating: "中", count: 100000))
expectFailure("UTF8 single entry over body budget is retained") {
    _ = try workoutUploadBatch([WorkoutOperation(op: "upsert", uuid: huge.uuid, capturedAt: 1, workout: huge)])
}
state.pending = WorkoutPendingPage(nextAnchor: state.anchor, operations: ops)
try state.acknowledge(ops, response: response(220, 220, 0, 0))
check(state.recent.count == 10 && state.recent.first?.uuid == "219", "recent cache is bounded and ordered")
let roundTrip = try JSONDecoder().decode(WorkoutDiskState.self, from: JSONEncoder().encode(state))
check(roundTrip.skipped.map(\.id) == ["b"] && roundTrip.recent.count == 10, "quarantine and recent survive relaunch")
check(roundTrip.recent.first?.endTs == 3819.25, "fractional timestamps survive persistence")
let typeCodes: [UInt] = Array(1...80) + [82, 83, 84, 2998, 2999, 3000]
let typeNames = [
    "美式橄榄球", "射箭", "澳式橄榄球", "羽毛球", "棒球", "篮球", "保龄球", "拳击", "攀岩", "板球",
    "交叉训练", "冰壶", "骑行", "舞蹈", "舞蹈健身", "椭圆机", "马术", "击剑", "钓鱼", "功能性力量训练",
    "高尔夫", "体操", "手球", "徒步", "曲棍球", "狩猎", "长曲棍球", "武术", "身心训练", "混合代谢有氧训练",
    "桨类运动", "体能游戏", "准备与恢复", "美式壁球", "划船", "英式橄榄球", "跑步", "帆船", "滑冰与滑轮运动", "雪上运动",
    "足球", "垒球", "壁球", "爬楼机", "冲浪", "游泳", "乒乓球", "网球", "田径", "传统力量训练",
    "排球", "步行", "水中健身", "水球", "水上运动", "摔跤", "瑜伽", "芭蕾把杆训练", "核心训练", "越野滑雪",
    "高山滑雪", "柔韧性训练", "高强度间歇训练", "跳绳", "自由搏击", "普拉提", "单板滑雪", "爬楼梯", "踏板训练", "轮椅步行配速",
    "轮椅跑步配速", "太极拳", "混合有氧训练", "手摇自行车", "飞盘运动", "健身游戏", "有氧舞蹈", "社交舞蹈", "匹克球", "整理放松",
    "铁人三项", "转换段", "水下潜水", "休息", "组合训练", "其他训练",
]
check(typeCodes.count == 86 && typeNames.count == typeCodes.count, "complete SDK fixture")
for (code, expected) in zip(typeCodes, typeNames) {
    let workout = WorkoutRecord(uuid: "type-\(code)", startTs: 1, endTs: 2,
        activityType: code, durationS: 1, source: "test", sourceName: nil)
    check(workout.title == expected, "SDK type \(code) maps to \(expected)")
}
for code: UInt in [0, 81, 85, 99999] {
    let workout = WorkoutRecord(uuid: "unknown", startTs: 1, endTs: 2,
        activityType: code, durationS: 1, source: "test", sourceName: nil)
    check(workout.title == "未知训练（\(code)）", "unknown type \(code) stays identifiable")
}
print("Workout sync state: \(checks) checks passed")
