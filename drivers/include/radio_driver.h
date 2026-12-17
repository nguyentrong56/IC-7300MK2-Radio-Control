/*
 * radio_driver.h: the radio driver ABI, contract v1.
 *
 * This is the only seam that knows a radio exists. A driver is a shared
 * library (.so / .dylib) that exports exactly one symbol, rd_get_driver(),
 * returning a table of functions. The device manager loads it with dlopen().
 *
 * Drivers translate catalog keys (packages/radio-model/catalog.yaml), such
 * as "rx.freq_hz", into their protocol: CI-V for Icom, SNMP for commercial
 * radios, and so on. Per-model details live in a profile file that the
 * driver reads, so many radios need a new profile, not new code.
 *
 * THREADING
 *   The device manager calls every function for one rd_ctx from a single
 *   thread, one call at a time. Different rd_ctx instances may be used from
 *   different threads at once, so drivers must not keep mutable globals.
 *   A driver may call host->on_event() only from inside poll(), set(), or
 *   action(), on the calling thread.
 *
 * MEMORY
 *   Strings passed in are owned by the caller and valid only during the call.
 *   Strings a driver returns through char ** out-parameters are allocated by
 *   the driver and released by the device manager with free_mem().
 *   String values inside rd_value arrays returned by get() are owned by the
 *   driver and stay valid until the next call on the same rd_ctx.
 *
 * ERRORS
 *   Every function returning int returns RD_OK or a negative rd_status.
 *   last_error() gives a human-readable message for the last failure.
 *
 * VERSIONING
 *   The device manager refuses a driver whose abi_version major differs from
 *   RD_ABI_VERSION_MAJOR. New functions are only ever appended to rd_driver,
 *   with struct_size telling the host which ones exist (minor versions).
 */

#ifndef RADIO_DRIVER_H
#define RADIO_DRIVER_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define RD_ABI_VERSION_MAJOR 1u
#define RD_ABI_VERSION_MINOR 0u
#define RD_ABI_VERSION ((RD_ABI_VERSION_MAJOR << 16) | RD_ABI_VERSION_MINOR)

#if defined(_WIN32)
#define RD_EXPORT __declspec(dllexport)
#else
#define RD_EXPORT __attribute__((visibility("default")))
#endif

/* ------------------------------------------------------------- status codes */

typedef enum rd_status {
    RD_OK = 0,
    RD_E_INVALID_ARG = -1,   /* bad pointer, malformed JSON or config        */
    RD_E_UNKNOWN_KEY = -2,   /* key not in the catalog                       */
    RD_E_UNSUPPORTED = -3,   /* in the catalog, but not on this radio        */
    RD_E_READ_ONLY = -4,     /* key cannot be written                        */
    RD_E_WRONG_TYPE = -5,    /* value type does not match the catalog type   */
    RD_E_RANGE = -6,         /* value outside the radio's range              */
    RD_E_REJECTED = -7,      /* the radio answered "no" (for example CI-V NG) */
    RD_E_TIMEOUT = -8,       /* no answer in time                            */
    RD_E_COMM = -9,          /* link error: port closed, frame corrupted ... */
    RD_E_BUSY = -10,         /* radio busy (for example tuning or keyed)     */
    RD_E_NOMEM = -11,
    RD_E_INTERNAL = -12
} rd_status;

/* ------------------------------------------------------------------ values */

typedef enum rd_type {
    RD_TYPE_INT = 1,    /* int64: frequencies in Hz, channels, dB      */
    RD_TYPE_REAL = 2,   /* double: watts, percentages, SWR, volts      */
    RD_TYPE_BOOL = 3,   /* 0 or 1                                      */
    RD_TYPE_ENUM = 4,   /* catalog enum value, for example "USB"       */
    RD_TYPE_STRING = 5
} rd_type;

/* One key and its typed value. `key` is a catalog key or meter key. */
typedef struct rd_value {
    const char *key;
    rd_type type;
    union {
        int64_t i;
        double r;
        int b;
        const char *s;  /* RD_TYPE_ENUM and RD_TYPE_STRING */
    } v;
} rd_value;

/* ------------------------------------------------------------------ events */

