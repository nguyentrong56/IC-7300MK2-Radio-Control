#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE
#if defined(__APPLE__)
#define _DARWIN_C_SOURCE
#endif

#include "link.h"

#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#define FE 0xFE
#define FD 0xFD
#define FC 0xFC

int64_t civ_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

int civ_link_config(civ_link *l, const json *c, char *err, size_t errlen) {
    memset(l, 0, sizeof *l);
    l->fd = -1;
    const char *t = json_str(json_get(c, "transport"), NULL);
    if (!t) {
        snprintf(err, errlen, "connection.transport is required (tcp or serial)");
        return -1;
    }
    if (strcmp(t, "tcp") == 0) {
        l->transport = CIV_TCP;
        snprintf(l->host, sizeof l->host, "%s", json_str(json_get(c, "host"), "127.0.0.1"));
        l->port = (int)json_num(json_get(c, "port"), 0);
        if (l->port <= 0 || l->port > 65535) {
            snprintf(err, errlen, "connection.port must be a TCP port number");
            return -1;
        }
        return 0;
    }
    if (strcmp(t, "serial") == 0) {
        l->transport = CIV_SERIAL;
        const char *dev = json_str(json_get(c, "port"), NULL);
        if (!dev) {
            snprintf(err, errlen, "connection.port must name the serial device, for example /dev/ttyUSB0");
            return -1;
        }
        snprintf(l->device, sizeof l->device, "%s", dev);
        l->baud = (int)json_num(json_get(c, "baud"), 115200);
        return 0;
    }
    snprintf(err, errlen, "unknown transport \"%s\" (use tcp or serial)", t);
    return -1;
}

static speed_t baud_constant(int baud) {
    switch (baud) {
    case 4800: return B4800;
    case 9600: return B9600;
    case 19200: return B19200;
    case 38400: return B38400;
    case 57600: return B57600;
    case 115200: return B115200;
    default: return 0;
    }
}

static int open_serial(civ_link *l, char *err, size_t errlen) {
    speed_t speed = baud_constant(l->baud);
    if (!speed) {
        snprintf(err, errlen, "unsupported baud rate %d", l->baud);
        return -1;
    }
    int fd = open(l->device, O_RDWR | O_NOCTTY | O_NONBLOCK);
    if (fd < 0) {
        snprintf(err, errlen, "cannot open %s: %s", l->device, strerror(errno));
        return -1;
    }
    struct termios tio;
    if (tcgetattr(fd, &tio) != 0) {
        snprintf(err, errlen, "%s is not a serial port: %s", l->device, strerror(errno));
        close(fd);
        return -1;
    }
    cfmakeraw(&tio);
    tio.c_cflag |= CLOCAL | CREAD;
    tio.c_cflag &= ~(tcflag_t)CRTSCTS;
    tio.c_cc[VMIN] = 0;
    tio.c_cc[VTIME] = 0;
    cfsetispeed(&tio, speed);
    cfsetospeed(&tio, speed);
    if (tcsetattr(fd, TCSANOW, &tio) != 0) {
        snprintf(err, errlen, "cannot configure %s: %s", l->device, strerror(errno));
        close(fd);
        return -1;
    }
    tcflush(fd, TCIOFLUSH);
    l->fd = fd;
    return 0;
}

static int open_tcp(civ_link *l, char *err, size_t errlen) {
    char port[16];
    snprintf(port, sizeof port, "%d", l->port);
    struct addrinfo hints = {0}, *res = NULL;
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    int rc = getaddrinfo(l->host, port, &hints, &res);
    if (rc != 0) {
        snprintf(err, errlen, "cannot resolve %s: %s", l->host, gai_strerror(rc));
        return -1;
    }
    int fd = -1;
    for (struct addrinfo *a = res; a; a = a->ai_next) {
        fd = socket(a->ai_family, a->ai_socktype, a->ai_protocol);
        if (fd < 0) continue;
        fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
        if (connect(fd, a->ai_addr, a->ai_addrlen) == 0) break;
        if (errno == EINPROGRESS) {
            struct pollfd p = {fd, POLLOUT, 0};
            int so = 0;
            socklen_t sl = sizeof so;
            if (poll(&p, 1, 2000) == 1 && getsockopt(fd, SOL_SOCKET, SO_ERROR, &so, &sl) == 0 && so == 0) break;
            errno = so ? so : ETIMEDOUT;
        }
        close(fd);
        fd = -1;
    }
    freeaddrinfo(res);
    if (fd < 0) {
        snprintf(err, errlen, "cannot connect to %s:%d: %s", l->host, l->port, strerror(errno));
        return -1;
    }
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
#ifdef SO_NOSIGPIPE
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
    l->fd = fd;
    return 0;
}

int civ_link_open(civ_link *l, char *err, size_t errlen) {
    civ_link_close(l);
    l->len = 0;
    l->fe_seen = 0;
    l->in_frame = 0;
    return l->transport == CIV_TCP ? open_tcp(l, err, errlen) : open_serial(l, err, errlen);
}

void civ_link_close(civ_link *l) {
    if (l->fd >= 0) close(l->fd);
    l->fd = -1;
}

int civ_link_is_open(const civ_link *l) {
    return l->fd >= 0;
}

