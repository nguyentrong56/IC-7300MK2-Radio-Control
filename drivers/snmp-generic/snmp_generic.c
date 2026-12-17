/*
 * snmp-generic: radio driver for radios managed over SNMPv2c
 * (radio_driver.h, ABI v1).
 *
 * Everything model specific comes from the profile (drivers/profiles/...),
 * which the device manager passes in as JSON: the OID of each catalog key,
 * its syntax, code table and scale, the meters, the alarms the radio raises
 * itself, the actions, and the ranges and limits. This file implements SNMP
 * once, so a new SNMP radio needs a new profile and no code.
 *
 * SNMP has no "value changed" announcements here (traps would need the radio
 * to know where we are), so poll() reads the radio on a schedule, batching
 * many objects into each GetRequest. Each SetRequest carries one value, in
 * the order the host gave them, so a failure says exactly what was applied.
 */

#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <limits.h>
#include <math.h>
#include <netdb.h>
#include <poll.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#include "ber.h"
#include "json.h"
#include "radio_driver.h"

#define DRIVER_ID "snmp-generic"
#define DRIVER_VERSION "0.1.0"

#define MAX_PENDING 32
#define MAX_EVENT_VALUES 64
#define MAX_COMMUNITY 128

/* How often poll() reads things, in milliseconds. */
#define FAST_PERIOD 250      /* ptt, status.*                          */
#define SETTINGS_PERIOD 1000 /* everything else: there are no traps    */
#define METERS_FAST 250      /* while someone watches meters           */
#define METERS_SLOW 5000
#define RECONNECT_PERIOD 2000
#define OFFLINE_AFTER 3 /* consecutive failed exchanges, retries included */
#define BUSY_POLL_MS 200

typedef enum syntax { SYN_INTEGER, SYN_GAUGE, SYN_TRUTH } syntax;

typedef struct param {
    const char *key; /* points into the profile tree */
    snmp_oid oid;
    syntax syn;
    rd_type type;
    const json *codes;
    int codes_numeric;
    double scale; /* 0: none */
    int writable;
    int fast;
    int have;
    rd_value cached;
} param;

typedef struct meter {
    const char *key;
    snmp_oid oid;
    double scale;
} meter;

typedef struct radio_alarm {
    char key[64]; /* "alarm.<CODE>" */
    snmp_oid oid;
    int have, active;
} radio_alarm;

typedef struct pending_event {
    rd_event_kind kind;
    size_t n;
    rd_value vals[MAX_EVENT_VALUES];
} pending_event;

typedef enum link_state { LINK_UNKNOWN, LINK_ONLINE, LINK_DEGRADED, LINK_OFFLINE } link_state;

/* What one batched GetRequest is for: a param, a meter or an alarm. */
typedef struct target {
    param *p;
    meter *m;
    radio_alarm *a;
} target;

struct rd_ctx {
    rd_host host;
    json *config;
    const json *profile;

    char hostname[256], port[16];
    char read_community[MAX_COMMUNITY], write_community[MAX_COMMUNITY];
    int fd;
    int timeout_ms, retries, max_varbinds;
    int32_t next_id;
    snmp_oid identify_oid, identify_expect;
    int has_identify;

    param *params;
    size_t nparams;
    meter *meters;
    size_t nmeters;
    radio_alarm *alarms;
    size_t nalarms;

    link_state link_state;
    int failures;
    int64_t next_fast, next_settings, next_meters, next_reconnect;
    int meters_wanted;

    snmp_pdu req, resp; /* big: kept here, not on the stack */
    uint8_t buf[SNMP_MAX_MSG];

    pending_event pending[MAX_PENDING];
    size_t npending;

    char err[512];
};

static const char *LINK_NAMES[] = {"", "ONLINE", "DEGRADED", "OFFLINE"};

/* ------------------------------------------------------------- helpers */

static int64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void sleep_ms(int ms) {
    if (ms <= 0) return;
    struct timespec ts = {ms / 1000, (long)(ms % 1000) * 1000000L};
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR) {
    }
}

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

