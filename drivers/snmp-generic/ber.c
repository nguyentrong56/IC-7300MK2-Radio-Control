#define _POSIX_C_SOURCE 200809L

#include "ber.h"

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ------------------------------------------------------------- OIDs */

int snmp_oid_parse(const char *s, snmp_oid *out) {
    if (!s || !out) return -1;
    out->n = 0;
    if (*s == '.') s++;
    if (!*s) return -1;
    while (*s) {
        if (*s < '0' || *s > '9' || out->n >= SNMP_MAX_ARCS) return -1;
        uint64_t v = 0;
        while (*s >= '0' && *s <= '9') {
            v = v * 10 + (uint64_t)(*s - '0');
            if (v > 0xFFFFFFFFu) return -1;
            s++;
        }
        out->arc[out->n++] = (uint32_t)v;
        if (*s == '.') {
            s++;
            if (!*s) return -1;
        } else if (*s) {
            return -1;
        }
    }
    if (out->n < 2 || out->arc[0] > 2 || (out->arc[0] < 2 && out->arc[1] > 39)) return -1;
    return 0;
}

void snmp_oid_format(const snmp_oid *o, char *buf, size_t len) {
    size_t pos = 0;
    if (len) buf[0] = 0;
    for (size_t i = 0; i < o->n && pos < len; i++) {
        int w = snprintf(buf + pos, len - pos, i ? ".%u" : "%u", (unsigned)o->arc[i]);
        if (w < 0) return;
        pos += (size_t)w;
    }
}

int snmp_oid_equal(const snmp_oid *a, const snmp_oid *b) {
    return a->n == b->n && memcmp(a->arc, b->arc, a->n * sizeof a->arc[0]) == 0;
}

/* ------------------------------------------------------------- encoding */

typedef struct wbuf {
    uint8_t *p;
    size_t len, cap;
    int overflow;
} wbuf;

static void put(wbuf *w, const void *src, size_t n) {
    if (w->overflow || n > w->cap - w->len) {
        w->overflow = 1;
        return;
    }
    memcpy(w->p + w->len, src, n);
    w->len += n;
}

static void put_byte(wbuf *w, uint8_t b) { put(w, &b, 1); }

static void put_len(wbuf *w, size_t n) {
    if (n < 0x80) {
        put_byte(w, (uint8_t)n);
    } else if (n <= 0xFF) {
        put_byte(w, 0x81);
        put_byte(w, (uint8_t)n);
    } else {
        put_byte(w, 0x82);
        put_byte(w, (uint8_t)(n >> 8));
        put_byte(w, (uint8_t)n);
    }
}

static void put_tlv(wbuf *w, uint8_t tag, const uint8_t *content, size_t n) {
    put_byte(w, tag);
    put_len(w, n);
    put(w, content, n);
}

static size_t int_bytes(int64_t v, uint8_t out[9]) {
    uint8_t tmp[8];
    for (int i = 7; i >= 0; i--) {
        tmp[i] = (uint8_t)(v & 0xFF);
        v >>= 8; /* arithmetic shift keeps the sign */
    }
    size_t start = 0;
    while (start < 7 && ((tmp[start] == 0x00 && !(tmp[start + 1] & 0x80)) || (tmp[start] == 0xFF && (tmp[start + 1] & 0x80))))
        start++;
    memcpy(out, tmp + start, 8 - start);
    return 8 - start;
}

static size_t uint_bytes(uint64_t v, uint8_t out[9]) {
    uint8_t tmp[9] = {0};
    for (int i = 8; i >= 1; i--) {
        tmp[i] = (uint8_t)(v & 0xFF);
        v >>= 8;
    }
    size_t start = 1;
    while (start < 8 && tmp[start] == 0) start++;
    if (tmp[start] & 0x80) start--;
    memcpy(out, tmp + start, 9 - start);
    return 9 - start;
}

static void put_int(wbuf *w, uint8_t tag, int64_t v) {
    uint8_t b[9];
    size_t n = int_bytes(v, b);
    put_tlv(w, tag, b, n);
}

