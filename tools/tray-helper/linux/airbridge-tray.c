// Native Linux system tray helper for AirBridge.
// Uses dlopen at runtime for Ayatana AppIndicator3 / AppIndicator3 (StatusNotifierItem)
// with automatic fallback to GTK3 GtkStatusIcon. Zero compile-time GTK/AppIndicator deps.
// Build: gcc -O2 -Wall -Wextra -o airbridge-tray airbridge-tray.c -ldl -lpthread

#define _POSIX_C_SOURCE 200809L

#include <dlfcn.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../common/tray_protocol.h"

typedef int gboolean;
typedef unsigned int guint;
typedef unsigned long gulong;
typedef void *gpointer;
typedef void (*GCallback)(void);
typedef gboolean (*GSourceFunc)(gpointer data);
typedef void (*GFreeFunc)(gpointer data);
typedef void (*NotifyActionCallback)(void *notification, char *action, gpointer user_data);

// Dynamically resolved GTK3 / GLib / GObject / AppIndicator3 symbols
static gboolean (*fn_gtk_init_check)(int *argc, char ***argv) = NULL;
static void (*fn_gtk_main)(void) = NULL;
static void (*fn_gtk_main_quit)(void) = NULL;
static void *(*fn_gtk_menu_new)(void) = NULL;
static void *(*fn_gtk_menu_item_new_with_label)(const char *label) = NULL;
static void *(*fn_gtk_check_menu_item_new_with_label)(const char *label) = NULL;
static void (*fn_gtk_check_menu_item_set_active)(void *item, gboolean active) = NULL;
static void *(*fn_gtk_separator_menu_item_new)(void) = NULL;
static void (*fn_gtk_menu_shell_append)(void *menu_shell, void *child) = NULL;
static void (*fn_gtk_widget_set_sensitive)(void *widget, gboolean sensitive) = NULL;
static void (*fn_gtk_widget_show_all)(void *widget) = NULL;
static void (*fn_gtk_widget_destroy)(void *widget) = NULL;
static void (*fn_gtk_menu_popup_at_pointer)(void *menu, void *trigger_event) = NULL;
static void (*fn_gtk_menu_popup)(void *menu, void *ps, void *pmi, void *func,
                                 gpointer data, guint button, guint activate_time) = NULL;

static void *(*fn_gtk_status_icon_new_from_icon_name)(const char *icon_name) = NULL;
static void (*fn_gtk_status_icon_set_tooltip_text)(void *icon, const char *text) = NULL;
static void (*fn_gtk_status_icon_set_visible)(void *icon, gboolean visible) = NULL;

static gulong (*fn_g_signal_connect_data)(gpointer instance, const char *signal,
                                          GCallback handler, gpointer data,
                                          gpointer destroy_data, int flags) = NULL;
static void (*fn_g_object_unref)(gpointer object) = NULL;
static guint (*fn_g_idle_add)(GSourceFunc function, gpointer data) = NULL;
static void (*fn_g_error_free)(gpointer error) = NULL;

// AppIndicator3 (StatusNotifierItem)
static void *(*fn_app_indicator_new)(const char *id, const char *icon_name, int category) = NULL;
static void (*fn_app_indicator_set_status)(void *indicator, int status) = NULL;
static void (*fn_app_indicator_set_menu)(void *indicator, void *menu) = NULL;
static void (*fn_app_indicator_set_title)(void *indicator, const char *title) = NULL;

// libnotify (optional runtime dlopen; zero compile-time dependency)
static gboolean (*fn_notify_init)(const char *app_name) = NULL;
static void (*fn_notify_uninit)(void) = NULL;
static void *(*fn_notify_notification_new)(const char *summary, const char *body,
                                           const char *icon) = NULL;
static gboolean (*fn_notify_notification_show)(void *notification, void **error) = NULL;
static void (*fn_notify_notification_set_urgency)(void *notification, int urgency) = NULL;
static void (*fn_notify_notification_add_action)(void *notification, const char *action,
                                                 const char *label,
                                                 NotifyActionCallback callback,
                                                 gpointer user_data,
                                                 GFreeFunc free_func) = NULL;