static int is_number_string(const char *s) {
    if (!s || !*s) return 0;
    if (*s == '-') s++;
    if (!*s) return 0;
    for (; *s; s++)
        if (*s < '0' || *s > '9') return 0;
    return 1;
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

static const char *type_name(rd_type t) {
    switch (t) {
    case RD_TYPE_INT: return "int";
    case RD_TYPE_REAL: return "real";
    case RD_TYPE_BOOL: return "bool";
    case RD_TYPE_ENUM: return "enum";
    default: return "string";
    }
}

static param *find_param(rd_ctx *c, const char *key) {
    for (size_t i = 0; i < c->nparams; i++)
        if (!strcmp(c->params[i].key, key)) return &c->params[i];
    return NULL;
}

static meter *find_meter(rd_ctx *c, const char *key) {
    for (size_t i = 0; i < c->nmeters; i++)
        if (!strcmp(c->meters[i].key, key)) return &c->meters[i];
    return NULL;
}

/* Copies a JSON string or number (communities may be either) into dst. */
static int copy_setting(const json *j, char *dst, size_t cap) {
    if (!j || j->type == JSON_NULL) return 0; /* "${UNSET_VAR}" in the config: absent */
    if (j->type == JSON_STRING) {
        if (strlen(j->str) >= cap) return -1;
        strcpy(dst, j->str);
        return 1;
    }
    if (j->type == JSON_NUMBER) {
        snprintf(dst, cap, "%.0f", j->num);
        return 1;
    }
    return -1;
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

static void observe(rd_ctx *c, param *p, const rd_value *v, pending_event **ev) {
    int changed = p->have && !values_equal(&p->cached, v);
    p->cached = *v;
    p->cached.key = p->key;
    p->have = 1;
    if (!changed || !ev) return;
    if (!*ev) *ev = queue_event(c, RD_EVENT_STATE);
    if (*ev && (*ev)->n < MAX_EVENT_VALUES) (*ev)->vals[(*ev)->n++] = p->cached;
}

static void observe_alarm(rd_ctx *c, radio_alarm *a, int active) {
    if (a->have && a->active == active) return;
    int first = !a->have;
    a->have = 1;
    a->active = active;
    if (first && !active) return; /* nothing to clear */
    pending_event *e = queue_event(c, RD_EVENT_ALARM);
    if (!e) return;
    e->vals[0].key = a->key;
    e->vals[0].type = RD_TYPE_BOOL;
    e->vals[0].v.b = active;
    e->n = 1;
}

static void flush_events(rd_ctx *c) {
    /* Callbacks may only happen inside poll/set/action: those call this. */
    for (size_t i = 0; i < c->npending; i++) {
        pending_event *e = &c->pending[i];
        if (e->n && c->host.on_event) c->host.on_event(c->host.user, e->kind, e->vals, e->n);
    }
    c->npending = 0;
}

/* ------------------------------------------------------------- transport */

static void close_socket(rd_ctx *c) {
    if (c->fd >= 0) close(c->fd);
    c->fd = -1;
}

static int ensure_socket(rd_ctx *c) {
    if (c->fd >= 0) return RD_OK;
    struct addrinfo hints, *res = NULL;
    memset(&hints, 0, sizeof hints);
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_DGRAM;
    int gai = getaddrinfo(c->hostname, c->port, &hints, &res);
    if (gai != 0) return set_err(c, RD_E_COMM, "cannot resolve %s: %s", c->hostname, gai_strerror(gai));
    int fd = -1;
    for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
        fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
        if (fd < 0) continue;
        /* connect() a UDP socket: the kernel then drops datagrams from anyone else. */
        if (connect(fd, ai->ai_addr, ai->ai_addrlen) == 0) break;
        close(fd);
        fd = -1;
    }
    freeaddrinfo(res);
    if (fd < 0) return set_err(c, RD_E_COMM, "cannot open a UDP socket to %s:%s: %s", c->hostname, c->port, strerror(errno));
    c->fd = fd;
    return RD_OK;
}

static void note_success(rd_ctx *c) {
    c->failures = 0;
    queue_link(c, LINK_ONLINE);
}

static void note_failure(rd_ctx *c) {
    c->failures++;
    queue_link(c, c->failures >= OFFLINE_AFTER ? LINK_OFFLINE : LINK_DEGRADED);
}

/*
 * Sends c->req and waits for the matching Response in c->resp, retrying
 * on silence. Returns RD_OK (the response may still carry an error-status),
 * RD_E_TIMEOUT or RD_E_COMM.
 */
static int transact(rd_ctx *c, const char *community) {
    int rc = ensure_socket(c);
    if (rc != RD_OK) {
        note_failure(c);
        return rc;
    }
    c->req.request_id = c->next_id;
    c->next_id = c->next_id == INT32_MAX ? 1 : c->next_id + 1;
    int len = snmp_encode(community, &c->req, c->buf, sizeof c->buf);
    if (len < 0) return set_err(c, RD_E_INTERNAL, "request does not encode");
    for (int attempt = 0; attempt <= c->retries; attempt++) {
        /* buf is reused for answers: encode again on retries. */
        if (attempt && (len = snmp_encode(community, &c->req, c->buf, sizeof c->buf)) < 0)
            return set_err(c, RD_E_INTERNAL, "request does not encode");
        if (send(c->fd, c->buf, (size_t)len, 0) < 0 && errno != ECONNREFUSED) {
            set_err(c, RD_E_COMM, "send: %s", strerror(errno));
            close_socket(c);
            note_failure(c);
            return RD_E_COMM;
        }
        int64_t deadline = now_ms() + c->timeout_ms;
        for (;;) {
            int left = (int)(deadline - now_ms());
            if (left <= 0) break;
            struct pollfd pfd = {c->fd, POLLIN, 0};
            int pr = poll(&pfd, 1, left);
            if (pr < 0 && errno == EINTR) continue;
            if (pr <= 0) break;
            ssize_t n = recv(c->fd, c->buf, sizeof c->buf, 0);
            if (n < 0) {
                /* ICMP port unreachable comes back as ECONNREFUSED: nobody listens. */
                if (errno == ECONNREFUSED) {
                    sleep_ms(left < 50 ? left : 50);
                    break;
                }
                if (errno == EINTR || errno == EAGAIN) continue;
                set_err(c, RD_E_COMM, "recv: %s", strerror(errno));
                close_socket(c);
                note_failure(c);
                return RD_E_COMM;
            }
            char why[128];
            if (snmp_decode(c->buf, (size_t)n, &c->resp, NULL, 0, why, sizeof why) != 0) {
                log_msg(c, RD_LOG_DEBUG, "ignored a datagram: %s", why);
                continue;
            }
            if (c->resp.type != SNMP_PDU_RESPONSE || c->resp.request_id != c->req.request_id)
                continue; /* a late answer to an earlier attempt */
            note_success(c);
            return RD_OK;
        }
    }
    note_failure(c);
    return set_err(c, RD_E_TIMEOUT, "no answer from %s:%s", c->hostname, c->port);
}

static int status_to_rd(int status) {
    switch (status) {
    case SNMP_ERR_NONE: return RD_OK;
    case SNMP_ERR_NO_SUCH_NAME:
    case SNMP_ERR_NO_CREATION: return RD_E_UNSUPPORTED;
    case SNMP_ERR_READ_ONLY:
    case SNMP_ERR_NO_ACCESS:
    case SNMP_ERR_NOT_WRITABLE:
    case SNMP_ERR_AUTHORIZATION: return RD_E_READ_ONLY;
    case SNMP_ERR_WRONG_TYPE:
    case SNMP_ERR_WRONG_LENGTH:
    case SNMP_ERR_WRONG_ENCODING: return RD_E_WRONG_TYPE;
    case SNMP_ERR_BAD_VALUE:
    case SNMP_ERR_WRONG_VALUE: return RD_E_RANGE;
    case SNMP_ERR_RESOURCE_UNAVAILABLE: return RD_E_BUSY;
    default: return RD_E_REJECTED; /* genErr, inconsistentValue, commitFailed ... */
    }
}

/* ------------------------------------------------------------- conversions */

/* Turns a value the radio sent into the catalog value of p. */
static int decode_param(rd_ctx *c, const param *p, const snmp_value *sv, rd_value *out) {
    if (sv->tag == SNMP_NO_SUCH_OBJECT || sv->tag == SNMP_NO_SUCH_INSTANCE || sv->tag == SNMP_END_OF_MIB_VIEW)
        return set_err(c, RD_E_UNSUPPORTED, "%s: the radio has no such object", p->key);
    int64_t raw;
    if (sv->tag == SNMP_INTEGER) raw = sv->i;
    else if (sv->tag == SNMP_GAUGE32 || sv->tag == SNMP_COUNTER32 || sv->tag == SNMP_TIMETICKS) raw = (int64_t)sv->u;
    else return set_err(c, RD_E_COMM, "%s: the radio sent a value of BER type 0x%02X", p->key, sv->tag);
    out->key = p->key;
    out->type = p->type;
    if (p->syn == SYN_TRUTH) {
        if (raw != 1 && raw != 2) return set_err(c, RD_E_COMM, "%s: %lld is not a TruthValue", p->key, (long long)raw);
        out->v.b = raw == 1;
        return RD_OK;
    }
    if (p->codes) {
        for (const json *k = p->codes->child; k; k = k->next) {
            if (json_int(k, INT64_MIN, INT32_MIN, INT32_MAX) != raw) continue;
            if (p->codes_numeric) out->v.i = strtoll(k->key, NULL, 10);
            else out->v.s = k->key;
            return RD_OK;
        }
        return set_err(c, RD_E_COMM, "%s: the radio sent %lld, which is not in the profile's codes", p->key, (long long)raw);
    }
    if (p->type == RD_TYPE_REAL) out->v.r = (double)raw / p->scale;
    else out->v.i = raw;
    return RD_OK;
}

/* Turns a catalog value into what the radio takes. */
static int encode_param(rd_ctx *c, const param *p, const rd_value *v, snmp_value *out) {
    if (v->type != p->type)
        return set_err(c, RD_E_WRONG_TYPE, "%s takes %s, not %s", p->key, type_name(p->type), type_name(v->type));
    memset(out, 0, sizeof *out);
    int64_t raw = 0;
    if (p->syn == SYN_TRUTH) {
        raw = v->v.b ? 1 : 2;
    } else if (p->codes) {
        const json *code = NULL;
        char num[32];
        const char *name = v->v.s;
        if (p->codes_numeric) {
            snprintf(num, sizeof num, "%lld", (long long)v->v.i);
            name = num;
        }
        if (name) code = json_get(p->codes, name);
        if (!code) return set_err(c, RD_E_RANGE, "%s: %s is not a value this radio has", p->key, name ? name : "(null)");
        raw = json_int(code, 0, INT32_MIN, INT32_MAX);
    } else if (p->type == RD_TYPE_REAL) {
        if (!isfinite(v->v.r)) return set_err(c, RD_E_RANGE, "%s: not a number", p->key);
        double r = round(v->v.r * p->scale);
        if (r < -2147483648.0 || r > 4294967295.0) return set_err(c, RD_E_RANGE, "%s: %g is out of range", p->key, v->v.r);
        raw = (int64_t)r;
    } else {
        raw = v->v.i;
    }
    if (p->syn == SYN_GAUGE) {
        if (raw < 0 || raw > 0xFFFFFFFFll) return set_err(c, RD_E_RANGE, "%s: %lld does not fit Gauge32", p->key, (long long)raw);
        out->tag = SNMP_GAUGE32;
        out->u = (uint64_t)raw;
    } else {
        if (raw < INT32_MIN || raw > INT32_MAX) return set_err(c, RD_E_RANGE, "%s: %lld does not fit Integer32", p->key, (long long)raw);
        out->tag = SNMP_INTEGER;
        out->i = raw;
    }
    return RD_OK;
}

static int number_of(const snmp_value *sv, double *out) {
    if (sv->tag == SNMP_INTEGER) *out = (double)sv->i;
    else if (sv->tag == SNMP_GAUGE32 || sv->tag == SNMP_COUNTER32 || sv->tag == SNMP_TIMETICKS || sv->tag == SNMP_COUNTER64)
        *out = (double)sv->u;
    else return -1;
    return 0;
}

/* ------------------------------------------------------------- batched reads */

/*
 * Reads every target in as few GetRequests as max_varbinds allows. Each
 * target's decoded value goes to vals[i] (params and meters) or straight
 * to the alarm, and st[i] says whether that worked (RD_OK or an rd_status).
 * Returns the first exchange failure, which stops the reading.
 */
static int read_targets(rd_ctx *c, target *t, size_t n, rd_value *vals, int *st) {
    for (size_t start = 0; start < n; start += (size_t)c->max_varbinds) {
        size_t k = n - start < (size_t)c->max_varbinds ? n - start : (size_t)c->max_varbinds;
        memset(&c->req, 0, sizeof c->req);
        c->req.type = SNMP_PDU_GET;
        c->req.n = k;
        for (size_t i = 0; i < k; i++) {
            target *x = &t[start + i];
            c->req.vb[i].name = x->p ? x->p->oid : x->m ? x->m->oid : x->a->oid;
        }
        int rc = transact(c, c->read_community);
        if (rc != RD_OK) return rc;
        if (c->resp.error_status != SNMP_ERR_NONE)
            return set_err(c, status_to_rd(c->resp.error_status), "the radio answered %s", snmp_error_name(c->resp.error_status));
        if (c->resp.n != k) return set_err(c, RD_E_COMM, "the radio answered %zu values for %zu", c->resp.n, k);
        for (size_t i = 0; i < k; i++) {
            target *x = &t[start + i];
            snmp_varbind *vb = &c->resp.vb[i];
            int *ok = &st[start + i];
            *ok = set_err(c, RD_E_COMM, "%s: the radio's answer could not be read", x->p ? x->p->key : x->m ? x->m->key : x->a->key);
            if (!snmp_oid_equal(&vb->name, &c->req.vb[i].name)) return set_err(c, RD_E_COMM, "the radio answered for another object");
            if (x->p) {
                *ok = decode_param(c, x->p, &vb->value, &vals[start + i]);
                if (*ok != RD_OK) log_msg(c, RD_LOG_WARN, "%s", c->err);
            } else if (x->m) {
                double d;
                if (number_of(&vb->value, &d) == 0) {
                    vals[start + i] = (rd_value){x->m->key, RD_TYPE_REAL, {.r = d / x->m->scale}};
                    *ok = RD_OK;
                }
            } else {
                double d;
                if (number_of(&vb->value, &d) == 0) {
                    observe_alarm(c, x->a, d == 1);
                    *ok = RD_OK;
                }
            }
        }
    }
    return RD_OK;
}

/* ------------------------------------------------------------- profile */

static int parse_oid_field(rd_ctx *c, const json *e, const char *what, snmp_oid *out) {
    const char *s = json_str(json_get(e, "oid"), NULL);
    if (!s || snmp_oid_parse(s, out) != 0) return set_err(c, RD_E_INVALID_ARG, "%s: missing or bad oid", what);
    return RD_OK;
}

static int load_profile(rd_ctx *c) {
    const json *pr = c->profile;
    int can_write = c->write_community[0] != 0;

    const json *params = json_get(pr, "params");
    size_t n = json_len(params);
    c->params = calloc(n ? n : 1, sizeof *c->params);
    if (!c->params) return set_err(c, RD_E_NOMEM, "out of memory");
    for (const json *e = params ? params->child : NULL; e; e = e->next) {
        param *p = &c->params[c->nparams];
        p->key = e->key;
        int rc = parse_oid_field(c, e, p->key, &p->oid);
        if (rc != RD_OK) return rc;
        const char *syn = json_str(json_get(e, "syntax"), "integer");
        if (!strcmp(syn, "integer")) p->syn = SYN_INTEGER;
        else if (!strcmp(syn, "gauge32")) p->syn = SYN_GAUGE;
        else if (!strcmp(syn, "truth")) p->syn = SYN_TRUTH;
        else return set_err(c, RD_E_INVALID_ARG, "%s: unknown syntax \"%s\"", p->key, syn);
        p->codes = json_get(e, "codes");
        if (p->codes && (p->codes->type != JSON_OBJECT || !p->codes->child))
            return set_err(c, RD_E_INVALID_ARG, "%s: codes must be a table", p->key);
        p->codes_numeric = p->codes != NULL;
        for (const json *k = p->codes ? p->codes->child : NULL; k; k = k->next) {
            if (!is_number_string(k->key)) p->codes_numeric = 0;
            if (json_int(k, INT64_MIN, INT32_MIN, INT32_MAX) == INT64_MIN || json_num(k, 0.5) != floor(json_num(k, 0.5)))
                return set_err(c, RD_E_INVALID_ARG, "%s: code %s is not a 32-bit integer", p->key, k->key);
        }
        const json *scale = json_get(e, "scale");
        p->scale = json_num(scale, 0);
        if (scale && !(p->scale > 0)) return set_err(c, RD_E_INVALID_ARG, "%s: scale must be positive", p->key);
        if (p->syn == SYN_TRUTH) p->type = RD_TYPE_BOOL;
        else if (p->codes) p->type = p->codes_numeric ? RD_TYPE_INT : RD_TYPE_ENUM;
        else if (scale) p->type = RD_TYPE_REAL;
        else p->type = RD_TYPE_INT;
        if ((p->codes || p->syn == SYN_TRUTH) && scale) return set_err(c, RD_E_INVALID_ARG, "%s: scale does not go with codes or truth", p->key);
        p->writable = can_write && strcmp(json_str(json_get(e, "access"), "read-write"), "read-only") != 0;
        p->fast = !strcmp(p->key, "ptt") || !strncmp(p->key, "status.", 7);
        c->nparams++;
    }

    const json *meters = json_get(pr, "meters");
    n = json_len(meters);
    c->meters = calloc(n ? n : 1, sizeof *c->meters);
    if (!c->meters) return set_err(c, RD_E_NOMEM, "out of memory");
    for (const json *e = meters ? meters->child : NULL; e; e = e->next) {
        meter *m = &c->meters[c->nmeters];
        m->key = e->key;
        int rc = parse_oid_field(c, e, m->key, &m->oid);
        if (rc != RD_OK) return rc;
        m->scale = json_num(json_get(e, "scale"), 1);
        if (!(m->scale > 0)) return set_err(c, RD_E_INVALID_ARG, "%s: scale must be positive", m->key);
        c->nmeters++;
    }

    const json *alarms = json_get(pr, "alarms");
    n = json_len(alarms);
    c->alarms = calloc(n ? n : 1, sizeof *c->alarms);
    if (!c->alarms) return set_err(c, RD_E_NOMEM, "out of memory");
    for (const json *e = alarms ? alarms->child : NULL; e; e = e->next) {
        radio_alarm *a = &c->alarms[c->nalarms];
        if (strlen(e->key) > sizeof a->key - 7) return set_err(c, RD_E_INVALID_ARG, "alarm code %s is too long", e->key);
        snprintf(a->key, sizeof a->key, "alarm.%s", e->key);
        int rc = parse_oid_field(c, e, a->key, &a->oid);
        if (rc != RD_OK) return rc;
        c->nalarms++;
    }

    const json *actions = json_get(pr, "actions");
    for (const json *e = actions ? actions->child : NULL; e; e = e->next) {
        snmp_oid o;
        int rc = parse_oid_field(c, json_get(e, "set"), e->key, &o);
        if (rc != RD_OK) return rc;
        const json *busy = json_get(e, "busy_until");
        if (busy && (rc = parse_oid_field(c, busy, e->key, &o)) != RD_OK) return rc;
    }

    const json *id = json_path(pr, "snmp", "identify", NULL);
    if (id) {
        if (snmp_oid_parse(json_str(json_get(id, "oid"), ""), &c->identify_oid) != 0 ||
            snmp_oid_parse(json_str(json_get(id, "expect"), ""), &c->identify_expect) != 0)
            return set_err(c, RD_E_INVALID_ARG, "snmp.identify needs oid and expect");
        c->has_identify = 1;
    }
    return RD_OK;
}

/* Checks the radio is the model the profile is for. Logs; never fails. */
static void identify(rd_ctx *c) {
    if (!c->has_identify) return;
    memset(&c->req, 0, sizeof c->req);
    c->req.type = SNMP_PDU_GET;
    c->req.n = 1;
    c->req.vb[0].name = c->identify_oid;
    if (transact(c, c->read_community) != RD_OK || c->resp.n != 1) return;
    const snmp_value *v = &c->resp.vb[0].value;
    if (v->tag != SNMP_OID || !snmp_oid_equal(&v->oid, &c->identify_expect)) {
        char got[256] = "(not an OID)", want[256];
        if (v->tag == SNMP_OID) snmp_oid_format(&v->oid, got, sizeof got);
        snmp_oid_format(&c->identify_expect, want, sizeof want);
        log_msg(c, RD_LOG_WARN, "the radio identifies as %s, the profile expects %s: is this the right profile?", got, want);
    }
}

/* ------------------------------------------------------------- the ABI */

static void drv_close(rd_ctx *c);

static int drv_open(const rd_host *host, const char *config_json, rd_ctx **out) {
    if (!host || !out || !config_json) return RD_E_INVALID_ARG;
    *out = NULL;
    rd_ctx *c = calloc(1, sizeof *c);
    if (!c) return RD_E_NOMEM;
    memcpy(&c->host, host, host->struct_size < sizeof c->host ? host->struct_size : sizeof c->host);
    c->fd = -1;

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
        log_msg(c, RD_LOG_ERROR, "profile is for driver \"%s\", not " DRIVER_ID, json_str(json_get(c->profile, "driver"), "?"));
        drv_close(c);
        return RD_E_INVALID_ARG;
    }
    const json *snmp = json_get(c->profile, "snmp");
    const char *version = json_str(json_get(snmp, "version"), "2c");
    const char *transport = json_str(json_get(conn, "transport"), "udp");
    const char *hostname = json_str(json_get(conn, "host"), NULL);
    /* A bad port is an error, not a reason to quietly use the default. */
    const json *port_j = json_get(conn, "port") ? json_get(conn, "port") : json_get(snmp, "port");
    long long port = port_j ? json_int(port_j, 0, 1, 65535) : 161;
    const char *problem = NULL;
    if (strcmp(version, "2c") != 0) problem = "the profile asks for an SNMP version other than 2c";
    else if (strcmp(transport, "udp") != 0) problem = "connection.transport must be \"udp\"";
    else if (!hostname || !*hostname || strlen(hostname) >= sizeof c->hostname) problem = "connection.host is missing";
    else if (!(port >= 1 && port <= 65535)) problem = "connection.port is out of range";
    else if (copy_setting(json_get(conn, "read_community"), c->read_community, sizeof c->read_community) < 0 ||
             copy_setting(json_get(conn, "write_community"), c->write_community, sizeof c->write_community) < 0)
        problem = "communities must be strings of fewer than 128 characters";
    else if (!c->read_community[0] && !c->write_community[0]) problem = "connection.read_community is missing";
    if (problem) {
        log_msg(c, RD_LOG_ERROR, "%s", problem);
        drv_close(c);
        return RD_E_INVALID_ARG;
    }
    strcpy(c->hostname, hostname);
    snprintf(c->port, sizeof c->port, "%lld", port);
    /* A write community may also read. */
    if (!c->read_community[0]) strcpy(c->read_community, c->write_community);
    c->timeout_ms = (int)json_int(json_get(conn, "timeout_ms"), json_int(json_get(snmp, "timeout_ms"), 400, 0, 100000), 0, 100000);
    c->retries = (int)json_int(json_get(conn, "retries"), json_int(json_get(snmp, "retries"), 1, 0, 100), 0, 100);
    c->max_varbinds = (int)json_int(json_get(snmp, "max_varbinds"), 24, 0, 1000);
    if (c->timeout_ms < 10) c->timeout_ms = 10;
    if (c->timeout_ms > 10000) c->timeout_ms = 10000;
    if (c->retries < 0) c->retries = 0;
    if (c->retries > 5) c->retries = 5;
    if (c->max_varbinds < 1) c->max_varbinds = 1;
    if (c->max_varbinds > SNMP_MAX_VARBINDS) c->max_varbinds = SNMP_MAX_VARBINDS;
    /* Request ids start somewhere hard to guess, so stray answers do not match. */
    c->next_id = (int32_t)(((uint32_t)now_ms() ^ (uint32_t)(uintptr_t)c ^ (uint32_t)getpid()) & 0x3FFFFFFF) + 1;

    int rc = load_profile(c);
    if (rc != RD_OK) {
        log_msg(c, RD_LOG_ERROR, "%s", c->err);
        drv_close(c);
        return rc;
    }
    if (!c->write_community[0]) log_msg(c, RD_LOG_WARN, "no write community: the radio is read-only");
    if (ensure_socket(c) == RD_OK) identify(c);
    *out = c;
    return RD_OK;
}