static void put_uint(wbuf *w, uint8_t tag, uint64_t v) {
    uint8_t b[9];
    size_t n = uint_bytes(v, b);
    put_tlv(w, tag, b, n);
}

static int put_oid(wbuf *w, const snmp_oid *o) {
    if (o->n < 2 || o->n > SNMP_MAX_ARCS) return -1;
    uint8_t b[SNMP_MAX_ARCS * 5 + 5];
    size_t n = 0;
    uint64_t arcs0 = (uint64_t)o->arc[0] * 40 + o->arc[1];
    for (size_t i = 1; i < o->n; i++) {
        uint64_t v = i == 1 ? arcs0 : o->arc[i];
        uint8_t tmp[10];
        int k = 9;
        tmp[k] = (uint8_t)(v & 0x7F);
        for (v >>= 7; v; v >>= 7) tmp[--k] = (uint8_t)((v & 0x7F) | 0x80);
        memcpy(b + n, tmp + k, (size_t)(10 - k));
        n += (size_t)(10 - k);
    }
    put_tlv(w, SNMP_OID, b, n);
    return 0;
}

/* Writes content built in `inner` as one TLV into w. */
static void wrap(wbuf *w, uint8_t tag, const wbuf *inner) {
    if (inner->overflow) {
        w->overflow = 1;
        return;
    }
    put_tlv(w, tag, inner->p, inner->len);
}

int snmp_encode(const char *community, const snmp_pdu *pdu, uint8_t *out, size_t cap) {
    static const size_t SCRATCH = 4096;
    if (!community || !pdu || !out || pdu->n > SNMP_MAX_VARBINDS) return -1;
    uint8_t *a = malloc(SCRATCH), *b = malloc(SCRATCH), *c = malloc(SCRATCH);
    int rc = -1;
    if (!a || !b || !c) goto done;

    wbuf list = {a, 0, SCRATCH, 0};
    for (size_t i = 0; i < pdu->n; i++) {
        uint8_t vbb[600];
        wbuf vb = {vbb, 0, sizeof vbb, 0};
        if (put_oid(&vb, &pdu->vb[i].name) != 0) goto done;
        const snmp_value *v = &pdu->vb[i].value;
        if (pdu->type != SNMP_PDU_SET) {
            put_byte(&vb, SNMP_NULL);
            put_byte(&vb, 0);
        } else if (v->tag == SNMP_INTEGER) {
            if (v->i < INT32_MIN || v->i > INT32_MAX) goto done;
            put_int(&vb, SNMP_INTEGER, v->i);
        } else if (v->tag == SNMP_GAUGE32 || v->tag == SNMP_COUNTER32 || v->tag == SNMP_TIMETICKS) {
            if (v->u > 0xFFFFFFFFu) goto done;
            put_uint(&vb, v->tag, v->u);
        } else if (v->tag == SNMP_OCTET_STRING) {
            size_t n = strnlen(v->str, sizeof v->str);
            put_tlv(&vb, SNMP_OCTET_STRING, (const uint8_t *)v->str, n);
        } else {
            goto done;
        }
        wrap(&list, 0x30, &vb);
    }
    wbuf p = {b, 0, SCRATCH, 0};
    put_int(&p, SNMP_INTEGER, pdu->request_id);
    put_int(&p, SNMP_INTEGER, 0);
    put_int(&p, SNMP_INTEGER, 0);
    wrap(&p, 0x30, &list);

    wbuf body = {c, 0, SCRATCH, 0};
    put_int(&body, SNMP_INTEGER, 1); /* version-2c */
    put_tlv(&body, SNMP_OCTET_STRING, (const uint8_t *)community, strlen(community));
    wrap(&body, pdu->type, &p);

    wbuf msg = {out, 0, cap, 0};
    wrap(&msg, 0x30, &body);
    if (!msg.overflow) rc = (int)msg.len;
done:
    free(a);
    free(b);
    free(c);
    return rc;
}

/* ------------------------------------------------------------- decoding */

typedef struct rbuf {
    const uint8_t *p;
    size_t pos, end;
} rbuf;

