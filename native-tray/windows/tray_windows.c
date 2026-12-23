#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN

#include <windows.h>
#include <shellapi.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define WM_TRAY_CALLBACK (WM_APP + 1)
#define WM_TRAY_UPDATE (WM_APP + 2)
#define WM_TRAY_QUIT (WM_APP + 3)

#define TRAY_ICON_ID 1001
#define MENU_CMD_BASE 2000
#define MAX_MENU_ITEMS 64
#define MAX_ID_LEN 64
#define MAX_LABEL_LEN 256
#define MAX_TOOLTIP_LEN 128

typedef struct {
  int isSeparator;
  int isCheckbox;
  int checked;
  int enabled;
  char id[MAX_ID_LEN];
  wchar_t label[MAX_LABEL_LEN];
} TrayMenuItem;

typedef struct {
  wchar_t tooltip[MAX_TOOLTIP_LEN];
  int itemCount;
  TrayMenuItem items[MAX_MENU_ITEMS];
} TrayState;

static CRITICAL_SECTION g_lock;
static CRITICAL_SECTION g_stdoutLock;
static TrayState g_state;
static HWND g_hwnd = NULL;
static NOTIFYICONDATAW g_nid;
static HICON g_icon = NULL;
static int g_iconAdded = 0;

static void emitJsonAction(const char *type, const char *key,
                           const char *value) {
  EnterCriticalSection(&g_stdoutLock);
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
  LeaveCriticalSection(&g_stdoutLock);
}

