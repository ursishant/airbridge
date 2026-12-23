#define _POSIX_C_SOURCE 200809L

#include <dlfcn.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define MAX_MENU_ITEMS 64
#define MAX_ID_LEN 64
#define MAX_LABEL_LEN 256
#define MAX_TOOLTIP_LEN 256

typedef struct {
  int isSeparator;
  int isCheckbox;
  int checked;
  int enabled;
  char id[MAX_ID_LEN];
  char label[MAX_LABEL_LEN];
} TrayMenuItem;

typedef struct {
  char tooltip[MAX_TOOLTIP_LEN];
  int itemCount;
  TrayMenuItem items[MAX_MENU_ITEMS];
} TrayState;

static pthread_mutex_t g_stateLock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_stdoutLock = PTHREAD_MUTEX_INITIALIZER;
static TrayState g_state;
static volatile sig_atomic_t g_quitRequested = 0;

static void emitJsonLine(const char *type, const char *key, const char *value) {
  pthread_mutex_lock(&g_stdoutLock);
  printf("{\"type\":\"%s\",\"%s\":\"", type, key);
  for (const char *p = value; p && *p; ++p) {
    if (*p == '"' || *p == '\\') {
      putchar('\\');
      putchar(*p);
    } else if (*p == '\n') {
      fputs("\\n", stdout);
    } else if (*p == '\r') {
      fputs("\\r", stdout);
    } else {
      putchar(*p);
    }
  }
  fputs("\"}\n", stdout);
  fflush(stdout);
  pthread_mutex_unlock(&g_stdoutLock);
}

