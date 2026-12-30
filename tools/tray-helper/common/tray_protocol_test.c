#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "tray_protocol.h"

static void test_parse_nested_submenu(void) {
  const char *payload =
      "{\"type\":\"update\",\"tooltip\":\"AirBridge (2 peers)\",\"items\":["
      "{\"type\":\"item\",\"id\":\"status_header\",\"label\":\"AirBridge - http://192.168.1.10:5050\",\"enabled\":false},"
      "{\"type\":\"submenu\",\"id\":\"peer:dev_1\",\"label\":\"Pixel 9 (Android)\",\"enabled\":true,\"items\":["
      "{\"type\":\"item\",\"id\":\"peer_ring:dev_1\",\"label\":\"Ring Device\",\"enabled\":true},"
      "{\"type\":\"item\",\"id\":\"peer_clip:dev_1\",\"label\":\"Send Clipboard\",\"enabled\":true},"
      "{\"type\":\"item\",\"id\":\"peer_open:dev_1\",\"label\":\"Open Dashboard\",\"enabled\":true}"
      "]},"
      "{\"type\":\"separator\"},"
      "{\"type\":\"checkbox\",\"id\":\"toggle_room_clipboard\",\"label\":\"Allow Room Clipboard\",\"enabled\":true,\"checked\":true}"
      "]}";

  static TrayState state;
  char cmd_type[32] = {0};
  int ok = parse_command(payload, &state, cmd_type, sizeof(cmd_type));
  assert(ok == 1);
  assert(strcmp(cmd_type, "update") == 0);
  assert(strcmp(state.tooltip, "AirBridge (2 peers)") == 0);
  assert(state.item_count == 4);

  assert(state.items[0].is_submenu == 0);
  assert(state.items[0].enabled == 0);
  assert(strcmp(state.items[0].id, "status_header") == 0);

  const TrayItem *sub = &state.items[1];
  assert(sub->is_submenu == 1);
  assert(sub->is_separator == 0);
  assert(sub->is_checkbox == 0);
  assert(sub->enabled == 1);
  assert(strcmp(sub->id, "peer:dev_1") == 0);
  assert(strcmp(sub->label, "Pixel 9 (Android)") == 0);
  assert(sub->child_count == 3);

  assert(strcmp(sub->children[0].id, "peer_ring:dev_1") == 0);
  assert(strcmp(sub->children[0].label, "Ring Device") == 0);
  assert(sub->children[0].enabled == 1);

  assert(strcmp(sub->children[1].id, "peer_clip:dev_1") == 0);
  assert(strcmp(sub->children[1].label, "Send Clipboard") == 0);
  assert(sub->children[1].enabled == 1);

  assert(strcmp(sub->children[2].id, "peer_open:dev_1") == 0);
  assert(strcmp(sub->children[2].label, "Open Dashboard") == 0);
  assert(sub->children[2].enabled == 1);

  assert(state.items[2].is_separator == 1);
  assert(state.items[3].is_checkbox == 1);
  assert(state.items[3].checked == 1);
  assert(strcmp(state.items[3].id, "toggle_room_clipboard") == 0);
}

static void test_one_level_nesting_enforced(void) {
  const char *payload =
      "{\"type\":\"update\",\"tooltip\":\"AirBridge\",\"items\":["
      "{\"type\":\"submenu\",\"id\":\"peer:dev_2\",\"label\":\"iPhone (iOS)\",\"enabled\":true,\"items\":["
      "{\"type\":\"submenu\",\"id\":\"nested_child\",\"label\":\"Nested\",\"enabled\":true,\"items\":["
      "{\"type\":\"item\",\"id\":\"deep\",\"label\":\"Deep\",\"enabled\":true}"
      "]},"
      "{\"type\":\"item\",\"id\":\"peer_ring:dev_2\",\"label\":\"Ring Device\",\"enabled\":true}"
      "]},"
      "{\"type\":\"item\",\"id\":\"quit_airbridge\",\"label\":\"Quit AirBridge\",\"enabled\":true}"
      "]}";

  static TrayState state;
  char cmd_type[32] = {0};
  int ok = parse_command(payload, &state, cmd_type, sizeof(cmd_type));
  assert(ok == 1);
  assert(state.item_count == 2);
  assert(state.items[0].is_submenu == 1);
  assert(state.items[0].child_count == 2);
  assert(strcmp(state.items[0].children[0].id, "nested_child") == 0);
  assert(strcmp(state.items[0].children[1].id, "peer_ring:dev_2") == 0);
  assert(strcmp(state.items[1].id, "quit_airbridge") == 0);
}

