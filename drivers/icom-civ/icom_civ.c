/*
 * icom-civ: radio driver for Icom radios on CI-V (radio_driver.h, ABI v1).
 *
 * Everything model specific comes from the profile (drivers/profiles/icom/),
 * which the device manager passes in as JSON: command codes, encodings,
 * code tables, meter calibration, ranges and limits. This file implements
 * the encodings and the CI-V conversation once, for every Icom radio.
 */

#define _POSIX_C_SOURCE 200809L

#include <limits.h>
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "json.h"
#include "link.h"
#include "radio_driver.h"

#define DRIVER_ID "icom-civ"
#define DRIVER_VERSION "0.1.0"

#define REPLY_OK 0xFB
#define REPLY_NG 0xFA

#define MAX_CMD 8
#define MAX_PENDING 32
#define MAX_EVENT_VALUES 48

/* How often poll() reads things, in milliseconds. */
#define FAST_PERIOD 250         /* ptt, status.*                      */
#define SETTINGS_PERIOD 2000    /* everything else that can be read  */
#define METERS_FAST 200         /* while someone watches meters       */
#define METERS_SLOW 5000
#define RECONNECT_PERIOD 2000
#define OFFLINE_AFTER 3         /* consecutive failed exchanges       */

typedef enum encoding {
    ENC_FREQ_BCD5,
    ENC_ONOFF,
    ENC_LEVEL,
    ENC_CODE,
    ENC_MODE_FILTER,
    ENC_DATA_FILTER,
    ENC_RIT_OFFSET,
    ENC_BCD2,
    ENC_WIDTH_INDEX
} encoding;

typedef struct cmd {
    uint8_t b[MAX_CMD];
    size_t n;
} cmd;

typedef struct param {
    const char *key; /* points into the profile tree */
    encoding enc;
    rd_type type;
    cmd read, write;
    int readable, writable;
    int track;       /* radio cannot report it: remember what we wrote */
    int part_filter; /* mode_filter: this is the filter part */
    int fast;        /* polled often */
    const json *codes;
    int codes_numeric;
    double scale0, scale1;
    const json *after_write;
    const json *widths;
    const json *no_width_modes;
    /* last known value */
    int have;
    rd_value cached;
} param;

typedef struct meter {
    const char *key;
    cmd read;
    const json *calibration;
} meter;

typedef struct pending_event {
    rd_event_kind kind;
    size_t n;
    rd_value vals[MAX_EVENT_VALUES];
} pending_event;

typedef enum link_state { LINK_UNKNOWN, LINK_ONLINE, LINK_DEGRADED, LINK_OFFLINE } link_state;

struct rd_ctx {
    rd_host host;
    json *config;
    const json *profile;
    civ_link link;
    uint8_t radio, me;
    int reply_timeout_ms;

    param *params;
    size_t nparams;
    meter *meters;
    size_t nmeters;
    param *mode_param, *filter_param;

    link_state link_state;
    int failures;
    int64_t next_fast, next_settings, next_meters, next_reconnect;
    int meters_wanted; /* as of the last poll */

    pending_event pending[MAX_PENDING];
    size_t npending;

    char err[512];
};

static const char *LINK_NAMES[] = {"", "ONLINE", "DEGRADED", "OFFLINE"};

/* ------------------------------------------------------------- helpers */

static int set_err(rd_ctx *c, int status, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(c->err, sizeof c->err, fmt, ap);
    va_end(ap);
    return status;
}

static void log_msg(rd_ctx *c, rd_log_level level, const char *fmt, ...) {
    if (!c->host.log) return;
    char buf[512];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof buf, fmt, ap);
    va_end(ap);
    c->host.log(c->host.user, level, buf);
}

static int parse_cmd(const char *s, cmd *out) {
    out->n = 0;
    if (!s) return -1;
    while (*s) {
        while (*s == ' ') s++;
        if (!*s) break;
        unsigned v;
        int used;
        if (sscanf(s, "%2x%n", &v, &used) != 1 || used != 2) return -1;
        if (out->n >= MAX_CMD) return -1;
        out->b[out->n++] = (uint8_t)v;
        s += used;
    }
    return out->n > 0 ? 0 : -1;
}

static uint8_t to_bcd(int n) {
    return (uint8_t)(((n / 10) << 4) | (n % 10));
}

static int from_bcd(uint8_t b, int *out) {
    int hi = b >> 4, lo = b & 0x0F;
    if (hi > 9 || lo > 9) return -1;
    *out = hi * 10 + lo;
    return 0;
}

/* Big-endian BCD (levels, channels). */
static int decode_bcd_be(const uint8_t *p, size_t n, int64_t *out) {
    int64_t v = 0;
    for (size_t i = 0; i < n; i++) {
        int d;
        if (from_bcd(p[i], &d) != 0) return -1;
        v = v * 100 + d;
    }
    *out = v;
    return 0;
}

static void encode_bcd_be(int64_t v, uint8_t *p, size_t n) {
    for (size_t i = n; i-- > 0;) {
        p[i] = to_bcd((int)(v % 100));
        v /= 100;
    }
}

static int decode_freq(const uint8_t *p, size_t n, int64_t *out) {
    if (n != 5) return -1;
    int64_t v = 0;
    for (size_t i = 5; i-- > 0;) {
        int d;
        if (from_bcd(p[i], &d) != 0) return -1;
        v = v * 100 + d;
    }
    *out = v;
    return 0;
}

static void encode_freq(int64_t hz, uint8_t *p) {
    for (int i = 0; i < 5; i++) {
        p[i] = to_bcd((int)(hz % 100));
        hz /= 100;
    }
}

static int is_number_string(const char *s) {
    if (!s || !*s) return 0;
    if (*s == '-') s++;
    for (; *s; s++)
        if (*s < '0' || *s > '9') return 0;
    return 1;
}

static const char *code_name(const json *codes, int value) {
    for (const json *c = codes ? codes->child : NULL; c; c = c->next)
        if (json_int(c, -1, 0, 255) == value) return c->key;
    return NULL;
}

static int code_value(const json *codes, const char *name) {
    const json *c = json_get(codes, name);
    return c ? (int)json_int(c, -1, 0, 255) : -1;
}

static const char *type_name(rd_type t) {
    switch (t) {
    case RD_TYPE_INT: return "int";
    case RD_TYPE_REAL: return "real";
    case RD_TYPE_BOOL: return "bool";
    case RD_TYPE_ENUM: return "enum";
    default: return "string";
    }
}

