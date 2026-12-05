/*
 * ER1 心率桥 · ESP32 / ESP-IDF + NimBLE
 *
 * 角色：BLE 外设（标准 0x180D 心率服务，带 RR）+ 可选 BLE 中央（连 ER1）。
 * 默认演示模式：合成心电 → R 峰检测 → 0x2A37 通知，可在 esp-emu 模拟器里空跑。
 *
 * 客户端看到的就是一条普通 BLE 心率带（和 Polar H10 同类）。
 */
#include <string.h>

#include "esp_log.h"
#include "esp_nimble_hci.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "host/ble_hs.h"
#include "host/util/util.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"

#include "er1_core.h"

static const char *TAG = "er1_bridge";

#define FS_HZ        ((float)CONFIG_ER1_SAMPLE_RATE)
#define TICK_MS      200
#define TICK_SAMPLES ((int)(FS_HZ * TICK_MS / 1000.0f))
#define MAX_CONN     2

static er1_bridge_t g_bridge;
static mock_ecg_t   g_mock;

/* ------------------------------------------------------------ HRS 服务 */

#define HRS_SVC_UUID   0x180D
#define HRS_MEAS_UUID  0x2A37
#define HRS_BSL_UUID   0x2A38

static uint8_t  g_meas[8];
static uint8_t  g_meas_len = 2;
static uint8_t  g_body_sensor = 0x01;      /* 1 = chest */
static uint16_t g_meas_val_handle;
static uint16_t g_conns[MAX_CONN];
static int      g_conn_count;

static int hrs_access(uint16_t conn_handle, uint16_t attr_handle,
                      struct ble_gatt_access_ctxt *ctxt, void *arg)
{
    (void)conn_handle;
    (void)attr_handle;
    (void)arg;

    switch (ble_uuid_u16(ctxt->chr->uuid)) {
    case HRS_MEAS_UUID:
        return os_mbuf_append(ctxt->om, g_meas, g_meas_len) == 0 ? 0
                                                                 : BLE_ATT_ERR_INSUFFICIENT_RES;
    case HRS_BSL_UUID:
        return os_mbuf_append(ctxt->om, &g_body_sensor, 1) == 0 ? 0
                                                                : BLE_ATT_ERR_INSUFFICIENT_RES;
    default:
        return BLE_ATT_ERR_UNLIKELY;
    }
}

static const struct ble_gatt_svc_def gatt_svcs[] = {
    {
        .type = BLE_GATT_SVC_TYPE_PRIMARY,
        .uuid = BLE_UUID16_DECLARE(HRS_SVC_UUID),
        .characteristics = (struct ble_gatt_chr_def[]){
            {
                .uuid = BLE_UUID16_DECLARE(HRS_MEAS_UUID),
                .access_cb = hrs_access,
                .flags = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_NOTIFY,
                .val_handle = &g_meas_val_handle,
            },
            {
                .uuid = BLE_UUID16_DECLARE(HRS_BSL_UUID),
                .access_cb = hrs_access,
                .flags = BLE_GATT_CHR_F_READ,
            },
            { 0 },
        },
    },
    { 0 },
};

/* --------------------------------------------------------------- 广播 */

static uint8_t own_addr_type;

static int gap_event(struct ble_gap_event *event, void *arg);

static void advertise(void)
{
    struct ble_hs_adv_fields fields;
    struct ble_gap_adv_params params;
    int rc;

    memset(&fields, 0, sizeof(fields));
    fields.flags = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP;
    fields.uuids16 = (ble_uuid16_t[]){ BLE_UUID16_INIT(HRS_SVC_UUID) };
    fields.num_uuids16 = 1;
    fields.uuids16_is_complete = 1;
    fields.name = (uint8_t *)ble_svc_gap_device_name();
    fields.name_len = (uint8_t)strlen((const char *)fields.name);
    fields.name_is_complete = 1;

    rc = ble_gap_adv_set_fields(&fields);
    if (rc != 0) {
        ESP_LOGE(TAG, "adv fields 设置失败 rc=%d", rc);
        return;
    }

    memset(&params, 0, sizeof(params));
    params.conn_mode = BLE_GAP_CONN_MODE_UND;
    params.disc_mode = BLE_GAP_DISC_MODE_GEN;
    params.itvl_min = 0x20;   /* 20 ms */
    params.itvl_max = 0x30;   /* 30 ms */

    rc = ble_gap_adv_start(own_addr_type, NULL, BLE_HS_FOREVER, &params,
                           gap_event, NULL);
    if (rc != 0) {
        ESP_LOGE(TAG, "广播启动失败 rc=%d", rc);
    } else {
        ESP_LOGI(TAG, "广播中：0x180D，名称 \"%s\"", ble_svc_gap_device_name());
    }
}

static void on_sync(void)
{
    int rc = ble_hs_util_ensure_addr(0);
    if (rc != 0) {
        ESP_LOGE(TAG, "没有可用 BLE 地址 rc=%d", rc);
        return;
    }
    rc = ble_hs_id_infer_auto(0, &own_addr_type);
    if (rc != 0) {
        ESP_LOGE(TAG, "推断地址类型失败 rc=%d", rc);
        return;
    }
    advertise();
}

static void on_reset(int reason)
{
    ESP_LOGW(TAG, "NimBLE 复位 reason=%d", reason);
}

static void host_task(void *param)
{
    (void)param;
    nimble_port_run();
    nimble_port_freertos_deinit();
}

