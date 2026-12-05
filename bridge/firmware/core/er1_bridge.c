/** 桥接编排：RT_DATA → 样本 → R 峰 → HR/RR 事件。平台层只需把事件发出去。 */
#include "er1_core.h"

#include <math.h>
#include <string.h>

/** 连续这么久检不到 R 峰，就退化为"只发设备自己算的心率"。 */
#define ER1_FALLBACK_TIMEOUT_MS 3000u

void er1_bridge_init(er1_bridge_t *b, float fs)
{
    if (b == NULL) {
        return;
    }
    memset(b, 0, sizeof(*b));
    rpeak_init(&b->det, fs);
}

int er1_bridge_feed_samples(er1_bridge_t *b, const float *samples, int n,
                            uint32_t now_ms, hr_event_t *out, int max_out)
{
    rpeak_event_t ev[16];
    int cnt, k, emitted = 0;

    if (b == NULL || samples == NULL || n <= 0 || out == NULL || max_out <= 0) {
        return 0;
    }
    cnt = rpeak_push(&b->det, samples, n, ev, (int)(sizeof(ev) / sizeof(ev[0])));
    for (k = 0; k < cnt && emitted < max_out; k++) {
        int hr;
        if (ev[k].has_rr && ev[k].rr_ms > 0.0f) {
            hr = (int)lroundf(60000.0f / ev[k].rr_ms);
        } else {
            hr = (int)b->fallback_hr;      /* 漏拍：用设备自报心率顶上 */
        }
        if (hr < 1 || hr > 255) {
            continue;
        }
        out[emitted].hr = hr;
        out[emitted].has_rr = ev[k].has_rr ? 1 : 0;
        out[emitted].rr_ms = ev[k].rr_ms;
        emitted++;
        b->last_peak_ms = now_ms;
    }
    return emitted;
}

int er1_bridge_feed_rt(er1_bridge_t *b, const uint8_t *content, size_t len,
                       uint32_t now_ms, hr_event_t *out, int max_out)
{
    er1_rt_data_t d;
    float tmp[128];
    int off = 0, emitted = 0;

    if (b == NULL || content == NULL || out == NULL || max_out <= 0) {
        return 0;
    }
    if (!er1_parse_rt_data(content, len, &d)) {
        return 0;
    }
    if (d.hr > 0) {
        b->fallback_hr = d.hr;             /* 设备的硬件心率，随时可兜底 */
    }
    if (d.n_samples == 0 || d.wave == NULL) {
        return 0;
    }

    /* 序号连续性：同一块重发 ⇒ 忽略；跳变 ⇒ 数据不连续，重置基准 */
    if (b->has_first) {
        if (d.first_index == b->last_first_index) {
            return 0;
        }
        if (d.first_index != (uint32_t)(b->last_first_index + b->last_count)) {
            rpeak_mark_gap(&b->det);
        }
    }
    b->has_first = 1;
    b->last_first_index = d.first_index;
    b->last_count = d.n_samples;

    while (off < (int)d.n_samples && emitted < max_out) {
        int chunk = (int)d.n_samples - off;
        int i;
        if (chunk > (int)(sizeof(tmp) / sizeof(tmp[0]))) {
            chunk = (int)(sizeof(tmp) / sizeof(tmp[0]));
        }
        for (i = 0; i < chunk; i++) {
            const uint8_t *p = d.wave + (size_t)(off + i) * 2u;
            int16_t raw = (int16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
            tmp[i] = er1_sample_to_mv(raw);
        }
        emitted += er1_bridge_feed_samples(b, tmp, chunk, now_ms, out + emitted,
                                           max_out - emitted);
        off += chunk;
    }
    return emitted;
}

int er1_bridge_tick(er1_bridge_t *b, uint32_t now_ms, hr_event_t *out, int max_out)
{
    if (b == NULL || out == NULL || max_out <= 0 || b->fallback_hr == 0) {
        return 0;
    }
    if (b->last_peak_ms != 0u && (uint32_t)(now_ms - b->last_peak_ms) < ER1_FALLBACK_TIMEOUT_MS) {
        return 0;
    }
    b->last_peak_ms = now_ms;
    out[0].hr = (int)b->fallback_hr;
    out[0].has_rr = 0;
    out[0].rr_ms = 0.0f;
    return 1;
}
