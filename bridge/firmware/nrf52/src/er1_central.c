/*
 * ER1 心率桥 · 真实模式：BLE 中央连接 ER1，拉私有心电波形。
 *
 * 只读：只订阅 ER1 的通知通道 + 周期性发 GET_RT_DATA 请求，
 * 从不写配置、不触发 DFU（见 设计记录（未公开） 的红线）。
 *
 * [Zephyr 4.5 移植说明] 本文件原先用 bt_gatt_dm，4.x 已整个模块删除，改为手写
 * discovery，四段式：PRIMARY service -> CHARACTERISTIC write -> CHARACTERISTIC
 * notify -> DESCRIPTOR(CCC)。踩过的坑（详见 设计记录（未公开））：
 *   1. CONFIG_BT_GATT_DM / CONFIG_BT_SCAN 都不存在了；BT_CENTRAL 自带 OBSERVER
 *   2. gatt_dm.h 没了 -> 只能 bt_gatt_discover + bt_gatt_subscribe 手工串
 *   3. BT_UUID_128_ENCODE 改成 5 参数 (w32, w16, w16, w16, w48)
 *   4. net/buf.h 改名 net_buf.h；notify 回调签名变成 (conn, params, data, len)->uint8_t
 *   5. bt_le_scan_start 仍是 legacy 回调 (addr, rssi, adv_type, buf)，没有 info 结构体
 *   6. 订阅参数的 .end_handle/.disc_params 仅 CONFIG_BT_GATT_AUTO_DISCOVER_CCC 下存在
 */
#include <zephyr/bluetooth/bluetooth.h>
#include <zephyr/bluetooth/conn.h>
#include <zephyr/bluetooth/gatt.h>
#include <zephyr/bluetooth/uuid.h>
#include <zephyr/kernel.h>
#include <zephyr/net_buf.h>
#include <zephyr/sys/printk.h>

#include <errno.h>
#include <string.h>

#include "er1_core.h"

/* ER1 私有 GATT */
#define ER1_SVC_UUID \
    BT_UUID_128_ENCODE(0x14839ac4, 0x7d7e, 0x415c, 0x9a42, 0x167340cf2339)
#define ER1_WRITE_CHR_UUID \
    BT_UUID_128_ENCODE(0x8b00ace7, 0xeb0b, 0x49b0, 0xbbe9, 0x9aee0a26e1a3)
#define ER1_NOTIFY_CHR_UUID \
    BT_UUID_128_ENCODE(0x0734594a, 0xa8e7, 0x4b1a, 0xa6b1, 0xcd5243059a57)

static const struct bt_uuid_128 er1_svc_uuid = BT_UUID_INIT_128(ER1_SVC_UUID);
static const struct bt_uuid_128 er1_write_uuid = BT_UUID_INIT_128(ER1_WRITE_CHR_UUID);
static const struct bt_uuid_128 er1_notify_uuid = BT_UUID_INIT_128(ER1_NOTIFY_CHR_UUID);
static const struct bt_uuid_16 ccc_uuid = BT_UUID_INIT_16(BT_UUID_GATT_CCC_VAL);

#define ER1_POLL_MS 200

static er1_bridge_t   *g_bridge;
static struct bt_conn *g_conn;
static uint16_t        g_write_handle;
static uint8_t         g_pkg_no;
static er1_parser_t    g_parser;     /* 约 2 KB，必须静态 */

extern void er1_bridge_on_event(const hr_event_t *ev);

/* ------------------------------------------------------------ 帧分发 */

static void on_frame(uint8_t cmd, uint8_t pkg_type, uint8_t pkg_no,
                     const uint8_t *content, uint16_t len, void *user)
{
    ARG_UNUSED(pkg_type);
    ARG_UNUSED(pkg_no);
    ARG_UNUSED(user);

    if (cmd == 0x03) {                 /* 只关心 RT_DATA */
        hr_event_t ev[4];
        int n = er1_bridge_feed_rt(g_bridge, content, len,
                                   (uint32_t)k_uptime_get(), ev, 4);
        for (int i = 0; i < n; i++) {
            er1_bridge_on_event(&ev[i]);
        }
    }
}

/* 4.5 的通知回调签名: (conn, params, data, length) -> uint8_t */
static uint8_t notify_cb(struct bt_conn *conn, struct bt_gatt_subscribe_params *params,
                         const void *data, uint16_t len)
{
    ARG_UNUSED(conn);
    ARG_UNUSED(params);

    if (data == NULL) {
        printk("[ER1] 通知通道已解除\n");
        return BT_GATT_ITER_STOP;
    }
    er1_parser_feed(&g_parser, (const uint8_t *)data, len, on_frame, NULL);
    return BT_GATT_ITER_CONTINUE;
}

