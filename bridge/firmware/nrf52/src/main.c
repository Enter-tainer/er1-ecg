/*
 * ER1 心率桥 · nRF52 / Zephyr
 *
 * 干两件事：
 *   1. 拿到心电样本（演示模式用合成心电；真实模式由 er1_central.c 从 ER1 拉）
 *   2. 跑 R 峰检测，把 HR + RR 用标准 0x180D / 0x2A37 广播出去
 *
 * 客户端（手表、码表、central_hr 示例）看到的就是一条普通 BLE 心率带。
 */
#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/bluetooth/conn.h>
#include <zephyr/bluetooth/gatt.h>
#include <zephyr/bluetooth/uuid.h>
#include <zephyr/kernel.h>
#include <zephyr/sys/printk.h>

#include <math.h>
#include <string.h>

#include "er1_core.h"

#ifndef CONFIG_ER1_SAMPLE_RATE
#define CONFIG_ER1_SAMPLE_RATE 125
#endif

#define FS_HZ        ((float)CONFIG_ER1_SAMPLE_RATE)
#define TICK_MS      200                                  /* 每 200 ms 喂一块 */
#define TICK_SAMPLES ((int)(FS_HZ * TICK_MS / 1000.0f))    /* 125 Hz → 25 点 */

/* 大对象必须静态分配：rpeak_t 约 24 KB，放栈上会直接爆 */
static er1_bridge_t g_bridge;
static mock_ecg_t   g_mock;

/* ------------------------------------------------------------------ HRS */

/* 【Zephyr 4.5 注意】不要再本地重定义 BT_UUID_HRS_VAL / _MEASUREMENT_VAL / _BODY_SENSOR_VAL：
 * uuid.h 已经提供了这些宏，而且如果把它们定义成 BT_UUID_16_ENCODE(...)（展开是两个值），
 * BT_GATT_PRIMARY_SERVICE(BT_UUID_HRS) 会给 BT_UUID_INIT_16 传两个参数 → 编译报错。
 * 广播数组里直接写 BT_UUID_16_ENCODE(0x180D) 不受影响。 */

static uint8_t g_last_packet[8];
static uint8_t g_last_len = 2;
static uint8_t g_body_sensor = 0x01;   /* 1 = chest */
static bool    g_subscribed;

static ssize_t read_body_sensor(struct bt_conn *conn, const struct bt_gatt_attr *attr,
                                void *buf, uint16_t len, uint16_t offset)
{
    ARG_UNUSED(conn);
    return bt_gatt_attr_read(conn, attr, buf, len, offset, &g_body_sensor,
                             sizeof(g_body_sensor));
}

static ssize_t read_measurement(struct bt_conn *conn, const struct bt_gatt_attr *attr,
                                void *buf, uint16_t len, uint16_t offset)
{
    ARG_UNUSED(conn);
    return bt_gatt_attr_read(conn, attr, buf, len, offset, g_last_packet, g_last_len);
}

static void ccc_cfg_changed(const struct bt_gatt_attr *attr, uint16_t value)
{
    ARG_UNUSED(attr);
    g_subscribed = (value == BT_GATT_CCC_NOTIFY);
    printk("[HRS] subscriber %s\n", g_subscribed ? "ON" : "OFF");
}

BT_GATT_SERVICE_DEFINE(hrs_svc,
    BT_GATT_PRIMARY_SERVICE(BT_UUID_HRS),
    BT_GATT_CHARACTERISTIC(BT_UUID_HRS_MEASUREMENT,
                           BT_GATT_CHRC_NOTIFY | BT_GATT_CHRC_READ,
                           BT_GATT_PERM_READ, read_measurement, NULL, g_last_packet),
    BT_GATT_CCC(ccc_cfg_changed, BT_GATT_PERM_READ | BT_GATT_PERM_WRITE),
    BT_GATT_CHARACTERISTIC(BT_UUID_HRS_BODY_SENSOR, BT_GATT_CHRC_READ,
                           BT_GATT_PERM_READ, read_body_sensor, NULL, &g_body_sensor),
);

/* 0x2A37 在服务里的属性下标：0=service,1=char decl,2=value,3=ccc,4=2A38... */
#define HRS_MEAS_ATTR (&hrs_svc.attrs[2])

