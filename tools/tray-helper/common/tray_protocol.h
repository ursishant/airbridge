#ifndef AIRBRIDGE_TRAY_PROTOCOL_H
#define AIRBRIDGE_TRAY_PROTOCOL_H

#include <stddef.h>

#define MAX_MENU_ITEMS 64
#define MAX_TEXT_LEN 256
#define MAX_ID_LEN 64

typedef struct {
  int is_separator;
  int is_checkbox;
  int enabled;
  int checked;
  char id[MAX_ID_LEN];
  char label[MAX_TEXT_LEN];
} TrayItem;

typedef struct {
  char tooltip[MAX_TEXT_LEN];
  int item_count;
  TrayItem items[MAX_MENU_ITEMS];
} TrayState;

void emit_json_raw(const char *line);
void emit_action(const char *action_id);
int parse_command(const char *line, TrayState *next, char *cmd_type, size_t cmd_type_size);

#endif
