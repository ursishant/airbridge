#include "tray_protocol.h"

#include <stdio.h>
#include <string.h>

#define ASSERT_TRUE(cond, msg)                                              \
  do {                                                                      \
    if (!(cond)) {                                                          \
      fprintf(stderr, "FAIL (%s:%d): %s\n", __FILE__, __LINE__, (msg));     \
      return 1;                                                             \
    }                                                                       \
  } while (0)

#define ASSERT_STR_EQ(actual, expected, msg)                                \
  do {                                                                      \
    if (strcmp((actual), (expected)) != 0) {                                \
      fprintf(stderr, "FAIL (%s:%d): %s (got \"%s\", expected \"%s\")\n",   \
              __FILE__, __LINE__, (msg), (actual), (expected));             \
      return 1;                                                             \
    }                                                                       \
  } while (0)

static int test_parse_update_command(void) {
  const char *line =
      "  { \"type\": \"update\", "
      "\"tooltip\": \"AirBridge \\\"LAN\\\" \\\\ http:\\/\\/192.168.1.42:5050\\nLine2\\tOK\", "
      "\"extraObj\": {\"nested\": [1, {\"a\": \"}\"}, true]}, "
      "\"extraArr\": [\"a\", [\"b\", \"c\"], 42], "
      "\"extraNum\": 123, "
      "\"items\": ["
      "  {\"id\": \"status\", \"label\": \"AirBridge Running\", \"enabled\": false, \"ignored\": {\"k\": \"v\"}},"
      "  {\"type\": \"separator\"},"
      "  {\"type\": \"checkbox\", \"id\": \"toggle_autostart\", \"label\": \"Launch at Startup\", \"enabled\": true, \"checked\": true},"
      "  {\"id\": \"open_dashboard\", \"label\": \"Open\\r\\nDashboard\"},"
      "  \"non-object-skipped\""
      "] }";

  TrayState state;
  char cmd_type[32];
  int ok = parse_command(line, &state, cmd_type, sizeof(cmd_type));
  ASSERT_TRUE(ok == 1, "parse_command should succeed for valid update");
  ASSERT_STR_EQ(cmd_type, "update", "cmd_type should be update");
  ASSERT_STR_EQ(
      state.tooltip,
      "AirBridge \"LAN\" \\ http://192.168.1.42:5050\nLine2\tOK",
      "tooltip escapes should be decoded");
  ASSERT_TRUE(state.item_count == 4, "should parse 4 item objects and skip non-object");

  ASSERT_TRUE(state.items[0].is_separator == 0, "item 0 not separator");
  ASSERT_TRUE(state.items[0].is_checkbox == 0, "item 0 not checkbox");
  ASSERT_TRUE(state.items[0].enabled == 0, "item 0 disabled");
  ASSERT_TRUE(state.items[0].checked == 0, "item 0 unchecked");
  ASSERT_STR_EQ(state.items[0].id, "status", "item 0 id");
  ASSERT_STR_EQ(state.items[0].label, "AirBridge Running", "item 0 label");

  ASSERT_TRUE(state.items[1].is_separator == 1, "item 1 is separator");
  ASSERT_TRUE(state.items[1].enabled == 1, "item 1 defaults to enabled");

  ASSERT_TRUE(state.items[2].is_checkbox == 1, "item 2 is checkbox");
  ASSERT_TRUE(state.items[2].enabled == 1, "item 2 enabled");
  ASSERT_TRUE(state.items[2].checked == 1, "item 2 checked");
  ASSERT_STR_EQ(state.items[2].id, "toggle_autostart", "item 2 id");
  ASSERT_STR_EQ(state.items[2].label, "Launch at Startup", "item 2 label");

  ASSERT_TRUE(state.items[3].is_separator == 0, "item 3 not separator");
  ASSERT_TRUE(state.items[3].is_checkbox == 0, "item 3 not checkbox");
  ASSERT_TRUE(state.items[3].enabled == 1, "item 3 defaults to enabled");
  ASSERT_STR_EQ(state.items[3].id, "open_dashboard", "item 3 id");
  ASSERT_STR_EQ(state.items[3].label, "Open\r\nDashboard", "item 3 label escapes");

  return 0;
}

