package persist

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"

	"github.com/ursishant/airbridge/server-go/internal/security"
)

func TestTargetedFilesRoundTripArrayAndObject(t *testing.T) {
	cases := []struct {
		name string
		raw  string
	}{
		{
			name: "node array payload",
			raw:  `[{"path":"secret.txt","recipientIds":["dev_alice"],"maxDownloads":2,"downloadCount":1,"expiresAt":1893456000000}]`,
		},
		{
			name: "legacy object payload",
			raw:  `{"private.txt":{"recipientIds":["dev_alice"],"maxDownloads":5,"downloadCount":0,"expiresAt":1893456000000}}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			initial := `{"officeSecurity":{"enabled":true,"pin":"4829","requireApproval":false,"sessionVersion":2},"approvedDevices":["dev_alice"],"targetedFiles":` + tc.raw + `}`
			if err := os.WriteFile(StatePath(dir), []byte(initial), 0o600); err != nil {
				t.Fatalf("write initial state.json: %v", err)
			}

			loaded, ok, err := Load(dir)
			if err != nil || !ok {
				t.Fatalf("Load failed: ok=%v err=%v", ok, err)
			}
			if len(loaded.TargetedFiles) == 0 {
				t.Fatalf("expected non-empty TargetedFiles after Load")
			}

			if err := Save(dir, loaded); err != nil {
				t.Fatalf("Save failed: %v", err)
			}

			reloaded, ok, err := Load(dir)
			if err != nil || !ok {
				t.Fatalf("second Load failed: ok=%v err=%v", ok, err)
			}

			var wantCompact, gotCompact bytes.Buffer
			if err := json.Compact(&wantCompact, []byte(tc.raw)); err != nil {
				t.Fatalf("compact expected: %v", err)
			}
			if err := json.Compact(&gotCompact, reloaded.TargetedFiles); err != nil {
				t.Fatalf("compact reloaded: %v", err)
			}
			if !bytes.Equal(gotCompact.Bytes(), wantCompact.Bytes()) {
				t.Fatalf("targetedFiles round-trip mismatch:\n got: %s\nwant: %s", gotCompact.String(), wantCompact.String())
			}
		})
	}
}

func TestTargetedFilesOmittedWhenEmpty(t *testing.T) {
	dir := t.TempDir()
	err := Save(dir, Snapshot{
		OfficeSecurity: security.OfficeConfig{
			Enabled:        false,
			PIN:            "1234",
			SessionVersion: 1,
		},
	})
	if err != nil {
		t.Fatalf("Save failed: %v", err)
	}

	raw, err := os.ReadFile(StatePath(dir))
	if err != nil {
		t.Fatalf("ReadFile failed: %v", err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatalf("Unmarshal state.json failed: %v", err)
	}
	if _, exists := fields["targetedFiles"]; exists {
		t.Fatalf("expected targetedFiles key to be omitted when empty, got: %s", string(raw))
	}
}
