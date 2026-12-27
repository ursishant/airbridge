package netinfo

import "testing"

func TestMatchWildcardAndMatchesAnyPattern(t *testing.T) {
	cases := []struct {
		text    string
		pattern string
		want    bool
	}{
		{"192.168.1.42", "192.168.*", true},
		{"172.17.0.1", "172.17.*", true},
		{"10.0.0.5", "192.168.*", false},
		{"docker0", "DOCKER*", true},
		{"eth0", "eth0", true},
		{"eth1", "eth0", false},
		{"utun3", "*tun*", true},
		{"en0", "", false},
	}
	for _, tc := range cases {
		if got := MatchWildcard(tc.text, tc.pattern); got != tc.want {
			t.Errorf("MatchWildcard(%q, %q) = %v, want %v", tc.text, tc.pattern, got, tc.want)
		}
	}

	if !MatchesAnyPattern("docker0", "172.17.0.1", []string{"10.0.*", "docker*"}) {
		t.Fatalf("expected MatchesAnyPattern to match interface name")
	}
	if !MatchesAnyPattern("en0", "192.168.1.50", []string{"192.168.*", "docker0"}) {
		t.Fatalf("expected MatchesAnyPattern to match IPv4 address")
	}
	if MatchesAnyPattern("en0", "192.168.1.50", []string{"10.0.*", "docker0"}) {
		t.Fatalf("expected MatchesAnyPattern to return false when neither matches")
	}
}