static int values_equal(const rd_value *a, const rd_value *b) {
    if (a->type != b->type) return 0;
    switch (a->type) {
    case RD_TYPE_INT: return a->v.i == b->v.i;
    case RD_TYPE_REAL: return fabs(a->v.r - b->v.r) < 1e-9;
    case RD_TYPE_BOOL: return !a->v.b == !b->v.b;
    default: return a->v.s && b->v.s && strcmp(a->v.s, b->v.s) == 0;
    }
}

static param *find_param(rd_ctx *c, const char *key) {
    for (size_t i = 0; i < c->nparams; i++)
        if (strcmp(c->params[i].key, key) == 0) return &c->params[i];
    return NULL;
}

static meter *find_meter(rd_ctx *c, const char *key) {
    for (size_t i = 0; i < c->nmeters; i++)
        if (strcmp(c->meters[i].key, key) == 0) return &c->meters[i];
    return NULL;
}

/* ------------------------------------------------------------- events */

static pending_event *queue_event(rd_ctx *c, rd_event_kind kind) {
    if (c->npending >= MAX_PENDING) return NULL; /* host is not polling; drop */
    pending_event *e = &c->pending[c->npending++];
    e->kind = kind;
    e->n = 0;
    return e;
}

static void queue_link(rd_ctx *c, link_state s) {
    if (c->link_state == s) return;
    c->link_state = s;
    pending_event *e = queue_event(c, RD_EVENT_LINK);
    if (!e) return;
    e->vals[0].key = "link.state";
    e->vals[0].type = RD_TYPE_ENUM;
    e->vals[0].v.s = LINK_NAMES[s];
    e->n = 1;
    log_msg(c, s == LINK_ONLINE ? RD_LOG_INFO : RD_LOG_WARN, "link %s", LINK_NAMES[s]);
}

/* Records a value read from the radio; queues a state event if it changed. */
static void observe(rd_ctx *c, param *p, const rd_value *v, pending_event **ev) {
    int changed = p->have && !values_equal(&p->cached, v);
    p->cached = *v;
    p->cached.key = p->key;
    p->have = 1;
    if (!changed || !ev) return;
    if (!*ev) *ev = queue_event(c, RD_EVENT_STATE);
    if (*ev && (*ev)->n < MAX_EVENT_VALUES) (*ev)->vals[(*ev)->n++] = p->cached;
}

static void flush_events(rd_ctx *c) {
    /* Callbacks may only happen inside poll/set/action: those call this. */
    for (size_t i = 0; i < c->npending; i++) {
        pending_event *e = &c->pending[i];
        if (e->n && c->host.on_event) c->host.on_event(c->host.user, e->kind, e->vals, e->n);
    }
    c->npending = 0;
}

/* ------------------------------------------------------------- CI-V */

static void handle_unsolicited(rd_ctx *c, const civ_frame *f);

static void note_success(rd_ctx *c) {
    c->failures = 0;
    queue_link(c, LINK_ONLINE);
}

static void note_failure(rd_ctx *c) {
    c->failures++;
    queue_link(c, c->failures >= OFFLINE_AFTER ? LINK_OFFLINE : LINK_DEGRADED);
}

static int ensure_open(rd_ctx *c) {
    if (civ_link_is_open(&c->link)) return RD_OK;
    char err[256];
    if (civ_link_open(&c->link, err, sizeof err) != 0) {
        queue_link(c, LINK_OFFLINE);
        return set_err(c, RD_E_COMM, "%s", err);
    }
    log_msg(c, RD_LOG_INFO, "connected");
    return RD_OK;
}

/*
 * Sends a command and waits for the radio's answer. reply/reply_len receive
 * the reply payload (starting with the command byte, or FB). Returns RD_OK,
 * RD_E_REJECTED (FA), RD_E_TIMEOUT or RD_E_COMM.
 */
static int transact(rd_ctx *c, const uint8_t *payload, size_t len, uint8_t *reply, size_t *reply_len, int preamble,
                    int timeout_ms) {
    int rc = ensure_open(c);
    if (rc != RD_OK) return rc;
    char err[256];
    /* Drop anything stale, but keep transceive announcements. */
    civ_frame f;
    while (civ_link_recv(&c->link, 0, &f, err, sizeof err) == 1)
        if (f.from == c->radio && f.to == 0x00) handle_unsolicited(c, &f);

    if (civ_link_send(&c->link, c->radio, c->me, payload, len, preamble, err, sizeof err) != 0) {
        note_failure(c);
        queue_link(c, LINK_OFFLINE);
        return set_err(c, RD_E_COMM, "%s", err);
    }
    int64_t deadline = civ_now_ms() + (timeout_ms ? timeout_ms : c->reply_timeout_ms);
    for (;;) {
        int left = (int)(deadline - civ_now_ms());
        if (left < 0) left = 0;
        int r = civ_link_recv(&c->link, left, &f, err, sizeof err);
        if (r < 0) {
            note_failure(c);
            queue_link(c, LINK_OFFLINE);
            return set_err(c, RD_E_COMM, "%s", err);
        }
        if (r == 0) {
            note_failure(c);
            return set_err(c, RD_E_TIMEOUT, "no answer from the radio (CI-V address 0x%02X)", c->radio);
        }
        if (f.from == c->me) continue; /* our own frame, echoed by the bus */
        if (f.from == c->radio && f.to == 0x00) {
            handle_unsolicited(c, &f);
            continue;
        }
        if (f.from != c->radio || f.to != c->me) continue; /* another device */
        if (f.len == 1 && f.payload[0] == REPLY_NG) {
            note_success(c);
            return set_err(c, RD_E_REJECTED, "the radio refused the command (NG)");
        }
        /* A data reply must echo the command; FB answers a write. */
        if (f.len == 1 && f.payload[0] == REPLY_OK) {
            note_success(c);
            if (reply) memcpy(reply, f.payload, 1);
            if (reply_len) *reply_len = 1;
            return RD_OK;
        }
        if (f.len < len || memcmp(f.payload, payload, len) != 0) continue; /* reply to an earlier command */
        note_success(c);
        if (reply) memcpy(reply, f.payload, f.len);
        if (reply_len) *reply_len = f.len;
        return RD_OK;
    }
}