/* ------------------------------------------------------------ 轮询请求 */

static void poll_work_handler(struct k_work *work);
static K_WORK_DELAYABLE_DEFINE(poll_work, poll_work_handler);

static void poll_work_handler(struct k_work *work)
{
    ARG_UNUSED(work);

    if (g_conn != NULL && g_write_handle != 0u) {
        uint8_t frame[16];
        const uint8_t content[1] = {0x7D};   /* GET_RT_DATA 参数 125 */
        size_t n = er1_encode(frame, sizeof(frame), 0x03, content,
                              sizeof(content), &g_pkg_no);

        if (n > 0) {
            int err = bt_gatt_write_without_response(g_conn, g_write_handle,
                                                     frame, (uint16_t)n, false);
            if (err != 0) {
                printk("[ER1] 写请求失败 %d\n", err);
            }
        }
    }
    k_work_reschedule(&poll_work, K_MSEC(ER1_POLL_MS));
}


/* -------------------------------------------------------- 发现与订阅 */

static void subscribe_cb(struct bt_conn *conn, uint8_t err,
                         struct bt_gatt_subscribe_params *params)
{
    ARG_UNUSED(conn);
    ARG_UNUSED(params);
    if (err != 0) {
        printk("[ER1] 订阅失败 %d\n", err);
        return;
    }
    printk("[ER1] 已订阅私有通道，开始拉数据\n");
    k_work_reschedule(&poll_work, K_MSEC(ER1_POLL_MS));
}

static struct bt_gatt_subscribe_params g_subscribe;
static struct bt_gatt_discover_params  g_disc;
static uint16_t g_svc_handle;
static uint8_t  g_disc_phase;   /* 0=服务 1=写特征 2=通知特征 3=CCC */

static uint8_t disc_cb(struct bt_conn *conn, const struct bt_gatt_attr *attr,
                       struct bt_gatt_discover_params *params);

static void disc_next(struct bt_conn *conn)
{
    int err = bt_gatt_discover(conn, &g_disc);

    if (err != 0) {
        printk("[ER1] 服务发现失败 %d\n", err);
    }
}

static uint8_t disc_cb(struct bt_conn *conn, const struct bt_gatt_attr *attr,
                       struct bt_gatt_discover_params *params)
{
    ARG_UNUSED(params);

    if (attr == NULL) {
        printk("[ER1] 没找到私有服务/通道，放弃\n");
        return BT_GATT_ITER_STOP;
    }

    switch (g_disc_phase) {
    case 0:  /* 私有服务 */
        g_svc_handle = attr->handle;
        printk("[ER1] 找到私有服务 handle=%u\n", g_svc_handle);
        g_disc_phase = 1;
        g_disc.uuid = &er1_write_uuid.uuid;
        g_disc.start_handle = (uint16_t)(g_svc_handle + 1u);
        g_disc.end_handle = 0xFFFF;
        g_disc.type = BT_GATT_DISCOVER_CHARACTERISTIC;
        disc_next(conn);
        return BT_GATT_ITER_STOP;
    case 1:  /* 写特征 */
        g_write_handle = bt_gatt_attr_value_handle(attr);
        printk("[ER1] 写通道 handle=%u\n", g_write_handle);
        g_disc_phase = 2;
        g_disc.uuid = &er1_notify_uuid.uuid;
        g_disc.start_handle = (uint16_t)(g_svc_handle + 1u);
        g_disc.end_handle = 0xFFFF;
        g_disc.type = BT_GATT_DISCOVER_CHARACTERISTIC;
        disc_next(conn);
        return BT_GATT_ITER_STOP;
    case 2:  /* 通知特征 */
        g_subscribe.value_handle = bt_gatt_attr_value_handle(attr);
        printk("[ER1] 通知通道 handle=%u\n", g_subscribe.value_handle);
        g_disc_phase = 3;
        g_disc.uuid = &ccc_uuid.uuid;
        g_disc.start_handle = (uint16_t)(attr->handle + 1u);
        g_disc.end_handle = 0xFFFF;
        g_disc.type = BT_GATT_DISCOVER_DESCRIPTOR;
        disc_next(conn);
        return BT_GATT_ITER_STOP;
    default: /* CCC */
        g_subscribe.ccc_handle = attr->handle;
        g_subscribe.value = BT_GATT_CCC_NOTIFY;
        g_subscribe.notify = notify_cb;
        g_subscribe.subscribe = subscribe_cb;
        {
            int err = bt_gatt_subscribe(conn, &g_subscribe);
            if (err != 0 && err != -EALREADY) {
                printk("[ER1] bt_gatt_subscribe 失败 %d\n", err);
            }
        }
        return BT_GATT_ITER_STOP;
    }
}