static int test_parse_quit_and_invalid(void) {
  TrayState state;
  char cmd_type[32];

  ASSERT_TRUE(
      parse_command("{\"type\":\"quit\"}\n", &state, cmd_type, sizeof(cmd_type)) == 1,
      "quit command should parse");
  ASSERT_STR_EQ(cmd_type, "quit", "cmd_type should be quit");
  ASSERT_TRUE(state.item_count == 0, "quit command should have 0 items");

  ASSERT_TRUE(
      parse_command("", &state, cmd_type, sizeof(cmd_type)) == 0,
      "empty input should fail");
  ASSERT_TRUE(
      parse_command("[]", &state, cmd_type, sizeof(cmd_type)) == 0,
      "array root should fail");
  ASSERT_TRUE(
      parse_command("{bad}", &state, cmd_type, sizeof(cmd_type)) == 0,
      "unquoted key should fail");
  ASSERT_TRUE(
      parse_command("{\"type\" \"quit\"}", &state, cmd_type, sizeof(cmd_type)) == 0,
      "missing colon should fail");
  ASSERT_TRUE(
      parse_command("{\"type\":\"update\",\"items\":[{\"id\":123}]}", &state, cmd_type, sizeof(cmd_type)) == 0,
      "non-string item id should fail");

  return 0;
}

static int test_truncation_and_max_items(void) {
  char long_str[400];
  memset(long_str, 'A', sizeof(long_str) - 1);
  long_str[sizeof(long_str) - 1] = '\0';

  char line[8192];
  int pos = snprintf(
      line,
      sizeof(line),
      "{\"type\":\"%s\",\"tooltip\":\"%s\",\"items\":[",
      "update_very_long_command_type_name",
      long_str);
  ASSERT_TRUE(pos > 0 && (size_t)pos < sizeof(line), "snprintf prefix");

  for (int i = 0; i < MAX_MENU_ITEMS + 5; i++) {
    int written = snprintf(
        line + pos,
        sizeof(line) - (size_t)pos,
        "%s{\"id\":\"%s\",\"label\":\"%s\"}",
        i > 0 ? "," : "",
        i == 0 ? long_str : "id",
        i == 0 ? long_str : "label");
    ASSERT_TRUE(written > 0 && (size_t)(pos + written) < sizeof(line), "snprintf item");
    pos += written;
  }
  int tail = snprintf(line + pos, sizeof(line) - (size_t)pos, "]}");
  ASSERT_TRUE(tail > 0 && (size_t)(pos + tail) < sizeof(line), "snprintf suffix");

  TrayState state;
  char cmd_type[8];
  int ok = parse_command(line, &state, cmd_type, sizeof(cmd_type));
  ASSERT_TRUE(ok == 1, "parse_command should handle overlong fields and >MAX_MENU_ITEMS");
  ASSERT_TRUE(strlen(cmd_type) == sizeof(cmd_type) - 1, "cmd_type truncated to buffer size - 1");
  ASSERT_STR_EQ(cmd_type, "update_", "cmd_type prefix preserved");
  ASSERT_TRUE(strlen(state.tooltip) == MAX_TEXT_LEN - 1, "tooltip truncated to MAX_TEXT_LEN - 1");
  ASSERT_TRUE(state.item_count == MAX_MENU_ITEMS, "item_count capped at MAX_MENU_ITEMS");
  ASSERT_TRUE(strlen(state.items[0].id) == MAX_ID_LEN - 1, "item id truncated to MAX_ID_LEN - 1");
  ASSERT_TRUE(strlen(state.items[0].label) == MAX_TEXT_LEN - 1, "item label truncated to MAX_TEXT_LEN - 1");

  return 0;
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--emit") == 0) {
    emit_json_raw("{\"type\":\"ready\",\"backend\":\"test\"}");
    emit_action("open_dashboard");
    emit_action("quote\"and\\slash");
    emit_action("");
    emit_action(NULL);
    return 0;
  }

  if (test_parse_update_command() != 0) return 1;
  if (test_parse_quit_and_invalid() != 0) return 1;
  if (test_truncation_and_max_items() != 0) return 1;
  return 0;
}
