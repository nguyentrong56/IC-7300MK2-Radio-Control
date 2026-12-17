/*
 * ber.h: the SNMPv2c messages the snmp-generic driver sends and receives,
 * in BER (X.690 / RFC 3416). Only what a manager needs: it encodes
 * GetRequest and SetRequest, and decodes Response. Decoding is strict and
 * bounded: every length is checked against the buffer, so a hostile or
 * damaged datagram is rejected, never read past.
 */

#ifndef RD_SNMP_BER_H
#define RD_SNMP_BER_H

#include <stddef.h>
#include <stdint.h>

#define SNMP_MAX_ARCS 128
#define SNMP_MAX_VARBINDS 64
#define SNMP_MAX_MSG 65507
#define SNMP_MAX_STR 256

/* BER tags of values. */
enum {
    SNMP_INTEGER = 0x02,
    SNMP_OCTET_STRING = 0x04,
    SNMP_NULL = 0x05,
    SNMP_OID = 0x06,
    SNMP_IPADDRESS = 0x40,
    SNMP_COUNTER32 = 0x41,
    SNMP_GAUGE32 = 0x42,
    SNMP_TIMETICKS = 0x43,
    SNMP_OPAQUE = 0x44,
    SNMP_COUNTER64 = 0x46,
    SNMP_NO_SUCH_OBJECT = 0x80,
    SNMP_NO_SUCH_INSTANCE = 0x81,
    SNMP_END_OF_MIB_VIEW = 0x82
};

/* PDU tags. */
enum {
    SNMP_PDU_GET = 0xA0,
    SNMP_PDU_GETNEXT = 0xA1,
    SNMP_PDU_RESPONSE = 0xA2,
    SNMP_PDU_SET = 0xA3
};

/* error-status values (RFC 3416). */
enum {
    SNMP_ERR_NONE = 0, SNMP_ERR_TOO_BIG = 1, SNMP_ERR_NO_SUCH_NAME = 2, SNMP_ERR_BAD_VALUE = 3,
    SNMP_ERR_READ_ONLY = 4, SNMP_ERR_GEN = 5, SNMP_ERR_NO_ACCESS = 6, SNMP_ERR_WRONG_TYPE = 7,
    SNMP_ERR_WRONG_LENGTH = 8, SNMP_ERR_WRONG_ENCODING = 9, SNMP_ERR_WRONG_VALUE = 10,
    SNMP_ERR_NO_CREATION = 11, SNMP_ERR_INCONSISTENT_VALUE = 12, SNMP_ERR_RESOURCE_UNAVAILABLE = 13,
    SNMP_ERR_COMMIT_FAILED = 14, SNMP_ERR_UNDO_FAILED = 15, SNMP_ERR_AUTHORIZATION = 16,
    SNMP_ERR_NOT_WRITABLE = 17, SNMP_ERR_INCONSISTENT_NAME = 18
};

typedef struct snmp_oid {
    uint32_t arc[SNMP_MAX_ARCS];
    size_t n;
} snmp_oid;

typedef struct snmp_value {
    uint8_t tag;
    int64_t i;          /* INTEGER                                   */
    uint64_t u;         /* Counter32, Gauge32, TimeTicks, Counter64  */
    snmp_oid oid;       /* OBJECT IDENTIFIER                          */
    char str[SNMP_MAX_STR]; /* OCTET STRING, cut and NUL terminated   */
    size_t str_len;     /* full length on the wire                    */
} snmp_value;

typedef struct snmp_varbind {
    snmp_oid name;
    snmp_value value;
} snmp_varbind;

typedef struct snmp_pdu {
    uint8_t type;
    int32_t request_id;
    int error_status;
    int error_index;
    size_t n;
    snmp_varbind vb[SNMP_MAX_VARBINDS];
} snmp_pdu;

/* Parses "1.3.6.1.2.1.1.2.0" (leading dot allowed). 0 on success. */
int snmp_oid_parse(const char *s, snmp_oid *out);
/* Writes the dotted form into buf. */
void snmp_oid_format(const snmp_oid *o, char *buf, size_t len);
int snmp_oid_equal(const snmp_oid *a, const snmp_oid *b);

/*
 * Encodes a v2c message. Values of GET varbinds are ignored (NULL is sent).
 * Returns the length written to out, or -1 if it does not fit.
 */
int snmp_encode(const char *community, const snmp_pdu *pdu, uint8_t *out, size_t cap);

/*
 * Decodes a v2c message. 0 on success; -1 if malformed, with a reason in err.
 * community_out (may be NULL) receives the community, cut to its size.
 */
int snmp_decode(const uint8_t *in, size_t len, snmp_pdu *pdu, char *community_out, size_t community_cap,
                char *err, size_t errlen);

const char *snmp_error_name(int status);

#endif
