package config

import (
	"fmt"
	"strings"
	"testing"
)

func TestLiveKitVerificationKeyConfiguration(t *testing.T) {
	secret := strings.Repeat("secret", 6)
	t.Setenv("LIVEKIT_PREVIOUS_API_KEYS", `{"old-key":"`+secret+`"}`)
	c := RTCConfig{APIKey: "current", APISecret: "current-secret"}
	if err := loadLiveKitSigningKeys(&c); err != nil {
		t.Fatal(err)
	}
	keys := c.LiveKitKeys()
	if keys["old-key"] != secret || keys["current"] != c.APISecret {
		t.Fatal("verification window lost a key")
	}
	keys["old-key"] = "changed"
	if c.LiveKitKeys()["old-key"] != secret {
		t.Fatal("caller mutated config")
	}
	tooMany := []string{}
	for i := 0; i < 9; i++ {
		tooMany = append(tooMany, fmt.Sprintf(`"key%d":"%s"`, i, secret))
	}
	for _, raw := range []string{`null`, `[]`, `{"current":"` + secret + `"}`, `{"old-key":""}`, `{"old-key":null}`, `{"bad key":"` + secret + `"}`, `{"old-key":"` + secret + `","old-key":"other"}`, `{} {}`, `{"old-key":"line\nbreak"}`, "{" + strings.Join(tooMany, ",") + "}", strings.Repeat("x", 16385)} {
		t.Setenv("LIVEKIT_PREVIOUS_API_KEYS", raw)
		err := loadLiveKitSigningKeys(&RTCConfig{APIKey: "current"})
		if err == nil {
			t.Fatal("invalid verification window accepted")
		}
		if strings.Contains(err.Error(), secret) {
			t.Fatal("config error leaked secret")
		}
	}
}
