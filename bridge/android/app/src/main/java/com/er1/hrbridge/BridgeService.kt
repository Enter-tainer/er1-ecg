package com.er1.hrbridge

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock

/**
 * 前台服务：把「ER1 私有波形」变成「标准 BLE 心率广播」。
 *
 * 数据流：
 * ```
 * ER1(0x03 RT_DATA, 200 ms) ──► 帧解析 ──► RPeakDetector ──► (HR, RR)
 *                                                              │
 *                       本机 GATT server 0x180D/0x2A37 notify ◄─┘
 * ```
 *
 * 两种数据源：
 * * 真实：连接 ER1（[Er1Central]），独占设备唯一连接；
 * * 演示：合成心电（[MockEcg]），不接设备也能验证广播链路是否通。
 *
 * 兜底策略：若连续 3 s 检不到 R 峰（信号差/刚连接），退化为"只广播心率"（flags=0x06），
 * 用的是设备自己算的 `param.hr`，保证手表至少有心率可显示。
 */
class BridgeService : Service() {

    companion object {
        const val ACTION_START = "com.er1.hrbridge.action.START"
        const val ACTION_STOP = "com.er1.hrbridge.action.STOP"
        const val EXTRA_MOCK = "mock"

        private const val CHANNEL_ID = "er1-hr-bridge"
        private const val NOTIF_ID = 4201
        private const val TAG = "Er1Bridge"

        @Volatile var running: Boolean = false
        @Volatile var status: String = "未运行"
        @Volatile var lastHr: Int = 0
        @Volatile var lastRrMs: Double = 0.0
        @Volatile var rrTotal: Int = 0
        @Volatile var subscriberCount: Int = 0
        @Volatile var advertising: Boolean = false
        @Volatile var mockMode: Boolean = false
        @Volatile var decodedPackets: Long = 0
        @Volatile var decodedSamples: Long = 0
        @Volatile var detectorPeaks: Int = 0
        @Volatile var lastQuality: Double = 0.0

        fun intentFor(context: Context, mock: Boolean): Intent =
            Intent(context, BridgeService::class.java)
                .setAction(ACTION_START)
                .putExtra(EXTRA_MOCK, mock)

        fun stopIntent(context: Context): Intent =
            Intent(context, BridgeService::class.java).setAction(ACTION_STOP)
    }

    private val handler = Handler(Looper.getMainLooper())
    private var peripheral: HrPeripheral? = null
    private var central: Er1Central? = null
    private var detector: RPeakDetector? = null
    private var mockEcg: MockEcg? = null
    private var wakeLock: PowerManager.WakeLock? = null

    private var lastFirstIndex = -1L
    private var lastCount = 0
    private var lastPeakAt = 0L
    private var fallbackHr = 0
    private var lastNotifUpdate = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (action == ACTION_STOP) {
            shutdown()
            stopSelf()
            return START_NOT_STICKY
        }
        if (running) return START_STICKY

        mockMode = intent?.getBooleanExtra(EXTRA_MOCK, false) ?: false
        startForegroundCompat()
        acquireWakeLock()

        val p = HrPeripheral(this) { msg -> setStatus(msg) }
        peripheral = p
        if (!p.start()) {
            setStatus("广播端启动失败：本机不支持 BLE 外设模式，无法做桥")
            shutdown()
            stopSelf()
            return START_NOT_STICKY
        }
        advertising = true

        detector = RPeakDetector(fs = 125.0)
        running = true
        lastPeakAt = 0L

