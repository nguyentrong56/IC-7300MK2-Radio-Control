#include "shim.h"

#include <dlfcn.h>

/* Go functions (driver.go). */
extern void goOnEvent(uintptr_t handle, int kind, rd_value *vals, size_t n);
extern void goLog(uintptr_t handle, int level, char *msg);

static void host_on_event(void *user, rd_event_kind kind, const rd_value *vals, size_t n) {
    goOnEvent((uintptr_t)user, (int)kind, (rd_value *)vals, n);
}

static void host_log(void *user, rd_log_level level, const char *msg) {
    goLog((uintptr_t)user, (int)level, (char *)msg);
}

const rd_driver *shim_load(const char *path, char **err) {
    void *lib = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    if (!lib) {
        *err = dlerror();
        return NULL;
    }
    rd_get_driver_fn fn = (rd_get_driver_fn)dlsym(lib, RD_ENTRY_SYMBOL);
    if (!fn) {
        *err = dlerror();
        return NULL;
    }
    return fn();
}

rd_host *shim_new_host(uintptr_t handle) {
    rd_host *h = calloc(1, sizeof *h);
    if (!h) return NULL;
    h->struct_size = sizeof *h;
    h->user = (void *)handle;
    h->on_event = host_on_event;
    h->log = host_log;
    return h;
}

int shim_open(const rd_driver *d, rd_host *h, const char *cfg, rd_ctx **out) { return d->open(h, cfg, out); }
void shim_close(const rd_driver *d, rd_ctx *c) { d->close(c); }
int shim_describe(const rd_driver *d, rd_ctx *c, char **out) { return d->describe(c, out); }
int shim_get(const rd_driver *d, rd_ctx *c, const char *const *keys, size_t n, rd_value *out) {
    return d->get(c, keys, n, out);
}
int shim_set(const rd_driver *d, rd_ctx *c, const rd_value *vals, size_t n, size_t *applied) {
    return d->set(c, vals, n, applied);
}
int shim_action(const rd_driver *d, rd_ctx *c, const char *name, const char *args, char **result) {
    return d->action(c, name, args, result);
}
int shim_poll(const rd_driver *d, rd_ctx *c, int timeout_ms, int meters) { return d->poll(c, timeout_ms, meters); }
const char *shim_last_error(const rd_driver *d, rd_ctx *c) { return d->last_error(c); }
void shim_free(const rd_driver *d, void *p) { d->free_mem(p); }

int64_t shim_val_i(const rd_value *v) { return v->v.i; }
double shim_val_r(const rd_value *v) { return v->v.r; }
int shim_val_b(const rd_value *v) { return v->v.b; }
const char *shim_val_s(const rd_value *v) { return v->v.s; }
const rd_value *shim_at(const rd_value *arr, size_t i) { return &arr[i]; }

void shim_set_value(rd_value *arr, size_t i, const char *key, int type, int64_t iv, double rv, const char *sv) {
    rd_value *v = &arr[i];
    v->key = key;
    v->type = (rd_type)type;
    switch (v->type) {
    case RD_TYPE_INT: v->v.i = iv; break;
    case RD_TYPE_REAL: v->v.r = rv; break;
    case RD_TYPE_BOOL: v->v.b = iv != 0; break;
    default: v->v.s = sv; break;
    }
}
