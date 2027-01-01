package tray

import (
	"context"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"
)

const (
	defaultNotifyTitle   = "AirBridge"
	defaultNotifyTimeout = 3 * time.Second

	notifyAppleScript = `on run argv
  display notification (item 2 of argv) with title (item 1 of argv)
end run`

	windowsToastScript = `$title = $env:AIRBRIDGE_NOTIFY_TITLE
$body = $env:AIRBRIDGE_NOTIFY_BODY
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$escapedTitle = [System.Security.SecurityElement]::Escape($title)
$escapedBody = [System.Security.SecurityElement]::Escape($body)
$xml.LoadXml("<toast><visual><binding template='ToastText02'><text id='1'>$escapedTitle</text><text id='2'>$escapedBody</text></binding></visual></toast>")
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('AirBridge').Show($toast)`
)

type notifyCmdSpec struct {
	name string
	args []string
	env  []string
}

func buildNotifyCommand(goos, title, body string, getenv func(string) string) (notifyCmdSpec, bool) {
	safeBody := sanitizeMenuLabel(body, 255)
	if safeBody == "" {
		return notifyCmdSpec{}, false
	}
	safeTitle := sanitizeMenuLabel(title, 64)
	if safeTitle == "" {
		safeTitle = defaultNotifyTitle
	}

	switch goos {
	case "darwin":
		return notifyCmdSpec{
			name: "osascript",
			args: []string{"-e", notifyAppleScript, safeTitle, safeBody},
		}, true
	case "linux":
		if getenv != nil {
			if strings.TrimSpace(getenv("DISPLAY")) == "" && strings.TrimSpace(getenv("WAYLAND_DISPLAY")) == "" {
				return notifyCmdSpec{}, false
			}
		}
		return notifyCmdSpec{
			name: "notify-send",
			args: []string{"--app-name=AirBridge", "--", safeTitle, safeBody},
		}, true
	case "windows":
		return notifyCmdSpec{
			name: "powershell.exe",
			args: []string{"-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", windowsToastScript},
			env: []string{
				"AIRBRIDGE_NOTIFY_TITLE=" + safeTitle,
				"AIRBRIDGE_NOTIFY_BODY=" + safeBody,
			},
		}, true
	default:
		return notifyCmdSpec{}, false
	}
}

// DispatchOSNotification sends a best-effort asynchronous native OS desktop notification
// with a short timeout so a missing or blocked notification daemon never stalls the tray loop.
func DispatchOSNotification(goos, title, body string) {
	spec, ok := buildNotifyCommand(goos, title, body, os.Getenv)
	if !ok {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), defaultNotifyTimeout)
		defer cancel()
		cmd := exec.CommandContext(ctx, spec.name, spec.args...)
		if len(spec.env) > 0 {
			cmd.Env = append(os.Environ(), spec.env...)
		}
		cmd.Stdout = io.Discard
		cmd.Stderr = io.Discard
		_ = cmd.Run()
	}()
}