static void *g_indicator = NULL;
static void *g_status_icon = NULL;
static void *g_current_menu = NULL;
static int g_rebuilding_menu = 0;
static int g_notify_ready = 0;

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static TrayState g_state;
static char g_action_slots[MAX_MENU_ITEMS][MAX_ID_LEN];

static void on_menu_item_activate(void *widget, gpointer user_data) {
  (void)widget;
  if (g_rebuilding_menu) return;
  const char *action_id = (const char *)user_data;
  if (action_id && action_id[0]) {
    emit_action(action_id);
  }
}

static void on_status_icon_activate(void *status_icon, gpointer user_data) {
  (void)status_icon;
  (void)user_data;
  emit_action("open_dashboard");
}

static void on_status_icon_popup(void *status_icon, guint button, guint activate_time, gpointer user_data) {
  (void)status_icon;
  (void)user_data;
  if (!g_current_menu) return;
  if (fn_gtk_menu_popup_at_pointer) {
    fn_gtk_menu_popup_at_pointer(g_current_menu, NULL);
  } else if (fn_gtk_menu_popup) {
    fn_gtk_menu_popup(g_current_menu, NULL, NULL, NULL, NULL, button, activate_time);
  }
}

static gboolean apply_update_idle(gpointer data) {
  (void)data;
  TrayState snapshot;
  pthread_mutex_lock(&g_lock);
  snapshot = g_state;
  pthread_mutex_unlock(&g_lock);

  g_rebuilding_menu = 1;
  void *next_menu = fn_gtk_menu_new();
  for (int i = 0; i < snapshot.item_count; i++) {
    TrayItem *item = &snapshot.items[i];
    void *widget = NULL;
    if (item->is_separator) {
      widget = fn_gtk_separator_menu_item_new();
    } else if (item->is_checkbox) {
      widget = fn_gtk_check_menu_item_new_with_label(item->label);
      if (widget) {
        fn_gtk_check_menu_item_set_active(widget, item->checked ? 1 : 0);
      }
    } else {
      widget = fn_gtk_menu_item_new_with_label(item->label);
    }

    if (!widget) continue;

    if (!item->is_separator) {
      fn_gtk_widget_set_sensitive(widget, item->enabled ? 1 : 0);
      if (item->enabled && item->id[0]) {
        strncpy(g_action_slots[i], item->id, MAX_ID_LEN - 1);
        g_action_slots[i][MAX_ID_LEN - 1] = '\0';
        const char *sig = item->is_checkbox ? "toggled" : "activate";
        fn_g_signal_connect_data(
            widget, sig, (GCallback)on_menu_item_activate,
            (gpointer)g_action_slots[i], NULL, 0);
      }
    }
    fn_gtk_menu_shell_append(next_menu, widget);
  }
  fn_gtk_widget_show_all(next_menu);
  g_rebuilding_menu = 0;

  void *old_menu = g_current_menu;
  g_current_menu = next_menu;

  const char *tooltip = snapshot.tooltip[0] ? snapshot.tooltip : "AirBridge";
  if (g_indicator) {
    fn_app_indicator_set_menu(g_indicator, g_current_menu);
    if (fn_app_indicator_set_title) {
      fn_app_indicator_set_title(g_indicator, tooltip);
    }
  } else if (g_status_icon && fn_gtk_status_icon_set_tooltip_text) {
    fn_gtk_status_icon_set_tooltip_text(g_status_icon, tooltip);
  }

  if (old_menu && fn_gtk_widget_destroy) {
    fn_gtk_widget_destroy(old_menu);
  }
  return 0; // G_SOURCE_REMOVE
}

static void on_notification_action(void *notification, char *action, gpointer user_data) {
  (void)notification;
  (void)action;
  const char *action_id = (const char *)user_data;
  emit_action((action_id && action_id[0]) ? action_id : "open_dashboard");
}

