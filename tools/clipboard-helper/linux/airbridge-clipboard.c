#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#include "../common/clipboard_protocol.h"

typedef enum {
  BACKEND_NONE = 0,
  BACKEND_WAYLAND = 1,
  BACKEND_X11 = 2,
} linux_backend_t;

static volatile sig_atomic_t g_running = 1;
static int g_allow_password_clips = 0;
static int g_poll_interval_ms = AB_CLIP_DEFAULT_POLL_MS;
static uint64_t g_seq_counter = 0;
static uint64_t g_last_hash = 0;
static int g_has_last_hash = 0;
static int g_last_was_secret = 0;

static void handle_signal(int sig) {
  (void)sig;
  g_running = 0;
}

static uint64_t fnv1a_64(const uint8_t *data, size_t len) {
  uint64_t h = 14695981039346656037ULL;
  for (size_t i = 0; i < len; i++) {
    h ^= (uint64_t)data[i];
    h *= 1099511628211ULL;
  }
  return h;
}

static int run_capture(char *const argv[], uint8_t **out_buf, size_t *out_len,
                       size_t max_bytes) {
  *out_buf = NULL;
  *out_len = 0;

  int pipefd[2];
  if (pipe(pipefd) != 0) {
    return -1;
  }

  pid_t pid = fork();
  if (pid < 0) {
    close(pipefd[0]);
    close(pipefd[1]);
    return -1;
  }

  if (pid == 0) {
    close(pipefd[0]);
    if (dup2(pipefd[1], STDOUT_FILENO) < 0) {
      _exit(127);
    }
    close(pipefd[1]);
    /* Redirect stderr to /dev/null so child tools never leak payload hints. */
    FILE *devnull = fopen("/dev/null", "w");
    if (devnull) {
      dup2(fileno(devnull), STDERR_FILENO);
      fclose(devnull);
    }
    execvp(argv[0], argv);
    _exit(127);
  }

  close(pipefd[1]);
  size_t cap = 4096;
  size_t len = 0;
  uint8_t *buf = (uint8_t *)malloc(cap);
  if (!buf) {
    close(pipefd[0]);
    int st = 0;
    waitpid(pid, &st, 0);
    return -1;
  }

  int overflow = 0;
  for (;;) {
    uint8_t tmp[4096];
    ssize_t n = read(pipefd[0], tmp, sizeof(tmp));
    if (n < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (n == 0) break;
    if (len + (size_t)n > max_bytes) {
      overflow = 1;
      break;
    }
    if (len + (size_t)n + 1u > cap) {
      size_t next_cap = cap * 2u;
      while (next_cap < len + (size_t)n + 1u) {
        next_cap *= 2u;
      }
      uint8_t *grown = (uint8_t *)realloc(buf, next_cap);
      if (!grown) {
        overflow = 1;
        break;
      }
      buf = grown;
      cap = next_cap;
    }
    memcpy(buf + len, tmp, (size_t)n);
    len += (size_t)n;
  }
  close(pipefd[0]);

  if (overflow) {
    kill(pid, SIGTERM);
  }

  int status = 0;
  while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
  }

  if (overflow || !WIFEXITED(status) || WEXITSTATUS(status) != 0) {
    free(buf);
    return -1;
  }

  buf[len] = '\0';
  *out_buf = buf;
  *out_len = len;
  return 0;
}

static int tool_in_path(const char *name) {
  const char *path_env = getenv("PATH");
  if (!path_env || !path_env[0]) {
    return 0;
  }
  char *copy = strdup(path_env);
  if (!copy) {
    return 0;
  }
  int found = 0;
  char *saveptr = NULL;
  for (char *dir = strtok_r(copy, ":", &saveptr); dir != NULL;
       dir = strtok_r(NULL, ":", &saveptr)) {
    char candidate[1024];
    int n = snprintf(candidate, sizeof(candidate), "%s/%s", dir, name);
    if (n > 0 && (size_t)n < sizeof(candidate) && access(candidate, X_OK) == 0) {
      found = 1;
      break;
    }
  }
  free(copy);
  return found;
}

static linux_backend_t detect_backend(void) {
  const char *wayland = getenv("WAYLAND_DISPLAY");
  if (wayland && wayland[0] != '\0' && tool_in_path("wl-paste")) {
    return BACKEND_WAYLAND;
  }
  const char *display = getenv("DISPLAY");
  if (display && display[0] != '\0' && tool_in_path("xclip")) {
    return BACKEND_X11;
  }
  return BACKEND_NONE;
}