        if (mockMode) {
            setStatus("演示模式：合成心电（60 bpm）→ 广播 0x180D")
            mockEcg = MockEcg(fs = 125, hrBpm = 60.0)
            handler.post(mockTicker)
        } else {
            val c = Er1Central(this, object : Er1Central.Listener {
                override fun onStatus(text: String) = setStatus(text)
                override fun onRtData(data: RtData) = handleRtData(data)
            })
            central = c
            c.start()
            handler.post(fallbackTicker)
        }
        updateNotification(force = true)
        return START_STICKY
    }

    override fun onDestroy() {
        shutdown()
        super.onDestroy()
    }

    // ------------------------------------------------------------ 数据处理

    /** 演示模式：每 200 ms 产生 25 个合成样本（=125 Hz × 0.2 s）。 */
    private val mockTicker = object : Runnable {
        override fun run() {
            if (!running) return
            val ecg = mockEcg ?: return
            processSamples(ecg.next(25))
            handler.postDelayed(this, 200)
        }
    }

    /** 真实模式兜底：连续 3 s 没有 R 峰时，用设备自己的 HR 广播（无 RR）。 */
    private val fallbackTicker = object : Runnable {
        override fun run() {
            if (!running) return
            val now = SystemClock.elapsedRealtime()
            if (now - lastPeakAt > 3_000 && fallbackHr in 25..250) {
                emit(fallbackHr, null)
            }
            handler.postDelayed(this, 1_000)
        }
    }

    private fun handleRtData(data: RtData) {
        decodedPackets = (central?.packets ?: 0).toLong()
        decodedSamples = central?.samples ?: 0L
        if (data.param.hr in 25..250) fallbackHr = data.param.hr

        val n = data.samplesMv.size
        if (n == 0) return

        val fi = data.param.firstIndex
        // 轮询比数据更新快 → 同一块会被重复取到，跳过
        if (fi == lastFirstIndex && n == lastCount) return
        // 样本序号不连续 → 中间丢过数据，重置检测器（避免用错基准算 RR）
        if (lastFirstIndex >= 0 && fi != lastFirstIndex + lastCount) {
            detector?.markGap()
        }
        lastFirstIndex = fi
        lastCount = n
        processSamples(data.samplesMv)
    }

    private fun processSamples(samples: DoubleArray) {
        val det = detector ?: return
        val peaks = try {
            det.push(samples)
        } catch (t: Throwable) {
            setStatus("检测异常：${t.message}")
            return
        }
        for (p in peaks) {
            val hr = p.hrBpm
            val rr = p.rrMs
            if (hr != null && rr != null) {
                lastPeakAt = SystemClock.elapsedRealtime()
                emit(hr.toInt(), rr)
            } else if (hr != null) {
                lastPeakAt = SystemClock.elapsedRealtime()
                emit(hr.toInt(), null)
            }
        }
        detectorPeaks = det.peakCount
        lastQuality = det.lastQuality
    }

    private fun emit(hr: Int, rrMs: Double?) {
        if (hr !in 1..255) return
        peripheral?.notifyHr(hr, rrMs)
        lastHr = hr
        if (rrMs != null) {
            lastRrMs = rrMs
            rrTotal++
        }
        subscriberCount = peripheral?.subscriberCount ?: 0
        updateNotification(force = false)
    }

    // ------------------------------------------------------------ 前台/通知

    private fun createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (mgr.getNotificationChannel(CHANNEL_ID) == null) {
                val ch = NotificationChannel(CHANNEL_ID, "心率桥", NotificationManager.IMPORTANCE_LOW)
                ch.setShowBadge(false)
                mgr.createNotificationChannel(ch)
            }
        }
    }

    private fun buildNotification(text: String): Notification {
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("ER1 心率桥正在运行")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_menu_compass)
            .setOngoing(true)
            .setContentIntent(open)
            .build()
    }

    private fun startForegroundCompat() {
        val notif = buildNotification("准备中…")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIF_ID,
                notif,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE,
            )
        } else {
            startForeground(NOTIF_ID, notif)
        }
    }

    private fun updateNotification(force: Boolean) {
        val now = SystemClock.elapsedRealtime()
        if (!force && now - lastNotifUpdate < 1_000) return
        lastNotifUpdate = now
        val rr = if (lastRrMs > 0.0) "%.0f ms".format(lastRrMs) else "—"
        val text = "HR ${lastHr} bpm · RR $rr · 订阅 $subscriberCount · $status"
        try {
            val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            mgr.notify(NOTIF_ID, buildNotification(text))
        } catch (_: Throwable) {
        }
    }

    private fun setStatus(text: String) {
        status = text
        updateNotification(force = true)
    }

    private fun acquireWakeLock() {
        if (wakeLock != null) return
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "er1:bridge").apply {
            setReferenceCounted(false)
            acquire(12 * 60 * 60 * 1000L) // 最长 12 h，够一次长测
        }
    }

    private fun releaseWakeLock() {
        try {
            wakeLock?.release()
        } catch (_: Throwable) {
        }
        wakeLock = null
    }

    private fun shutdown() {
        running = false
        advertising = false
        handler.removeCallbacksAndMessages(null)
        try { central?.stop() } catch (_: Throwable) {}
        central = null
        try { peripheral?.stop() } catch (_: Throwable) {}
        peripheral = null
        detector = null
        mockEcg = null
        subscriberCount = 0
        releaseWakeLock()
        status = "未运行"
        try {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } catch (_: Throwable) {}
    }
}