static int write_all(civ_link *l, const uint8_t *p, size_t n, char *err, size_t errlen) {
    int64_t deadline = civ_now_ms() + 1000;
    while (n > 0) {
        ssize_t w;
#ifdef MSG_NOSIGNAL
        if (l->transport == CIV_TCP) w = send(l->fd, p, n, MSG_NOSIGNAL);
        else w = write(l->fd, p, n);
#else
        w = write(l->fd, p, n);
#endif
        if (w > 0) {
            p += w;
            n -= (size_t)w;
            continue;
        }
        if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) {
            int left = (int)(deadline - civ_now_ms());
            if (left <= 0) {
                snprintf(err, errlen, "write timed out");
                return -1;
            }
            struct pollfd pf = {l->fd, POLLOUT, 0};
            poll(&pf, 1, left);
            continue;
        }
        snprintf(err, errlen, "write failed: %s", w < 0 ? strerror(errno) : "closed");
        civ_link_close(l);
        return -1;
    }
    return 0;
}

int civ_link_send(civ_link *l, uint8_t to, uint8_t from, const uint8_t *payload, size_t len, int preamble,
                  char *err, size_t errlen) {
    if (l->fd < 0) {
        snprintf(err, errlen, "not connected");
        return -1;
    }
    uint8_t frame[CIV_MAX_FRAME + 8];
    if (len > CIV_MAX_FRAME) {
        snprintf(err, errlen, "command too long");
        return -1;
    }
    if (preamble > 0) {
        uint8_t fes[64];
        memset(fes, FE, sizeof fes);
        while (preamble > 0) {
            size_t n = preamble > (int)sizeof fes ? sizeof fes : (size_t)preamble;
            if (write_all(l, fes, n, err, errlen) != 0) return -1;
            preamble -= (int)n;
        }
    }
    size_t n = 0;
    frame[n++] = FE;
    frame[n++] = FE;
    frame[n++] = to;
    frame[n++] = from;
    memcpy(frame + n, payload, len);
    n += len;
    frame[n++] = FD;
    return write_all(l, frame, n, err, errlen);
}

/* Feeds one byte; returns 1 when a complete frame is in *out. */
static int decode_byte(civ_link *l, uint8_t b, civ_frame *out) {
    if (!l->in_frame) {
        if (b == FE) {
            if (++l->fe_seen >= 2) {
                l->in_frame = 1;
                l->len = 0;
            }
        } else {
            l->fe_seen = 0;
        }
        return 0;
    }
    if (b == FE && l->len == 0) return 0; /* extra preamble */
    if (b == FC) { /* collision: drop this frame */
        l->in_frame = 0;
        l->fe_seen = 0;
        l->len = 0;
        return 0;
    }
    if (b == FE) { /* a new frame started: drop this one, count the FE */
        l->in_frame = 0;
        l->fe_seen = 1;
        l->len = 0;
        return 0;
    }
    if (b == FD) {
        l->in_frame = 0;
        l->fe_seen = 0;
        if (l->len < 3) return 0;
        out->to = l->buf[0];
        out->from = l->buf[1];
        out->len = l->len - 2;
        memcpy(out->payload, l->buf + 2, out->len);
        l->len = 0;
        return 1;
    }
    if (l->len >= CIV_MAX_FRAME + 2) { /* overlong: <to> <from> and at most CIV_MAX_FRAME of payload */
        l->in_frame = 0;
        l->fe_seen = 0;
        l->len = 0;
        return 0;
    }
    l->buf[l->len++] = b;
    return 0;
}

int civ_link_recv(civ_link *l, int timeout_ms, civ_frame *out, char *err, size_t errlen) {
    if (l->fd < 0) {
        snprintf(err, errlen, "not connected");
        return -1;
    }
    int64_t deadline = civ_now_ms() + (timeout_ms > 0 ? timeout_ms : 0);
    for (;;) {
        /* Read one byte at a time from the kernel buffer so that bytes after
           this frame stay queued for the next call. */
        uint8_t b;
        ssize_t r = read(l->fd, &b, 1);
        if (r == 1) {
            if (decode_byte(l, b, out)) return 1;
            continue;
        }
        if (r == 0) {
            if (l->transport == CIV_TCP) {
                snprintf(err, errlen, "connection closed by %s:%d", l->host, l->port);
                civ_link_close(l);
                return -1;
            }
            /* serial: no data yet */
        } else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
            snprintf(err, errlen, "read failed: %s", strerror(errno));
            civ_link_close(l);
            return -1;
        }
        int left = (int)(deadline - civ_now_ms());
        if (left <= 0) return 0;
        struct pollfd pf = {l->fd, POLLIN, 0};
        int pr = poll(&pf, 1, left);
        if (pr < 0 && errno != EINTR) {
            snprintf(err, errlen, "poll failed: %s", strerror(errno));
            return -1;
        }
        if (pr > 0 && (pf.revents & (POLLERR | POLLNVAL))) {
            snprintf(err, errlen, "link error");
            civ_link_close(l);
            return -1;
        }
        if (pr == 0) return 0;
        if (pf.revents & POLLHUP && !(pf.revents & POLLIN)) {
            snprintf(err, errlen, "link hung up");
            civ_link_close(l);
            return -1;
        }
    }
}
