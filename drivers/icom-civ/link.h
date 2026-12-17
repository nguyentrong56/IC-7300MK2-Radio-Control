/*
 * link.h: the CI-V byte link (serial port or TCP) and frame decoding.
 *
 * A frame is FE FE <to> <from> <payload...> FD. Frames that contain the
 * jam code FC (a bus collision) are dropped, as are overlong frames.
 */

#ifndef CIV_LINK_H
#define CIV_LINK_H

#include <stddef.h>
#include <stdint.h>

#include "json.h"

#define CIV_MAX_FRAME 64

typedef enum civ_transport { CIV_TCP = 1, CIV_SERIAL = 2 } civ_transport;

typedef struct civ_frame {
    uint8_t to, from;
    uint8_t payload[CIV_MAX_FRAME];
    size_t len;
} civ_frame;

typedef struct civ_link {
    civ_transport transport;
    int fd;              /* -1 when closed */
    char host[256];
    int port;
    char device[256];
    int baud;
    /* decoder state */
    uint8_t buf[CIV_MAX_FRAME + 4];
    size_t len;
    int fe_seen;
    int in_frame;
} civ_link;

/* Reads {"transport":"tcp","host":...,"port":...} or
   {"transport":"serial","port":"/dev/ttyUSB0","baud":115200}. Does not connect. */
int civ_link_config(civ_link *l, const json *connection, char *err, size_t errlen);
/* Connects. 0 on success, -1 with err set. */
int civ_link_open(civ_link *l, char *err, size_t errlen);
void civ_link_close(civ_link *l);
int civ_link_is_open(const civ_link *l);
/* Writes a frame, optionally after `preamble` extra FE bytes. 0 or -1. */
int civ_link_send(civ_link *l, uint8_t to, uint8_t from, const uint8_t *payload, size_t len, int preamble,
                  char *err, size_t errlen);
/* Waits up to timeout_ms for one frame: 1 = got one, 0 = timeout, -1 = link lost. */
int civ_link_recv(civ_link *l, int timeout_ms, civ_frame *out, char *err, size_t errlen);

/* Milliseconds on a monotonic clock. */
int64_t civ_now_ms(void);

#endif