typedef enum rd_event_kind {
    /* Settings changed on the radio: front panel, CI-V transceive, or a
       difference found while polling. vals holds the new values. */
    RD_EVENT_STATE = 1,
    /* Meter readings. vals holds "meter.*" keys as RD_TYPE_REAL. */
    RD_EVENT_TELEMETRY = 2,
    /* Alarm raised or cleared. One value: key "alarm.<CODE>" (catalog alarm
       code), RD_TYPE_BOOL, 1 = active. */
    RD_EVENT_ALARM = 3,
    /* Link state. One value: key "link.state", RD_TYPE_ENUM, one of
       "ONLINE", "DEGRADED", "OFFLINE". */
    RD_EVENT_LINK = 4
} rd_event_kind;

typedef enum rd_log_level {
    RD_LOG_DEBUG = 0,
    RD_LOG_INFO = 1,
    RD_LOG_WARN = 2,
    RD_LOG_ERROR = 3
} rd_log_level;

/* Services the device manager gives a driver instance. */
typedef struct rd_host {
    uint32_t struct_size;  /* sizeof(rd_host) as compiled by the host */
    void *user;            /* passed back unchanged in every callback */
    void (*on_event)(void *user, rd_event_kind kind, const rd_value *vals, size_t n);
    void (*log)(void *user, rd_log_level level, const char *message);
} rd_host;

/* --------------------------------------------------------------- the table */

typedef struct rd_ctx rd_ctx; /* opaque: one connected radio */

typedef struct rd_driver {
    uint32_t struct_size;      /* sizeof(rd_driver) as compiled by the driver */
    uint32_t abi_version;      /* RD_ABI_VERSION                              */
    const char *driver_id;     /* stable id, for example "icom-civ"           */
    const char *driver_version;/* semantic version of this driver build       */

    /*
     * Creates an instance and connects. config_json contains:
     *   "profile":    the parsed profile document (driver specific)
     *   "connection": transport settings, for example
     *                 {"transport":"serial","port":"/dev/ttyUSB0","baud":115200}
     *                 or {"transport":"tcp","host":"127.0.0.1","port":50001}
     * The host is copied; it must outlive the instance.
     * Returns RD_OK even if the radio is off; report that with RD_EVENT_LINK.
     */
    int (*open)(const rd_host *host, const char *config_json, rd_ctx **out);

    /* Disconnects and frees the instance. Never fails. */
    void (*close)(rd_ctx *ctx);

    /*
     * Returns the capabilities document as JSON, following
     * packages/radio-model/schema/capabilities.schema.json.
     * Free *capabilities_json with free_mem().
     */
    int (*describe)(rd_ctx *ctx, char **capabilities_json);

    /*
     * Reads n keys. out[i].key is set to keys[i]; out[i].type and out[i].v
     * are filled. On failure, returns the first error; out is undefined.
     */
    int (*get)(rd_ctx *ctx, const char *const *keys, size_t n, rd_value *out);

    /*
     * Writes n values as one batch, in the order given. The device manager
     * has already validated keys, types and ranges against capabilities, but
     * drivers must still refuse invalid input. On failure, sets *n_applied to
     * how many values were written so the host can roll back. n_applied may
     * be NULL.
     */
    int (*set)(rd_ctx *ctx, const rd_value *vals, size_t n, size_t *n_applied);

    /*
     * Runs a catalog action ("atu.tune", "vfo.swap", ...). args_json may be
     * NULL. *result_json may be set to a JSON object (free with free_mem())
     * or left NULL.
     */
    int (*action)(rd_ctx *ctx, const char *name, const char *args_json, char **result_json);

    /*
     * Does pending I/O for up to timeout_ms: reads unsolicited frames
     * (for example CI-V transceive or SNMP traps), runs the driver's own
     * polling schedule, and emits events. meters_wanted tells the driver
     * whether anyone is watching meters (poll them fast) or not (slow).
     */
    int (*poll)(rd_ctx *ctx, int timeout_ms, int meters_wanted);

    /* Message for the last failure on this ctx; never NULL. Owned by the ctx. */
    const char *(*last_error)(rd_ctx *ctx);

    /* Frees memory returned through char ** out-parameters. */
    void (*free_mem)(void *ptr);
} rd_driver;

/* The one symbol every driver exports. */
typedef const rd_driver *(*rd_get_driver_fn)(void);
#define RD_ENTRY_SYMBOL "rd_get_driver"

#ifdef __cplusplus
}
#endif

#endif /* RADIO_DRIVER_H */