/* Read command: returns the data after the echoed command bytes. */
static int civ_read(rd_ctx *c, const cmd *rq, uint8_t *data, size_t *n) {
    uint8_t reply[CIV_MAX_FRAME];
    size_t rlen = 0;
    int rc = transact(c, rq->b, rq->n, reply, &rlen, 0, 0);
    if (rc != RD_OK) return rc;
    if (rlen < rq->n || memcmp(reply, rq->b, rq->n) != 0)
        return set_err(c, RD_E_COMM, "unexpected reply to a read");
    *n = rlen - rq->n;
    memcpy(data, reply + rq->n, *n);
    return RD_OK;
}

/* Write command: expects FB. */
static int civ_write(rd_ctx *c, const cmd *wc, const uint8_t *data, size_t n, int preamble, int timeout_ms) {
    uint8_t payload[CIV_MAX_FRAME];
    if (wc->n + n > sizeof payload) return set_err(c, RD_E_INTERNAL, "command too long");
    memcpy(payload, wc->b, wc->n);
    memcpy(payload + wc->n, data, n);
    uint8_t reply[CIV_MAX_FRAME];
    size_t rlen = 0;
    int rc = transact(c, payload, wc->n + n, reply, &rlen, preamble, timeout_ms);
    if (rc != RD_OK) return rc;
    if (rlen != 1 || reply[0] != REPLY_OK) return set_err(c, RD_E_COMM, "expected OK (FB) from the radio");
    return RD_OK;
}

/* ------------------------------------------------------------- encodings */

/* Reads the current mode and filter bytes (command 04, or the mode param's read). */
static int read_mode_filter(rd_ctx *c, uint8_t *mode, uint8_t *filter) {
    cmd rq = {{0x04}, 1};
    if (c->mode_param) rq = c->mode_param->read;
    uint8_t d[16];
    size_t n = 0;
    int rc = civ_read(c, &rq, d, &n);
    if (rc != RD_OK) return rc;
    if (n < 2) return set_err(c, RD_E_COMM, "short mode reply");
    *mode = d[0];
    *filter = d[1];
    return RD_OK;
}

static const char *current_mode_name(rd_ctx *c, int *rc) {
    uint8_t m, f;
    *rc = read_mode_filter(c, &m, &f);
    if (*rc != RD_OK) return NULL;
    const char *name = c->mode_param ? code_name(c->mode_param->codes, m) : NULL;
    return name ? name : "";
}

/* The width table for a mode; NULL if the mode has fixed filters. */
static const json *width_table(const param *p, const char *mode) {
    for (const json *m = p->no_width_modes ? p->no_width_modes->child : NULL; m; m = m->next)
        if (strcmp(json_str(m, ""), mode) == 0) return NULL;
    const json *t = json_get(p->widths, mode);
    return t ? t : json_get(p->widths, "default");
}

static int width_hz(const json *table, int index) {
    int hz = -1;
    for (const json *s = json_get(table, "segments") ? json_get(table, "segments")->child : NULL; s; s = s->next) {
        int first = (int)json_int(json_at(s, 0), 0, INT_MIN / 2, INT_MAX / 2);
        if (index < first) break;
        hz = (int)json_int(json_at(s, 1), 0, INT_MIN / 2, INT_MAX / 2) + (index - first) * (int)json_int(json_at(s, 2), 0, INT_MIN / 2, INT_MAX / 2);
    }
    return hz;
}

static int width_index(const json *table, int hz) {
    int last = (int)json_int(json_get(table, "last_index"), 0, INT_MIN / 2, INT_MAX / 2);
    for (int i = 0; i <= last; i++)
        if (width_hz(table, i) == hz) return i;
    return -1;
}

static double meter_value(const json *cal, int raw) {
    size_t n = json_len(cal);
    if (n == 0) return raw;
    const json *first = json_at(cal, 0);
    if (raw <= json_num(json_at(first, 0), 0)) return json_num(json_at(first, 1), 0);
    for (size_t i = 1; i < n; i++) {
        const json *a = json_at(cal, i - 1), *b = json_at(cal, i);
        double ra = json_num(json_at(a, 0), 0), va = json_num(json_at(a, 1), 0);
        double rb = json_num(json_at(b, 0), 0), vb = json_num(json_at(b, 1), 0);
        if (raw <= rb) return va + (raw - ra) / (rb - ra) * (vb - va);
    }
    return json_num(json_at(json_at(cal, n - 1), 1), 0);
}

/* Reads one param from the radio into *out. */
static int read_param(rd_ctx *c, param *p, rd_value *out) {
    out->key = p->key;
    out->type = p->type;
    if (p->track || !p->readable) {
        if (!p->have) return set_err(c, RD_E_UNSUPPORTED, "%s cannot be read from this radio", p->key);
        *out = p->cached;
        return RD_OK;
    }
    uint8_t d[CIV_MAX_FRAME];
    size_t n = 0;
    int rc;
    const char *mode = NULL;
    if (p->enc == ENC_WIDTH_INDEX) {
        mode = current_mode_name(c, &rc);
        if (!mode) return rc;
        if (!width_table(p, mode)) {
            /* Fixed filter: report the last known width, or refuse. */
            if (p->have) {
                *out = p->cached;
                return RD_OK;
            }
            return set_err(c, RD_E_UNSUPPORTED, "%s has fixed filters", mode);
        }
    }
    rc = civ_read(c, &p->read, d, &n);
    if (rc != RD_OK) return rc;
    int64_t iv;
    switch (p->enc) {
    case ENC_FREQ_BCD5:
        if (decode_freq(d, n, &iv) != 0) return set_err(c, RD_E_COMM, "bad frequency from the radio");
        out->v.i = iv;
        return RD_OK;
    case ENC_ONOFF:
        if (n < 1 || d[0] > 1) return set_err(c, RD_E_COMM, "bad on/off from the radio for %s", p->key);
        out->v.b = d[0];
        return RD_OK;
    case ENC_LEVEL:
        if (n != 2 || decode_bcd_be(d, 2, &iv) != 0 || iv > 255) return set_err(c, RD_E_COMM, "bad level for %s", p->key);
        out->v.r = round(p->scale0 + (double)iv * (p->scale1 - p->scale0) / 255.0);
        return RD_OK;
    case ENC_CODE: {
        if (n < 1) return set_err(c, RD_E_COMM, "short reply for %s", p->key);
        const char *name = code_name(p->codes, d[0]);
        if (!name) return set_err(c, RD_E_COMM, "unknown code 0x%02X for %s", d[0], p->key);
        if (p->codes_numeric) out->v.i = strtoll(name, NULL, 10);
        else out->v.s = name;
        return RD_OK;
    }
    case ENC_MODE_FILTER: {
        if (n < 2) return set_err(c, RD_E_COMM, "short mode reply");
        const char *name = code_name(p->codes, p->part_filter ? d[1] : d[0]);
        if (!name) return set_err(c, RD_E_COMM, "unknown %s code 0x%02X", p->key, p->part_filter ? d[1] : d[0]);
        out->v.s = name;
        return RD_OK;
    }
    case ENC_DATA_FILTER:
        if (n < 1 || d[0] > 1) return set_err(c, RD_E_COMM, "bad data mode reply");
        out->v.b = d[0];
        return RD_OK;
    case ENC_RIT_OFFSET: {
        int lo, hi;
        if (n != 3 || from_bcd(d[0], &lo) || from_bcd(d[1], &hi) || d[2] > 1)
            return set_err(c, RD_E_COMM, "bad RIT offset from the radio");
        out->v.i = (hi * 100 + lo) * (d[2] ? -1 : 1);
        return RD_OK;
    }
    case ENC_BCD2:
        if (n != 2 || decode_bcd_be(d, 2, &iv) != 0) return set_err(c, RD_E_COMM, "bad number for %s", p->key);
        out->v.i = iv;
        return RD_OK;
    case ENC_WIDTH_INDEX: {
        int idx;
        if (n < 1 || from_bcd(d[0], &idx) != 0) return set_err(c, RD_E_COMM, "bad filter width index");
        int hz = width_hz(width_table(p, mode), idx);
        if (hz < 0) return set_err(c, RD_E_COMM, "filter width index %d is not in the profile's table", idx);
        out->v.i = hz;
        return RD_OK;
    }
    }
    return set_err(c, RD_E_INTERNAL, "unhandled encoding");
}