static void on_notification_closed(void *notification, gpointer user_data) {
  (void)user_data;
  if (notification && fn_g_object_unref) {
    fn_g_object_unref(notification);
  }
}

static gboolean show_notification_idle(gpointer data) {
  TrayNotification *notif = (TrayNotification *)data;
  if (!notif) return 0;

  if (g_notify_ready && fn_notify_notification_new && fn_notify_notification_show) {
    const char *title = notif->title[0] ? notif->title : "AirBridge";
    const char *body = notif->body[0] ? notif->body : NULL;
    void *n = fn_notify_notification_new(title, body, "network-transmit-receive");
    if (n) {
      if (fn_notify_notification_set_urgency) {
        // NOTIFY_URGENCY_NORMAL = 1, NOTIFY_URGENCY_CRITICAL = 2
        fn_notify_notification_set_urgency(n, notif->urgent ? 2 : 1);
      }
      if (fn_notify_notification_add_action) {
        const char *act = notif->action_id[0] ? notif->action_id : "open_dashboard";
        char *act_copy = strdup(act);
        if (act_copy) {
          fn_notify_notification_add_action(
              n, "default", "Open AirBridge", on_notification_action,
              (gpointer)act_copy, free);
        }
      }
      if (fn_g_signal_connect_data && fn_g_object_unref) {
        fn_g_signal_connect_data(
            n, "closed", (GCallback)on_notification_closed, NULL, NULL, 0);
      }
      void *err = NULL;
      gboolean shown = fn_notify_notification_show(n, &err);
      if (err && fn_g_error_free) {
        fn_g_error_free(err);
      }
      if (!shown && fn_g_object_unref) {
        fn_g_object_unref(n);
      }
    }
  }

  free(notif);
  return 0; // G_SOURCE_REMOVE
}

static gboolean quit_idle(gpointer data) {
  (void)data;
  if (g_notify_ready && fn_notify_uninit) {
    fn_notify_uninit();
    g_notify_ready = 0;
  }
  if (g_indicator && fn_app_indicator_set_status) {
    fn_app_indicator_set_status(g_indicator, 0); // APP_INDICATOR_STATUS_PASSIVE
  }
  if (g_status_icon && fn_gtk_status_icon_set_visible) {
    fn_gtk_status_icon_set_visible(g_status_icon, 0);
  }
  if (fn_gtk_main_quit) {
    fn_gtk_main_quit();
  }
  return 0;
}

static void *stdin_reader_thread(void *arg) {
  (void)arg;
  char line[16384];
  while (fgets(line, sizeof(line), stdin) != NULL) {
    TrayState next;
    TrayNotification notif;
    char cmd_type[32];
    if (!parse_command(line, &next, &notif, cmd_type, sizeof(cmd_type))) {
      continue;
    }
    if (strcmp(cmd_type, "quit") == 0) {
      fn_g_idle_add(quit_idle, NULL);
      return NULL;
    }
    if (strcmp(cmd_type, "update") == 0) {
      pthread_mutex_lock(&g_lock);
      g_state = next;
      pthread_mutex_unlock(&g_lock);
      fn_g_idle_add(apply_update_idle, NULL);
    } else if (strcmp(cmd_type, "notify") == 0) {
      TrayNotification *copy = (TrayNotification *)malloc(sizeof(TrayNotification));
      if (copy) {
        *copy = notif;
        fn_g_idle_add(show_notification_idle, copy);
      }
    }
  }
  fn_g_idle_add(quit_idle, NULL);
  return NULL;
}

