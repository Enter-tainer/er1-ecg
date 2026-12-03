/*
 * ER1 心率桥 · ESP32 真实模式：NimBLE central 连 ER1 私有心电服务。
 *
 * 流程：按名字扫 ER1 → 连接 → 按 UUID 找私有服务 → 找写/通知特征 →
 *       找 CCC 并订阅 → 每 200 ms 发 GET_RT_DATA 请求 → 解析帧喂检测器。
 *
 * 只读：不写配置、不触发 DFU。
 */
#include <string.h>

#include "esp_log.h"
#include "host/ble_hs.h"
#include "host/util/util.h"
#include "nimble/nimble_port.h"

#include "er1_core.h"

static const char *TAG = "er1_central";

/* ER1 私有 GATT（128 位，NimBLE 要求 LSB 优先的字节序） */
static const ble_uuid128_t er1_svc_uuid =
    BLE_UUID128_INIT(0x39, 0x23, 0xcf, 0x40, 0x73, 0x16, 0x42, 0x9a,
                     0x5c, 0x41, 0x7e, 0x7d, 0xc4, 0x9a, 0x83, 0x14);
static const ble_uuid128_t er1_write_uuid =
    BLE_UUID128_INIT(0xa3, 0xe1, 0x26, 0x0a, 0xee, 0x9a, 0xe9, 0xbb,
                     0xb0, 0x49, 0x0b, 0xeb, 0xe7, 0xac, 0x00, 0x8b);
static const ble_uuid128_t er1_notify_uuid =
    BLE_UUID128_INIT(0x57, 0x9a, 0x05, 0x43, 0x52, 0xcd, 0xb1, 0xa6,
                     0x1a, 0x4b, 0xe7, 0xa8, 0x4a, 0x59, 0x34, 0x07);

#define ER1_POLL_MS 200

static er1_bridge_t *g_bridge;
static er1_parser_t  g_parser;      /* 约 2 KB，静态 */

static uint8_t  own_addr_type;
static uint16_t g_conn_handle = BLE_HS_CONN_HANDLE_NONE;
static uint16_t g_write_handle;
static uint16_t g_ccc_handle;
static uint8_t  g_pkg_no;

static struct os_callout g_poll_callout;

extern void er1_bridge_on_event(const hr_event_t *ev);

static void start_scan(void);
static void poll_timer_cb(void *arg);

static const char *addr_str(const ble_addr_t *addr)
{
    static char buf[18];
    snprintf(buf, sizeof(buf), "%02X:%02X:%02X:%02X:%02X:%02X",
             addr->val[5], addr->val[4], addr->val[3], addr->val[2],
             addr->val[1], addr->val[0]);
    return buf;
}

/* ---------------------------------------------------------- 帧分发 */

static void on_frame(uint8_t cmd, uint8_t pkg_type, uint8_t pkg_no,
                     const uint8_t *content, uint16_t len, void *user)
{
    (void)pkg_type;
    (void)pkg_no;
    (void)user;

    if (cmd != 0x03) {
        return;
    }
    {
        hr_event_t ev[4];
        uint32_t now = (uint32_t)(xTaskGetTickCount() * portTICK_PERIOD_MS);
        int n = er1_bridge_feed_rt(g_bridge, content, len, now, ev, 4);
        for (int i = 0; i < n; i++) {
            er1_bridge_on_event(&ev[i]);
        }
    }
}

/* ---------------------------------------------------------- 轮询请求 */

static void poll_timer_cb(void *arg)
{
    (void)arg;

    if (g_conn_handle != BLE_HS_CONN_HANDLE_NONE && g_write_handle != 0) {
        uint8_t frame[16];
        const uint8_t content[1] = {0x7D};
        size_t n = er1_encode(frame, sizeof(frame), 0x03, content,
                              sizeof(content), &g_pkg_no);

        if (n > 0) {
            int rc = ble_gattc_write_no_rsp_flat(g_conn_handle, g_write_handle,
                                                 frame, (uint16_t)n);
            if (rc != 0) {
                ESP_LOGW(TAG, "写请求失败 rc=%d", rc);
            }
        }
    }
}

