//go:build windows

package osmedia

import (
	"context"
	"syscall"
	"testing"
)

func TestDefaultRunnerConfiguresHiddenWindow(t *testing.T) {
	cmd := newCommand(context.Background(), "powershell.exe", "-NoProfile")
	if cmd.SysProcAttr == nil || !cmd.SysProcAttr.HideWindow {
		t.Fatalf("expected newCommand to configure SysProcAttr{HideWindow: true}, got %+v", cmd.SysProcAttr)
	}

	// Preserve existing SysProcAttr fields while ensuring HideWindow is true.
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: 0x00000200}
	configureHiddenProcess(cmd)
	if !cmd.SysProcAttr.HideWindow || cmd.SysProcAttr.CreationFlags != 0x00000200 {
		t.Fatalf("expected configureHiddenProcess to preserve existing SysProcAttr fields, got %+v", cmd.SysProcAttr)
	}
}