static int load_gtk_and_glib(void) {
  void *gtk = dlopen("libgtk-3.so.0", RTLD_LAZY | RTLD_GLOBAL);
  if (!gtk) return 0;
  void *gobj = dlopen("libgobject-2.0.so.0", RTLD_LAZY | RTLD_GLOBAL);
  void *glib = dlopen("libglib-2.0.so.0", RTLD_LAZY | RTLD_GLOBAL);
  if (!gobj || !glib) return 0;

  *(void **)(&fn_gtk_init_check) = dlsym(gtk, "gtk_init_check");
  *(void **)(&fn_gtk_main) = dlsym(gtk, "gtk_main");
  *(void **)(&fn_gtk_main_quit) = dlsym(gtk, "gtk_main_quit");
  *(void **)(&fn_gtk_menu_new) = dlsym(gtk, "gtk_menu_new");
  *(void **)(&fn_gtk_menu_item_new_with_label) = dlsym(gtk, "gtk_menu_item_new_with_label");
  *(void **)(&fn_gtk_check_menu_item_new_with_label) = dlsym(gtk, "gtk_check_menu_item_new_with_label");
  *(void **)(&fn_gtk_check_menu_item_set_active) = dlsym(gtk, "gtk_check_menu_item_set_active");
  *(void **)(&fn_gtk_separator_menu_item_new) = dlsym(gtk, "gtk_separator_menu_item_new");
  *(void **)(&fn_gtk_menu_shell_append) = dlsym(gtk, "gtk_menu_shell_append");
  *(void **)(&fn_gtk_widget_set_sensitive) = dlsym(gtk, "gtk_widget_set_sensitive");
  *(void **)(&fn_gtk_widget_show_all) = dlsym(gtk, "gtk_widget_show_all");
  *(void **)(&fn_gtk_widget_destroy) = dlsym(gtk, "gtk_widget_destroy");
  *(void **)(&fn_gtk_menu_popup_at_pointer) = dlsym(gtk, "gtk_menu_popup_at_pointer");
  *(void **)(&fn_gtk_menu_popup) = dlsym(gtk, "gtk_menu_popup");

  *(void **)(&fn_gtk_status_icon_new_from_icon_name) = dlsym(gtk, "gtk_status_icon_new_from_icon_name");
  *(void **)(&fn_gtk_status_icon_set_tooltip_text) = dlsym(gtk, "gtk_status_icon_set_tooltip_text");
  *(void **)(&fn_gtk_status_icon_set_visible) = dlsym(gtk, "gtk_status_icon_set_visible");

  *(void **)(&fn_g_signal_connect_data) = dlsym(gobj, "g_signal_connect_data");
  *(void **)(&fn_g_object_unref) = dlsym(gobj, "g_object_unref");
  *(void **)(&fn_g_idle_add) = dlsym(glib, "g_idle_add");
  *(void **)(&fn_g_error_free) = dlsym(glib, "g_error_free");

  return fn_gtk_init_check && fn_gtk_main && fn_gtk_main_quit &&
         fn_gtk_menu_new && fn_gtk_menu_item_new_with_label &&
         fn_gtk_check_menu_item_new_with_label && fn_gtk_check_menu_item_set_active &&
         fn_gtk_separator_menu_item_new && fn_gtk_menu_shell_append &&
         fn_gtk_widget_set_sensitive && fn_gtk_widget_show_all &&
         fn_g_signal_connect_data && fn_g_idle_add;
}

static int load_appindicator(void) {
  void *ai = dlopen("libayatana-appindicator3.so.1", RTLD_LAZY);
  if (!ai) {
    ai = dlopen("libappindicator3.so.1", RTLD_LAZY);
  }
  if (!ai) return 0;

  *(void **)(&fn_app_indicator_new) = dlsym(ai, "app_indicator_new");
  *(void **)(&fn_app_indicator_set_status) = dlsym(ai, "app_indicator_set_status");
  *(void **)(&fn_app_indicator_set_menu) = dlsym(ai, "app_indicator_set_menu");
  *(void **)(&fn_app_indicator_set_title) = dlsym(ai, "app_indicator_set_title");

  return fn_app_indicator_new && fn_app_indicator_set_status && fn_app_indicator_set_menu;
}

