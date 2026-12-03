package com.er1.hrbridge

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import java.util.UUID

/**
 * ER1 私有通道的 central 实现：扫描 → 连接 → 请求 MTU → 订阅私有 notify → 每 200 ms 拉 RT_DATA。
 *
 * 关键事实（均来自实测，见 `设计记录（未公开）`）：
 * * 设备名 `ER1 <SN尾>`，同时广播 `0x180D`（这也让我们可以用 UUID 兜底识别）；
 * * 私有服务 `14839ac4-…`：写 `8B00ACE7-…`（无响应）、通知 `0734594A-…`；
 * * **单连接**：设备被连上后就不再广播，所以同一时刻只能有一个 central；
 * * MTU 可到 247，但一帧 128 样本的 RT_DATA 会被拆成多条通知，需流式拼包。
 */
@SuppressLint("MissingPermission")
internal class Er1Central(
    private val context: Context,
    private val listener: Listener,
) {
    internal interface Listener {
        fun onStatus(text: String)
        fun onRtData(data: RtData)
    }

    companion object {
        val SERVICE: UUID = UUID.fromString("14839ac4-7d7e-415c-9a42-167340cf2339")
        val CHAR_WRITE: UUID = UUID.fromString("8B00ACE7-EB0B-49B0-BBE9-9AEE0A26E1A3")
        val CHAR_NOTIFY: UUID = UUID.fromString("0734594A-A8E7-4B1A-A6B1-CD5243059A57")
        val CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
        val HR_SERVICE: UUID = UUID.fromString("0000180d-0000-1000-8000-00805f9b34fb")

        private const val POLL_MS = 200L
        private const val SCAN_TIMEOUT_MS = 20_000L
        private const val DESIRED_MTU = 247
    }

    private val handler = Handler(Looper.getMainLooper())
    private val adapter: BluetoothAdapter? =
        (context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter

    private val encoder = FrameEncoder()
    private val parser = FrameParser()

    private var gatt: BluetoothGatt? = null
    private var writeChar: BluetoothGattCharacteristic? = null
    private var notifyChar: BluetoothGattCharacteristic? = null
    private var pollEnabled = false
    private var writeBusy = false
    private var pendingFrame: ByteArray? = null
    private var reconnectDelayMs = 2_000L
    private var scanning = false
    private var stopped = true

    var mtu = 23
        private set
    var packets = 0
        private set
    var samples = 0L
        private set

    // ---------------------------------------------------------------- 生命周期

    fun start() {
        stopped = false
        val ad = adapter
        if (ad == null) {
            listener.onStatus("本机没有蓝牙适配器")
            return
        }
        if (!ad.isEnabled) {
            listener.onStatus("蓝牙未开启，请打开蓝牙")
            return
        }
        beginScan()
    }

    fun stop() {
        stopped = true
        pollEnabled = false
        handler.removeCallbacksAndMessages(null)
        stopScan()
        cleanupGatt()
    }

    // ------------------------------------------------------------------ 扫描

    private fun beginScan() {
        if (stopped) return
        val ad = adapter ?: return
        val scanner = ad.bluetoothLeScanner
        if (scanner == null) {
            listener.onStatus("无法获取 BLE 扫描器")
            return
        }
        scanning = true
        listener.onStatus("扫描 ER1 中…")
        val settings = ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .build()
        try {
            scanner.startScan(null, settings, scanCallback)
        } catch (t: Throwable) {
            scanning = false
            listener.onStatus("扫描失败：${t.message}")
            return
        }
        handler.postDelayed(scanTimeout, SCAN_TIMEOUT_MS)
    }

    private val scanTimeout = Runnable {
        if (scanning && gatt == null) {
            stopScan()
            if (!stopped) {
                listener.onStatus("没扫到 ER1（确认设备已开始测量、手机蓝牙已开）；5 s 后重试")
                handler.postDelayed({ beginScan() }, 5_000)
            }
        }
    }

    private fun stopScan() {
        if (!scanning) return
        scanning = false
        handler.removeCallbacks(scanTimeout)
        try {
            adapter?.bluetoothLeScanner?.stopScan(scanCallback)
        } catch (_: Throwable) {
        }
    }

    private val scanCallback = object : ScanCallback() {
        override fun onScanResult(callbackType: Int, result: ScanResult) {
            val dev = result.device ?: return
            val name = try { dev.name } catch (_: Throwable) { null } ?: result.scanRecord?.deviceName
            val looksLikeEr1 = name?.uppercase()?.startsWith("ER1") == true
            val advertisesHr = result.scanRecord?.serviceUuids?.any { it.uuid == HR_SERVICE } == true
            // 只认同名设备（自己广播的 0x180D 不能误连回去）
            if (!looksLikeEr1) return
            if (gatt != null) return
            stopScan()
            listener.onStatus("找到 ${name}（${result.rssi} dBm），连接中…")
            connect(dev)
            // advertisesHr 仅用于日志
            if (!advertisesHr) {
                listener.onStatus("找到 $name（未广播 0x180D？），连接中…")
            }
        }

        override fun onScanFailed(errorCode: Int) {
            scanning = false
            listener.onStatus("扫描失败 code=$errorCode")
            if (!stopped) handler.postDelayed({ beginScan() }, 5_000)
        }
    }

    // ------------------------------------------------------------------ 连接

    private fun connect(device: BluetoothDevice) {
        cleanupGatt()
        parser.reset()
        writeBusy = false
        pendingFrame = null
        gatt = try {
            device.connectGatt(context, false, gattCallback, BluetoothDevice.TRANSPORT_LE)
        } catch (t: Throwable) {
            listener.onStatus("连接异常：${t.message}")
            null
        }
        if (gatt == null) handler.postDelayed({ beginScan() }, 3_000)
    }

    private fun cleanupGatt() {
        pollEnabled = false
        writeChar = null
        notifyChar = null
        val g = gatt
        gatt = null
        if (g != null) {
            try { g.disconnect() } catch (_: Throwable) {}
            try { g.close() } catch (_: Throwable) {}
        }
    }

    private fun scheduleReconnect() {
        if (stopped) return
        val delay = reconnectDelayMs
        reconnectDelayMs = (reconnectDelayMs * 3 / 2).coerceAtMost(30_000)
        listener.onStatus("${delay / 1000} s 后重连…")
        handler.postDelayed({ if (!stopped) beginScan() }, delay)
    }

    private val gattCallback = object : BluetoothGattCallback() {
        override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
            when (newState) {
                BluetoothProfile.STATE_CONNECTED -> {
                    reconnectDelayMs = 2_000
                    listener.onStatus("已连接，发现服务…")
                    handler.post { try { g.discoverServices() } catch (_: Throwable) {} }
                }
                BluetoothProfile.STATE_DISCONNECTED -> {
                    listener.onStatus("链路断开（status=$status），重连中…")
                    cleanupGatt()
                    scheduleReconnect()
                }
            }
        }

        override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
            if (status != BluetoothGatt.GATT_SUCCESS) {
                listener.onStatus("服务发现失败 status=$status")
                cleanupGatt()
                scheduleReconnect()
                return
            }
            val svc = g.getService(SERVICE)
            val w = svc?.getCharacteristic(CHAR_WRITE)
            val n = svc?.getCharacteristic(CHAR_NOTIFY)
            if (svc == null || w == null || n == null) {
                listener.onStatus("没找到私有服务/特征（设备固件不同？）")
                cleanupGatt()
                scheduleReconnect()
                return
            }
            writeChar = w
            notifyChar = n
            if (!g.requestMtu(DESIRED_MTU)) {
                enableNotify(g, n)
            }
        }

        override fun onMtuChanged(g: BluetoothGatt, newMtu: Int, status: Int) {
            mtu = newMtu
            val n = notifyChar ?: return
            enableNotify(g, n)
        }

        override fun onDescriptorWrite(
            g: BluetoothGatt,
            descriptor: BluetoothGattDescriptor,
            status: Int,
        ) {
            if (descriptor.uuid != CCCD) return
            if (status == BluetoothGatt.GATT_SUCCESS) {
                listener.onStatus("已订阅私有通道，开始拉数据")
                startPolling()
            } else {
                listener.onStatus("订阅失败 status=$status")
                cleanupGatt()
                scheduleReconnect()
            }
        }

        override fun onCharacteristicWrite(
            g: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic,
            status: Int,
        ) {
            writeBusy = false
            val p = pendingFrame
            pendingFrame = null
            if (p != null) writeFrame(g, p)
        }

        // API 33+ 的新回调；旧系统走下面那个
        override fun onCharacteristicChanged(
            g: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic,
            value: ByteArray,
        ) {
            handleNotification(characteristic, value)
        }

        @Deprecated("旧 API 回调，Android 13+ 仍会触发")
        override fun onCharacteristicChanged(
            g: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic,
        ) {
            val v = characteristic.value ?: return
            handleNotification(characteristic, v)
        }
    }

    private fun enableNotify(g: BluetoothGatt, n: BluetoothGattCharacteristic) {
        try {
            if (!g.setCharacteristicNotification(n, true)) {
                listener.onStatus("开启通知失败，重连")
                cleanupGatt()
                scheduleReconnect()
                return
            }
            val cccd = n.getDescriptor(CCCD)
            if (cccd == null) {
                listener.onStatus("特征没有 CCCD，直接开始拉数据")
                startPolling()
                return
            }
            cccd.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
            if (!g.writeDescriptor(cccd)) {
                listener.onStatus("写 CCCD 失败，重连")
                cleanupGatt()
                scheduleReconnect()
            }
        } catch (t: Throwable) {
            listener.onStatus("订阅异常：${t.message}")
            cleanupGatt()
            scheduleReconnect()
        }
    }

    // ------------------------------------------------------------- 轮询取数

    private fun startPolling() {
        pollEnabled = true
        handler.removeCallbacks(pollRunnable)
        handler.post(pollRunnable)
    }

    private val pollRunnable = object : Runnable {
        override fun run() {
            if (!pollEnabled) return
            requestData()
            handler.postDelayed(this, POLL_MS)
        }
    }

    private fun requestData() {
        val g = gatt ?: return
        val frame = encoder.encode(Er1Protocol.CMD_GET_RT_DATA, Er1Protocol.getRtDataRequest())
        if (writeBusy) {
            // 上一个写还没回来：只留最新一帧（RT_DATA 是"要当前值"，旧帧没意义）
            pendingFrame = frame
            return
        }
        writeFrame(g, frame)
    }

    private fun writeFrame(g: BluetoothGatt, frame: ByteArray) {
        val ch = writeChar ?: return
        try {
            ch.writeType = BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
            ch.value = frame
            writeBusy = true
            if (!g.writeCharacteristic(ch)) {
                writeBusy = false
            }
        } catch (t: Throwable) {
            writeBusy = false
            listener.onStatus("写数据失败：${t.message}")
        }
    }

    private fun handleNotification(characteristic: BluetoothGattCharacteristic, value: ByteArray) {
        if (characteristic.uuid != CHAR_NOTIFY) return
        val frames = try {
            parser.feed(value)
        } catch (t: Throwable) {
            listener.onStatus("拆帧异常：${t.message}")
            return
        }
        for (f in frames) {
            if (f.cmd != Er1Protocol.CMD_GET_RT_DATA) continue
            val data = Er1Protocol.parseRtData(f.content) ?: continue
            packets++
            samples += data.samplesMv.size
            listener.onRtData(data)
        }
    }
}
