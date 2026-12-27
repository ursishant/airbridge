#ifndef AIRBRIDGE_CLIPBOARD_PROTOCOL_H
#define AIRBRIDGE_CLIPBOARD_PROTOCOL_H

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/*
 * Shared NDJSON protocol helpers for AirBridge native clipboard helpers.
 *
 * Security guardrail:
 *   NEVER write raw clipboard payloads to stderr or diagnostic logs.
 *   All clipboard events are emitted exclusively as single-line JSON on stdout.
 */

#define AB_CLIP_MAX_TEXT_BYTES (256u * 1024u)
#define AB_CLIP_MAX_IMAGE_BYTES (10u * 1024u * 1024u)
#define AB_CLIP_DEFAULT_POLL_MS 250

static inline void ab_json_write_escaped(FILE *out, const char *data, size_t len) {
  static const char hex[] = "0123456789abcdef";
  fputc('"', out);
  for (size_t i = 0; i < len; i++) {
    unsigned char c = (unsigned char)data[i];
    switch (c) {
      case '"':
        fputs("\\\"", out);
        break;
      case '\\':
        fputs("\\\\", out);
        break;
      case '\b':
        fputs("\\b", out);
        break;
      case '\f':
        fputs("\\f", out);
        break;
      case '\n':
        fputs("\\n", out);
        break;
      case '\r':
        fputs("\\r", out);
        break;
      case '\t':
        fputs("\\t", out);
        break;
      default:
        if (c < 0x20u) {
          fputs("\\u00", out);
          fputc(hex[(c >> 4) & 0x0fu], out);
          fputc(hex[c & 0x0fu], out);
        } else {
          fputc((int)c, out);
        }
        break;
    }
  }
  fputc('"', out);
}

static inline void ab_base64_write(FILE *out, const uint8_t *data, size_t len) {
  static const char b64[] =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  size_t i = 0;
  char chunk[4096];
  size_t pos = 0;

  while (i < len) {
    uint32_t a = data[i++];
    uint32_t b = i < len ? data[i++] : 0u;
    uint32_t c = i < len ? data[i++] : 0u;
    size_t rem = (i > len) ? 0u : 0u;
    (void)rem;

    size_t consumed = 3u;
    if (i == len) {
      size_t mod = len % 3u;
      if (mod == 1u) {
        consumed = 1u;
      } else if (mod == 2u) {
        consumed = 2u;
      }
    }

    uint32_t triple = (a << 16) | (b << 8) | c;
    chunk[pos++] = b64[(triple >> 18) & 0x3fu];
    chunk[pos++] = b64[(triple >> 12) & 0x3fu];
    chunk[pos++] = (consumed >= 2u) ? b64[(triple >> 6) & 0x3fu] : '=';
    chunk[pos++] = (consumed >= 3u) ? b64[triple & 0x3fu] : '=';

    if (pos >= sizeof(chunk) - 4u) {
      fwrite(chunk, 1, pos, out);
      pos = 0;
    }
  }

  if (pos > 0) {
    fwrite(chunk, 1, pos, out);
  }
}

static inline void ab_emit_ready(const char *platform, const char *backend) {
  fputs("{\"type\":\"ready\",\"platform\":", stdout);
  ab_json_write_escaped(stdout, platform, strlen(platform));
  fputs(",\"backend\":", stdout);
  ab_json_write_escaped(stdout, backend, strlen(backend));
  fputs("}\n", stdout);
  fflush(stdout);
}

static inline void ab_emit_skipped(const char *seq, const char *reason,
                            const char *marker) {
  fputs("{\"type\":\"skipped\",\"seq\":", stdout);
  ab_json_write_escaped(stdout, seq, strlen(seq));
  fputs(",\"reason\":", stdout);
  ab_json_write_escaped(stdout, reason, strlen(reason));
  if (marker && marker[0] != '\0') {
    fputs(",\"marker\":", stdout);
    ab_json_write_escaped(stdout, marker, strlen(marker));
  }
  fputs("}\n", stdout);
  fflush(stdout);
}

static inline void ab_emit_text(const char *seq, const char *text, size_t len) {
  fputs("{\"type\":\"clipboard\",\"seq\":", stdout);
  ab_json_write_escaped(stdout, seq, strlen(seq));
  fputs(",\"kind\":\"text\",\"text\":", stdout);
  ab_json_write_escaped(stdout, text, len);
  fputs("}\n", stdout);
  fflush(stdout);
}

static inline void ab_emit_image(const char *seq, const char *mime_type,
                          const uint8_t *bytes, size_t len) {
  fputs("{\"type\":\"clipboard\",\"seq\":", stdout);
  ab_json_write_escaped(stdout, seq, strlen(seq));
  fputs(",\"kind\":\"image\",\"mimeType\":", stdout);
  ab_json_write_escaped(stdout, mime_type, strlen(mime_type));
  fputs(",\"dataBase64\":\"", stdout);
  ab_base64_write(stdout, bytes, len);
  fputs("\"}\n", stdout);
  fflush(stdout);
}

static inline void ab_emit_empty(const char *seq) {
  fputs("{\"type\":\"empty\",\"seq\":", stdout);
  ab_json_write_escaped(stdout, seq, strlen(seq));
  fputs("}\n", stdout);
  fflush(stdout);
}

static inline int ab_json_contains_key_true(const char *line, const char *key) {
  char pattern[128];
  int n = snprintf(pattern, sizeof(pattern), "\"%s\"", key);
  if (n <= 0 || (size_t)n >= sizeof(pattern)) {
    return -1;
  }
  const char *p = strstr(line, pattern);
  if (!p) {
    return -1;
  }
  p += (size_t)n;
  while (*p == ' ' || *p == '\t' || *p == ':') {
    p++;
  }
  if (strncmp(p, "true", 4) == 0) {
    return 1;
  }
  if (strncmp(p, "false", 5) == 0) {
    return 0;
  }
  return -1;
}

static inline int ab_json_extract_int(const char *line, const char *key, int *out) {
  char pattern[128];
  int n = snprintf(pattern, sizeof(pattern), "\"%s\"", key);
  if (n <= 0 || (size_t)n >= sizeof(pattern)) {
    return 0;
  }
  const char *p = strstr(line, pattern);
  if (!p) {
    return 0;
  }
  p += (size_t)n;
  while (*p == ' ' || *p == '\t' || *p == ':') {
    p++;
  }
  char *endptr = NULL;
  long val = strtol(p, &endptr, 10);
  if (endptr == p) {
    return 0;
  }
  *out = (int)val;
  return 1;
}

static inline int ab_json_cmd_is(const char *line, const char *cmd_name) {
  const char *p = strstr(line, "\"cmd\"");
  if (!p) {
    return 0;
  }
  p += 5;
  while (*p == ' ' || *p == '\t' || *p == ':') {
    p++;
  }
  if (*p != '"') {
    return 0;
  }
  p++;
  size_t len = strlen(cmd_name);
  return strncmp(p, cmd_name, len) == 0 && p[len] == '"';
}

#endif /* AIRBRIDGE_CLIPBOARD_PROTOCOL_H */
