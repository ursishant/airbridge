package persist

import (
	"os"
	"testing"
)

func TestLoadIgnoresLegacyUnknownKeys(t *testing.T) {
	dataDir := t.TempDir()
	legacyJSON := `{
  "officeSecurity": {
    "enabled": true,
    "pin": "4829",
    "requireApproval": true,
    "sessionVersion": 2
  },
  "approvedDevices": ["dev_alpha", "dev_beta"],
  "targetedFiles": {
    "private.txt": {
      "recipientIds": ["dev_alpha"],
      "maxDownloads": 5,
      "downloadCount": 1,
      "expiresAt": 1700000000000
    }
  },
  "clipboardHistory": [
    {
      "id": "clip_1",
      "kind": "text",
      "text": "hello",
      "from": "host",
      "timestamp": 1700000000000
    }
  ],
  "chatHistory": [
    {
      "id": "msg_1",
      "text": "hi",
      "from": "host",
      "timestamp": 1700000000000
    }
  ]
}`
	if err := os.WriteFile(StatePath(dataDir), []byte(legacyJSON), 0o600); err != nil {
		t.Fatalf("failed to write legacy state.json: %v", err)
	}

	snap, ok, err := Load(dataDir)
	if err != nil {
		t.Fatalf("expected legacy state.json to load without error, got: %v", err)
	}
	if !ok {
		t.Fatal("expected ok=true when state.json exists")
	}
	if !snap.OfficeSecurity.Enabled || snap.OfficeSecurity.PIN != "4829" || !snap.OfficeSecurity.RequireApproval || snap.OfficeSecurity.SessionVersion != 2 {
		t.Fatalf("unexpected office security config: %#v", snap.OfficeSecurity)
	}
	if len(snap.ApprovedDevices) != 2 || snap.ApprovedDevices[0] != "dev_alpha" || snap.ApprovedDevices[1] != "dev_beta" {
		t.Fatalf("unexpected approved devices: %#v", snap.ApprovedDevices)
	}
	if len(snap.Clipboard) != 1 || snap.Clipboard[0].Text != "hello" {
		t.Fatalf("unexpected clipboard history: %#v", snap.Clipboard)
	}
	if len(snap.Chat) != 1 || snap.Chat[0].Text != "hi" {
		t.Fatalf("unexpected chat history: %#v", snap.Chat)
	}
}