static int targets_contain(const char *targets, const char *needle) {
  const char *p = targets;
  size_t nlen = strlen(needle);
  while (*p) {
    const char *eol = strchr(p, '\n');
    size_t line_len = eol ? (size_t)(eol - p) : strlen(p);
    while (line_len > 0 &&
           (p[line_len - 1] == '\r' || p[line_len - 1] == ' ' ||
            p[line_len - 1] == '\t')) {
      line_len--;
    }
    if (line_len == nlen && strncmp(p, needle, nlen) == 0) {
      return 1;
    }
    if (!eol) break;
    p = eol + 1;
  }
  return 0;
}

static int check_password_hint_secret(linux_backend_t backend) {
  uint8_t *buf = NULL;
  size_t len = 0;
  int rc = -1;
  if (backend == BACKEND_WAYLAND) {
    char *argv[] = {"wl-paste", "--no-newline", "--type",
                    "x-kde-passwordManagerHint", NULL};
    rc = run_capture(argv, &buf, &len, 256);
  } else if (backend == BACKEND_X11) {
    char *argv[] = {"xclip", "-selection", "clipboard", "-o",
                    "-t", "x-kde-passwordManagerHint", NULL};
    rc = run_capture(argv, &buf, &len, 256);
  }
  if (rc != 0 || !buf) {
    free(buf);
    return 0;
  }
  const char *start = (const char *)buf;
  while (*start == ' ' || *start == '\t' || *start == '\r' || *start == '\n') {
    start++;
  }
  size_t rem = strlen(start);
  while (rem > 0 && (start[rem - 1] == ' ' || start[rem - 1] == '\t' ||
                     start[rem - 1] == '\r' || start[rem - 1] == '\n')) {
    rem--;
  }
  int is_secret = (rem == 6 && strncmp(start, "secret", 6) == 0);
  free(buf);
  return is_secret;
}

static void inspect_linux_clipboard(linux_backend_t backend, int force_emit) {
  uint8_t *targets_buf = NULL;
  size_t targets_len = 0;
  int rc = -1;

  if (backend == BACKEND_WAYLAND) {
    char *argv[] = {"wl-paste", "--list-types", NULL};
    rc = run_capture(argv, &targets_buf, &targets_len, 64 * 1024);
  } else if (backend == BACKEND_X11) {
    char *argv[] = {"xclip", "-selection", "clipboard", "-o",
                    "-t", "TARGETS", NULL};
    rc = run_capture(argv, &targets_buf, &targets_len, 64 * 1024);
  }
  if (rc != 0 || !targets_buf) {
    free(targets_buf);
    return;
  }

  const char *targets = (const char *)targets_buf;

  /* Match KDE Connect: x-kde-passwordManagerHint == "secret". */
  if (!g_allow_password_clips &&
      targets_contain(targets, "x-kde-passwordManagerHint") &&
      check_password_hint_secret(backend)) {
    free(targets_buf);
    if (force_emit || !g_last_was_secret) {
      g_last_was_secret = 1;
      g_has_last_hash = 0;
      char seqBuf[64];
      snprintf(seqBuf, sizeof(seqBuf), "%llu",
               (unsigned long long)(++g_seq_counter));
      ab_emit_skipped(seqBuf, "concealed", "x-kde-passwordManagerHint");
    }
    return;
  }

  g_last_was_secret = 0;

  const char *img_mime = NULL;
  if (targets_contain(targets, "image/png")) {
    img_mime = "image/png";
  } else if (targets_contain(targets, "image/jpeg")) {
    img_mime = "image/jpeg";
  } else if (targets_contain(targets, "image/webp")) {
    img_mime = "image/webp";
  }

  if (img_mime) {
    uint8_t *img_buf = NULL;
    size_t img_len = 0;
    int img_rc = -1;
    if (backend == BACKEND_WAYLAND) {
      char *argv[] = {"wl-paste", "--type", (char *)img_mime, NULL};
      img_rc = run_capture(argv, &img_buf, &img_len, AB_CLIP_MAX_IMAGE_BYTES);
    } else {
      char *argv[] = {"xclip", "-selection", "clipboard", "-o",
                      "-t", (char *)img_mime, NULL};
      img_rc = run_capture(argv, &img_buf, &img_len, AB_CLIP_MAX_IMAGE_BYTES);
    }
    free(targets_buf);
    if (img_rc == 0 && img_buf && img_len > 0) {
      uint64_t h = fnv1a_64(img_buf, img_len) ^ 0x100000000ULL;
      if (force_emit || !g_has_last_hash || h != g_last_hash) {
        g_has_last_hash = 1;
        g_last_hash = h;
        char seqBuf[64];
        snprintf(seqBuf, sizeof(seqBuf), "%llu",
                 (unsigned long long)(++g_seq_counter));
        ab_emit_image(seqBuf, img_mime, img_buf, img_len);
      }
    }
    free(img_buf);
    return;
  }

  const char *text_mime = NULL;
  if (targets_contain(targets, "text/plain;charset=utf-8")) {
    text_mime = "text/plain;charset=utf-8";
  } else if (targets_contain(targets, "UTF8_STRING")) {
    text_mime = "UTF8_STRING";
  } else if (targets_contain(targets, "text/plain")) {
    text_mime = "text/plain";
  }

  free(targets_buf);
  if (!text_mime) {
    if (force_emit) {
      char seqBuf[64];
      snprintf(seqBuf, sizeof(seqBuf), "%llu",
               (unsigned long long)(++g_seq_counter));
      ab_emit_empty(seqBuf);
    }
    return;
  }

  uint8_t *txt_buf = NULL;
  size_t txt_len = 0;
  int txt_rc = -1;
  if (backend == BACKEND_WAYLAND) {
    char *argv[] = {"wl-paste", "--no-newline", "--type", (char *)text_mime,
                    NULL};
    txt_rc = run_capture(argv, &txt_buf, &txt_len, AB_CLIP_MAX_TEXT_BYTES);
  } else {
    char *argv[] = {"xclip", "-selection", "clipboard", "-o",
                    "-t", (char *)text_mime, NULL};
    txt_rc = run_capture(argv, &txt_buf, &txt_len, AB_CLIP_MAX_TEXT_BYTES);
  }

  if (txt_rc == 0 && txt_buf && txt_len > 0) {
    uint64_t h = fnv1a_64(txt_buf, txt_len);
    if (force_emit || !g_has_last_hash || h != g_last_hash) {
      g_has_last_hash = 1;
      g_last_hash = h;
      char seqBuf[64];
      snprintf(seqBuf, sizeof(seqBuf), "%llu",
               (unsigned long long)(++g_seq_counter));
      ab_emit_text(seqBuf, (const char *)txt_buf, txt_len);
    }
  } else if (force_emit) {
    char seqBuf[64];
    snprintf(seqBuf, sizeof(seqBuf), "%llu",
             (unsigned long long)(++g_seq_counter));
    ab_emit_empty(seqBuf);
  }
  free(txt_buf);
}