static void test_submenu_child_bounds_enforced(void) {
  char buf[8192];
  size_t pos = 0;
  pos += (size_t)snprintf(buf + pos, sizeof(buf) - pos,
                          "{\"type\":\"update\",\"tooltip\":\"Bounds\",\"items\":[{\"type\":\"submenu\",\"id\":\"peer:p1\",\"label\":\"Phone\",\"enabled\":true,\"items\":[");
  for (int i = 0; i < MAX_SUBMENU_ITEMS + 5; i++) {
    pos += (size_t)snprintf(buf + pos, sizeof(buf) - pos,
                            "%s{\"type\":\"item\",\"id\":\"c_%d\",\"label\":\"Child %d\",\"enabled\":true}",
                            i > 0 ? "," : "", i, i);
  }
  snprintf(buf + pos, sizeof(buf) - pos,
           "]},{\"type\":\"item\",\"id\":\"after_sub\",\"label\":\"After\",\"enabled\":true}]}");

  static TrayState state;
  char cmd_type[32] = {0};
  int ok = parse_command(buf, &state, cmd_type, sizeof(cmd_type));
  assert(ok == 1);
  assert(state.item_count == 2);
  assert(state.items[0].is_submenu == 1);
  assert(state.items[0].child_count == MAX_SUBMENU_ITEMS);
  assert(strcmp(state.items[0].children[0].id, "c_0") == 0);
  assert(strcmp(state.items[0].children[MAX_SUBMENU_ITEMS - 1].id, "c_7") == 0);
  assert(strcmp(state.items[1].id, "after_sub") == 0);
}

static void test_label_and_id_truncation_and_escapes(void) {
  char long_label[MAX_TEXT_LEN + 64];
  memset(long_label, 'A', sizeof(long_label) - 1);
  long_label[sizeof(long_label) - 1] = '\0';

  char long_id[MAX_ID_LEN + 32];
  memset(long_id, 'x', sizeof(long_id) - 1);
  long_id[sizeof(long_id) - 1] = '\0';

  char payload[2048];
  snprintf(payload, sizeof(payload),
           "{\"type\":\"update\",\"tooltip\":\"T\",\"items\":["
           "{\"type\":\"submenu\",\"id\":\"%s\",\"label\":\"%s\",\"enabled\":true,\"items\":["
           "{\"type\":\"item\",\"id\":\"%s\",\"label\":\"Quote \\\"\\\\\\\" Test\",\"enabled\":true}"
           "]}]}",
           long_id, long_label, long_id);

  static TrayState state;
  char cmd_type[32] = {0};
  int ok = parse_command(payload, &state, cmd_type, sizeof(cmd_type));
  assert(ok == 1);
  assert(state.item_count == 1);
  assert(strlen(state.items[0].id) == MAX_ID_LEN - 1);
  assert(strlen(state.items[0].label) == MAX_TEXT_LEN - 1);
  assert(state.items[0].child_count == 1);
  assert(strlen(state.items[0].children[0].id) == MAX_ID_LEN - 1);
  assert(strcmp(state.items[0].children[0].label, "Quote \"\\\" Test") == 0);
}

int main(void) {
  // Silence unused-function warnings for emit helpers included from tray_protocol.h.
  (void)emit_json_raw;
  (void)emit_action;

  test_parse_nested_submenu();
  test_one_level_nesting_enforced();
  test_submenu_child_bounds_enforced();
  test_label_and_id_truncation_and_escapes();

  printf("tray_protocol_test: all tests passed\n");
  return 0;
}