static int fail(char *err, size_t errlen, const char *fmt, ...) {
    if (err && errlen) {
        va_list ap;
        va_start(ap, fmt);
        vsnprintf(err, errlen, fmt, ap);
        va_end(ap);
    }
    return -1;
}

/* Reads one TLV header; content is [*start, *start + *n). */
static int tlv(rbuf *r, uint8_t *tag, size_t *start, size_t *n) {
    if (r->pos >= r->end) return -1;
    *tag = r->p[r->pos++];
    if ((*tag & 0x1F) == 0x1F) return -1; /* multi-byte tags: never in SNMP */
    if (r->pos >= r->end) return -1;
    size_t l = r->p[r->pos++];
    if (l & 0x80) {
        size_t k = l & 0x7F;
        if (k == 0 || k > 3 || k > r->end - r->pos) return -1;
        l = 0;
        for (size_t i = 0; i < k; i++) l = (l << 8) | r->p[r->pos++];
    }
    if (l > r->end - r->pos) return -1;
    *start = r->pos;
    *n = l;
    r->pos += l;
    return 0;
}

static int expect(rbuf *r, uint8_t want, rbuf *inner) {
    uint8_t tag;
    size_t s, n;
    if (tlv(r, &tag, &s, &n) != 0 || tag != want) return -1;
    inner->p = r->p;
    inner->pos = s;
    inner->end = s + n;
    return 0;
}

static int get_int(const uint8_t *p, size_t n, int64_t *out) {
    if (n == 0 || n > 8) return -1;
    int64_t v = (p[0] & 0x80) ? -1 : 0;
    for (size_t i = 0; i < n; i++) v = (int64_t)(((uint64_t)v << 8) | p[i]);
    *out = v;
    return 0;
}

static int get_uint(const uint8_t *p, size_t n, uint64_t max, uint64_t *out) {
    if (n == 0 || n > 9 || (n == 9 && p[0] != 0) || (p[0] & 0x80)) return -1;
    uint64_t v = 0;
    for (size_t i = 0; i < n; i++) v = (v << 8) | p[i];
    if (v > max) return -1;
    *out = v;
    return 0;
}

static int get_oid(const uint8_t *p, size_t n, snmp_oid *o) {
    if (n == 0 || (p[n - 1] & 0x80)) return -1;
    o->n = 0;
    uint64_t v = 0;
    int in_arc = 0;
    for (size_t i = 0; i < n; i++) {
        if (!in_arc && p[i] == 0x80) return -1; /* non-minimal */
        if (v > (0xFFFFFFFFull << 1)) return -1;
        v = (v << 7) | (p[i] & 0x7F);
        in_arc = 1;
        if (p[i] & 0x80) continue;
        if (o->n == 0) {
            if (v < 80) {
                o->arc[0] = (uint32_t)(v / 40);
                o->arc[1] = (uint32_t)(v % 40);
            } else {
                if (v - 80 > 0xFFFFFFFFu) return -1;
                o->arc[0] = 2;
                o->arc[1] = (uint32_t)(v - 80);
            }
            o->n = 2;
        } else {
            if (v > 0xFFFFFFFFu || o->n >= SNMP_MAX_ARCS) return -1;
            o->arc[o->n++] = (uint32_t)v;
        }
        v = 0;
        in_arc = 0;
    }
    return 0;
}

static int get_value(uint8_t tag, const uint8_t *p, size_t n, snmp_value *v) {
    memset(v, 0, sizeof *v);
    v->tag = tag;
    switch (tag) {
    case SNMP_INTEGER:
        if (get_int(p, n, &v->i) != 0 || v->i < INT32_MIN || v->i > INT32_MAX) return -1;
        return 0;
    case SNMP_COUNTER32:
    case SNMP_GAUGE32:
    case SNMP_TIMETICKS:
        return get_uint(p, n, 0xFFFFFFFFu, &v->u);
    case SNMP_COUNTER64:
        return get_uint(p, n, UINT64_MAX, &v->u);
    case SNMP_OCTET_STRING:
    case SNMP_OPAQUE:
    case SNMP_IPADDRESS: {
        if (tag == SNMP_IPADDRESS && n != 4) return -1;
        size_t k = n < sizeof v->str - 1 ? n : sizeof v->str - 1;
        memcpy(v->str, p, k);
        v->str[k] = 0;
        v->str_len = n;
        return 0;
    }
    case SNMP_OID:
        return get_oid(p, n, &v->oid);
    case SNMP_NULL:
    case SNMP_NO_SUCH_OBJECT:
    case SNMP_NO_SUCH_INSTANCE:
    case SNMP_END_OF_MIB_VIEW:
        return n == 0 ? 0 : -1;
    }
    return -1;
}

