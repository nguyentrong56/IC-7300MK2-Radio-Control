/*
 * json.h: a small JSON reader and writer for the drivers.
 *
 * The reader parses a whole document into a tree (json_parse) that is freed
 * with json_free. The writer appends to a growable string buffer.
 * Enough for driver configs and capability documents; not a general library.
 */

#ifndef RD_JSON_H
#define RD_JSON_H

#include <stddef.h>
#include <stdint.h>

typedef enum json_type {
    JSON_NULL,
    JSON_BOOL,
    JSON_NUMBER,
    JSON_STRING,
    JSON_ARRAY,
    JSON_OBJECT
} json_type;

typedef struct json json;

struct json {
    json_type type;
    char *key;       /* member name when inside an object */
    json *next;      /* next element or member */
    json *child;     /* first element or member */
    char *str;       /* JSON_STRING */
    double num;      /* JSON_NUMBER */
    int boolean;     /* JSON_BOOL */
};

/* Parses text. Returns NULL and writes a message to err on failure. */
json *json_parse(const char *text, char *err, size_t errlen);
void json_free(json *j);

/* Object member, or NULL. */
const json *json_get(const json *obj, const char *key);
/* Follows a path of members: json_path(j, "civ", "default_address", NULL). */
const json *json_path(const json *j, ...);
size_t json_len(const json *arr);
const json *json_at(const json *arr, size_t i);

/* Typed access with a default when missing or of the wrong type. */
const char *json_str(const json *j, const char *def);
double json_num(const json *j, double def);
int json_bool(const json *j, int def);
/* An integer: def when missing, not a number, or outside [min, max]
   (fractions are cut). Never casts an out-of-range double, which C leaves
   undefined. */
long long json_int(const json *j, long long def, long long min, long long max);

/* ------------------------------------------------------------- writer */

typedef struct sbuf {
    char *data;
    size_t len, cap;
    int failed; /* out of memory */
} sbuf;

void sb_init(sbuf *b);
void sb_free(sbuf *b);
void sb_raw(sbuf *b, const char *s);
void sb_fmt(sbuf *b, const char *fmt, ...);
/* Writes s as a JSON string literal. */
void sb_str(sbuf *b, const char *s);
/* Writes a parsed value back as JSON. */
void sb_json(sbuf *b, const json *j);
/* Hands over the string (caller frees with free()). NULL if out of memory. */
char *sb_take(sbuf *b);

#endif