/* ------------------------------------------------ 发现：服务 / 特征 / CCC */

static int chr_cb(uint16_t conn_handle, const struct ble_gatt_error *error,
                  const struct ble_gatt_chr *chr, void *arg);
static int dsc_cb(uint16_t conn_handle, const struct ble_gatt_error *error,
                  uint16_t chr_val_handle, const struct ble_gatt_dsc *dsc, void *arg);

static int svc_cb(uint16_t conn_handle, const struct ble_gatt_error *error,
                  const struct ble_gatt_svc *service, void *arg)
{
    (void)arg;

    if (error->status == BLE_HS_EDONE) {
        ESP_LOGE(TAG, "没找到私有服务");
        return 0;
    }
    if (error->status != 0) {
        return 0;
    }
    ESP_LOGI(TAG, "找到私有服务，句柄 %u..%u", service->start_handle, service->end_handle);
    ble_gattc_disc_all_chrs(conn_handle, service->start_handle, service->end_handle,
                            chr_cb, NULL);
    return 0;
}

static int chr_cb(uint16_t conn_handle, const struct ble_gatt_error *error,
                  const struct ble_gatt_chr *chr, void *arg)
{
    (void)arg;

    if (error->status != 0) {
        return 0;
    }
    if (ble_uuid_cmp(&chr->uuid.u, &er1_write_uuid.u) == 0) {
        g_write_handle = chr->val_handle;
        ESP_LOGI(TAG, "写通道句柄 %u", g_write_handle);
    } else if (ble_uuid_cmp(&chr->uuid.u, &er1_notify_uuid.u) == 0) {
        ESP_LOGI(TAG, "通知通道句柄 %u，找 CCC…", chr->val_handle);
        ble_gattc_disc_all_dscs(conn_handle, chr->val_handle,
                                0xFFFF, dsc_cb, NULL);
    }
    return 0;
}

static int ccc_write_cb(uint16_t conn_handle, const struct ble_gatt_error *error,
                        struct ble_gatt_attr *attr, void *arg)
{
    (void)attr;
    (void)arg;

    if (error->status != 0) {
        ESP_LOGE(TAG, "订阅失败 status=%d", error->status);
        return 0;
    }
    ESP_LOGI(TAG, "已订阅私有通道，开始拉数据");
    os_callout_reset((struct os_callout *)arg, 0);   /* 立即开始轮询 */
    return 0;
}

static int dsc_cb(uint16_t conn_handle, const struct ble_gatt_error *error,
                  uint16_t chr_val_handle, const struct ble_gatt_dsc *dsc, void *arg)
{
    (void)chr_val_handle;
    (void)arg;

    if (error->status != 0) {
        return 0;
    }
    if (dsc->uuid.u.type == BLE_UUID_TYPE_16 &&
        BLE_UUID16(&dsc->uuid.u)->value == 0x2902) {
        uint8_t val[2] = {0x01, 0x00};
        g_ccc_handle = dsc->handle;
        ESP_LOGI(TAG, "CCC 句柄 %u，写 0x0001", g_ccc_handle);
        ble_gattc_write_flat(conn_handle, g_ccc_handle, val, sizeof(val),
                             ccc_write_cb, &g_poll_callout);
    }
    return 0;
}

/* ------------------------------------------------------------- 连接管理 */

static void poll_callout_handler(struct os_event *ev)
{
    (void)ev;
    poll_timer_cb(NULL);
    os_callout_reset(&g_poll_callout, OS_TICKS_PER_SEC * ER1_POLL_MS / 1000);
}

static int conn_event(struct ble_gap_event *event, void *arg);