/** 供 er1_central.c（真实模式）回调：把事件发到广播通道。 */
void er1_bridge_on_event(const hr_event_t *ev)
{
    uint8_t pkt[8];
    int n = hr_packet_build(pkt, sizeof(pkt), ev->hr, ev->has_rr, ev->rr_ms);

    if (n <= 0) {
        return;
    }
    memcpy(g_last_packet, pkt, (size_t)n);
    g_last_len = (uint8_t)n;
    if (!g_subscribed) {
        return;
    }
    if (bt_gatt_notify(NULL, HRS_MEAS_ATTR, pkt, (uint16_t)n) == 0) {
        printk("[HRS] notify flags=0x%02X hr=%d rr=%.1fms\n", pkt[0], ev->hr,
               (double)ev->rr_ms);
    }
}

#ifdef CONFIG_ER1_REAL_MODE
extern void er1_central_start(er1_bridge_t *bridge);
#endif

/* ---------------------------------------------------------------- 广播 */

static const struct bt_data ad[] = {
    BT_DATA_BYTES(BT_DATA_FLAGS, (BT_LE_AD_GENERAL | BT_LE_AD_NO_BREDR)),
    BT_DATA_BYTES(BT_DATA_UUID16_ALL, BT_UUID_16_ENCODE(0x180D)),
    BT_DATA(BT_DATA_NAME_COMPLETE, CONFIG_BT_DEVICE_NAME, sizeof(CONFIG_BT_DEVICE_NAME) - 1),
};

static void connected(struct bt_conn *conn, uint8_t err)
{
    printk("[BLE] connected (err=%u)\n", err);
}

static void disconnected(struct bt_conn *conn, uint8_t reason)
{
    printk("[BLE] disconnected (reason=%u), re-advertising\n", reason);
    bt_le_adv_start(BT_LE_ADV_CONN_FAST_1, ad, ARRAY_SIZE(ad), NULL, 0);
}

BT_CONN_CB_DEFINE(conn_cb) = {
    .connected = connected,
    .disconnected = disconnected,
};

/* ------------------------------------------------------------- 主循环 */

int main(void)
{
    int err;

    printk("\n=== ER1 心率桥 (nRF52 / Zephyr) ===\n");
    er1_bridge_init(&g_bridge, FS_HZ);
#ifdef CONFIG_ER1_REAL_MODE
    printk("模式：真实（BLE 中央连 ER1）\n");
#else
    printk("模式：演示（合成心电）\n");
    mock_ecg_init(&g_mock, FS_HZ, 60.0f, 0.05f, 0.01f, 42u);
#endif

    err = bt_enable(NULL);
    if (err != 0) {
        printk("[BLE] bt_enable 失败: %d\n", err);
        return -1;
    }
#ifdef CONFIG_ER1_REAL_MODE
    er1_central_start(&g_bridge);
#endif
    err = bt_le_adv_start(BT_LE_ADV_CONN_FAST_1, ad, ARRAY_SIZE(ad), NULL, 0);
    if (err != 0) {
        printk("[BLE] 广播启动失败: %d\n", err);
        return -1;
    }
    printk("[BLE] 广播中：0x180D，名称 \"" CONFIG_BT_DEVICE_NAME "\"\n");

    uint32_t last_tick = 0;

    for (;;) {
        hr_event_t ev[4];
        int n;

#ifdef CONFIG_ER1_REAL_MODE
        /* 真实模式：样本由 er1_central 收到通知后推进来，这里只做兜底心跳 */
        n = 0;
#else
        {
            float block[TICK_SAMPLES];
            mock_ecg_next(&g_mock, block, TICK_SAMPLES);
            n = er1_bridge_feed_samples(&g_bridge, block, TICK_SAMPLES,
                                        (uint32_t)k_uptime_get(), ev, 4);
        }
#endif
        for (int i = 0; i < n; i++) {
            er1_bridge_on_event(&ev[i]);
        }

        /* 1 Hz 兜底：连续 3 s 检不到 R 峰就只发设备自报心率 */
        {
            uint32_t now = (uint32_t)k_uptime_get();
            if (now - last_tick >= 1000u) {
                last_tick = now;
                if (er1_bridge_tick(&g_bridge, now, ev, 4) > 0) {
                    er1_bridge_on_event(&ev[0]);
                }
            }
        }
        k_sleep(K_MSEC(TICK_MS));
    }
    return 0;
}
