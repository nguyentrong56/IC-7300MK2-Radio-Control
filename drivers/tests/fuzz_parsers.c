/*
 * fuzz_parsers: feeds the drivers' parsers random and mutated input.
 * Built with AddressSanitizer and UndefinedBehaviorSanitizer (make fuzz), so
 * any out-of-bounds access or undefined behaviour aborts the run. It also
 * checks that SNMP messages survive an encode/decode round trip.
 *
 *   fuzz-parsers [iterations] [seed]
 *
 * Parsers covered: SNMP BER (snmp-generic/ber.c), the CI-V frame decoder
 * (icom-civ/link.c) and the JSON reader (common/json.c).
 */

#define _POSIX_C_SOURCE 200809L

#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include "../icom-civ/link.h"
#include "../snmp-generic/ber.h"
#include "json.h"

static uint64_t rng_state = 88172645463325252ull;

static uint64_t rnd(void) {
    uint64_t x = rng_state;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    return rng_state = x;
}

static size_t below(size_t n) { return n ? (size_t)(rnd() % n) : 0; }

static int failures;

#define CHECK(cond, ...)                                  \
    do {                                                  \
        if (!(cond)) {                                    \
            fprintf(stderr, "FAIL %s:%d: ", __FILE__, __LINE__); \
            fprintf(stderr, __VA_ARGS__);                 \
            fputc('\n', stderr);                          \
            failures++;                                   \
        }                                                 \
    } while (0)

/* Changes a few bytes, cuts, or inserts: the usual ways packets go bad. */
static size_t mutate(uint8_t *b, size_t len, size_t cap) {
    int edits = 1 + (int)below(4);
    for (int e = 0; e < edits; e++) {
        switch (below(6)) {
        case 0: if (len) b[below(len)] ^= (uint8_t)(1u << below(8)); break;
        case 1: if (len) b[below(len)] = (uint8_t)rnd(); break;
        case 2: if (len) len = below(len + 1); break;
        case 3:
            if (len < cap) {
                size_t at = below(len + 1);
                memmove(b + at + 1, b + at, len - at);
                b[at] = (uint8_t)rnd();
                len++;
            }
            break;
        case 4: if (len) b[below(len)] = (uint8_t[]){0x00, 0x7F, 0x80, 0x81, 0x82, 0x83, 0x84, 0xFF}[below(8)]; break;
        case 5:
            if (len > 1) {
                size_t at = below(len - 1);
                memmove(b + at, b + at + 1, len - at - 1);
                len--;
            }
            break;
        }
    }
    return len;
}

/* ------------------------------------------------------------- SNMP */

static void random_oid(snmp_oid *o) {
    o->n = 2 + below(12);
    o->arc[0] = (uint32_t)below(3);
    o->arc[1] = (uint32_t)(o->arc[0] < 2 ? below(40) : rnd() % 100000);
    for (size_t i = 2; i < o->n; i++) o->arc[i] = (uint32_t)(below(4) ? below(200) : rnd());
}

static void random_pdu(snmp_pdu *p) {
    memset(p, 0, sizeof *p);
    p->type = SNMP_PDU_SET;
    p->request_id = (int32_t)rnd();
    p->n = below(20);
    for (size_t i = 0; i < p->n; i++) {
        random_oid(&p->vb[i].name);
        snmp_value *v = &p->vb[i].value;
        switch (below(3)) {
        case 0: v->tag = SNMP_INTEGER; v->i = (int32_t)rnd(); break;
        case 1: v->tag = SNMP_GAUGE32; v->u = (uint32_t)rnd(); break;
        default:
            v->tag = SNMP_OCTET_STRING;
            for (size_t k = 0, n = below(40); k < n; k++) v->str[k] = (char)('a' + below(26));
        }
    }
}

static void fuzz_snmp(long iterations) {
    static uint8_t buf[8192], m[8192];
    static snmp_pdu a, b;
    char err[128], community[64];
    long accepted = 0;
    for (long it = 0; it < iterations; it++) {
        random_pdu(&a);
        int len = snmp_encode("public", &a, buf, sizeof buf);
        CHECK(len > 0, "a valid PDU did not encode");
        if (len <= 0) continue;
        /* Round trip: what we encode must decode to the same thing. */
        CHECK(snmp_decode(buf, (size_t)len, &b, community, sizeof community, err, sizeof err) == 0, "round trip: %s", err);
        CHECK(b.n == a.n && b.request_id == a.request_id && !strcmp(community, "public"), "round trip header differs");
        for (size_t i = 0; i < a.n && i < b.n; i++) {
            CHECK(snmp_oid_equal(&a.vb[i].name, &b.vb[i].name), "round trip name %zu differs", i);
            CHECK(a.vb[i].value.tag == b.vb[i].value.tag, "round trip type %zu differs", i);
            CHECK(a.vb[i].value.i == b.vb[i].value.i && a.vb[i].value.u == b.vb[i].value.u &&
                      !strcmp(a.vb[i].value.str, b.vb[i].value.str),
                  "round trip value %zu differs", i);
        }
        /* Mutations: must be rejected or parsed, never read out of bounds. */
        for (int k = 0; k < 4; k++) {
            memcpy(m, buf, (size_t)len);
            size_t ml = mutate(m, (size_t)len, sizeof m);
            /* Copy into an exact-size heap block so ASan sees any over-read. */
            uint8_t *h = malloc(ml ? ml : 1);
            memcpy(h, m, ml);
            if (snmp_decode(h, ml, &b, community, sizeof community, err, sizeof err) == 0) accepted++;
            free(h);
        }
        /* Pure noise, sometimes behind a plausible header. */
        size_t nl = below(300);
        uint8_t *h = malloc(nl + 4);
        for (size_t k = 0; k < nl + 4; k++) h[k] = (uint8_t)rnd();
        if (below(2)) {
            h[0] = 0x30;
            h[1] = (uint8_t)(nl + 2 < 128 ? nl + 2 : 0x81);
        }
        (void)snmp_decode(h, nl + 4, &b, NULL, 0, err, sizeof err);
        free(h);
    }
    /* OID text parsing. */
    const char *bad[] = {"", ".", "1", "1.", "1..2", "3.1", "1.40", "1.3.x", "1.3.4294967296", "-1.3"};
    snmp_oid o;
    for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) CHECK(snmp_oid_parse(bad[i], &o) != 0, "accepted OID \"%s\"", bad[i]);
    CHECK(snmp_oid_parse(".1.3.6.1.4.1.32473.1.1.1.0", &o) == 0 && o.n == 11, "rejected a good OID");
    printf("snmp: %ld round trips, %ld mutated messages still parsed\n", iterations, accepted);
}

