/* C side of the Go binding: calls through the driver's function table. */
#ifndef RC_DRIVER_SHIM_H
#define RC_DRIVER_SHIM_H

#include <stdint.h>
#include <stdlib.h>

#include "radio_driver.h"

const rd_driver *shim_load(const char *path, char **err);
rd_host *shim_new_host(uintptr_t handle);

int shim_open(const rd_driver *d, rd_host *h, const char *cfg, rd_ctx **out);
void shim_close(const rd_driver *d, rd_ctx *c);
int shim_describe(const rd_driver *d, rd_ctx *c, char **out);
int shim_get(const rd_driver *d, rd_ctx *c, const char *const *keys, size_t n, rd_value *out);
int shim_set(const rd_driver *d, rd_ctx *c, const rd_value *vals, size_t n, size_t *applied);
int shim_action(const rd_driver *d, rd_ctx *c, const char *name, const char *args, char **result);
int shim_poll(const rd_driver *d, rd_ctx *c, int timeout_ms, int meters);
const char *shim_last_error(const rd_driver *d, rd_ctx *c);
void shim_free(const rd_driver *d, void *p);

/* rd_value's union, which Go cannot reach directly. */
int64_t shim_val_i(const rd_value *v);
double shim_val_r(const rd_value *v);
int shim_val_b(const rd_value *v);
const char *shim_val_s(const rd_value *v);
void shim_set_value(rd_value *arr, size_t i, const char *key, int type, int64_t iv, double rv, const char *sv);
const rd_value *shim_at(const rd_value *arr, size_t i);

#endif