int snmp_decode(const uint8_t *in, size_t len, snmp_pdu *pdu, char *community_out, size_t community_cap,
                char *err, size_t errlen) {
    if (!in || !pdu || len > SNMP_MAX_MSG) return fail(err, errlen, "bad arguments");
    memset(pdu, 0, sizeof *pdu);
    rbuf top = {in, 0, len}, body, cr, pr, list;
    if (expect(&top, 0x30, &body) != 0 || top.pos != top.end) return fail(err, errlen, "not one SNMP message");
    uint8_t tag;
    size_t s, n;
    int64_t ver;
    if (tlv(&body, &tag, &s, &n) != 0 || tag != SNMP_INTEGER || get_int(in + s, n, &ver) != 0)
        return fail(err, errlen, "bad version");
    if (ver != 1) return fail(err, errlen, "version %lld is not SNMPv2c", (long long)ver);
    if (expect(&body, SNMP_OCTET_STRING, &cr) != 0) return fail(err, errlen, "bad community");
    if (community_out && community_cap) {
        size_t k = cr.end - cr.pos < community_cap - 1 ? cr.end - cr.pos : community_cap - 1;
        memcpy(community_out, in + cr.pos, k);
        community_out[k] = 0;
    }
    if (tlv(&body, &tag, &s, &n) != 0 || body.pos != body.end) return fail(err, errlen, "bad PDU");
    if (tag < 0xA0 || tag > 0xA8 || tag == 0xA4) return fail(err, errlen, "unknown PDU type 0x%02X", tag);
    pdu->type = tag;
    pr = (rbuf){in, s, s + n};
    int64_t f[3];
    for (int i = 0; i < 3; i++) {
        if (tlv(&pr, &tag, &s, &n) != 0 || tag != SNMP_INTEGER || get_int(in + s, n, &f[i]) != 0 || f[i] < INT32_MIN ||
            f[i] > INT32_MAX)
            return fail(err, errlen, "bad PDU header");
    }
    pdu->request_id = (int32_t)f[0];
    pdu->error_status = (int)f[1];
    pdu->error_index = (int)f[2];
    if (expect(&pr, 0x30, &list) != 0 || pr.pos != pr.end) return fail(err, errlen, "bad variable bindings");
    while (list.pos < list.end) {
        if (pdu->n >= SNMP_MAX_VARBINDS) return fail(err, errlen, "too many variable bindings");
        rbuf vb;
        if (expect(&list, 0x30, &vb) != 0) return fail(err, errlen, "bad variable binding");
        snmp_varbind *b = &pdu->vb[pdu->n];
        if (tlv(&vb, &tag, &s, &n) != 0 || tag != SNMP_OID || get_oid(in + s, n, &b->name) != 0)
            return fail(err, errlen, "bad name in variable binding %zu", pdu->n + 1);
        if (tlv(&vb, &tag, &s, &n) != 0 || vb.pos != vb.end || get_value(tag, in + s, n, &b->value) != 0)
            return fail(err, errlen, "bad value in variable binding %zu", pdu->n + 1);
        pdu->n++;
    }
    return 0;
}

const char *snmp_error_name(int status) {
    static const char *names[] = {"noError", "tooBig", "noSuchName", "badValue", "readOnly", "genErr", "noAccess",
                                  "wrongType", "wrongLength", "wrongEncoding", "wrongValue", "noCreation",
                                  "inconsistentValue", "resourceUnavailable", "commitFailed", "undoFailed",
                                  "authorizationError", "notWritable", "inconsistentName"};
    if (status >= 0 && status < (int)(sizeof names / sizeof names[0])) return names[status];
    return "unknown error";
}