static int want_int(rd_ctx *c, const param *p, const rd_value *v, int64_t *out) {
    if (v->type == RD_TYPE_INT) *out = v->v.i;
    else if (v->type == RD_TYPE_REAL && v->v.r == floor(v->v.r)) *out = (int64_t)v->v.r;
    else return set_err(c, RD_E_WRONG_TYPE, "%s needs an int, not %s", p->key, type_name(v->type));
    return RD_OK;
}

static int want_bool(rd_ctx *c, const param *p, const rd_value *v, int *out) {
    if (v->type != RD_TYPE_BOOL) return set_err(c, RD_E_WRONG_TYPE, "%s needs a bool, not %s", p->key, type_name(v->type));
    *out = v->v.b != 0;
    return RD_OK;
}

/* Encodes and writes one value. */
static int write_param(rd_ctx *c, param *p, const rd_value *v) {
    if (!p->writable) return set_err(c, RD_E_READ_ONLY, "%s is read-only", p->key);
    uint8_t d[16];
    size_t n = 0;
    int64_t iv = 0;
    int b = 0, rc;
    switch (p->enc) {
    case ENC_FREQ_BCD5:
        if ((rc = want_int(c, p, v, &iv)) != RD_OK) return rc;
        if (iv < 0 || iv > 9999999999LL) return set_err(c, RD_E_RANGE, "%s out of range", p->key);
        encode_freq(iv, d);
        n = 5;
        break;
    case ENC_ONOFF:
        if ((rc = want_bool(c, p, v, &b)) != RD_OK) return rc;
        d[0] = (uint8_t)b;
        n = 1;
        break;
    case ENC_LEVEL: {
        double r;
        if (v->type == RD_TYPE_REAL) r = v->v.r;
        else if (v->type == RD_TYPE_INT) r = (double)v->v.i;
        else return set_err(c, RD_E_WRONG_TYPE, "%s needs a number", p->key);
        double lo = p->scale0 < p->scale1 ? p->scale0 : p->scale1, hi = p->scale0 < p->scale1 ? p->scale1 : p->scale0;
        if (r < lo || r > hi) return set_err(c, RD_E_RANGE, "%s must be %g to %g", p->key, lo, hi);
        long raw = lround((r - p->scale0) * 255.0 / (p->scale1 - p->scale0));
        if (raw < 0) raw = 0;
        if (raw > 255) raw = 255;
        encode_bcd_be(raw, d, 2);
        n = 2;
        break;
    }
    case ENC_CODE: {
        int code;
        if (p->codes_numeric) {
            if ((rc = want_int(c, p, v, &iv)) != RD_OK) return rc;
            char name[32];
            snprintf(name, sizeof name, "%lld", (long long)iv);
            code = code_value(p->codes, name);
        } else {
            if (v->type != RD_TYPE_ENUM && v->type != RD_TYPE_STRING)
                return set_err(c, RD_E_WRONG_TYPE, "%s needs one of its names", p->key);
            code = code_value(p->codes, v->v.s);
        }
        if (code < 0) return set_err(c, RD_E_RANGE, "%s has no such value on this radio", p->key);
        d[0] = (uint8_t)code;
        n = 1;
        break;
    }
    case ENC_MODE_FILTER: {
        if (v->type != RD_TYPE_ENUM && v->type != RD_TYPE_STRING)
            return set_err(c, RD_E_WRONG_TYPE, "%s needs one of its names", p->key);
        int code = code_value(p->codes, v->v.s);
        if (code < 0) return set_err(c, RD_E_RANGE, "%s has no value %s on this radio", p->key, v->v.s);
        uint8_t m, f;
        if ((rc = read_mode_filter(c, &m, &f)) != RD_OK) return rc;
        if (p->part_filter) f = (uint8_t)code;
        else m = (uint8_t)code;
        d[0] = m;
        d[1] = f;
        n = 2;
        break;
    }
    case ENC_DATA_FILTER: {
        if ((rc = want_bool(c, p, v, &b)) != RD_OK) return rc;
        if (b) {
            uint8_t m, f;
            if ((rc = read_mode_filter(c, &m, &f)) != RD_OK) return rc;
            d[0] = 0x01;
            d[1] = f ? f : 0x01;
        } else {
            d[0] = 0x00;
            d[1] = 0x00;
        }
        n = 2;
        break;
    }
    case ENC_RIT_OFFSET: {
        if ((rc = want_int(c, p, v, &iv)) != RD_OK) return rc;
        int64_t a = iv < 0 ? -iv : iv;
        if (a > 9999) return set_err(c, RD_E_RANGE, "%s must be within ±9999 Hz", p->key);
        d[0] = to_bcd((int)(a % 100));
        d[1] = to_bcd((int)(a / 100));
        d[2] = iv < 0 ? 0x01 : 0x00;
        n = 3;
        break;
    }
    case ENC_BCD2:
        if ((rc = want_int(c, p, v, &iv)) != RD_OK) return rc;
        if (iv < 0 || iv > 9999) return set_err(c, RD_E_RANGE, "%s out of range", p->key);
        encode_bcd_be(iv, d, 2);
        n = 2;
        break;
    case ENC_WIDTH_INDEX: {
        if ((rc = want_int(c, p, v, &iv)) != RD_OK) return rc;
        const char *mode = current_mode_name(c, &rc);
        if (!mode) return rc;
        const json *t = width_table(p, mode);
        if (!t) return set_err(c, RD_E_REJECTED, "%s has fixed filters; the width cannot be changed", mode);
        int idx = width_index(t, (int)iv);
        if (idx < 0) return set_err(c, RD_E_RANGE, "%lld Hz is not a filter width this radio has in %s", (long long)iv, mode);
        d[0] = to_bcd(idx);
        n = 1;
        break;
    }
    }
    rc = civ_write(c, &p->write, d, n, 0, 0);
    if (rc == RD_E_REJECTED) return set_err(c, rc, "the radio refused %s", p->key);
    if (rc != RD_OK) return rc;
    for (const json *a = p->after_write ? p->after_write->child : NULL; a; a = a->next) {
        cmd ac;
        if (parse_cmd(json_str(a, ""), &ac) != 0) return set_err(c, RD_E_INTERNAL, "bad after_write in profile");
        rc = civ_write(c, &ac, NULL, 0, 0, 0);
        if (rc == RD_E_REJECTED) return set_err(c, rc, "the radio refused %s (step %s)", p->key, json_str(a, ""));
        if (rc != RD_OK) return rc;
    }
    /* Remember what we wrote, so polling does not report our own change. */
    rd_value cv = {p->key, p->type, {0}};
    switch (p->type) {
    case RD_TYPE_INT: cv.v.i = v->type == RD_TYPE_REAL ? (int64_t)v->v.r : v->v.i; break;
    case RD_TYPE_REAL: cv.v.r = round(v->type == RD_TYPE_REAL ? v->v.r : (double)v->v.i); break;
    case RD_TYPE_BOOL: cv.v.b = v->v.b != 0; break;
    default: {
        /* keep a pointer that outlives the caller's string */
        const json *cj = json_get(p->codes, v->v.s);
        cv.v.s = cj ? cj->key : NULL;
    }
    }
    p->cached = cv;
    p->have = 1;
    return RD_OK;
}

