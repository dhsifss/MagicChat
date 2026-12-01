package config

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
)

var liveKitKeyPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)

// LiveKitKeys returns a copy so verifiers cannot mutate the configured key set.
// Only APIKey/APISecret are used for new tokens and management requests.
func (c RTCConfig) LiveKitKeys() map[string]string {
	keys := make(map[string]string, len(c.PreviousAPIKeys)+1)
	for key, secret := range c.PreviousAPIKeys {
		keys[key] = secret
	}
	keys[c.APIKey] = c.APISecret
	return keys
}

func loadLiveKitSigningKeys(c *RTCConfig) error {
	raw := strings.TrimSpace(os.Getenv("LIVEKIT_PREVIOUS_API_KEYS"))
	if raw == "" {
		return nil
	}
	if len(raw) > 16384 {
		return fmt.Errorf("LIVEKIT_PREVIOUS_API_KEYS is too large")
	}
	d := json.NewDecoder(strings.NewReader(raw))
	first, err := d.Token()
	if err != nil || first != json.Delim('{') {
		return fmt.Errorf("LIVEKIT_PREVIOUS_API_KEYS must be an object of API keys and secrets")
	}
	keys := map[string]string{}
	for d.More() {
		token, err := d.Token()
		if err != nil {
			return fmt.Errorf("invalid LIVEKIT_PREVIOUS_API_KEYS")
		}
		key, ok := token.(string)
		if !ok || !liveKitKeyPattern.MatchString(key) || key == c.APIKey {
			return fmt.Errorf("LIVEKIT_PREVIOUS_API_KEYS requires valid API keys distinct from the active key")
		}
		if _, exists := keys[key]; exists {
			return fmt.Errorf("duplicate API key in LIVEKIT_PREVIOUS_API_KEYS")
		}
		var secret string
		if err := d.Decode(&secret); err != nil || len(secret) == 0 || len(secret) > 1024 || strings.TrimSpace(secret) != secret || strings.ContainsAny(secret, "\r\n\x00") {
			return fmt.Errorf("LIVEKIT_PREVIOUS_API_KEYS requires nonempty bounded secrets")
		}
		keys[key] = secret
		if len(keys) > 8 {
			return fmt.Errorf("LIVEKIT_PREVIOUS_API_KEYS supports at most 8 verification keys")
		}
	}
	if _, err := d.Token(); err != nil {
		return fmt.Errorf("invalid LIVEKIT_PREVIOUS_API_KEYS")
	}
	var trailing any
	if err := d.Decode(&trailing); err != io.EOF {
		return fmt.Errorf("invalid trailing LIVEKIT_PREVIOUS_API_KEYS data")
	}
	c.PreviousAPIKeys = keys
	return nil
}