static void handle_stdin_line(linux_backend_t backend, const char *line) {
  if (ab_json_cmd_is(line, "stop")) {
    g_running = 0;
    return;
  }
  if (ab_json_cmd_is(line, "config")) {
    int allow = ab_json_contains_key_true(line, "allowPasswordClips");
    if (allow >= 0) {
      g_allow_password_clips = allow;
    }
    int pollMs = 0;
    if (ab_json_extract_int(line, "pollIntervalMs", &pollMs)) {
      if (pollMs < 50) pollMs = 50;
      if (pollMs > 5000) pollMs = 5000;
      g_poll_interval_ms = pollMs;
    }
  } else if (ab_json_cmd_is(line, "read")) {
    inspect_linux_clipboard(backend, 1);
  }
}

int main(void) {
  signal(SIGINT, handle_signal);
  signal(SIGTERM, handle_signal);
  signal(SIGPIPE, SIG_IGN);

  linux_backend_t backend = detect_backend();
  if (backend == BACKEND_NONE) {
    return 2;
  }

  ab_emit_ready("linux", backend == BACKEND_WAYLAND ? "wayland" : "x11");

  char stdin_buf[4096];
  size_t stdin_len = 0;

  while (g_running) {
    struct pollfd pfd;
    pfd.fd = STDIN_FILENO;
    pfd.events = POLLIN;
    pfd.revents = 0;

    int pr = poll(&pfd, 1, g_poll_interval_ms);
    if (pr > 0) {
      if (pfd.revents & (POLLHUP | POLLERR | POLLNVAL)) {
        if (!(pfd.revents & POLLIN)) {
          break;
        }
      }
      if (pfd.revents & POLLIN) {
        ssize_t n = read(STDIN_FILENO, stdin_buf + stdin_len,
                         sizeof(stdin_buf) - 1u - stdin_len);
        if (n <= 0) {
          break;
        }
        stdin_len += (size_t)n;
        stdin_buf[stdin_len] = '\0';

        char *start = stdin_buf;
        char *nl = NULL;
        while ((nl = strchr(start, '\n')) != NULL) {
          *nl = '\0';
          handle_stdin_line(backend, start);
          start = nl + 1;
          if (!g_running) break;
        }
        size_t rem = strlen(start);
        if (rem > 0 && start != stdin_buf) {
          memmove(stdin_buf, start, rem);
        }
        stdin_len = rem;
        if (stdin_len >= sizeof(stdin_buf) - 1u) {
          stdin_len = 0;
        }
      }
    } else if (pr == 0) {
      inspect_linux_clipboard(backend, 0);
    } else if (errno != EINTR) {
      break;
    }
  }

  return 0;
}
