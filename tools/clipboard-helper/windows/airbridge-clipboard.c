#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <process.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../common/clipboard_protocol.h"

#define WM_AB_FORCE_READ (WM_APP + 1)
#define WM_AB_QUIT (WM_APP + 2)

static volatile LONG g_running = 1;
static volatile LONG g_allow_password_clips = 0;
static HWND g_hwnd = NULL;
static CRITICAL_SECTION g_stdout_cs;

static UINT g_fmt_exclude_monitor = 0;
static UINT g_fmt_can_include_history = 0;
static UINT g_fmt_png = 0;

static int open_clipboard_with_retry(HWND hwnd) {
  for (int i = 0; i < 10; i++) {
    if (OpenClipboard(hwnd)) {
      return 1;
    }
    Sleep(10);
  }
  return 0;
}

static int is_history_excluded_locked(void) {
  if (g_fmt_can_include_history == 0) {
    return 0;
  }
  if (!IsClipboardFormatAvailable(g_fmt_can_include_history)) {
    return 0;
  }
  HANDLE hData = GetClipboardData(g_fmt_can_include_history);
  if (!hData) {
    return 0;
  }
  const DWORD *val = (const DWORD *)GlobalLock(hData);
  if (!val) {
    return 0;
  }
  DWORD flag = *val;
  GlobalUnlock(hData);
  return flag == 0;
}

static void inspect_clipboard_atomic(HWND hwnd) {
  DWORD seq = GetClipboardSequenceNumber();
  char seqBuf[64];
  snprintf(seqBuf, sizeof(seqBuf), "%lu", (unsigned long)seq);

  if (!open_clipboard_with_retry(hwnd)) {
    return;
  }

  LONG allowPassword = InterlockedCompareExchange(&g_allow_password_clips, 0, 0);

  if (!allowPassword) {
    if (g_fmt_exclude_monitor != 0 &&
        IsClipboardFormatAvailable(g_fmt_exclude_monitor)) {
      CloseClipboard();
      EnterCriticalSection(&g_stdout_cs);
      ab_emit_skipped(seqBuf, "concealed",
                      "ExcludeClipboardContentFromMonitorProcessing");
      LeaveCriticalSection(&g_stdout_cs);
      return;
    }
    if (is_history_excluded_locked()) {
      CloseClipboard();
      EnterCriticalSection(&g_stdout_cs);
      ab_emit_skipped(seqBuf, "concealed", "CanIncludeInClipboardHistory");
      LeaveCriticalSection(&g_stdout_cs);
      return;
    }
  }

  /* Prefer PNG image if available in the same clipboard lock cycle. */
  if (g_fmt_png != 0 && IsClipboardFormatAvailable(g_fmt_png)) {
    HANDLE hPng = GetClipboardData(g_fmt_png);
    if (hPng) {
      SIZE_T sz = GlobalSize(hPng);
      if (sz > 0 && sz <= AB_CLIP_MAX_IMAGE_BYTES) {
        const void *src = GlobalLock(hPng);
        if (src) {
          uint8_t *copy = (uint8_t *)malloc((size_t)sz);
          if (copy) {
            memcpy(copy, src, (size_t)sz);
          }
          GlobalUnlock(hPng);
          CloseClipboard();
          if (copy) {
            EnterCriticalSection(&g_stdout_cs);
            ab_emit_image(seqBuf, "image/png", copy, (size_t)sz);
            LeaveCriticalSection(&g_stdout_cs);
            free(copy);
          }
          return;
        }
      }
    }
  }

  /* Otherwise extract UTF-16 text and convert to UTF-8. */
  if (IsClipboardFormatAvailable(CF_UNICODETEXT)) {
    HANDLE hText = GetClipboardData(CF_UNICODETEXT);
    if (hText) {
      const wchar_t *wstr = (const wchar_t *)GlobalLock(hText);
      if (wstr) {
        int needed =
            WideCharToMultiByte(CP_UTF8, 0, wstr, -1, NULL, 0, NULL, NULL);
        char *utf8 = NULL;
        size_t utf8Len = 0;
        if (needed > 1 && (size_t)(needed - 1) <= AB_CLIP_MAX_TEXT_BYTES) {
          utf8 = (char *)malloc((size_t)needed);
          if (utf8) {
            int written = WideCharToMultiByte(CP_UTF8, 0, wstr, -1, utf8,
                                              needed, NULL, NULL);
            if (written > 1) {
              utf8Len = (size_t)(written - 1);
            } else {
              free(utf8);
              utf8 = NULL;
            }
          }
        }
        GlobalUnlock(hText);
        CloseClipboard();
        if (utf8 && utf8Len > 0) {
          EnterCriticalSection(&g_stdout_cs);
          ab_emit_text(seqBuf, utf8, utf8Len);
          LeaveCriticalSection(&g_stdout_cs);
          free(utf8);
          return;
        }
        free(utf8);
        EnterCriticalSection(&g_stdout_cs);
        ab_emit_empty(seqBuf);
        LeaveCriticalSection(&g_stdout_cs);
        return;
      }
    }
  }

  CloseClipboard();
  EnterCriticalSection(&g_stdout_cs);
  ab_emit_empty(seqBuf);
  LeaveCriticalSection(&g_stdout_cs);
}