/* Transceive: the radio announces frequency (00) and mode (01) changes. */
static void handle_unsolicited(rd_ctx *c, const civ_frame *f) {
    pending_event *ev = NULL;
    if (f->len == 6 && f->payload[0] == 0x00) {
        int64_t hz;
        param *p = NULL;
        for (size_t i = 0; i < c->nparams; i++)
            if (c->params[i].enc == ENC_FREQ_BCD5 && c->params[i].read.n == 1 && c->params[i].read.b[0] == 0x03)
                p = &c->params[i];
        if (p && decode_freq(f->payload + 1, 5, &hz) == 0) {
            rd_value v = {p->key, RD_TYPE_INT, {.i = hz}};
            observe(c, p, &v, &ev);
        }
    } else if (f->len >= 2 && f->payload[0] == 0x01) {
        if (c->mode_param) {
            const char *name = code_name(c->mode_param->codes, f->payload[1]);
            if (name) {
                rd_value v = {c->mode_param->key, RD_TYPE_ENUM, {.s = name}};
                observe(c, c->mode_param, &v, &ev);
            }
        }
        if (c->filter_param && f->len >= 3) {
            const char *name = code_name(c->filter_param->codes, f->payload[2]);
            if (name) {
                rd_value v = {c->filter_param->key, RD_TYPE_ENUM, {.s = name}};
                observe(c, c->filter_param, &v, &ev);
            }
        }
    }
}

/* ------------------------------------------------------------- profile */

static int load_profile(rd_ctx *c) {
    const json *pr = c->profile;
    const json *params = json_get(pr, "params");
    size_t n = json_len(params);
    c->params = calloc(n ? n : 1, sizeof *c->params);
    if (!c->params) return set_err(c, RD_E_NOMEM, "out of memory");
    for (const json *e = params ? params->child : NULL; e; e = e->next) {
        param *p = &c->params[c->nparams];
        p->key = e->key;
        const char *enc = json_str(json_get(e, "encode"), "");
        const char *rd = json_str(json_get(e, "read"), NULL), *wr = json_str(json_get(e, "write"), NULL);
        if (rd && parse_cmd(rd, &p->read) != 0) return set_err(c, RD_E_INVALID_ARG, "%s: bad read command", p->key);
        if (wr && parse_cmd(wr, &p->write) != 0) return set_err(c, RD_E_INVALID_ARG, "%s: bad write command", p->key);
        p->readable = rd != NULL;
        p->writable = wr != NULL;
        p->track = strcmp(json_str(json_get(e, "readback"), ""), "track") == 0;
        p->part_filter = strcmp(json_str(json_get(e, "part"), ""), "filter") == 0;
        p->codes = json_get(e, "codes");
        p->after_write = json_get(e, "after_write");
        p->widths = json_get(e, "widths");
        p->no_width_modes = json_get(e, "no_width_modes");
        p->fast = strcmp(p->key, "ptt") == 0 || strncmp(p->key, "status.", 7) == 0;
        p->codes_numeric = p->codes && p->codes->child != NULL;
        for (const json *k = p->codes ? p->codes->child : NULL; k; k = k->next)
            if (!is_number_string(k->key)) p->codes_numeric = 0;
        const json *scale = json_get(e, "scale");
        p->scale0 = json_num(json_at(scale, 0), 0);
        p->scale1 = json_num(json_at(scale, 1), 255);

        if (!strcmp(enc, "freq_bcd5")) p->enc = ENC_FREQ_BCD5, p->type = RD_TYPE_INT;
        else if (!strcmp(enc, "onoff")) p->enc = ENC_ONOFF, p->type = RD_TYPE_BOOL;
        else if (!strcmp(enc, "level_0_255")) p->enc = ENC_LEVEL, p->type = RD_TYPE_REAL;
        else if (!strcmp(enc, "code")) p->enc = ENC_CODE, p->type = p->codes_numeric ? RD_TYPE_INT : RD_TYPE_ENUM;
        else if (!strcmp(enc, "mode_filter")) p->enc = ENC_MODE_FILTER, p->type = RD_TYPE_ENUM;
        else if (!strcmp(enc, "data_filter")) p->enc = ENC_DATA_FILTER, p->type = RD_TYPE_BOOL;
        else if (!strcmp(enc, "rit_offset")) p->enc = ENC_RIT_OFFSET, p->type = RD_TYPE_INT;
        else if (!strcmp(enc, "bcd2")) p->enc = ENC_BCD2, p->type = RD_TYPE_INT;
        else if (!strcmp(enc, "filter_width_index")) p->enc = ENC_WIDTH_INDEX, p->type = RD_TYPE_INT;
        else return set_err(c, RD_E_INVALID_ARG, "%s: unknown encoding \"%s\"", p->key, enc);
        if ((p->enc == ENC_CODE || p->enc == ENC_MODE_FILTER) && !p->codes)
            return set_err(c, RD_E_INVALID_ARG, "%s: encoding %s needs codes", p->key, enc);
        if (p->enc == ENC_WIDTH_INDEX && !p->widths)
            return set_err(c, RD_E_INVALID_ARG, "%s: filter_width_index needs widths", p->key);
        if (p->enc == ENC_MODE_FILTER) {
            if (p->part_filter) c->filter_param = p;
            else c->mode_param = p;
        }
        c->nparams++;
    }

    const json *meters = json_get(pr, "meters");
    n = json_len(meters);
    c->meters = calloc(n ? n : 1, sizeof *c->meters);
    if (!c->meters) return set_err(c, RD_E_NOMEM, "out of memory");
    for (const json *e = meters ? meters->child : NULL; e; e = e->next) {
        meter *m = &c->meters[c->nmeters];
        m->key = e->key;
        if (parse_cmd(json_str(json_get(e, "cmd"), NULL), &m->read) != 0)
            return set_err(c, RD_E_INVALID_ARG, "%s: bad cmd", m->key);
        m->calibration = json_get(e, "calibration");
        c->nmeters++;
    }
    return RD_OK;
}

