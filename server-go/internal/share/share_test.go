package share

import "testing"

func TestPinVersionInitializationAndRotation(t *testing.T) {
	st := New()
	link := st.CreateWithOptions("secret.txt", "secret.txt", false, 12, "1234", true, 0, false, true, "1h", 0)
	if link.PinVersion != 1 {
		t.Fatalf("expected initial PinVersion=1, got %d", link.PinVersion)
	}
	if pin := link.HostPIN(); pin == nil || *pin != "1234" {
		t.Fatalf("expected initial PIN 1234, got %v", pin)
	}

	// Non-PIN update must not bump PinVersion.
	autoFalse := false
	updated, ok := st.Update(link.ID, UpdateParams{AutoAccept: &autoFalse})
	if !ok {
		t.Fatal("expected Update to succeed")
	}
	if updated.PinVersion != 1 {
		t.Fatalf("expected PinVersion unchanged on AutoAccept update, got %d", updated.PinVersion)
	}

	// No-op RequirePIN=true without RegeneratePIN must not bump PinVersion.
	reqTrue := true
	updated, ok = st.Update(link.ID, UpdateParams{RequirePIN: &reqTrue})
	if !ok {
		t.Fatal("expected Update to succeed")
	}
	if updated.PinVersion != 1 {
		t.Fatalf("expected PinVersion unchanged on no-op RequirePIN=true, got %d", updated.PinVersion)
	}

	// RegeneratePIN must bump PinVersion and always produce a different PIN.
	prevPIN := *updated.HostPIN()
	for i := 0; i < 20; i++ {
		wantVer := updated.PinVersion + 1
		updated, ok = st.Update(link.ID, UpdateParams{RegeneratePIN: true})
		if !ok {
			t.Fatal("expected regenerate Update to succeed")
		}
		if updated.PinVersion != wantVer {
			t.Fatalf("iteration %d: expected PinVersion=%d, got %d", i, wantVer, updated.PinVersion)
		}
		newPIN := updated.HostPIN()
		if newPIN == nil || len(*newPIN) != 4 {
			t.Fatalf("iteration %d: expected 4-digit PIN, got %v", i, newPIN)
		}
		if *newPIN == prevPIN {
			t.Fatalf("iteration %d: regenerated PIN %q matched previous PIN", i, *newPIN)
		}
		prevPIN = *newPIN
	}

	// Disabling RequirePIN bumps PinVersion and clears PIN.
	reqFalse := false
	verBeforeDisable := updated.PinVersion
	updated, ok = st.Update(link.ID, UpdateParams{RequirePIN: &reqFalse})
	if !ok {
		t.Fatal("expected disable PIN Update to succeed")
	}
	if updated.RequiresPIN || updated.HostPIN() != nil {
		t.Fatalf("expected PIN cleared after disabling RequirePIN, got requires=%v pin=%v", updated.RequiresPIN, updated.HostPIN())
	}
	if updated.PinVersion != verBeforeDisable+1 {
		t.Fatalf("expected PinVersion=%d after disabling PIN, got %d", verBeforeDisable+1, updated.PinVersion)
	}

	// Re-enabling RequirePIN bumps PinVersion again and generates a fresh PIN.
	updated, ok = st.Update(link.ID, UpdateParams{RequirePIN: &reqTrue})
	if !ok {
		t.Fatal("expected re-enable PIN Update to succeed")
	}
	if !updated.RequiresPIN || updated.HostPIN() == nil || len(*updated.HostPIN()) != 4 {
		t.Fatalf("expected fresh 4-digit PIN after re-enabling RequirePIN, got %v", updated.HostPIN())
	}
	if updated.PinVersion != verBeforeDisable+2 {
		t.Fatalf("expected PinVersion=%d after re-enabling PIN, got %d", verBeforeDisable+2, updated.PinVersion)
	}
}
