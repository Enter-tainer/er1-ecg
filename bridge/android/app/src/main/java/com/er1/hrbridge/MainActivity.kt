package com.er1.hrbridge

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/**
 * 极简界面：一个开关 + 实时状态。所有 UI 用代码搭，不依赖 AndroidX/Compose，
 * 这样整个 APK 只有几十 KB，构建也不引第三方依赖。
 */
class MainActivity : Activity() {

    private lateinit var statusView: TextView
    private lateinit var hrView: TextView
    private lateinit var detailView: TextView
    private lateinit var toggleBtn: Button
    private lateinit var mockCheck: CheckBox

    private val handler = Handler(Looper.getMainLooper())
    private val refresher = object : Runnable {
        override fun run() {
            refreshUi()
            handler.postDelayed(this, 500)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(buildUi())
        requestNeededPermissions()
    }

    override fun onResume() {
        super.onResume()
        handler.post(refresher)
    }

    override fun onPause() {
        super.onPause()
        handler.removeCallbacks(refresher)
    }

    private fun buildUi(): ScrollView {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 64, 48, 48)
        }

        root.addView(TextView(this).apply {
            text = "ER1 心率桥"
            textSize = 24f
            setTypeface(typeface, Typeface.BOLD)
        })

        root.addView(TextView(this).apply {
            text = "手机连接 ER1 → 计算 RR → 本机广播标准 0x180D/0x2A37，供手表/其它设备当心率带使用。" +
                "\n\n注意：桥会独占 ER1 的唯一连接，运行期间乐普 App 用不了；" +
                "对外显示的名称是本机蓝牙名（可在系统设置里改成 ER1-Bridge 便于识别）。"
            textSize = 13f
            setPadding(0, 16, 0, 24)
        })

        hrView = TextView(this).apply {
            text = "—"
            textSize = 44f
            gravity = Gravity.CENTER_HORIZONTAL
            setTypeface(typeface, Typeface.BOLD)
            setPadding(0, 16, 0, 8)
        }
        root.addView(hrView)

        detailView = TextView(this).apply {
            text = ""
            textSize = 13f
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(0, 0, 0, 24)
        }
        root.addView(detailView)

        toggleBtn = Button(this).apply {
            text = "开始广播"
            setOnClickListener { toggle() }
        }
        root.addView(
            toggleBtn,
            LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = 24 },
        )

        mockCheck = CheckBox(this).apply {
            text = "演示模式（不连 ER1，用合成心电验证广播链路）"
            isChecked = false
        }
        root.addView(mockCheck)

        root.addView(TextView(this).apply {
            text = "验收方法：另一台设备的 nRF Connect → SCANNER 找到本机 → CONNECT → " +
                "订阅 Heart Rate Measurement，应看到 HR 与 RR-Interval 每秒刷新。"
            textSize = 12f
            setPadding(0, 24, 0, 8)
        })

        statusView = TextView(this).apply {
            text = "状态：未运行"
            textSize = 13f
            setPadding(0, 16, 0, 0)
        }
        root.addView(statusView)

        return ScrollView(this).apply { addView(root) }
    }

    private fun toggle() {
        if (BridgeService.running) {
            startService(BridgeService.stopIntent(this))
        } else {
            if (!hasNeededPermissions()) {
                requestNeededPermissions()
                statusView.text = "状态：请先授予蓝牙/通知权限"
                return
            }
            val intent = BridgeService.intentFor(this, mockCheck.isChecked)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(intent)
            } else {
                startService(intent)
            }
        }
        handler.postDelayed({ refreshUi() }, 400)
    }

    private fun refreshUi() {
        val running = BridgeService.running
        toggleBtn.text = if (running) "停止广播" else "开始广播"
        hrView.text = if (running && BridgeService.lastHr > 0) {
            "${BridgeService.lastHr} bpm"
        } else {
            "—"
        }
        val rr = if (BridgeService.lastRrMs > 0.0) "%.0f ms".format(BridgeService.lastRrMs) else "—"
        detailView.text = "RR $rr　订阅 ${BridgeService.subscriberCount}　" +
            if (BridgeService.mockMode) "演示" else "真实"
        statusView.text = buildString {
            append("状态：").append(BridgeService.status)
            if (running) {
                append("\n累计 RR ").append(BridgeService.rrTotal)
                append("　检峰 ").append(BridgeService.detectorPeaks)
                append("　质量 ").append("%.2f".format(BridgeService.lastQuality))
                if (!BridgeService.mockMode) {
                    append("\n数据包 ").append(BridgeService.decodedPackets)
                    append("　样本 ").append(BridgeService.decodedSamples)
                }
            }
        }
    }

    // -------------------------------------------------------------- 权限

    private fun neededPermissions(): List<String> {
        val list = ArrayList<String>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            list.add(Manifest.permission.BLUETOOTH_SCAN)
            list.add(Manifest.permission.BLUETOOTH_CONNECT)
            list.add(Manifest.permission.BLUETOOTH_ADVERTISE)
        } else {
            list.add(Manifest.permission.ACCESS_FINE_LOCATION)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            list.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        return list
    }

    private fun hasNeededPermissions(): Boolean = neededPermissions().all {
        checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED
    }

    private fun requestNeededPermissions() {
        val missing = neededPermissions().filter {
            checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isNotEmpty()) {
            requestPermissions(missing.toTypedArray(), 1001)
        }
    }
}