/* ------------------------------------------------------------- the ABI */

static void drv_close(rd_ctx *c);

static int drv_open(const rd_host *host, const char *config_json, rd_ctx **out) {
    if (!host || !out) return RD_E_INVALID_ARG;
    *out = NULL;
    rd_ctx *c = calloc(1, sizeof *c);
    if (!c) return RD_E_NOMEM;
    memset(&c->host, 0, sizeof c->host);
    memcpy(&c->host, host, host->struct_size < sizeof c->host ? host->struct_size : sizeof c->host);
    c->link.fd = -1;

    char err[256];
    c->config = json_parse(config_json, err, sizeof err);
    if (!c->config) {
        log_msg(c, RD_LOG_ERROR, "config is not valid JSON: %s", err);
        drv_close(c);
        return RD_E_INVALID_ARG;
    }
    c->profile = json_get(c->config, "profile");
    const json *conn = json_get(c->config, "connection");
    if (!c->profile || !conn) {
        log_msg(c, RD_LOG_ERROR, "config needs \"profile\" and \"connection\"");
        drv_close(c);
        return RD_E_INVALID_ARG;
    }
    if (strcmp(json_str(json_get(c->profile, "driver"), ""), DRIVER_ID) != 0) {
        log_msg(c, RD_LOG_ERROR, "profile is for driver \"%s\", not %s", json_str(json_get(c->profile, "driver"), "?"), DRIVER_ID);
        drv_close(c);
        return RD_E_INVALID_ARG;
    }
    /* Connection settings may override the profile's address. */
    const json *addr = json_get(conn, "civ_address");
    double a = json_num(json_path(c->profile, "civ", "default_address", NULL), 0);
    if (addr && addr->type == JSON_STRING) a = (double)strtol(addr->str, NULL, 0);
    else if (addr) a = json_num(addr, a);
    c->radio = (uint8_t)a;
    c->me = (uint8_t)json_num(json_path(c->profile, "civ", "controller_address", NULL), 0xE0);
    c->reply_timeout_ms = (int)json_int(json_path(c->profile, "civ", "reply_timeout_ms", NULL), 200, INT_MIN / 2, INT_MAX / 2);
    if (json_get(conn, "reply_timeout_ms")) c->reply_timeout_ms = (int)json_int(json_get(conn, "reply_timeout_ms"), 200, INT_MIN / 2, INT_MAX / 2);
    if (c->radio == 0) {
        log_msg(c, RD_LOG_ERROR, "no CI-V address (profile civ.default_address or connection civ_address)");
        drv_close(c);
        return RD_E_INVALID_ARG;
    }
    if (civ_link_config(&c->link, conn, err, sizeof err) != 0) {
        log_msg(c, RD_LOG_ERROR, "%s", err);
        drv_close(c);
        return RD_E_INVALID_ARG;
    }
    int rc = load_profile(c);
    if (rc != RD_OK) {
        log_msg(c, RD_LOG_ERROR, "%s", c->err);
        drv_close(c);
        return rc;
    }
    /* Connect now if we can; poll() keeps trying if not. */
    if (ensure_open(c) == RD_OK) {
        cmd id;
        const char *idc = json_str(json_path(c->profile, "civ", "identify", "cmd", NULL), "19 00");
        uint8_t d[8];
        size_t n = 0;
        if (parse_cmd(idc, &id) == 0 && civ_read(c, &id, d, &n) == RD_OK && n >= 1 && d[0] != c->radio)
            log_msg(c, RD_LOG_WARN, "radio reports CI-V address 0x%02X, expected 0x%02X", d[0], c->radio);
    }
    /* Remembered values start at the radio's power-on defaults. */
    param *vfo = find_param(c, "vfo.active");
    if (vfo && vfo->track && vfo->codes && vfo->codes->child) {
        vfo->cached = (rd_value){vfo->key, RD_TYPE_ENUM, {.s = vfo->codes->child->key}};
        vfo->have = 1;
    }
    param *mem = find_param(c, "memory.channel");
    if (mem && mem->track) {
        mem->cached = (rd_value){mem->key, RD_TYPE_INT, {.i = json_int(json_path(c->profile, "capabilities", "memory_channels", "first", NULL), 1, 0, 9999)}};
        mem->have = 1;
    }
    *out = c;
    return RD_OK;
}

static void drv_close(rd_ctx *c) {
    if (!c) return;
    civ_link_close(&c->link);
    free(c->params);
    free(c->meters);
    json_free(c->config);
    free(c);
}

static void free_mem(void *p) {
    free(p);
}

