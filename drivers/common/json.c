#include "json.h"

#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ------------------------------------------------------------- reader */

typedef struct parser {
    const char *p;
    char *err;
    size_t errlen;
    int depth;
} parser;

static void fail(parser *ps, const char *msg) {
    if (ps->err && ps->err[0] == '\0') snprintf(ps->err, ps->errlen, "%s", msg);
}

static void skip_ws(parser *ps) {
    while (*ps->p == ' ' || *ps->p == '\t' || *ps->p == '\n' || *ps->p == '\r') ps->p++;
}

static json *new_node(json_type t) {
    json *j = calloc(1, sizeof *j);
    if (j) j->type = t;
    return j;
}

static int hexval(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static void put_utf8(char **o, unsigned cp) {
    char *q = *o;
    if (cp < 0x80) {
        *q++ = (char)cp;
    } else if (cp < 0x800) {
        *q++ = (char)(0xC0 | (cp >> 6));
        *q++ = (char)(0x80 | (cp & 0x3F));
    } else if (cp < 0x10000) {
        *q++ = (char)(0xE0 | (cp >> 12));
        *q++ = (char)(0x80 | ((cp >> 6) & 0x3F));
        *q++ = (char)(0x80 | (cp & 0x3F));
    } else {
        *q++ = (char)(0xF0 | (cp >> 18));
        *q++ = (char)(0x80 | ((cp >> 12) & 0x3F));
        *q++ = (char)(0x80 | ((cp >> 6) & 0x3F));
        *q++ = (char)(0x80 | (cp & 0x3F));
    }
    *o = q;
}

static int read_hex4(const char *s, unsigned *out) {
    unsigned v = 0;
    for (int i = 0; i < 4; i++) {
        int h = hexval(s[i]);
        if (h < 0) return 0;
        v = v * 16 + (unsigned)h;
    }
    *out = v;
    return 1;
}

static char *parse_string_raw(parser *ps) {
    /* ps->p is at the opening quote. Output is never longer than input. */
    const char *start = ++ps->p;
    size_t maxlen = 0;
    for (const char *s = start; *s && *s != '"'; s++) {
        if (*s == '\\' && s[1]) s++;
        maxlen += 4;
    }
    char *out = malloc(maxlen + 1), *o = out;
    if (!out) {
        fail(ps, "out of memory");
        return NULL;
    }
    while (*ps->p && *ps->p != '"') {
        char c = *ps->p++;
        if ((unsigned char)c < 0x20) {
            free(out);
            fail(ps, "control character in string");
            return NULL;
        }
        if (c != '\\') {
            *o++ = c;
            continue;
        }
        c = *ps->p++;
        switch (c) {
        case '"': *o++ = '"'; break;
        case '\\': *o++ = '\\'; break;
        case '/': *o++ = '/'; break;
        case 'b': *o++ = '\b'; break;
        case 'f': *o++ = '\f'; break;
        case 'n': *o++ = '\n'; break;
        case 'r': *o++ = '\r'; break;
        case 't': *o++ = '\t'; break;
        case 'u': {
            unsigned cp;
            if (!read_hex4(ps->p, &cp)) {
                free(out);
                fail(ps, "bad \\u escape");
                return NULL;
            }
            ps->p += 4;
            if (cp >= 0xD800 && cp <= 0xDBFF && ps->p[0] == '\\' && ps->p[1] == 'u') {
                unsigned lo;
                if (read_hex4(ps->p + 2, &lo) && lo >= 0xDC00 && lo <= 0xDFFF) {
                    cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                    ps->p += 6;
                }
            }
            put_utf8(&o, cp);
            break;
        }
        default:
            free(out);
            fail(ps, "bad escape in string");
            return NULL;
        }
    }
    if (*ps->p != '"') {
        free(out);
        fail(ps, "unterminated string");
        return NULL;
    }
    ps->p++;
    *o = '\0';
    return out;
}

static json *parse_value(parser *ps);

static json *parse_container(parser *ps, int object) {
    json *node = new_node(object ? JSON_OBJECT : JSON_ARRAY), *last = NULL;
    if (!node) {
        fail(ps, "out of memory");
        return NULL;
    }
    if (++ps->depth > 64) {
        fail(ps, "nested too deeply");
        json_free(node);
        return NULL;
    }
    ps->p++; /* { or [ */
    skip_ws(ps);
    char close = object ? '}' : ']';
    if (*ps->p == close) {
        ps->p++;
        ps->depth--;
        return node;
    }
    for (;;) {
        char *key = NULL;
        skip_ws(ps);
        if (object) {
            if (*ps->p != '"') {
                fail(ps, "expected member name");
                break;
            }
            key = parse_string_raw(ps);
            if (!key) break;
            skip_ws(ps);
            if (*ps->p != ':') {
                free(key);
                fail(ps, "expected ':'");
                break;
            }
            ps->p++;
        }
        json *v = parse_value(ps);
        if (!v) {
            free(key);
            break;
        }
        v->key = key;
        if (last) last->next = v;
        else node->child = v;
        last = v;
        skip_ws(ps);
        if (*ps->p == ',') {
            ps->p++;
            continue;
        }
        if (*ps->p == close) {
            ps->p++;
            ps->depth--;
            return node;
        }
        fail(ps, object ? "expected ',' or '}'" : "expected ',' or ']'");
        break;
    }
    json_free(node);
    return NULL;
}

static json *parse_value(parser *ps) {
    skip_ws(ps);
    char c = *ps->p;
    if (c == '{') return parse_container(ps, 1);
    if (c == '[') return parse_container(ps, 0);
    if (c == '"') {
        char *s = parse_string_raw(ps);
        if (!s) return NULL;
        json *j = new_node(JSON_STRING);
        if (!j) {
            free(s);
            fail(ps, "out of memory");
            return NULL;
        }
        j->str = s;
        return j;
    }
    if (strncmp(ps->p, "true", 4) == 0 || strncmp(ps->p, "false", 5) == 0) {
        json *j = new_node(JSON_BOOL);
        if (!j) return NULL;
        j->boolean = c == 't';
        ps->p += j->boolean ? 4 : 5;
        return j;
    }
    if (strncmp(ps->p, "null", 4) == 0) {
        ps->p += 4;
        return new_node(JSON_NULL);
    }
    if (c == '-' || (c >= '0' && c <= '9')) {
        char *end;
        double v = strtod(ps->p, &end);
        if (end == ps->p) {
            fail(ps, "bad number");
            return NULL;
        }
        ps->p = end;
        json *j = new_node(JSON_NUMBER);
        if (j) j->num = v;
        return j;
    }
    fail(ps, c ? "unexpected character" : "unexpected end of input");
    return NULL;
}

json *json_parse(const char *text, char *err, size_t errlen) {
    parser ps = {text, err, errlen, 0};
    if (err && errlen) err[0] = '\0';
    if (!text) {
        fail(&ps, "no input");
        return NULL;
    }
    json *j = parse_value(&ps);
    if (!j) return NULL;
    skip_ws(&ps);
    if (*ps.p != '\0') {
        fail(&ps, "trailing characters after JSON");
        json_free(j);
        return NULL;
    }
    return j;
}

void json_free(json *j) {
    while (j) {
        json *next = j->next;
        json_free(j->child);
        free(j->key);
        free(j->str);
        free(j);
        j = next;
    }
}

const json *json_get(const json *obj, const char *key) {
    if (!obj || obj->type != JSON_OBJECT) return NULL;
    for (const json *c = obj->child; c; c = c->next)
        if (c->key && strcmp(c->key, key) == 0) return c;
    return NULL;
}

const json *json_path(const json *j, ...) {
    va_list ap;
    va_start(ap, j);
    const char *k;
    while (j && (k = va_arg(ap, const char *)) != NULL) j = json_get(j, k);
    va_end(ap);
    return j;
}

size_t json_len(const json *arr) {
    size_t n = 0;
    if (arr && (arr->type == JSON_ARRAY || arr->type == JSON_OBJECT))
        for (const json *c = arr->child; c; c = c->next) n++;
    return n;
}

const json *json_at(const json *arr, size_t i) {
    if (!arr || (arr->type != JSON_ARRAY && arr->type != JSON_OBJECT)) return NULL;
    const json *c = arr->child;
    while (c && i--) c = c->next;
    return c;
}

const char *json_str(const json *j, const char *def) {
    return j && j->type == JSON_STRING ? j->str : def;
}

double json_num(const json *j, double def) {
    return j && j->type == JSON_NUMBER ? j->num : def;
}

int json_bool(const json *j, int def) {
    return j && j->type == JSON_BOOL ? j->boolean : def;
}

/* ------------------------------------------------------------- writer */

void sb_init(sbuf *b) {
    memset(b, 0, sizeof *b);
}

void sb_free(sbuf *b) {
    free(b->data);
    sb_init(b);
}

static int sb_grow(sbuf *b, size_t extra) {
    if (b->failed) return 0;
    if (b->len + extra + 1 <= b->cap) return 1;
    size_t cap = b->cap ? b->cap : 256;
    while (cap < b->len + extra + 1) cap *= 2;
    char *d = realloc(b->data, cap);
    if (!d) {
        b->failed = 1;
        return 0;
    }
    b->data = d;
    b->cap = cap;
    return 1;
}

void sb_raw(sbuf *b, const char *s) {
    size_t n = strlen(s);
    if (!sb_grow(b, n)) return;
    memcpy(b->data + b->len, s, n + 1);
    b->len += n;
}

void sb_fmt(sbuf *b, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    va_list ap2;
    va_copy(ap2, ap);
    int n = vsnprintf(NULL, 0, fmt, ap);
    va_end(ap);
    if (n >= 0 && sb_grow(b, (size_t)n)) {
        vsnprintf(b->data + b->len, (size_t)n + 1, fmt, ap2);
        b->len += (size_t)n;
    }
    va_end(ap2);
}

void sb_str(sbuf *b, const char *s) {
    sb_raw(b, "\"");
    for (; s && *s; s++) {
        unsigned char c = (unsigned char)*s;
        switch (c) {
        case '"': sb_raw(b, "\\\""); break;
        case '\\': sb_raw(b, "\\\\"); break;
        case '\n': sb_raw(b, "\\n"); break;
        case '\r': sb_raw(b, "\\r"); break;
        case '\t': sb_raw(b, "\\t"); break;
        default:
            if (c < 0x20) sb_fmt(b, "\\u%04x", c);
            else {
                char one[2] = {(char)c, 0};
                sb_raw(b, one);
            }
        }
    }
    sb_raw(b, "\"");
}

long long json_int(const json *j, long long def, long long min, long long max) {
    if (!j || j->type != JSON_NUMBER || !isfinite(j->num) || fabs(j->num) > 9e15) return def;
    long long v = (long long)j->num;
    return v < min || v > max ? def : v;
}

static void sb_num(sbuf *b, double v) {
    if (!isfinite(v)) sb_raw(b, "null");
    else if (fabs(v) < 9e15 && v == (double)(int64_t)v) sb_fmt(b, "%lld", (long long)v);
    else sb_fmt(b, "%.17g", v);
}

void sb_json(sbuf *b, const json *j) {
    if (!j) {
        sb_raw(b, "null");
        return;
    }
    switch (j->type) {
    case JSON_NULL: sb_raw(b, "null"); break;
    case JSON_BOOL: sb_raw(b, j->boolean ? "true" : "false"); break;
    case JSON_NUMBER: sb_num(b, j->num); break;
    case JSON_STRING: sb_str(b, j->str); break;
    case JSON_ARRAY:
    case JSON_OBJECT: {
        int obj = j->type == JSON_OBJECT;
        sb_raw(b, obj ? "{" : "[");
        for (const json *c = j->child; c; c = c->next) {
            if (c != j->child) sb_raw(b, ",");
            if (obj) {
                sb_str(b, c->key);
                sb_raw(b, ":");
            }
            sb_json(b, c);
        }
        sb_raw(b, obj ? "}" : "]");
        break;
    }
    }
}

char *sb_take(sbuf *b) {
    if (b->failed) {
        sb_free(b);
        return NULL;
    }
    if (!b->data && !sb_grow(b, 0)) return NULL;
    if (b->len == 0) b->data[0] = '\0';
    char *out = b->data;
    sb_init(b);
    return out;
}