static void start_discovery(struct bt_conn *conn)
{
    memset(&g_disc, 0, sizeof(g_disc));
    g_disc.func = disc_cb;
    g_disc.uuid = &er1_svc_uuid.uuid;
    g_disc.start_handle = 0x0001;
    g_disc.end_handle = 0xFFFF;
    g_disc.type = BT_GATT_DISCOVER_PRIMARY;
    g_disc_phase = 0;
    disc_next(conn);
}

/* ---------------------------------------------------------- 扫描连接 */

static struct bt_conn *default_conn;
static void start_scan(void);

static void scan_timeout_handler(struct k_work *work)
{
    ARG_UNUSED(work);
    if (default_conn == NULL) {
        printk("[ER1] 扫描超时，重试\n");
        start_scan();
    }
}

static K_WORK_DELAYABLE_DEFINE(scan_timeout_work, scan_timeout_handler);

static void scan_recv(const bt_addr_le_t *addr, int8_t rssi, uint8_t adv_type,
                     struct net_buf_simple *buf)
{
    ARG_UNUSED(adv_type);
    if (default_conn != NULL) {
        return;
    }
    /* 只看广播名以 "ER1" 开头的设备（ER1 0300 / ER1 0400 …） */
    while (buf->len > 1) {
        uint8_t len = net_buf_simple_pull_u8(buf);
        uint8_t type;

        if (len == 0 || len > buf->len) {
            break;
        }
        type = net_buf_simple_pull_u8(buf);
        if ((type == BT_DATA_NAME_SHORTENED || type == BT_DATA_NAME_COMPLETE) && len >= 4) {
            if (strncmp((const char *)buf->data, "ER1", 3) == 0) {
                struct bt_conn *conn = NULL;
                char addr_str[BT_ADDR_LE_STR_LEN];

                bt_addr_le_to_str(addr, addr_str, sizeof(addr_str));
                printk("[ER1] 找到 %s rssi=%d，连接中…\n", addr_str, rssi);
                if (bt_conn_le_create(addr, BT_CONN_LE_CREATE_CONN,
                                      BT_LE_CONN_PARAM_DEFAULT, &conn) == 0) {
                    default_conn = conn;
                    bt_le_scan_stop();
                }
                return;
            }
        }
        net_buf_simple_pull(buf, (size_t)len - 1u);
    }
}

static struct bt_le_scan_param scan_param = {
    .type = BT_LE_SCAN_TYPE_PASSIVE,
    .options = BT_LE_SCAN_OPT_NONE,
    .interval = 0x0060,
    .window = 0x0030,
};

static void start_scan(void)
{
    int err = bt_le_scan_start(&scan_param, scan_recv);

    if (err != 0 && err != -EALREADY) {
        printk("[ER1] 扫描启动失败 %d\n", err);
        k_work_reschedule(&scan_timeout_work, K_MSEC(5000));
        return;
    }
    printk("[ER1] 扫描 ER1 中…\n");
    k_work_reschedule(&scan_timeout_work, K_MSEC(15000));
}

static void connected(struct bt_conn *conn, uint8_t err)
{
    char addr[BT_ADDR_LE_STR_LEN];

    bt_addr_le_to_str(bt_conn_get_dst(conn), addr, sizeof(addr));
    if (err != 0) {
        printk("[ER1] 连接失败 %s (err %u)\n", addr, err);
        start_scan();
        return;
    }
    printk("[ER1] 已连接 %s\n", addr);
    g_conn = conn;
    er1_parser_reset(&g_parser);
    start_discovery(conn);
}

static void disconnected(struct bt_conn *conn, uint8_t reason)
{
    printk("[ER1] 断开 (reason %u)，重连\n", reason);
    g_conn = NULL;
    g_write_handle = 0;
    k_work_cancel_delayable(&poll_work);
    default_conn = NULL;
    start_scan();
}

BT_CONN_CB_DEFINE(er1_conn_cb) = {
    .connected = connected,
    .disconnected = disconnected,
};

void er1_central_start(er1_bridge_t *bridge)
{
    g_bridge = bridge;
    er1_parser_reset(&g_parser);
    start_scan();
}