/* ------------------------------------------------------------- CI-V */

static void fuzz_civ(long iterations) {
    int sv[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0) {
        perror("socketpair");
        failures++;
        return;
    }
    fcntl(sv[0], F_SETFL, fcntl(sv[0], F_GETFL) | O_NONBLOCK);
    fcntl(sv[1], F_SETFL, fcntl(sv[1], F_GETFL) | O_NONBLOCK);
    civ_link l;
    memset(&l, 0, sizeof l);
    l.transport = CIV_TCP;
    l.fd = sv[1];
    long frames = 0;
    uint8_t b[96];
    for (long it = 0; it < iterations; it++) {
        size_t n = 0;
        if (below(2)) {
            b[n++] = 0xFE;
            b[n++] = 0xFE;
            b[n++] = 0xE0;
            b[n++] = 0xB6;
            for (size_t k = 0, m = below(70); k < m; k++) b[n++] = (uint8_t)rnd();
            b[n++] = 0xFD;
            n = mutate(b, n, sizeof b);
        } else {
            for (size_t k = 0, m = below(sizeof b); k < m; k++) b[n++] = (uint8_t)(below(4) ? rnd() : 0xFE);
        }
        if (write(sv[0], b, n) < 0) break;
        civ_frame f;
        char err[128];
        int r;
        while ((r = civ_link_recv(&l, 0, &f, err, sizeof err)) == 1) {
            CHECK(f.len <= CIV_MAX_FRAME, "frame longer than the buffer");
            frames++;
        }
        CHECK(r == 0, "link reported lost: %s", err);
    }
    close(sv[0]);
    close(sv[1]);
    printf("civ: %ld chunks, %ld frames decoded\n", iterations, frames);
}

/* ------------------------------------------------------------- JSON */

static void fuzz_json(long iterations) {
    const char *seed =
        "{\"profile\":{\"driver\":\"snmp-generic\",\"params\":{\"rx.freq_hz\":{\"oid\":\"1.3.6.1.4.1.32473.1.1.1.0\","
        "\"syntax\":\"gauge32\",\"codes\":{\"A\":1,\"B\":-2.5e3}}},\"list\":[1,true,false,null,\"\\u00e9\\n\"]},"
        "\"connection\":{\"host\":\"127.0.0.1\",\"port\":50161}}";
    size_t sl = strlen(seed);
    char err[128];
    long parsed = 0;
    for (long it = 0; it < iterations / 4; it++) {
        uint8_t b[1024];
        memcpy(b, seed, sl);
        size_t n = mutate(b, sl, sizeof b - 1);
        char *h = malloc(n + 1);
        memcpy(h, b, n);
        h[n] = 0;
        json *j = json_parse(h, err, sizeof err);
        if (j) {
            parsed++;
            sbuf s;
            sb_init(&s);
            sb_json(&s, j);
            char *out = sb_take(&s);
            /* What we write must parse again. */
            json *j2 = out ? json_parse(out, err, sizeof err) : NULL;
            CHECK(!out || j2, "re-encoded JSON does not parse: %s", err);
            json_free(j2);
            free(out);
            json_free(j);
        }
        free(h);
    }
    /* Deep nesting must not blow the stack. */
    char *deep = malloc(200001);
    memset(deep, '[', 200000);
    deep[200000] = 0;
    json_free(json_parse(deep, err, sizeof err));
    free(deep);
    printf("json: %ld mutated documents, %ld still parsed\n", iterations / 4, parsed);
}

int main(int argc, char **argv) {
    long iterations = argc > 1 ? atol(argv[1]) : 100000;
    if (argc > 2) rng_state = strtoull(argv[2], NULL, 10) | 1;
    fuzz_snmp(iterations);
    fuzz_civ(iterations);
    fuzz_json(iterations);
    if (failures) {
        fprintf(stderr, "%d failures\n", failures);
        return 1;
    }
    printf("parsers: no failures\n");
    return 0;
}