static int drv_describe(rd_ctx *c, char **out) {
    if (!c || !out) return RD_E_INVALID_ARG;
    const json *pr = c->profile, *caps = json_get(pr, "capabilities"), *limits = json_get(caps, "limits");
    sbuf b;
    sb_init(&b);
    sb_fmt(&b, "{\"catalog_version\":%d,\"identity\":{\"vendor\":", (int)json_int(json_get(pr, "catalog_version"), 1, INT_MIN / 2, INT_MAX / 2));
    sb_str(&b, json_str(json_path(pr, "model", "vendor", NULL), ""));
    sb_raw(&b, ",\"model\":");
    sb_str(&b, json_str(json_path(pr, "model", "name", NULL), ""));
    sb_raw(&b, ",\"driver_id\":\"" DRIVER_ID "\",\"driver_version\":\"" DRIVER_VERSION "\",\"profile_id\":");
    sb_str(&b, json_str(json_get(pr, "profile_id"), ""));
    sb_raw(&b, "},\"rx_ranges_hz\":");
    sb_json(&b, json_get(caps, "rx_ranges_hz"));
    sb_raw(&b, ",\"tx_ranges_hz\":");
    sb_json(&b, json_get(caps, "tx_ranges_hz"));
    sb_raw(&b, ",\"params\":{");
    for (size_t i = 0; i < c->nparams; i++) {
        param *p = &c->params[i];
        if (i) sb_raw(&b, ",");
        sb_str(&b, p->key);
        sb_fmt(&b, ":{\"access\":\"%s\"", p->writable ? "rw" : "ro");
        const json *lim = json_get(limits, p->key);
        int has_min = 0, has_max = 0;
        for (const json *l = lim ? lim->child : NULL; l; l = l->next) {
            sb_raw(&b, ",");
            sb_str(&b, l->key);
            sb_raw(&b, ":");
            sb_json(&b, l);
            if (!strcmp(l->key, "min")) has_min = 1;
            if (!strcmp(l->key, "max")) has_max = 1;
        }
        if (p->type == RD_TYPE_ENUM) {
            sb_raw(&b, ",\"values\":[");
            for (const json *k = p->codes->child; k; k = k->next) {
                if (k != p->codes->child) sb_raw(&b, ",");
                sb_str(&b, k->key);
            }
            sb_raw(&b, "]");
        }
        if (p->enc == ENC_LEVEL) {
            if (!has_min) sb_fmt(&b, ",\"min\":%g", p->scale0);
            if (!has_max) sb_fmt(&b, ",\"max\":%g", p->scale1);
        }
        sb_raw(&b, "}");
    }
    sb_raw(&b, "},\"meters\":[");
    for (size_t i = 0; i < c->nmeters; i++) {
        if (i) sb_raw(&b, ",");
        sb_str(&b, c->meters[i].key);
    }
    sb_raw(&b, "],\"actions\":[");
    const json *actions = json_get(pr, "actions");
    for (const json *a = actions ? actions->child : NULL; a; a = a->next) {
        if (a != actions->child) sb_raw(&b, ",");
        sb_str(&b, a->key);
    }
    sb_raw(&b, "]");
    if (json_get(caps, "memory_channels")) {
        sb_raw(&b, ",\"memory_channels\":");
        sb_json(&b, json_get(caps, "memory_channels"));
    }
    sb_raw(&b, "}");
    *out = sb_take(&b);
    return *out ? RD_OK : set_err(c, RD_E_NOMEM, "out of memory");
}

static int read_meter(rd_ctx *c, meter *m, rd_value *out) {
    uint8_t d[8];
    size_t n = 0;
    int rc = civ_read(c, &m->read, d, &n);
    if (rc != RD_OK) return rc;
    int64_t raw;
    if (n != 2 || decode_bcd_be(d, 2, &raw) != 0 || raw > 255) return set_err(c, RD_E_COMM, "bad meter reading for %s", m->key);
    out->key = m->key;
    out->type = RD_TYPE_REAL;
    out->v.r = meter_value(m->calibration, (int)raw);
    return RD_OK;
}

static int drv_get(rd_ctx *c, const char *const *keys, size_t n, rd_value *out) {
    if (!c || (!keys && n) || (!out && n)) return RD_E_INVALID_ARG;
    for (size_t i = 0; i < n; i++) {
        param *p = find_param(c, keys[i]);
        int rc;
        if (p) {
            rc = read_param(c, p, &out[i]);
            if (rc == RD_OK && !p->track) observe(c, p, &out[i], NULL);
        } else {
            meter *m = find_meter(c, keys[i]);
            if (!m) return set_err(c, RD_E_UNSUPPORTED, "%s is not supported by this radio", keys[i]);
            rc = read_meter(c, m, &out[i]);
        }
        if (rc != RD_OK) return rc;
        out[i].key = keys[i];
    }
    return RD_OK;
}

static int drv_set(rd_ctx *c, const rd_value *vals, size_t n, size_t *n_applied) {
    if (n_applied) *n_applied = 0;
    if (!c || (!vals && n)) return RD_E_INVALID_ARG;
    int rc = RD_OK;
    for (size_t i = 0; i < n; i++) {
        param *p = find_param(c, vals[i].key);
        if (!p) {
            rc = set_err(c, RD_E_UNSUPPORTED, "%s is not supported by this radio", vals[i].key);
            break;
        }
        rc = write_param(c, p, &vals[i]);
        if (rc != RD_OK) break;
        if (n_applied) *n_applied = i + 1;
    }
    flush_events(c);
    return rc;
}

static int action_arg_int(rd_ctx *c, const char *args_json, const char *name, int64_t *out) {
    char err[128];
    json *a = json_parse(args_json ? args_json : "{}", err, sizeof err);
    if (!a) return set_err(c, RD_E_INVALID_ARG, "arguments are not valid JSON: %s", err);
    const json *v = json_get(a, name);
    int ok = v && v->type == JSON_NUMBER && v->num == floor(v->num);
    if (ok) *out = (int64_t)v->num;
    json_free(a);
    return ok ? RD_OK : set_err(c, RD_E_INVALID_ARG, "argument %s (int) is required", name);
}