static int disc_event(struct ble_gap_event *event, void *arg)
{
    (void)arg;

    if (event->type != BLE_GAP_EVENT_DISC) {
        return 0;
    }
    /* 只看名字以 ER1 开头的设备 */
    {
        struct ble_hs_adv_fields fields;
        if (ble_hs_adv_parse_fields(&fields, event->disc.data,
                                    event->disc.length_data) != 0) {
            return 0;
        }
        if (fields.name == NULL || fields.name_len < 3) {
            return 0;
        }
        if (memcmp(fields.name, "ER1", 3) != 0) {
            return 0;
        }
    }

    ESP_LOGI(TAG, "找到设备 %s rssi=%d，连接中…", addr_str(&event->disc.addr),
             event->disc.rssi);
    ble_gap_disc_cancel();

    {
        struct ble_gap_conn_params cp = {
            .scan_itvl = 0x0010,
            .scan_window = 0x0010,
            .itvl_min = 0x0006,
            .itvl_max = 0x0010,
            .latency = 0,
            .supervision_timeout = 0x0190,
            .min_ce_len = 0,
            .max_ce_len = 0,
        };
        int rc = ble_gap_connect(own_addr_type, &event->disc.addr,
                                 BLE_HS_FOREVER, &cp, conn_event, NULL);
        if (rc != 0) {
            ESP_LOGE(TAG, "ble_gap_connect 失败 rc=%d", rc);
            start_scan();
        }
    }
    return 0;
}

static int conn_event(struct ble_gap_event *event, void *arg)
{
    (void)arg;

    switch (event->type) {
    case BLE_GAP_EVENT_CONNECT:
        if (event->connect.status != 0) {
            ESP_LOGW(TAG, "连接失败 status=%d，重扫", event->connect.status);
            start_scan();
            return 0;
        }
        g_conn_handle = event->connect.conn_handle;
        ESP_LOGI(TAG, "已连接，开始服务发现");
        er1_parser_reset(&g_parser);
        ble_gattc_disc_svc_by_uuid(g_conn_handle, &er1_svc_uuid.u, svc_cb, NULL);
        return 0;

    case BLE_GAP_EVENT_DISCONNECT:
        ESP_LOGW(TAG, "断开 reason=%d，重连", event->disconnect.reason);
        g_conn_handle = BLE_HS_CONN_HANDLE_NONE;
        g_write_handle = 0;
        g_ccc_handle = 0;
        os_callout_stop(&g_poll_callout);
        start_scan();
        return 0;

    case BLE_GAP_EVENT_NOTIFY_RX: {
        uint8_t buf[512];
        uint16_t len = OS_MBUF_PKTLEN(event->notify_rx.om);
        if (len > sizeof(buf)) {
            len = sizeof(buf);
        }
        if (os_mbuf_copydata(event->notify_rx.om, 0, len, buf) == 0) {
            er1_parser_feed(&g_parser, buf, len, on_frame, NULL);
        }
        return 0;
    }

    default:
        return 0;
    }
}

static void start_scan(void)
{
    struct ble_gap_disc_params dp = {
        .itvl = 0,
        .window = 0,
        .filter_policy = 0,
        .limited = 0,
        .passive = 1,
        .filter_duplicates = 1,
    };
    int rc = ble_gap_disc(own_addr_type, BLE_HS_FOREVER, &dp, disc_event, NULL);

    if (rc != 0 && rc != BLE_HS_EALREADY) {
        ESP_LOGE(TAG, "扫描启动失败 rc=%d", rc);
        return;
    }
    ESP_LOGI(TAG, "扫描 ER1 中…");
}

void er1_central_start(er1_bridge_t *bridge)
{
    g_bridge = bridge;
    er1_parser_reset(&g_parser);

    if (ble_hs_id_infer_auto(0, &own_addr_type) != 0) {
        ESP_LOGE(TAG, "推断地址类型失败");
        return;
    }
    os_callout_init(&g_poll_callout, nimble_port_get_dflt_eventq(),
                    poll_callout_handler, NULL);
    start_scan();
}
