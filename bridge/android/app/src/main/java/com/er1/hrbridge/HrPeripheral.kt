package com.er1.hrbridge

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothGattServer
import android.bluetooth.BluetoothGattServerCallback
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.BluetoothLeAdvertiser
import android.content.Context
import android.os.ParcelUuid
import java.util.UUID

/**
 * 标准 BLE 心率外设端：让手机自己变成一个"心率带"。
 *
 * 暴露的服务与特征（Bluetooth SIG）：
 * * `0x180D` Heart Rate
 *   * `0x2A37` Heart Rate Measurement —— notify + read，**带 RR**（flags=0x16）
 *   * `0x2A38` Body Sensor Location —— read，返回 0x01（胸部）
 *
 * 客户端（Garmin / Apple Watch / nRF Connect / Zwift）对它来说与普通心率带无异。
 */
@SuppressLint("MissingPermission")
internal class HrPeripheral(
    private val context: Context,
    private val onStatus: (String) -> Unit,
) {
    companion object {
        val HR_SERVICE: UUID = UUID.fromString("0000180d-0000-1000-8000-00805f9b34fb")
        val HR_MEASUREMENT: UUID = UUID.fromString("00002a37-0000-1000-8000-00805f9b34fb")
        val BODY_SENSOR_LOCATION: UUID = UUID.fromString("00002a38-0000-1000-8000-00805f9b34fb")
        val CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
        const val BODY_CHEST: Int = 0x01
    }

    private val bluetoothManager: BluetoothManager? =
        context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
    private val adapter: BluetoothAdapter? = bluetoothManager?.adapter

    private var server: BluetoothGattServer? = null
    private var advertiser: BluetoothLeAdvertiser? = null
    private var hrChar: BluetoothGattCharacteristic? = null
    private val subscribers = LinkedHashSet<BluetoothDevice>()

    var isAdvertising = false
        private set
    var notifyCount = 0
        private set
    val subscriberCount: Int get() = subscribers.size

    /** @return 是否成功建立 GATT server 并开始广播 */
    fun start(): Boolean {
        val ad = adapter
        if (ad == null) {
            onStatus("本机没有蓝牙适配器")
            return false
        }
        if (!ad.isEnabled) {
            onStatus("蓝牙未开启")
            return false
        }
        if (!ad.isMultipleAdvertisementSupported) {
            onStatus("本机不支持 BLE 外设广播（isMultipleAdvertisementSupported=false），无法做桥")
            return false
        }

        val service = BluetoothGattService(HR_SERVICE, BluetoothGattService.SERVICE_TYPE_PRIMARY)

        val hr = BluetoothGattCharacteristic(
            HR_MEASUREMENT,
            BluetoothGattCharacteristic.PROPERTY_NOTIFY or
                BluetoothGattCharacteristic.PROPERTY_READ,
            BluetoothGattCharacteristic.PERMISSION_READ,
        )
        hr.addDescriptor(
            BluetoothGattDescriptor(
                CCCD,
                BluetoothGattDescriptor.PERMISSION_READ or BluetoothGattDescriptor.PERMISSION_WRITE,
            )
        )
        service.addCharacteristic(hr)

        val bsl = BluetoothGattCharacteristic(
            BODY_SENSOR_LOCATION,
            BluetoothGattCharacteristic.PROPERTY_READ,
            BluetoothGattCharacteristic.PERMISSION_READ,
        )
        bsl.value = byteArrayOf(BODY_CHEST.toByte())
        service.addCharacteristic(bsl)

        hrChar = hr

        val srv = try {
            bluetoothManager?.openGattServer(context, serverCallback)
        } catch (t: Throwable) {
            onStatus("打开 GATT server 失败：${t.message}")
            null
        }
        if (srv == null) {
            onStatus("打开 GATT server 失败（权限或机型限制）")
            return false
        }
        if (!srv.addService(service)) {
            onStatus("添加 0x180D 服务失败")
            try { srv.close() } catch (_: Throwable) {}
            return false
        }
        server = srv
        return startAdvertising(ad)
    }

    private fun startAdvertising(ad: BluetoothAdapter): Boolean {
        val adv = ad.bluetoothLeAdvertiser
        if (adv == null) {
            onStatus("本机没有 BLE advertiser")
            return false
        }
        advertiser = adv
        val settings = AdvertiseSettings.Builder()
            .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
            .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
            .setConnectable(true)
            .build()
        val data = AdvertiseData.Builder()
            .addServiceUuid(ParcelUuid(HR_SERVICE))
            .setIncludeDeviceName(false)
            .build()
        // 设备名放在 scan response 里（手机蓝牙名，如 "ER1-Bridge"；系统不允许 App 改本机名）
        val scanResp = AdvertiseData.Builder()
            .setIncludeDeviceName(true)
            .build()
        return try {
            adv.startAdvertising(settings, data, scanResp, advertiseCallback)
            true
        } catch (t: Throwable) {
            onStatus("开始广播失败：${t.message}")
            false
        }
    }

    fun stop() {
        isAdvertising = false
        subscribers.clear()
        try {
            advertiser?.stopAdvertising(advertiseCallback)
        } catch (_: Throwable) {
        }
        advertiser = null
        val srv = server
        server = null
        hrChar = null
        if (srv != null) {
            try {
                srv.clearServices()
                srv.close()
            } catch (_: Throwable) {
            }
        }
    }

    /** 广播一条心率；[rrMs] 为 null 时只发心率（flags=0x06，客户端拿不到 RR）。 */
    fun notifyHr(hrBpm: Int, rrMs: Double?) {
        val srv = server ?: return
        val ch = hrChar ?: return
        if (subscribers.isEmpty()) return
        val pkt = HrPacket.build(hrBpm, rrMs)
        ch.value = pkt
        for (d in subscribers.toList()) {
            try {
                srv.notifyCharacteristicChanged(d, ch, false)
                notifyCount++
            } catch (t: Throwable) {
                subscribers.remove(d)
            }
        }
    }

    private val advertiseCallback = object : AdvertiseCallback() {
        override fun onStartSuccess(settingsInEffect: AdvertiseSettings) {
            isAdvertising = true
            onStatus("已开始广播 0x180D（本机蓝牙名即对外名称）")
        }

        override fun onStartFailure(errorCode: Int) {
            isAdvertising = false
            onStatus("广播启动失败 code=$errorCode")
        }
    }

    private val serverCallback = object : BluetoothGattServerCallback() {
        override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                onStatus("客户端已连接（${device.address}）")
            } else {
                subscribers.remove(device)
                onStatus("客户端断开，剩余订阅 ${subscribers.size}")
            }
        }

        override fun onDescriptorWriteRequest(
            device: BluetoothDevice,
            requestId: Int,
            descriptor: BluetoothGattDescriptor,
            preparedWrite: Boolean,
            responseNeeded: Boolean,
            offset: Int,
            value: ByteArray,
        ) {
            var ok = false
            if (descriptor.uuid == CCCD) {
                val enabling = value.isNotEmpty() && (value[0].toInt() and 0x01) != 0
                if (enabling) subscribers.add(device) else subscribers.remove(device)
                ok = true
            }
            if (responseNeeded) {
                server?.sendResponse(
                    device,
                    requestId,
                    if (ok) BluetoothGatt.GATT_SUCCESS else BluetoothGatt.GATT_FAILURE,
                    offset,
                    null,
                )
            }
            if (ok) onStatus("客户端订阅心率通知，订阅数 ${subscribers.size}")
        }

        override fun onCharacteristicReadRequest(
            device: BluetoothDevice,
            requestId: Int,
            offset: Int,
            characteristic: BluetoothGattCharacteristic,
        ) {
            val value = when (characteristic.uuid) {
                HR_MEASUREMENT -> characteristic.value ?: HrPacket.build(0, null)
                BODY_SENSOR_LOCATION -> byteArrayOf(BODY_CHEST.toByte())
                else -> ByteArray(0)
            }
            server?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, value)
        }

        override fun onNotificationSent(device: BluetoothDevice, status: Int) {
            // 发送队列忙时丢弃这一拍即可，不需要断开
        }
    }
}