static int drv_action(rd_ctx *c, const char *name, const char *args_json, char **result_json) {
    if (result_json) *result_json = NULL;
    if (!c || !name) return RD_E_INVALID_ARG;
    const json *a = json_path(c->profile, "actions", name, NULL);
    if (!a) return set_err(c, RD_E_UNSUPPORTED, "this radio has no action %s", name);
    int rc = RD_OK;
    const json *seq = json_get(a, "sequence");
    if (seq) {
        for (const json *s = seq->child; s && rc == RD_OK; s = s->next) {
            cmd sc;
            if (parse_cmd(json_str(json_get(s, "cmd"), NULL), &sc) != 0) {
                rc = set_err(c, RD_E_INTERNAL, "%s: bad command in profile", name);
                break;
            }
            uint8_t d[8];
            size_t n = 0;
            const char *arg = json_str(json_get(s, "arg"), NULL);
            if (arg) {
                int64_t v = 0;
                if ((rc = action_arg_int(c, args_json, arg, &v)) != RD_OK) break;
                const json *lo = json_path(c->profile, "capabilities", "memory_channels", NULL);
                if (!strcmp(arg, "channel") && lo &&
                    (v < json_num(json_get(lo, "first"), 0) || v > json_num(json_get(lo, "last"), 9999))) {
                    rc = set_err(c, RD_E_RANGE, "memory channel %lld does not exist", (long long)v);
                    break;
                }
                encode_bcd_be(v, d, 2);
                n = 2;
            }
            rc = civ_write(c, &sc, d, n, 0, 0);
        }
    } else {
        cmd ac;
        uint8_t d[8];
        cmd data = {{0}, 0};
        if (parse_cmd(json_str(json_get(a, "cmd"), NULL), &ac) != 0)
            rc = set_err(c, RD_E_INTERNAL, "%s: bad command in profile", name);
        else if (json_get(a, "data") && parse_cmd(json_str(json_get(a, "data"), ""), &data) != 0)
            rc = set_err(c, RD_E_INTERNAL, "%s: bad data in profile", name);
        if (rc == RD_OK) {
            memcpy(d, data.b, data.n);
            int preamble = (int)json_int(json_get(a, "preamble_fe_count"), 0, INT_MIN / 2, INT_MAX / 2);
            rc = civ_write(c, &ac, d, data.n, preamble, preamble ? 3000 : 0);
        }
    }
    if (rc == RD_E_REJECTED) set_err(c, rc, "the radio refused %s", name);
    if (rc == RD_OK && result_json) {
        sbuf b;
        sb_init(&b);
        sb_raw(&b, "{\"started\":true}");
        *result_json = sb_take(&b);
    }
    /* Settings may have changed (swap, tune, power): read them soon. */
    c->next_settings = 0;
    c->next_fast = 0;
    flush_events(c);
    return rc;
}

/* Reads every param in one class and reports changes. Stops at a link failure. */
static void poll_params(rd_ctx *c, int fast) {
    pending_event *ev = NULL;
    for (size_t i = 0; i < c->nparams; i++) {
        param *p = &c->params[i];
        if (p->fast != fast || !p->readable || p->track) continue;
        rd_value v;
        int rc = read_param(c, p, &v);
        if (rc == RD_E_TIMEOUT || rc == RD_E_COMM) return;
        if (rc == RD_OK) observe(c, p, &v, &ev);
    }
}

static void poll_meters(rd_ctx *c) {
    pending_event *ev = queue_event(c, RD_EVENT_TELEMETRY);
    if (!ev) return;
    for (size_t i = 0; i < c->nmeters && ev->n < MAX_EVENT_VALUES; i++) {
        rd_value v;
        int rc = read_meter(c, &c->meters[i], &v);
        if (rc == RD_E_TIMEOUT || rc == RD_E_COMM) break;
        if (rc == RD_OK) ev->vals[ev->n++] = v;
    }
}

static int drv_poll(rd_ctx *c, int timeout_ms, int meters_wanted) {
    if (!c) return RD_E_INVALID_ARG;
    int64_t now = civ_now_ms(), end = now + (timeout_ms > 0 ? timeout_ms : 0);
    if (meters_wanted && !c->meters_wanted) c->next_meters = 0; /* someone started watching */
    c->meters_wanted = meters_wanted;

    if (!civ_link_is_open(&c->link)) {
        if (now >= c->next_reconnect) {
            c->next_reconnect = now + RECONNECT_PERIOD;
            if (ensure_open(c) == RD_OK) c->next_fast = c->next_settings = c->next_meters = 0;
        }
    }
    if (civ_link_is_open(&c->link)) {
        if (c->link_state == LINK_OFFLINE) {
            /* Only knock until the radio answers again. */
            if (now >= c->next_reconnect) {
                c->next_reconnect = now + RECONNECT_PERIOD;
                cmd id = {{0x19, 0x00}, 2};
                uint8_t d[8];
                size_t n;
                if (civ_read(c, &id, d, &n) == RD_OK) c->next_fast = c->next_settings = c->next_meters = 0;
            }
        } else {
            if (now >= c->next_fast) {
                c->next_fast = now + FAST_PERIOD;
                poll_params(c, 1);
            }
            if (now >= c->next_meters && c->nmeters) {
                c->next_meters = now + (meters_wanted ? METERS_FAST : METERS_SLOW);
                if (c->link_state != LINK_OFFLINE) poll_meters(c);
            }
            if (now >= c->next_settings) {
                c->next_settings = now + SETTINGS_PERIOD;
                if (c->link_state != LINK_OFFLINE) poll_params(c, 0);
            }
        }
        /* Wait for announcements until the time is up. */
        char err[256];
        civ_frame f;
        for (;;) {
            int left = (int)(end - civ_now_ms());
            if (left <= 0 || !civ_link_is_open(&c->link)) break;
            int r = civ_link_recv(&c->link, left, &f, err, sizeof err);
            if (r < 0) {
                queue_link(c, LINK_OFFLINE);
                break;
            }
            if (r == 0) break;
            if (f.from == c->radio && f.to == 0x00) handle_unsolicited(c, &f);
            if (c->npending) break; /* report promptly */
        }
    } else {
        int left = (int)(end - civ_now_ms());
        if (left > 0) {
            struct timespec ts = {left / 1000, (long)(left % 1000) * 1000000L};
            nanosleep(&ts, NULL);
        }
    }
    flush_events(c);
    return RD_OK;
}

static const char *drv_last_error(rd_ctx *c) {
    return c ? c->err : "no driver instance";
}

static const rd_driver DRIVER = {
    sizeof(rd_driver), RD_ABI_VERSION, DRIVER_ID, DRIVER_VERSION,
    drv_open,          drv_close,      drv_describe, drv_get,
    drv_set,           drv_action,     drv_poll,     drv_last_error,
    free_mem,
};

RD_EXPORT const rd_driver *rd_get_driver(void) {
    return &DRIVER;
}
