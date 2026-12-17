/*
 * Compiles a do-nothing driver against radio_driver.h and checks the table.
 * Run by tools/check-contracts.mjs with -std=c11 -Wall -Wextra -Wpedantic -Werror.
 */
#include "radio_driver.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

struct rd_ctx {
    rd_host host;
    char error[128];
};

static int smoke_open(const rd_host *host, const char *config_json, rd_ctx **out) {
    (void)config_json;
    if (host == NULL || out == NULL) return RD_E_INVALID_ARG;
    rd_ctx *ctx = calloc(1, sizeof *ctx);
    if (ctx == NULL) return RD_E_NOMEM;
    ctx->host = *host;
    *out = ctx;
    return RD_OK;
}

static void smoke_close(rd_ctx *ctx) { free(ctx); }

static int smoke_describe(rd_ctx *ctx, char **caps) {
    (void)ctx;
    static const char doc[] = "{}";
    *caps = malloc(sizeof doc);
    if (*caps == NULL) return RD_E_NOMEM;
    memcpy(*caps, doc, sizeof doc);
    return RD_OK;
}

static int smoke_get(rd_ctx *ctx, const char *const *keys, size_t n, rd_value *out) {
    (void)ctx;
    for (size_t i = 0; i < n; i++) {
        out[i].key = keys[i];
        out[i].type = RD_TYPE_INT;
        out[i].v.i = 7074000;
    }
    return RD_OK;
}

static int smoke_set(rd_ctx *ctx, const rd_value *vals, size_t n, size_t *n_applied) {
    if (ctx->host.on_event != NULL) ctx->host.on_event(ctx->host.user, RD_EVENT_STATE, vals, n);
    if (n_applied != NULL) *n_applied = n;
    return RD_OK;
}

static int smoke_action(rd_ctx *ctx, const char *name, const char *args, char **result) {
    (void)ctx; (void)args;
    *result = NULL;
    return strcmp(name, "atu.tune") == 0 ? RD_OK : RD_E_UNSUPPORTED;
}

static int smoke_poll(rd_ctx *ctx, int timeout_ms, int meters_wanted) {
    (void)ctx; (void)timeout_ms; (void)meters_wanted;
    return RD_OK;
}

static const char *smoke_last_error(rd_ctx *ctx) { return ctx->error; }

static void smoke_free(void *p) { free(p); }

static const rd_driver SMOKE = {
    .struct_size = sizeof(rd_driver),
    .abi_version = RD_ABI_VERSION,
    .driver_id = "smoke",
    .driver_version = "0.0.0",
    .open = smoke_open,
    .close = smoke_close,
    .describe = smoke_describe,
    .get = smoke_get,
    .set = smoke_set,
    .action = smoke_action,
    .poll = smoke_poll,
    .last_error = smoke_last_error,
    .free_mem = smoke_free,
};

RD_EXPORT const rd_driver *rd_get_driver(void) { return &SMOKE; }

static size_t events_seen;
static void on_event(void *user, rd_event_kind kind, const rd_value *vals, size_t n) {
    (void)user; (void)vals;
    if (kind == RD_EVENT_STATE) events_seen += n;
}

int main(void) {
    rd_get_driver_fn entry = rd_get_driver;
    const rd_driver *d = entry();
    if ((d->abi_version >> 16) != RD_ABI_VERSION_MAJOR) return 1;

    rd_host host = { .struct_size = sizeof(rd_host), .user = NULL, .on_event = on_event, .log = NULL };
    rd_ctx *ctx = NULL;
    if (d->open(&host, "{}", &ctx) != RD_OK) return 2;

    const char *keys[] = { "rx.freq_hz" };
    rd_value out[1];
    if (d->get(ctx, keys, 1, out) != RD_OK || out[0].v.i != 7074000) return 3;

    rd_value change = { .key = "mode", .type = RD_TYPE_ENUM, .v.s = "USB" };
    size_t applied = 0;
    if (d->set(ctx, &change, 1, &applied) != RD_OK || applied != 1 || events_seen != 1) return 4;

    char *caps = NULL;
    if (d->describe(ctx, &caps) != RD_OK) return 5;
    d->free_mem(caps);
    d->close(ctx);

    printf("ABI v%u.%u ok, rd_value is %zu bytes, rd_driver is %zu bytes\n",
           RD_ABI_VERSION_MAJOR, RD_ABI_VERSION_MINOR, sizeof(rd_value), sizeof(rd_driver));
    return 0;
}
