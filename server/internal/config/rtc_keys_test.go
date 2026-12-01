package config

import (
	"strings"
	"testing"
)

func TestRTCCredentialKeyConfiguration(t *testing.T) {
	secret := strings.Repeat("ab", 32)
	t.Setenv("RTC_CREDENTIAL_KEY_ID", "new-key")
	t.Setenv("RTC_CREDENTIAL_PREVIOUS_KEYS", `{"legacy":"`+secret+`"}`)
	cfg := RTCConfig{CredentialKey: make([]byte, 32)}
	if err := loadRTCCredentialKeys(&cfg); err != nil || cfg.CredentialKeyID != "new-key" || len(cfg.CredentialPreviousKeys["legacy"]) != 32 {
		t.Fatalf("key-ring load failed: %v", err)
	}
	for _, raw := range []string{`null`, `[]`, `{"legacy":1}`, `{"legacy":"short"}`, `{"new-key":"` + secret + `"}`, `{"bad key":"` + secret + `"}`, `{"legacy":"` + secret + `","legacy":"` + secret + `"}`, `{} {}`} {
		t.Setenv("RTC_CREDENTIAL_PREVIOUS_KEYS", raw)
		candidate := RTCConfig{CredentialKey: make([]byte, 32)}
		err := loadRTCCredentialKeys(&candidate)
		if err == nil {
			t.Fatalf("accepted malformed key configuration")
		}
		if strings.Contains(err.Error(), secret) {
			t.Fatal("configuration error leaked key material")
		}
	}
	t.Setenv("RTC_CREDENTIAL_PREVIOUS_KEYS", "")
	t.Setenv("RTC_CREDENTIAL_KEY_ID", "")
	legacy := RTCConfig{CredentialKey: make([]byte, 32)}
	if err := loadRTCCredentialKeys(&legacy); err != nil || legacy.CredentialKeyID != "legacy" {
		t.Fatal("legacy configuration did not remain usable", err)
	}
}
