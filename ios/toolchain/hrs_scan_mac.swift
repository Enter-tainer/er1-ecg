// hrs — Mac 侧 HRS(0x180D) 验证 CLI
//
// 为什么外面套了 .app：macOS 只给「应用包身份」的进程蓝牙 TCC 权限，
// 从 ssh/裸二进制跑会一直 unauthorized。所以真身是
//   ~/HRSScan.app/Contents/MacOS/HRSScan
// 但它是纯 CLI：参数、实时输出、退出码、结尾结论都有。
//
// 用法：
//   ~/hrs -t 120          # 收 120 秒（默认）
//   ~/hrs -t 300 -n 30    # 最长 300 s，收满 30 条就提前结束
//   ~/hrs -h
//
// 退出码：0 = PASS（收到含 RR 的连续通知）  1 = FAIL  2 = 用法错误
import CoreBluetooth
import Foundation

// ---------------------------------------------------------------- 输出双写
let logPath = (NSHomeDirectory() as NSString).appendingPathComponent("hrs_scan.log")
FileManager.default.createFile(atPath: logPath, contents: nil)
let logHandle = FileHandle(forWritingAtPath: logPath)
logHandle?.truncateFile(atOffset: 0)

func say(_ s: String) {
    Swift.print(s)
    fflush(stdout)
    if let h = logHandle {
        h.write((s + "\n").data(using: .utf8)!)
    }
}

func stamp() -> String {
    let f = DateFormatter()
    f.dateFormat = "HH:mm:ss"
    return f.string(from: Date())
}

func usage() {
    Swift.print("""
    hrs — 在 Mac 上验证 iPhone 的 ER1 RR 桥（标准心率服务 0x180D）

    用法:
      ~/hrs               收 120 秒（默认）
      ~/hrs -t 300        收 300 秒
      ~/hrs -t 300 -n 30  收满 30 条就提前结束
      ~/hrs -h            显示本帮助

    判定: 退出码 0 = PASS（收到带 RR 的连续通知）；1 = FAIL；2 = 用法错误
    日志: 每次运行都会写 ~/hrs_scan.log（可 AirDrop 给我）
    """)
}

// ---------------------------------------------------------------- 参数
var seconds: Double = 120
var stopAfter = 0
var argv = Array(CommandLine.arguments.dropFirst())
var idx = 0
while idx < argv.count {
    switch argv[idx] {
    case "-h", "--help":
        usage()
        exit(2)
    case "-t", "--time":
        idx += 1
        seconds = idx < argv.count ? (Double(argv[idx]) ?? 120) : 120
    case "-n", "--count":
        idx += 1
        stopAfter = idx < argv.count ? (Int(argv[idx]) ?? 0) : 0
    default:
        if let v = Double(argv[idx]) { seconds = v } else {
            Swift.print("未知参数: \(argv[idx])\n")
            usage()
            exit(2)
        }
    }
    idx += 1
}