/* ----------------------------------------------------------- 发送通知 */

/** 把一次心率事件编码成 0x2A37 并通知所有订阅者。 */
static void publish(const hr_event_t *ev)
{
    uint8_t pkt[8];
    int n = hr_packet_build(pkt, sizeof(pkt), ev->hr, ev->has_rr, ev->rr_ms);

    if (n <= 0) {
        return;
    }
    memcpy(g_meas, pkt, (size_t)n);
    g_meas_len = (uint8_t)n;

    for (int i = 0; i < g_conn_count; i++) {
        struct os_mbuf *om = ble_hs_mbuf_from_flat(pkt, (uint16_t)n);
        if (om == NULL) {
            continue;
        }
        int rc = ble_gatts_notify_custom(g_conns[i], g_meas_val_handle, om);
        if (rc != 0) {
            ESP_LOGD(TAG, "notify conn=%u rc=%d", g_conns[i], rc);
        }
    }
    if (ev->has_rr) {
        ESP_LOGI(TAG, "notify flags=0x%02X hr=%d rr=%.1fms", pkt[0], ev->hr,
                 (double)ev->rr_ms);
    }
}

/** 供 er1_central.c（真实模式）回调：把事件发到广播通道。 */
void er1_bridge_on_event(const hr_event_t *ev)
{
    publish(ev);
}

/* --------------------------------------------------------------- GAP */

static int gap_event(struct ble_gap_event *event, void *arg)
{
    (void)arg;

    switch (event->type) {
    case BLE_GAP_EVENT_CONNECT:
        if (event->connect.status == 0) {
            ESP_LOGI(TAG, "客户端已连接 handle=%u", event->connect.conn_handle);
            if (g_conn_count < MAX_CONN) {
                g_conns[g_conn_count++] = event->connect.conn_handle;
            }
        } else {
            ESP_LOGW(TAG, "连接失败 status=%d，重新广播", event->connect.status);
            advertise();
        }
        return 0;

    case BLE_GAP_EVENT_DISCONNECT:
        ESP_LOGI(TAG, "客户端断开 reason=%d", event->disconnect.reason);
        for (int i = 0; i < g_conn_count; i++) {
            if (g_conns[i] == event->disconnect.conn.conn_handle) {
                for (int j = i; j + 1 < g_conn_count; j++) {
                    g_conns[j] = g_conns[j + 1];
                }
                g_conn_count--;
                break;
            }
        }
        advertise();
        return 0;

    case BLE_GAP_EVENT_ADV_COMPLETE:
        advertise();
        return 0;

    default:
        return 0;
    }
}

/* ------------------------------------------------------------- 采样循环 */

#ifdef CONFIG_ER1_REAL_MODE
extern void er1_central_start(er1_bridge_t *bridge);
#endif

static void sample_task(void *arg)
{
    (void)arg;
    uint32_t last_tick = 0;

    for (;;) {
        hr_event_t ev[4];
        int n = 0;

#ifndef CONFIG_ER1_REAL_MODE
        {
            float block[TICK_SAMPLES];
            mock_ecg_next(&g_mock, block, TICK_SAMPLES);
            n = er1_bridge_feed_samples(&g_bridge, block, TICK_SAMPLES,
                                        (uint32_t)(xTaskGetTickCount() * portTICK_PERIOD_MS),
                                        ev, 4);
        }
#endif
        for (int i = 0; i < n; i++) {
            publish(&ev[i]);
        }

        /* 1 Hz 兜底：连续 3 s 没检到 R 峰就只发设备自报心率 */
        uint32_t now = (uint32_t)(xTaskGetTickCount() * portTICK_PERIOD_MS);
        if (now - last_tick >= 1000u) {
            last_tick = now;
            if (er1_bridge_tick(&g_bridge, now, ev, 4) > 0) {
                publish(&ev[0]);
            }
        }
        vTaskDelay(pdMS_TO_TICKS(TICK_MS));
    }
}

void app_main(void)
{
    ESP_LOGI(TAG, "=== ER1 心率桥 (ESP32 / NimBLE) ===");

    er1_bridge_init(&g_bridge, FS_HZ);
#ifdef CONFIG_ER1_REAL_MODE
    ESP_LOGI(TAG, "模式：真实（BLE 中央连 ER1）");
#else
    ESP_LOGI(TAG, "模式：演示（合成心电）");
    mock_ecg_init(&g_mock, FS_HZ, 60.0f, 0.05f, 0.01f, 42u);
#endif

    ESP_ERROR_CHECK(nimble_port_init());

    ble_hs_cfg.sync_cb = on_sync;
    ble_hs_cfg.reset_cb = on_reset;

    ble_svc_gap_init();
    ble_svc_gatt_init();

    int rc = ble_gatts_count_cfg(gatt_svcs);
    if (rc != 0) {
        ESP_LOGE(TAG, "ble_gatts_count_cfg 失败 rc=%d", rc);
        return;
    }
    rc = ble_gatts_add_svcs(gatt_svcs);
    if (rc != 0) {
        ESP_LOGE(TAG, "ble_gatts_add_svcs 失败 rc=%d", rc);
        return;
    }
    ble_svc_gap_device_name_set("ER1-Bridge");

    nimble_port_freertos_init(host_task);

#ifdef CONFIG_ER1_REAL_MODE
    er1_central_start(&g_bridge);
#endif

    xTaskCreate(sample_task, "er1_sample", 4096, NULL, 5, NULL);
}