static LRESULT CALLBACK clipboard_wnd_proc(HWND hwnd, UINT msg, WPARAM wParam,
                                           LPARAM lParam) {
  switch (msg) {
    case WM_CLIPBOARDUPDATE:
      inspect_clipboard_atomic(hwnd);
      return 0;
    case WM_AB_FORCE_READ:
      inspect_clipboard_atomic(hwnd);
      return 0;
    case WM_AB_QUIT:
      DestroyWindow(hwnd);
      return 0;
    case WM_DESTROY:
      RemoveClipboardFormatListener(hwnd);
      PostQuitMessage(0);
      return 0;
    default:
      return DefWindowProcW(hwnd, msg, wParam, lParam);
  }
}

static unsigned __stdcall stdin_reader_thread(void *arg) {
  (void)arg;
  char line[4096];
  while (InterlockedCompareExchange(&g_running, 0, 0) &&
         fgets(line, sizeof(line), stdin) != NULL) {
    if (ab_json_cmd_is(line, "stop")) {
      InterlockedExchange(&g_running, 0);
      if (g_hwnd) {
        PostMessageW(g_hwnd, WM_AB_QUIT, 0, 0);
      }
      break;
    }
    if (ab_json_cmd_is(line, "config")) {
      int allow = ab_json_contains_key_true(line, "allowPasswordClips");
      if (allow >= 0) {
        InterlockedExchange(&g_allow_password_clips, (LONG)allow);
      }
    } else if (ab_json_cmd_is(line, "read")) {
      if (g_hwnd) {
        PostMessageW(g_hwnd, WM_AB_FORCE_READ, 0, 0);
      }
    }
  }
  InterlockedExchange(&g_running, 0);
  if (g_hwnd) {
    PostMessageW(g_hwnd, WM_AB_QUIT, 0, 0);
  }
  return 0;
}

int main(void) {
  InitializeCriticalSection(&g_stdout_cs);

  g_fmt_exclude_monitor = RegisterClipboardFormatW(
      L"ExcludeClipboardContentFromMonitorProcessing");
  g_fmt_can_include_history =
      RegisterClipboardFormatW(L"CanIncludeInClipboardHistory");
  g_fmt_png = RegisterClipboardFormatW(L"PNG");

  WNDCLASSEXW wc;
  memset(&wc, 0, sizeof(wc));
  wc.cbSize = sizeof(wc);
  wc.lpfnWndProc = clipboard_wnd_proc;
  wc.hInstance = GetModuleHandleW(NULL);
  wc.lpszClassName = L"AirBridgeClipboardHelperClass";

  if (!RegisterClassExW(&wc)) {
    DeleteCriticalSection(&g_stdout_cs);
    return 1;
  }

  g_hwnd = CreateWindowExW(0, wc.lpszClassName, L"AirBridgeClipboardHelper", 0,
                           0, 0, 0, 0, HWND_MESSAGE, NULL, wc.hInstance, NULL);
  if (!g_hwnd) {
    DeleteCriticalSection(&g_stdout_cs);
    return 1;
  }

  if (!AddClipboardFormatListener(g_hwnd)) {
    DestroyWindow(g_hwnd);
    DeleteCriticalSection(&g_stdout_cs);
    return 1;
  }

  HANDLE hThread =
      (HANDLE)_beginthreadex(NULL, 0, stdin_reader_thread, NULL, 0, NULL);
  if (hThread) {
    CloseHandle(hThread);
  }

  EnterCriticalSection(&g_stdout_cs);
  ab_emit_ready("windows", "win32");
  LeaveCriticalSection(&g_stdout_cs);

  MSG msg;
  while (GetMessageW(&msg, NULL, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }

  DeleteCriticalSection(&g_stdout_cs);
  return 0;
}