// ---------------------------------------------------------------- 扫描器
final class HRSProbe: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    let central: CBCentralManager
    var target: CBPeripheral?
    let deadline: Date
    var done = false
    var connected = false

    var notifCount = 0
    var rrCount = 0
    var hrs: [Int] = []
    var rrs: [Double] = []
    var flagsSeen: [UInt8: Int] = [:]
    var lastNotifAt: Date?
    var maxGap: Double = 0
    var maxGapAt: Date?
    var bodyLocation: UInt8?

    /// ER1 本体也广播 0x180D（只有 HR、没有 RR）。它多半只允许一个连接，
    /// 被 Mac 抢走后手机上的桥就连不上，所以识别出来立刻断开并拉黑。
    var skipIds = Set<UUID>()
    static let er1PrivateService = "14839AC4-7D7E-415C-9A42-167340CF2339"

    init(seconds: Double) {
        deadline = Date().addingTimeInterval(seconds)
        central = CBCentralManager(delegate: nil, queue: .main)
        super.init()
        central.delegate = self
    }

    func finish(ok: Bool, why: String) {
        if done { return }
        done = true
        central.stopScan()
        say("")
        say("──────────────── 结论 ────────────────")
        say(ok ? "✅ PASS：\(why)" : "❌ FAIL：\(why)")
        if connected {
            say("通知 \(notifCount) 条｜含 RR \(rrCount) 条")
            if !hrs.isEmpty {
                say("心率 \(hrs.min()!)–\(hrs.max()!) bpm｜平均 \(hrs.reduce(0,+)/hrs.count) bpm")
            }
            if !rrs.isEmpty {
                let mean = rrs.reduce(0,+)/Double(rrs.count)
                say(String(format: "RR %.1f–%.1f ms｜平均 %.1f ms（≈ %.0f bpm）",
                           rrs.min()!, rrs.max()!, mean, 60000.0/mean))
            }
            if maxGap > 0 {
                say(String(format: "最长断流 %.1f s（%@ 之后）", maxGap,
                           maxGapAt != nil ? stamp() : "-"))
            }
            if let loc = bodyLocation {
                say(String(format: "佩戴位置 0x%02X", loc))
            }
            if !flagsSeen.isEmpty {
                let f = flagsSeen.sorted { $0.key < $1.key }
                    .map { String(format: "0x%02X×%d", $0.key, $0.value) }
                    .joined(separator: " ")
                say("flags 分布 \(f)")
            }
        } else {
            say("没有连上任何 0x180D 设备")
        }
        say("日志：\(logPath)")
        say("──────────────────────────────────────")
        exit(ok ? 0 : 1)
    }

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        switch central.state {
        case .poweredOn:
            say("[\(stamp())] 开始扫描 0x180D，最长 \(Int(deadline.timeIntervalSinceNow))s（Ctrl-C 可提前结束）")
            central.scanForPeripherals(withServices: [CBUUID(string: "180D")],
                                       options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
            // 兜底：有些后台广播不带 service UUID，40 s 后放开过滤只找名字
            DispatchQueue.main.asyncAfter(deadline: .now() + 40) { [weak self] in
                guard let self, self.target == nil, !self.done else { return }
                say("[\(stamp())] 40s 没扫到 0x180D，改为无过滤扫描（日志只显示相关设备）")
                self.central.scanForPeripherals(withServices: nil, options: nil)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + max(3, deadline.timeIntervalSinceNow)) { [weak self] in
                guard let self, !self.done else { return }
                if self.notifCount == 0 {
                    self.finish(ok: false, why: "超时，没收到任何通知（桥没在广播，或没连上）")
                } else if self.rrCount == 0 {
                    self.finish(ok: false, why: "只收到 HR、没有 RR（可能是 ER1 本体，或桥处于降级）")
                } else {
                    self.finish(ok: true, why: "持续收到含 RR 的通知")
                }
            }
        case .unauthorized:
            finish(ok: false, why: "Mac 蓝牙未授权（系统设置 → 隐私与安全性 → 蓝牙）")
        case .poweredOff:
            finish(ok: false, why: "Mac 蓝牙已关闭")
        default:
            say("[\(stamp())] 蓝牙状态 \(central.state.rawValue)，等待…")
        }
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any], rssi RSSI: NSNumber) {
        if skipIds.contains(peripheral.identifier) { return }
        let svc = (advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID])?
            .map { $0.uuidString }.joined(separator: ",") ?? "-"
        let name = peripheral.name
            ?? (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? "(无名)"
        let hasHrs = svc.uppercased().contains("180D")
        let bridgeName = name.contains("RR-Bridge")
        let er1Body = name.hasPrefix("ER1") || name.hasPrefix("er1")
        guard hasHrs || bridgeName || er1Body else { return }
        say("[\(stamp())] 发现 \(name)  RSSI=\(RSSI)  服务=\(svc)")

        if er1Body && !bridgeName {
            say("           ↳ 这是 ER1 贴片本体，跳过（会抢掉手机侧连接）")
            skipIds.insert(peripheral.identifier)
            return
        }
        guard hasHrs || bridgeName else { return }

        if target == nil {
            say("           ↳ 连接…")
            target = peripheral
            central.stopScan()
            peripheral.delegate = self
            central.connect(peripheral, options: nil)
        }
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        connected = true
        say("[\(stamp())] 已连接 \(peripheral.name ?? "(无名)")，查服务")
        peripheral.discoverServices(nil)
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral,
                        error: Error?) {
        say("[\(stamp())] 连接失败：\(error?.localizedDescription ?? "-")，重扫")
        target = nil
        central.scanForPeripherals(withServices: [CBUUID(string: "180D")], options: nil)
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral,
                        error: Error?) {
        guard !done else { return }
        if connected && notifCount > 0 {
            finish(ok: rrCount > 0, why: "对端断开（\(error?.localizedDescription ?? "无错误")）")
        } else {
            say("[\(stamp())] 断开：\(error?.localizedDescription ?? "-")")
            target = nil
            central.scanForPeripherals(withServices: [CBUUID(string: "180D")], options: nil)
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        let uuids = (peripheral.services ?? []).map { $0.uuid.uuidString.uppercased() }
        if uuids.contains(Self.er1PrivateService) {
            say("           ↳ 含 ER1 私有服务 14839AC4：是贴片本体，断开并跳过")
            skipIds.insert(peripheral.identifier)
            target = nil
            connected = false
            central.cancelPeripheralConnection(peripheral)
            central.scanForPeripherals(withServices: [CBUUID(string: "180D")], options: nil)
            return
        }
        let hasHrsService = uuids.contains("180D")
        if !hasHrsService {
            say("           ↳ 没有 0x180D，不是桥，换下一个")
            target = nil
            connected = false
            central.cancelPeripheralConnection(peripheral)
            central.scanForPeripherals(withServices: [CBUUID(string: "180D")], options: nil)
            return
        }
        for s in peripheral.services ?? [] where s.uuid.uuidString.uppercased() == "180D" {
            peripheral.discoverCharacteristics(nil, for: s)
        }
    }

    func peripheral(_ peripheral: CBPeripheral,
                    didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        for c in service.characteristics ?? [] {
            let u = c.uuid.uuidString.uppercased()
            if u == "2A37" {
                say("[\(stamp())] 订阅 0x2A37（notify）")
                peripheral.setNotifyValue(true, for: c)
            } else if u == "2A38" {
                peripheral.readValue(for: c)
            }
        }
    }

    func peripheral(_ peripheral: CBPeripheral,
                    didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        if let error {
            finish(ok: false, why: "订阅 0x2A37 失败：\(error.localizedDescription)")
            return
        }
        say("[\(stamp())] 订阅成功，开始接收（等第 1 条…）")
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic,
                    error: Error?) {
        guard let d = characteristic.value, !d.isEmpty else { return }
        let u = characteristic.uuid.uuidString.uppercased()
        if u == "2A38" {
            bodyLocation = d[0]
            return
        }
        guard u == "2A37" else { return }

        if let last = lastNotifAt {
            let gap = Date().timeIntervalSince(last)
            if gap > maxGap { maxGap = gap; maxGapAt = last }
        }
        lastNotifAt = Date()
        notifCount += 1

        let b = [UInt8](d)
        let flags = b[0]
        flagsSeen[flags, default: 0] += 1
        var i = 1
        var hr = 0
        if (flags & 0x01) != 0 {
            if b.count >= 3 { hr = Int(b[1]) | Int(b[2]) << 8; i = 3 }
        } else if b.count >= 2 {
            hr = Int(b[1]); i = 2
        }
        if hr > 0 { hrs.append(hr) }

        var rr: [Double] = []
        if (flags & 0x10) != 0 {
            while i + 1 < b.count {
                let raw = UInt16(b[i]) | UInt16(b[i + 1]) << 8
                rr.append(Double(raw) / 1024.0 * 1000.0)   // 1/1024 s → ms
                i += 2
            }
        }
        rrs.append(contentsOf: rr)
        rrCount += rr.isEmpty ? 0 : 1

        let rrText = rr.map { String(format: "%.0f", $0) }.joined(separator: "/")
        say(String(format: "[%@] #%d  flags=0x%02X  HR=%d  RR=%@",
                   stamp(), notifCount, flags, hr, rrText.isEmpty ? "无" : rrText + " ms"))

        if stopAfter > 0 && notifCount >= stopAfter {
            finish(ok: rrCount > 0, why: "已收到 \(stopAfter) 条通知")
        }
    }
}

// ---------------------------------------------------------------- main
say("hrs · ER1 RR 桥验证工具")
say("时长 \(Int(seconds))s\(stopAfter > 0 ? "，收满 \(stopAfter) 条即停" : "")｜日志 \(logPath)")
let probe = HRSProbe(seconds: seconds)
_ = probe
RunLoop.main.run()