static int load_libnotify(void) {
  void *lib = dlopen("libnotify.so.4", RTLD_LAZY);
  if (!lib) return 0;

  *(void **)(&fn_notify_init) = dlsym(lib, "notify_init");
  *(void **)(&fn_notify_uninit) = dlsym(lib, "notify_uninit");
  *(void **)(&fn_notify_notification_new) = dlsym(lib, "notify_notification_new");
  *(void **)(&fn_notify_notification_show) = dlsym(lib, "notify_notification_show");
  *(void **)(&fn_notify_notification_set_urgency) = dlsym(lib, "notify_notification_set_urgency");
  *(void **)(&fn_notify_notification_add_action) = dlsym(lib, "notify_notification_add_action");

  if (!fn_notify_init || !fn_notify_notification_new || !fn_notify_notification_show) {
    return 0;
  }
  return fn_notify_init("AirBridge") ? 1 : 0;
}

int main(int argc, char **argv) {
  const char *display = getenv("DISPLAY");
  const char *wayland = getenv("WAYLAND_DISPLAY");
  if ((!display || !display[0]) && (!wayland || !wayland[0])) {
    emit_json_raw("{\"type\":\"unavailable\",\"reason\":\"No DISPLAY or WAYLAND_DISPLAY\"}");
    return 0;
  }

  if (!load_gtk_and_glib()) {
    emit_json_raw("{\"type\":\"unavailable\",\"reason\":\"GTK3 runtime library not available\"}");
    return 0;
  }

  if (!fn_gtk_init_check(&argc, &argv)) {
    emit_json_raw("{\"type\":\"unavailable\",\"reason\":\"gtk_init_check failed\"}");
    return 0;
  }

  memset(&g_state, 0, sizeof(g_state));
  strncpy(g_state.tooltip, "AirBridge", sizeof(g_state.tooltip) - 1);

  const char *backend = NULL;
  if (load_appindicator()) {
    // Category 0 = APP_INDICATOR_CATEGORY_APPLICATION_STATUS, Status 1 = ACTIVE
    g_indicator = fn_app_indicator_new("airbridge-tray", "network-transmit-receive", 0);
    if (g_indicator) {
      fn_app_indicator_set_status(g_indicator, 1);
      if (fn_app_indicator_set_title) {
        fn_app_indicator_set_title(g_indicator, "AirBridge");
      }
      g_current_menu = fn_gtk_menu_new();
      fn_gtk_widget_show_all(g_current_menu);
      fn_app_indicator_set_menu(g_indicator, g_current_menu);
      backend = "appindicator";
    }
  }

  if (!backend && fn_gtk_status_icon_new_from_icon_name) {
    g_status_icon = fn_gtk_status_icon_new_from_icon_name("network-transmit-receive");
    if (g_status_icon) {
      if (fn_gtk_status_icon_set_tooltip_text) {
        fn_gtk_status_icon_set_tooltip_text(g_status_icon, "AirBridge");
      }
      if (fn_gtk_status_icon_set_visible) {
        fn_gtk_status_icon_set_visible(g_status_icon, 1);
      }
      fn_g_signal_connect_data(
          g_status_icon, "activate", (GCallback)on_status_icon_activate, NULL, NULL, 0);
      fn_g_signal_connect_data(
          g_status_icon, "popup-menu", (GCallback)on_status_icon_popup, NULL, NULL, 0);
      backend = "gtk_status_icon";
    }
  }

  if (!backend) {
    emit_json_raw("{\"type\":\"unavailable\",\"reason\":\"No Linux tray backend available\"}");
    return 0;
  }

  g_notify_ready = load_libnotify();

  printf("{\"type\":\"ready\",\"backend\":\"%s\"}\n", backend);
  fflush(stdout);

  pthread_t reader;
  if (pthread_create(&reader, NULL, stdin_reader_thread, NULL) != 0) {
    emit_json_raw("{\"type\":\"unavailable\",\"reason\":\"Failed to start stdin reader\"}");
    return 0;
  }

  fn_gtk_main();
  pthread_detach(reader);
  return 0;
}