/* Minimal JSON parsing helpers for trusted controller NDJSON */
static const char *skipWs(const char *p) {
  while (p && (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n')) p++;
  return p;
}

static const char *parseJsonString(const char *p, char *out, size_t outSize) {
  if (!p || *p != '"') return NULL;
  p++;
  size_t pos = 0;
  while (*p && *p != '"') {
    char c = *p++;
    if (c == '\\' && *p) {
      char esc = *p++;
      switch (esc) {
        case '"': c = '"'; break;
        case '\\': c = '\\'; break;
        case '/': c = '/'; break;
        case 'n': c = '\n'; break;
        case 'r': c = '\r'; break;
        case 't': c = '\t'; break;
        case 'u': {
          unsigned int code = 0;
          for (int i = 0; i < 4 && *p; ++i) {
            char h = *p++;
            code <<= 4;
            if (h >= '0' && h <= '9') code |= (unsigned int)(h - '0');
            else if (h >= 'a' && h <= 'f') code |= (unsigned int)(h - 'a' + 10);
            else if (h >= 'A' && h <= 'F') code |= (unsigned int)(h - 'A' + 10);
          }
          if (code < 0x80) {
            c = (char)code;
          } else if (code < 0x800) {
            if (out && pos + 2 < outSize) {
              out[pos++] = (char)(0xC0 | (code >> 6));
              out[pos++] = (char)(0x80 | (code & 0x3F));
            }
            continue;
          } else {
            if (out && pos + 3 < outSize) {
              out[pos++] = (char)(0xE0 | (code >> 12));
              out[pos++] = (char)(0x80 | ((code >> 6) & 0x3F));
              out[pos++] = (char)(0x80 | (code & 0x3F));
            }
            continue;
          }
          break;
        }
        default: c = esc; break;
      }
    }
    if (out && pos + 1 < outSize) {
      out[pos++] = c;
    }
  }
  if (out && outSize > 0) out[pos] = '\0';
  if (*p == '"') p++;
  return p;
}

static const char *skipJsonValue(const char *p) {
  p = skipWs(p);
  if (!p || !*p) return p;
  if (*p == '"') return parseJsonString(p, NULL, 0);
  if (*p == '{' || *p == '[') {
    char openCh = *p;
    char closeCh = (openCh == '{') ? '}' : ']';
    int depth = 0;
    while (*p) {
      if (*p == '"') {
        p = parseJsonString(p, NULL, 0);
        if (!p) return NULL;
        continue;
      }
      if (*p == openCh) depth++;
      else if (*p == closeCh) {
        depth--;
        if (depth == 0) return p + 1;
      }
      p++;
    }
    return p;
  }
  while (*p && *p != ',' && *p != '}' && *p != ']' && *p != ' ' && *p != '\t' &&
         *p != '\r' && *p != '\n') {
    p++;
  }
  return p;
}

static const char *parseMenuItemObject(const char *p, TrayMenuItem *item) {
  memset(item, 0, sizeof(*item));
  item->enabled = 1;
  p = skipWs(p);
  if (!p || *p != '{') return NULL;
  p++;

  char key[64];
  char strVal[512];
  while (p && *p) {
    p = skipWs(p);
    if (*p == '}') return p + 1;
    if (*p == ',') {
      p++;
      continue;
    }
    p = parseJsonString(p, key, sizeof(key));
    if (!p) return NULL;
    p = skipWs(p);
    if (*p != ':') return NULL;
    p = skipWs(p + 1);

    if (strcmp(key, "type") == 0 && *p == '"') {
      p = parseJsonString(p, strVal, sizeof(strVal));
      if (strcmp(strVal, "separator") == 0) item->isSeparator = 1;
      else if (strcmp(strVal, "checkbox") == 0) item->isCheckbox = 1;
    } else if (strcmp(key, "id") == 0 && *p == '"') {
      p = parseJsonString(p, item->id, sizeof(item->id));
    } else if (strcmp(key, "label") == 0 && *p == '"') {
      p = parseJsonString(p, item->label, sizeof(item->label));
    } else if (strcmp(key, "enabled") == 0) {
      if (strncmp(p, "false", 5) == 0) {
        item->enabled = 0;
        p += 5;
      } else if (strncmp(p, "true", 4) == 0) {
        item->enabled = 1;
        p += 4;
      } else {
        p = skipJsonValue(p);
      }
    } else if (strcmp(key, "checked") == 0) {
      if (strncmp(p, "true", 4) == 0) {
        item->checked = 1;
        p += 4;
      } else if (strncmp(p, "false", 5) == 0) {
        item->checked = 0;
        p += 5;
      } else {
        p = skipJsonValue(p);
      }
    } else {
      p = skipJsonValue(p);
    }
  }
  return p;
}

static int parseCommandLine(const char *line, TrayState *outState,
                            int *isQuit) {
  *isQuit = 0;
  const char *p = skipWs(line);
  if (!p || *p != '{') return 0;
  p++;

  int isUpdate = 0;
  TrayState nextState;
  memset(&nextState, 0, sizeof(nextState));
  snprintf(nextState.tooltip, sizeof(nextState.tooltip), "%s", "AirBridge");

  char key[64];
  char strVal[512];
  while (p && *p) {
    p = skipWs(p);
    if (*p == '}') break;
    if (*p == ',') {
      p++;
      continue;
    }
    p = parseJsonString(p, key, sizeof(key));
    if (!p) return 0;
    p = skipWs(p);
    if (*p != ':') return 0;
    p = skipWs(p + 1);

    if (strcmp(key, "type") == 0 && *p == '"') {
      p = parseJsonString(p, strVal, sizeof(strVal));
      if (strcmp(strVal, "quit") == 0) {
        *isQuit = 1;
        return 1;
      }
      if (strcmp(strVal, "update") == 0) {
        isUpdate = 1;
      }
    } else if (strcmp(key, "tooltip") == 0 && *p == '"') {
      p = parseJsonString(p, nextState.tooltip, sizeof(nextState.tooltip));
    } else if (strcmp(key, "items") == 0 && *p == '[') {
      p++;
      while (p && *p) {
        p = skipWs(p);
        if (*p == ']') {
          p++;
          break;
        }
        if (*p == ',') {
          p++;
          continue;
        }
        TrayMenuItem item;
        p = parseMenuItemObject(p, &item);
        if (!p) break;
        if (nextState.itemCount < MAX_MENU_ITEMS) {
          nextState.items[nextState.itemCount++] = item;
        }
      }
    } else {
      p = skipJsonValue(p);
    }
  }

  if (isUpdate) {
    *outState = nextState;
    return 1;
  }
  return 0;
}

/* =========================================================================
 * Dynamic AppIndicator + GTK3 Backend (zero build-time -dev dependencies)
 * ========================================================================= */
typedef int (*fn_gtk_init_check)(int *, char ***);
typedef void (*fn_gtk_main)(void);
typedef void (*fn_gtk_main_quit)(void);
typedef void *(*fn_gtk_menu_new)(void);
typedef void *(*fn_gtk_menu_item_new_with_label)(const char *);
typedef void *(*fn_gtk_check_menu_item_new_with_label)(const char *);
typedef void (*fn_gtk_check_menu_item_set_active)(void *, int);
typedef void *(*fn_gtk_separator_menu_item_new)(void);
typedef void (*fn_gtk_menu_shell_append)(void *, void *);
typedef void (*fn_gtk_widget_set_sensitive)(void *, int);
typedef void (*fn_gtk_widget_show_all)(void *);
typedef unsigned long (*fn_g_signal_connect_data)(void *, const char *,
                                                  void (*)(void), void *,
                                                  void *, int);
typedef unsigned int (*fn_g_idle_add)(int (*)(void *), void *);
typedef void *(*fn_app_indicator_new)(const char *, const char *, int);
typedef void (*fn_app_indicator_set_status)(void *, int);
typedef void (*fn_app_indicator_set_menu)(void *, void *);
typedef void (*fn_app_indicator_set_title)(void *, const char *);

typedef struct {
  void *indicator;
  void *currentMenu;
  int rebuilding;
  fn_gtk_init_check gtk_init_check;
  fn_gtk_main gtk_main;
  fn_gtk_main_quit gtk_main_quit;
  fn_gtk_menu_new gtk_menu_new;
  fn_gtk_menu_item_new_with_label gtk_menu_item_new_with_label;
  fn_gtk_check_menu_item_new_with_label gtk_check_menu_item_new_with_label;
  fn_gtk_check_menu_item_set_active gtk_check_menu_item_set_active;
  fn_gtk_separator_menu_item_new gtk_separator_menu_item_new;
  fn_gtk_menu_shell_append gtk_menu_shell_append;
  fn_gtk_widget_set_sensitive gtk_widget_set_sensitive;
  fn_gtk_widget_show_all gtk_widget_show_all;
  fn_g_signal_connect_data g_signal_connect_data;
  fn_g_idle_add g_idle_add;
  fn_app_indicator_new app_indicator_new;
  fn_app_indicator_set_status app_indicator_set_status;
  fn_app_indicator_set_menu app_indicator_set_menu;
  fn_app_indicator_set_title app_indicator_set_title;
  char itemIds[MAX_MENU_ITEMS][MAX_ID_LEN];
} AppIndicatorCtx;

static AppIndicatorCtx g_ai;

static void onGtkItemActivate(void *widget, void *userData) {
  (void)widget;
  if (g_ai.rebuilding) return;
  const char *id = (const char *)userData;
  if (id && id[0]) {
    emitJsonLine("action", "id", id);
  }
}

static int applyAppIndicatorUpdateIdle(void *userData) {
  (void)userData;
  if (g_quitRequested) {
    g_ai.gtk_main_quit();
    return 0;
  }

  TrayState snapshot;
  pthread_mutex_lock(&g_stateLock);
  snapshot = g_state;
  pthread_mutex_unlock(&g_stateLock);

  if (g_ai.app_indicator_set_title && snapshot.tooltip[0]) {
    g_ai.app_indicator_set_title(g_ai.indicator, snapshot.tooltip);
  }

  void *menu = g_ai.gtk_menu_new();
  g_ai.rebuilding = 1;
  for (int i = 0; i < snapshot.itemCount; ++i) {
    const TrayMenuItem *item = &snapshot.items[i];
    void *widget = NULL;
    if (item->isSeparator) {
      widget = g_ai.gtk_separator_menu_item_new();
    } else if (item->isCheckbox) {
      widget = g_ai.gtk_check_menu_item_new_with_label(item->label);
      g_ai.gtk_check_menu_item_set_active(widget, item->checked ? 1 : 0);
    } else {
      widget = g_ai.gtk_menu_item_new_with_label(item->label);
    }
    if (!widget) continue;
    if (!item->isSeparator) {
      g_ai.gtk_widget_set_sensitive(widget, item->enabled ? 1 : 0);
      if (item->enabled && item->id[0]) {
        snprintf(g_ai.itemIds[i], MAX_ID_LEN, "%s", item->id);
        g_ai.g_signal_connect_data(
            widget, "activate", (void (*)(void))onGtkItemActivate,
            g_ai.itemIds[i], NULL, 0);
      }
    }
    g_ai.gtk_menu_shell_append(menu, widget);
  }
  g_ai.rebuilding = 0;
  g_ai.gtk_widget_show_all(menu);
  g_ai.app_indicator_set_menu(g_ai.indicator, menu);
  g_ai.currentMenu = menu;
  return 0;
}

static int quitAppIndicatorIdle(void *userData) {
  (void)userData;
  g_ai.gtk_main_quit();
  return 0;
}

static void *appIndicatorStdinThread(void *arg) {
  (void)arg;
  char line[16384];
  while (!g_quitRequested && fgets(line, sizeof(line), stdin) != NULL) {
    TrayState parsed;
    int isQuit = 0;
    if (parseCommandLine(line, &parsed, &isQuit)) {
      if (isQuit) {
        g_quitRequested = 1;
        g_ai.g_idle_add(quitAppIndicatorIdle, NULL);
        return NULL;
      }
      pthread_mutex_lock(&g_stateLock);
      g_state = parsed;
      pthread_mutex_unlock(&g_stateLock);
      g_ai.g_idle_add(applyAppIndicatorUpdateIdle, NULL);
    }
  }
  g_quitRequested = 1;
  g_ai.g_idle_add(quitAppIndicatorIdle, NULL);
  return NULL;
}

static void handleSignal(int sig) {
  (void)sig;
  g_quitRequested = 1;
  if (g_ai.g_idle_add) {
    g_ai.g_idle_add(quitAppIndicatorIdle, NULL);
  }
}

static int tryRunAppIndicator(int argc, char **argv) {
  void *aiLib = dlopen("libayatana-appindicator3.so.1", RTLD_LAZY);
  if (!aiLib) {
    aiLib = dlopen("libappindicator3.so.1", RTLD_LAZY);
  }
  if (!aiLib) return -1;

  void *gtkLib = dlopen("libgtk-3.so.0", RTLD_LAZY);
  void *glibLib = dlopen("libglib-2.0.so.0", RTLD_LAZY);
  void *gobjLib = dlopen("libgobject-2.0.so.0", RTLD_LAZY);
  if (!gtkLib || !glibLib || !gobjLib) {
    if (aiLib) dlclose(aiLib);
    if (gtkLib) dlclose(gtkLib);
    if (glibLib) dlclose(glibLib);
    if (gobjLib) dlclose(gobjLib);
    return -1;
  }

  memset(&g_ai, 0, sizeof(g_ai));
  g_ai.gtk_init_check = (fn_gtk_init_check)dlsym(gtkLib, "gtk_init_check");
  g_ai.gtk_main = (fn_gtk_main)dlsym(gtkLib, "gtk_main");
  g_ai.gtk_main_quit = (fn_gtk_main_quit)dlsym(gtkLib, "gtk_main_quit");
  g_ai.gtk_menu_new = (fn_gtk_menu_new)dlsym(gtkLib, "gtk_menu_new");
  g_ai.gtk_menu_item_new_with_label =
      (fn_gtk_menu_item_new_with_label)dlsym(gtkLib, "gtk_menu_item_new_with_label");
  g_ai.gtk_check_menu_item_new_with_label =
      (fn_gtk_check_menu_item_new_with_label)dlsym(
          gtkLib, "gtk_check_menu_item_new_with_label");
  g_ai.gtk_check_menu_item_set_active =
      (fn_gtk_check_menu_item_set_active)dlsym(
          gtkLib, "gtk_check_menu_item_set_active");
  g_ai.gtk_separator_menu_item_new =
      (fn_gtk_separator_menu_item_new)dlsym(gtkLib, "gtk_separator_menu_item_new");
  g_ai.gtk_menu_shell_append =
      (fn_gtk_menu_shell_append)dlsym(gtkLib, "gtk_menu_shell_append");
  g_ai.gtk_widget_set_sensitive =
      (fn_gtk_widget_set_sensitive)dlsym(gtkLib, "gtk_widget_set_sensitive");
  g_ai.gtk_widget_show_all =
      (fn_gtk_widget_show_all)dlsym(gtkLib, "gtk_widget_show_all");
  g_ai.g_signal_connect_data =
      (fn_g_signal_connect_data)dlsym(gobjLib, "g_signal_connect_data");
  g_ai.g_idle_add = (fn_g_idle_add)dlsym(glibLib, "g_idle_add");
  g_ai.app_indicator_new =
      (fn_app_indicator_new)dlsym(aiLib, "app_indicator_new");
  g_ai.app_indicator_set_status =
      (fn_app_indicator_set_status)dlsym(aiLib, "app_indicator_set_status");
  g_ai.app_indicator_set_menu =
      (fn_app_indicator_set_menu)dlsym(aiLib, "app_indicator_set_menu");
  g_ai.app_indicator_set_title =
      (fn_app_indicator_set_title)dlsym(aiLib, "app_indicator_set_title");

  if (!g_ai.gtk_init_check || !g_ai.gtk_main || !g_ai.gtk_main_quit ||
      !g_ai.gtk_menu_new || !g_ai.gtk_menu_item_new_with_label ||
      !g_ai.gtk_check_menu_item_new_with_label ||
      !g_ai.gtk_check_menu_item_set_active ||
      !g_ai.gtk_separator_menu_item_new || !g_ai.gtk_menu_shell_append ||
      !g_ai.gtk_widget_set_sensitive || !g_ai.gtk_widget_show_all ||
      !g_ai.g_signal_connect_data || !g_ai.g_idle_add ||
      !g_ai.app_indicator_new || !g_ai.app_indicator_set_status ||
      !g_ai.app_indicator_set_menu) {
    return -1;
  }

  if (!g_ai.gtk_init_check(&argc, &argv)) {
    return -1;
  }

  /* Category 0 = APP_INDICATOR_CATEGORY_APPLICATION_STATUS, Status 1 = ACTIVE */
  g_ai.indicator =
      g_ai.app_indicator_new("airbridge-tray", "network-transmit-receive", 0);
  if (!g_ai.indicator) {
    return -1;
  }
  g_ai.app_indicator_set_status(g_ai.indicator, 1);
  if (g_ai.app_indicator_set_title) {
    g_ai.app_indicator_set_title(g_ai.indicator, "AirBridge");
  }

  void *initialMenu = g_ai.gtk_menu_new();
  g_ai.gtk_widget_show_all(initialMenu);
  g_ai.app_indicator_set_menu(g_ai.indicator, initialMenu);

  signal(SIGINT, handleSignal);
  signal(SIGTERM, handleSignal);

  emitJsonLine("ready", "backend", "appindicator");

  pthread_t reader;
  if (pthread_create(&reader, NULL, appIndicatorStdinThread, NULL) == 0) {
    pthread_detach(reader);
  }

  g_ai.gtk_main();
  return 0;
}

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "--version") == 0) {
    printf("airbridge-tray-linux 1.0\n");
    return 0;
  }

  const char *display = getenv("DISPLAY");
  const char *wayland = getenv("WAYLAND_DISPLAY");
  if ((!display || !display[0]) && (!wayland || !wayland[0])) {
    emitJsonLine("error", "message",
                 "No graphical display detected (DISPLAY and WAYLAND_DISPLAY are unset)");
    return 2;
  }

  memset(&g_state, 0, sizeof(g_state));
  snprintf(g_state.tooltip, sizeof(g_state.tooltip), "%s", "AirBridge");

  int rc = tryRunAppIndicator(argc, argv);
  if (rc == 0) {
    return 0;
  }

  emitJsonLine(
      "error", "message",
      "No supported Linux tray backend available (install libayatana-appindicator3 or libappindicator3)");
  return 2;
}