static void utf8ToWide(const char *src, wchar_t *dst, int dstChars) {
  if (!dst || dstChars <= 0) return;
  dst[0] = L'\0';
  if (!src || !src[0]) return;
  MultiByteToWideChar(CP_UTF8, 0, src, -1, dst, dstChars);
  dst[dstChars - 1] = L'\0';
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
      p = parseJsonString(p, strVal, sizeof(strVal));
      utf8ToWide(strVal, item->label, MAX_LABEL_LEN);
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
  wcscpy(nextState.tooltip, L"AirBridge");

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
      p = parseJsonString(p, strVal, sizeof(strVal));
      utf8ToWide(strVal, nextState.tooltip, MAX_TOOLTIP_LEN);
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

static HICON createAirBridgeIcon(void) {
  const int w = 16;
  const int h = 16;
  BITMAPV5HEADER bi;
  memset(&bi, 0, sizeof(bi));
  bi.bV5Size = sizeof(bi);
  bi.bV5Width = w;
  bi.bV5Height = -h;
  bi.bV5Planes = 1;
  bi.bV5BitCount = 32;
  bi.bV5Compression = BI_BITFIELDS;
  bi.bV5RedMask = 0x00FF0000;
  bi.bV5GreenMask = 0x0000FF00;
  bi.bV5BlueMask = 0x000000FF;
  bi.bV5AlphaMask = 0xFF000000;

  uint32_t *pixels = NULL;
  HDC hdc = GetDC(NULL);
  HBITMAP colorBmp = CreateDIBSection(hdc, (BITMAPINFO *)&bi, DIB_RGB_COLORS,
                                      (void **)&pixels, NULL, 0);
  ReleaseDC(NULL, hdc);
  if (!colorBmp || !pixels) return LoadIconW(NULL, IDI_APPLICATION);

  for (int y = 0; y < h; ++y) {
    for (int x = 0; x < w; ++x) {
      int dx = x - 7;
      int dy = y - 10;
      int distSq = dx * dx + dy * dy;
      uint32_t color = 0x00000000;
      /* Solid blue rounded badge background */
      int cx = x - 7;
      int cy = y - 7;
      if (cx * cx + cy * cy <= 56) {
        color = 0xFF2563EB; /* AirBridge blue */
      }
      /* White signal arcs and dot */
      if (distSq <= 4) {
        color = 0xFFFFFFFF;
      } else if (y <= 10 && distSq >= 16 && distSq <= 25) {
        color = 0xFFFFFFFF;
      } else if (y <= 9 && distSq >= 42 && distSq <= 54) {
        color = 0xFFFFFFFF;
      }
      pixels[y * w + x] = color;
    }
  }

  HBITMAP maskBmp = CreateBitmap(w, h, 1, 1, NULL);
  ICONINFO ii;
  memset(&ii, 0, sizeof(ii));
  ii.fIcon = TRUE;
  ii.hbmColor = colorBmp;
  ii.hbmMask = maskBmp;
  HICON icon = CreateIconIndirect(&ii);
  DeleteObject(colorBmp);
  DeleteObject(maskBmp);
  return icon ? icon : LoadIconW(NULL, IDI_APPLICATION);
}

static void showTrayMenu(HWND hwnd) {
  TrayState snapshot;
  EnterCriticalSection(&g_lock);
  snapshot = g_state;
  LeaveCriticalSection(&g_lock);

  HMENU menu = CreatePopupMenu();
  if (!menu) return;

  for (int i = 0; i < snapshot.itemCount; ++i) {
    const TrayMenuItem *item = &snapshot.items[i];
    if (item->isSeparator) {
      AppendMenuW(menu, MF_SEPARATOR, 0, NULL);
      continue;
    }
    UINT flags = MF_STRING;
    if (!item->enabled) flags |= MF_GRAYED;
    if (item->isCheckbox && item->checked) flags |= MF_CHECKED;
    AppendMenuW(menu, flags, (UINT_PTR)(MENU_CMD_BASE + i), item->label);
  }

  POINT pt;
  GetCursorPos(&pt);
  SetForegroundWindow(hwnd);
  UINT cmd = (UINT)TrackPopupMenu(
      menu, TPM_RIGHTBUTTON | TPM_RETURNCMD | TPM_NONOTIFY, pt.x, pt.y, 0, hwnd,
      NULL);
  PostMessageW(hwnd, WM_NULL, 0, 0);
  DestroyMenu(menu);

  if (cmd >= MENU_CMD_BASE &&
      (int)(cmd - MENU_CMD_BASE) < snapshot.itemCount) {
    const TrayMenuItem *selected = &snapshot.items[cmd - MENU_CMD_BASE];
    if (selected->enabled && selected->id[0]) {
      emitJsonAction("action", "id", selected->id);
    }
  }
}

static DWORD WINAPI stdinReaderThread(LPVOID param) {
  (void)param;
  char line[16384];
  while (fgets(line, sizeof(line), stdin) != NULL) {
    TrayState parsed;
    int isQuit = 0;
    if (parseCommandLine(line, &parsed, &isQuit)) {
      if (isQuit) {
        if (g_hwnd) PostMessageW(g_hwnd, WM_TRAY_QUIT, 0, 0);
        return 0;
      }
      EnterCriticalSection(&g_lock);
      g_state = parsed;
      LeaveCriticalSection(&g_lock);
      if (g_hwnd) PostMessageW(g_hwnd, WM_TRAY_UPDATE, 0, 0);
    }
  }
  if (g_hwnd) PostMessageW(g_hwnd, WM_TRAY_QUIT, 0, 0);
  return 0;
}

static LRESULT CALLBACK trayWndProc(HWND hwnd, UINT msg, WPARAM wParam,
                                    LPARAM lParam) {
  switch (msg) {
    case WM_TRAY_CALLBACK:
      if (lParam == WM_RBUTTONUP || lParam == WM_CONTEXTMENU) {
        showTrayMenu(hwnd);
      } else if (lParam == WM_LBUTTONDBLCLK || lParam == WM_LBUTTONUP) {
        emitJsonAction("action", "id", "open");
      }
      return 0;

    case WM_TRAY_UPDATE:
      if (g_iconAdded) {
        EnterCriticalSection(&g_lock);
        wcsncpy(g_nid.szTip, g_state.tooltip, MAX_TOOLTIP_LEN - 1);
        g_nid.szTip[MAX_TOOLTIP_LEN - 1] = L'\0';
        LeaveCriticalSection(&g_lock);
        g_nid.uFlags = NIF_TIP;
        Shell_NotifyIconW(NIM_MODIFY, &g_nid);
      }
      return 0;

    case WM_TRAY_QUIT:
    case WM_CLOSE:
      DestroyWindow(hwnd);
      return 0;

    case WM_DESTROY:
      if (g_iconAdded) {
        Shell_NotifyIconW(NIM_DELETE, &g_nid);
        g_iconAdded = 0;
      }
      PostQuitMessage(0);
      return 0;

    default:
      return DefWindowProcW(hwnd, msg, wParam, lParam);
  }
}

int main(void) {
  InitializeCriticalSection(&g_lock);
  InitializeCriticalSection(&g_stdoutLock);
  memset(&g_state, 0, sizeof(g_state));
  wcscpy(g_state.tooltip, L"AirBridge");

  HINSTANCE hInst = GetModuleHandleW(NULL);
  WNDCLASSEXW wc;
  memset(&wc, 0, sizeof(wc));
  wc.cbSize = sizeof(wc);
  wc.lpfnWndProc = trayWndProc;
  wc.hInstance = hInst;
  wc.lpszClassName = L"AirBridgeTrayWindowClass";
  RegisterClassExW(&wc);

  g_hwnd = CreateWindowExW(0, wc.lpszClassName, L"AirBridge Tray", 0, 0, 0, 0,
                           0, HWND_MESSAGE, NULL, hInst, NULL);
  if (!g_hwnd) {
    emitJsonAction("error", "message", "Failed to create Windows tray window");
    return 1;
  }

  g_icon = createAirBridgeIcon();
  memset(&g_nid, 0, sizeof(g_nid));
  g_nid.cbSize = sizeof(g_nid);
  g_nid.hWnd = g_hwnd;
  g_nid.uID = TRAY_ICON_ID;
  g_nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
  g_nid.uCallbackMessage = WM_TRAY_CALLBACK;
  g_nid.hIcon = g_icon;
  wcscpy(g_nid.szTip, L"AirBridge");

  if (!Shell_NotifyIconW(NIM_ADD, &g_nid)) {
    emitJsonAction("error", "message", "Shell_NotifyIconW NIM_ADD failed");
    DestroyWindow(g_hwnd);
    return 1;
  }
  g_iconAdded = 1;

  emitJsonAction("ready", "backend", "shell_notify_icon");

  HANDLE reader = CreateThread(NULL, 0, stdinReaderThread, NULL, 0, NULL);

  MSG msg;
  while (GetMessageW(&msg, NULL, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }

  if (reader) {
    CloseHandle(reader);
  }
  if (g_icon) {
    DestroyIcon(g_icon);
    g_icon = NULL;
  }
  DeleteCriticalSection(&g_lock);
  DeleteCriticalSection(&g_stdoutLock);
  return 0;
}
