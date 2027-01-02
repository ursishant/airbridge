package security

import (
	"testing"
	"time"
)

func TestPairingCredentialsInvalidatedOnOfficeRotation(t *testing.T) {
	mgr := New()
	mgr.ConfigureOffice(true, false, "123456")

	// Unchanged ConfigureOffice must not increment SessionVersion or invalidate active credentials.
	codeKeep, _ := mgr.IssuePairingCode()
	ticketKeep, _ := mgr.IssueJoinTicket(DefaultJoinTicketTTL)
	vBefore := mgr.OfficeStatus().SessionVersion
	mgr.ConfigureOffice(true, false, "123456")
	if got := mgr.OfficeStatus().SessionVersion; got != vBefore {
		t.Fatalf("unchanged ConfigureOffice rotated SessionVersion: got %d want %d", got, vBefore)
	}
	if !mgr.RedeemPairingCode(codeKeep) {
		t.Fatal("expected unrotated pairing code to remain redeemable")
	}
	if mgr.RedeemPairingCode(codeKeep) {
		t.Fatal("expected pairing code to remain single-use")
	}
	if !mgr.RedeemJoinTicket(ticketKeep) {
		t.Fatal("expected unrotated join ticket to remain redeemable")
	}
	if mgr.RedeemJoinTicket(ticketKeep) {
		t.Fatal("expected join ticket to remain single-use")
	}

	// Rotating Room PIN must invalidate outstanding pairing codes and QR join tickets.
	codeBeforePIN, _ := mgr.IssuePairingCode()
	ticketBeforePIN, _ := mgr.IssueJoinTicket(DefaultJoinTicketTTL)
	mgr.ConfigureOffice(true, false, "654321")
	if mgr.RedeemPairingCode(codeBeforePIN) {
		t.Fatal("expected pre-PIN-rotation pairing code to be rejected")
	}
	if mgr.RedeemJoinTicket(ticketBeforePIN) {
		t.Fatal("expected pre-PIN-rotation join ticket to be rejected")
	}

	// Toggling requireApproval must invalidate outstanding pairing codes and QR join tickets.
	codeBeforeApproval, _ := mgr.IssuePairingCode()
	ticketBeforeApproval, _ := mgr.IssueJoinTicket(DefaultJoinTicketTTL)
	mgr.ConfigureOffice(true, true, "654321")
	if mgr.RedeemPairingCode(codeBeforeApproval) {
		t.Fatal("expected pre-approval-toggle pairing code to be rejected")
	}
	if mgr.RedeemJoinTicket(ticketBeforeApproval) {
		t.Fatal("expected pre-approval-toggle join ticket to be rejected")
	}

	// Post-rotation credentials must succeed.
	codeAfter, _ := mgr.IssuePairingCode()
	ticketAfter, _ := mgr.IssueJoinTicket(DefaultJoinTicketTTL)
	if !mgr.RedeemPairingCode(codeAfter) {
		t.Fatal("expected post-rotation pairing code to be redeemable")
	}
	if !mgr.RedeemJoinTicket(ticketAfter) {
		t.Fatal("expected post-rotation join ticket to be redeemable")
	}
}

func TestPairingCredentialsInvalidatedOnRestoreOfficeVersionChange(t *testing.T) {
	mgr := New()
	mgr.ConfigureOffice(true, false, "123456")
	cur := mgr.OfficeStatus()

	codeSame, _ := mgr.IssuePairingCode()
	ticketSame, _ := mgr.IssueJoinTicket(DefaultJoinTicketTTL)
	mgr.RestoreOffice(cur, nil, nil)
	if !mgr.RedeemPairingCode(codeSame) {
		t.Fatal("expected pairing code to remain valid when RestoreOffice preserves SessionVersion")
	}
	if !mgr.RedeemJoinTicket(ticketSame) {
		t.Fatal("expected join ticket to remain valid when RestoreOffice preserves SessionVersion")
	}

	codeStale, _ := mgr.IssuePairingCode()
	ticketStale, _ := mgr.IssueJoinTicket(DefaultJoinTicketTTL)
	nextCfg := cur
	nextCfg.SessionVersion = cur.SessionVersion + 1
	mgr.RestoreOffice(nextCfg, nil, nil)
	if mgr.RedeemPairingCode(codeStale) {
		t.Fatal("expected pairing code to be invalidated when RestoreOffice changes SessionVersion")
	}
	if mgr.RedeemJoinTicket(ticketStale) {
		t.Fatal("expected join ticket to be invalidated when RestoreOffice changes SessionVersion")
	}
}

func TestPairingCredentialsRejectAndPruneMismatchedSessionVersion(t *testing.T) {
	mgr := New()
	mgr.ConfigureOffice(true, false, "123456")
	ver := mgr.OfficeStatus().SessionVersion

	// Inject stale-version entries directly to verify defense-in-depth checks and pruning.
	mgr.mu.Lock()
	mgr.codes["111111"] = pairingCode{
		code:           "111111",
		expiresAt:      time.Now().Add(5 * time.Minute),
		sessionVersion: ver - 1,
	}
	mgr.tickets["stale-ticket"] = joinTicket{
		expiresAt:      time.Now().Add(5 * time.Minute),
		sessionVersion: ver - 1,
	}
	mgr.mu.Unlock()

	if mgr.RedeemPairingCode("111111") {
		t.Fatal("expected mismatched sessionVersion pairing code to be rejected")
	}
	if mgr.RedeemJoinTicket("stale-ticket") {
		t.Fatal("expected mismatched sessionVersion join ticket to be rejected")
	}

	// IssuePairingCode and IssueJoinTicket cleanup loops should prune mismatched entries.
	_, _ = mgr.IssuePairingCode()
	_, _ = mgr.IssueJoinTicket(DefaultJoinTicketTTL)
	mgr.mu.Lock()
	_, codeExists := mgr.codes["111111"]
	_, ticketExists := mgr.tickets["stale-ticket"]
	mgr.mu.Unlock()
	if codeExists {
		t.Fatal("expected IssuePairingCode to prune stale-version pairing code")
	}
	if ticketExists {
		t.Fatal("expected IssueJoinTicket to prune stale-version join ticket")
	}

	// PruneExpired should also prune mismatched entries.
	mgr.mu.Lock()
	mgr.codes["222222"] = pairingCode{
		code:           "222222",
		expiresAt:      time.Now().Add(5 * time.Minute),
		sessionVersion: ver - 1,
	}
	mgr.tickets["stale-ticket-2"] = joinTicket{
		expiresAt:      time.Now().Add(5 * time.Minute),
		sessionVersion: ver - 1,
	}
	mgr.mu.Unlock()
	mgr.PruneExpired()
	mgr.mu.Lock()
	_, codeExists2 := mgr.codes["222222"]
	_, ticketExists2 := mgr.tickets["stale-ticket-2"]
	mgr.mu.Unlock()
	if codeExists2 || ticketExists2 {
		t.Fatalf("expected PruneExpired to evict stale-version entries (code=%v ticket=%v)", codeExists2, ticketExists2)
	}
}