static void drv_close(rd_ctx *c) {
    if (!c) return;
    close_socket(c);
    free(c->params);
    free(c->meters);
    free(c->alarms);
    json_free(c->config);
    /* Communities are secrets: do not leave them in freed memory. */
    volatile char *p = c->read_community;
    for (size_t i = 0; i < sizeof c->read_community; i++) p[i] = 0;
    p = c->write_community;
    for (size_t i = 0; i < sizeof c->write_community; i++) p[i] = 0;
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
    sb_fmt(&b, "{\"catalog_version\":%d,\"identity\":{\"vendor\":", (int)json_int(json_get(pr, "catalog_version"), 1, 0, 1000000));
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
        for (const json *l = lim ? lim->child : NULL; l; l = l->next) {
            sb_raw(&b, ",");
            sb_str(&b, l->key);
            sb_raw(&b, ":");
            sb_json(&b, l);
        }
        if (p->type == RD_TYPE_ENUM) {
            sb_raw(&b, ",\"values\":[");
            for (const json *k = p->codes->child; k; k = k->next) {
                if (k != p->codes->child) sb_raw(&b, ",");
                sb_str(&b, k->key);
            }
            sb_raw(&b, "]");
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
    int first = 1;
    for (const json *a = actions ? actions->child : NULL; a; a = a->next) {
        if (!c->write_community[0]) break; /* every action writes */
        if (!first) sb_raw(&b, ",");
        sb_str(&b, a->key);
        first = 0;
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

static int drv_get(rd_ctx *c, const char *const *keys, size_t n, rd_value *out) {
    if (!c || (!keys && n) || (!out && n)) return RD_E_INVALID_ARG;
    if (n == 0) return RD_OK;
    target *t = calloc(n, sizeof *t);
    int *ok = calloc(n, sizeof *ok);
    if (!t || !ok) {
        free(t);
        free(ok);
        return set_err(c, RD_E_NOMEM, "out of memory");
    }
    int rc = RD_OK;
    for (size_t i = 0; i < n && rc == RD_OK; i++) {
        if (!keys[i]) rc = set_err(c, RD_E_INVALID_ARG, "key %zu is NULL", i);
        else if ((t[i].p = find_param(c, keys[i])) == NULL && (t[i].m = find_meter(c, keys[i])) == NULL)
            rc = set_err(c, RD_E_UNSUPPORTED, "%s is not supported by this radio", keys[i]);
    }
    if (rc == RD_OK) rc = read_targets(c, t, n, out, ok);
    for (size_t i = 0; i < n && rc == RD_OK; i++) {
        if (ok[i] != RD_OK) {
            rc = ok[i];
            set_err(c, rc, "%s: %s", keys[i], rc == RD_E_UNSUPPORTED ? "the radio has no such object" : "the radio's answer could not be read");
            break;
        }
        if (t[i].p) observe(c, t[i].p, &out[i], NULL);
        out[i].key = keys[i];
    }
    free(t);
    free(ok);
    flush_events(c);
    return rc;
}

static int set_one(rd_ctx *c, const char *community, const snmp_oid *oid, const snmp_value *v, const char *what) {
    memset(&c->req, 0, sizeof c->req);
    c->req.type = SNMP_PDU_SET;
    c->req.n = 1;
    c->req.vb[0].name = *oid;
    c->req.vb[0].value = *v;
    int rc = transact(c, community);
    if (rc != RD_OK) return rc;
    if (c->resp.error_status != SNMP_ERR_NONE)
        return set_err(c, status_to_rd(c->resp.error_status), "%s: the radio refused it (%s)", what, snmp_error_name(c->resp.error_status));
    return RD_OK;
}

static int drv_set(rd_ctx *c, const rd_value *vals, size_t n, size_t *n_applied) {
    if (n_applied) *n_applied = 0;
    if (!c || (!vals && n)) return RD_E_INVALID_ARG;
    int rc = RD_OK;
    for (size_t i = 0; i < n; i++) {
        param *p = vals[i].key ? find_param(c, vals[i].key) : NULL;
        if (!p) {
            rc = set_err(c, RD_E_UNSUPPORTED, "%s is not supported by this radio", vals[i].key ? vals[i].key : "(null)");
            break;
        }
        if (!p->writable) {
            rc = set_err(c, RD_E_READ_ONLY, c->write_community[0] ? "%s is read-only" : "%s: no write community is configured", p->key);
            break;
        }
        snmp_value sv;
        if ((rc = encode_param(c, p, &vals[i], &sv)) != RD_OK) break;
        if ((rc = set_one(c, c->write_community, &p->oid, &sv, p->key)) != RD_OK) break;
        /* Remember it, with enum names pointing into the profile: the
           caller's strings are gone after this call. */
        rd_value kept = vals[i];
        if (p->type == RD_TYPE_ENUM) kept.v.s = json_get(p->codes, vals[i].v.s)->key;
        observe(c, p, &kept, NULL);
        if (n_applied) *n_applied = i + 1;
    }
    flush_events(c);
    return rc;
}

static int drv_action(rd_ctx *c, const char *name, const char *args_json, char **result_json) {
    if (result_json) *result_json = NULL;
    if (!c || !name) return RD_E_INVALID_ARG;
    const json *a = json_get(json_get(c->profile, "actions"), name);
    if (!a) return set_err(c, RD_E_UNSUPPORTED, "%s is not supported by this radio", name);
    if (!c->write_community[0]) return set_err(c, RD_E_READ_ONLY, "%s: no write community is configured", name);
    const json *set = json_get(a, "set");
    snmp_oid oid;
    snmp_oid_parse(json_str(json_get(set, "oid"), ""), &oid); /* checked at open */
    snmp_value v;
    memset(&v, 0, sizeof v);
    if (!strcmp(json_str(json_get(set, "syntax"), "integer"), "gauge32")) {
        v.tag = SNMP_GAUGE32;
        v.u = (uint64_t)json_int(json_get(set, "value"), 1, 0, UINT32_MAX);
    } else {
        v.tag = SNMP_INTEGER;
        v.i = json_int(json_get(set, "value"), 1, INT32_MIN, INT32_MAX);
    }
    int rc = set_one(c, c->write_community, &oid, &v, name);
    const json *busy = json_get(a, "busy_until");
    if (rc == RD_OK && busy) {
        snmp_oid boid;
        snmp_oid_parse(json_str(json_get(busy, "oid"), ""), &boid);
        double busy_value = json_num(json_get(busy, "while"), 0);
        const json *fail_j = json_get(busy, "fail");
        int64_t deadline = now_ms() + json_int(json_get(a, "timeout_ms"), 5000, 0, 600000);
        for (;;) {
            sleep_ms(BUSY_POLL_MS);
            memset(&c->req, 0, sizeof c->req);
            c->req.type = SNMP_PDU_GET;
            c->req.n = 1;
            c->req.vb[0].name = boid;
            rc = transact(c, c->read_community);
            double d;
            if (rc == RD_OK && (c->resp.n != 1 || number_of(&c->resp.vb[0].value, &d) != 0))
                rc = set_err(c, RD_E_COMM, "%s: unreadable progress", name);
            if (rc != RD_OK) break;
            if (d != busy_value) {
                if (fail_j && d == json_num(fail_j, -1)) rc = set_err(c, RD_E_REJECTED, "%s failed on the radio", name);
                break;
            }
            if (now_ms() >= deadline) {
                rc = set_err(c, RD_E_TIMEOUT, "%s did not finish in time", name);
                break;
            }
        }
    }
    (void)args_json;
    flush_events(c);
    return rc;
}

/* ------------------------------------------------------------- polling */

static void poll_params(rd_ctx *c, int fast) {
    target t[256];
    rd_value v[256];
    int ok[256];
    param *ps[256];
    size_t n = 0;
    for (size_t i = 0; i < c->nparams && n < 256; i++) {
        param *p = &c->params[i];
        if (p->fast != fast) continue;
        t[n] = (target){p, NULL, NULL};
        ps[n++] = p;
    }
    /* Alarms ride along with the settings. */
    for (size_t i = 0; !fast && i < c->nalarms && n < 256; i++) {
        t[n] = (target){NULL, NULL, &c->alarms[i]};
        ps[n++] = NULL;
    }
    if (!n || read_targets(c, t, n, v, ok) != RD_OK) return;
    pending_event *ev = NULL;
    for (size_t i = 0; i < n; i++)
        if (ps[i] && ok[i] == RD_OK) observe(c, ps[i], &v[i], &ev);
}

static void poll_meters(rd_ctx *c) {
    target t[MAX_EVENT_VALUES];
    rd_value v[MAX_EVENT_VALUES];
    int ok[MAX_EVENT_VALUES];
    size_t n = c->nmeters < MAX_EVENT_VALUES ? c->nmeters : MAX_EVENT_VALUES;
    for (size_t i = 0; i < n; i++) t[i] = (target){NULL, &c->meters[i], NULL};
    if (read_targets(c, t, n, v, ok) != RD_OK) return;
    pending_event *ev = queue_event(c, RD_EVENT_TELEMETRY);
    if (!ev) return;
    for (size_t i = 0; i < n; i++)
        if (ok[i] == RD_OK) ev->vals[ev->n++] = v[i];
}

static int drv_poll(rd_ctx *c, int timeout_ms, int meters_wanted) {
    if (!c) return RD_E_INVALID_ARG;
    int64_t end = now_ms() + (timeout_ms > 0 ? timeout_ms : 0);
    if (meters_wanted && !c->meters_wanted) c->next_meters = 0; /* someone started watching */
    c->meters_wanted = meters_wanted;
    for (;;) {
        int64_t now = now_ms();
        if (c->link_state == LINK_OFFLINE || c->fd < 0) {
            /* Only knock until the radio answers again. */
            if (now >= c->next_reconnect) {
                c->next_reconnect = now + RECONNECT_PERIOD;
                c->failures = OFFLINE_AFTER - 1; /* one more silence keeps it offline */
                memset(&c->req, 0, sizeof c->req);
                c->req.type = SNMP_PDU_GET;
                c->req.n = 1;
                snmp_oid_parse("1.3.6.1.2.1.1.3.0", &c->req.vb[0].name); /* sysUpTime.0 */
                if (transact(c, c->read_community) == RD_OK) c->next_fast = c->next_settings = c->next_meters = 0;
            }
        } else {
            if (now >= c->next_fast) {
                c->next_fast = now + FAST_PERIOD;
                poll_params(c, 1);
            }
            if (c->link_state != LINK_OFFLINE && now >= c->next_settings) {
                c->next_settings = now + SETTINGS_PERIOD;
                poll_params(c, 0);
            }
            if (c->link_state != LINK_OFFLINE && c->nmeters && now >= c->next_meters) {
                c->next_meters = now + (meters_wanted ? METERS_FAST : METERS_SLOW);
                poll_meters(c);
            }
        }
        if (c->npending) break; /* report promptly */
        now = now_ms();
        if (now >= end) break;
        int64_t next = end;
        if (c->link_state == LINK_OFFLINE || c->fd < 0) {
            if (c->next_reconnect < next) next = c->next_reconnect;
        } else {
            if (c->next_fast < next) next = c->next_fast;
            if (c->next_settings < next) next = c->next_settings;
            if (c->nmeters && c->next_meters < next) next = c->next_meters;
        }
        sleep_ms((int)(next - now));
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
