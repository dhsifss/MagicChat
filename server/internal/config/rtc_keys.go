package config

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
)

var rtcKeyIDPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

func (c *RTCConfig) ValidateCredentialKeys() error {
	if c.CredentialKeyID == "" {
		c.CredentialKeyID = "legacy"
	}
	if !rtcKeyIDPattern.MatchString(c.CredentialKeyID) || len(c.CredentialKey) != 32 {
		return fmt.Errorf("RTC credential key requires a valid ID and 32 bytes")
	}
	if len(c.CredentialPreviousKeys) > 8 {
		return fmt.Errorf("RTC_CREDENTIAL_PREVIOUS_KEYS supports at most 8 decryption keys")
	}
	for id, key := range c.CredentialPreviousKeys {
		if !rtcKeyIDPattern.MatchString(id) || id == c.CredentialKeyID || len(key) != 32 {
			return fmt.Errorf("RTC_CREDENTIAL_PREVIOUS_KEYS requires unique valid IDs and 32-byte keys distinct from the active ID")
		}
	}
	return nil
}

func loadRTCCredentialKeys(c *RTCConfig) error {
	c.CredentialKeyID = strings.TrimSpace(os.Getenv("RTC_CREDENTIAL_KEY_ID"))
	raw := strings.TrimSpace(os.Getenv("RTC_CREDENTIAL_PREVIOUS_KEYS"))
	if raw != "" {
		if len(raw) > 4096 {
			return fmt.Errorf("RTC_CREDENTIAL_PREVIOUS_KEYS is too large")
		}
		decoder := json.NewDecoder(strings.NewReader(raw))
		first, err := decoder.Token()
		if err != nil || first != json.Delim('{') {
			return fmt.Errorf("RTC_CREDENTIAL_PREVIOUS_KEYS must be an object of key IDs and hexadecimal keys")
		}
		c.CredentialPreviousKeys = map[string][]byte{}
		for decoder.More() {
			token, err := decoder.Token()
			if err != nil {
				return fmt.Errorf("invalid RTC_CREDENTIAL_PREVIOUS_KEYS")
			}
			id, ok := token.(string)
			if !ok {
				return fmt.Errorf("invalid RTC_CREDENTIAL_PREVIOUS_KEYS")
			}
			if _, exists := c.CredentialPreviousKeys[id]; exists {
				return fmt.Errorf("duplicate ID in RTC_CREDENTIAL_PREVIOUS_KEYS")
			}
			var value string
			if err := decoder.Decode(&value); err != nil {
				return fmt.Errorf("invalid RTC_CREDENTIAL_PREVIOUS_KEYS value")
			}
			key, err := hex.DecodeString(value)
			if err != nil {
				return fmt.Errorf("RTC_CREDENTIAL_PREVIOUS_KEYS must contain hexadecimal keys")
			}
			c.CredentialPreviousKeys[id] = key
		}
		if _, err := decoder.Token(); err != nil {
			return fmt.Errorf("invalid RTC_CREDENTIAL_PREVIOUS_KEYS")
		}
		var trailing any
		if err := decoder.Decode(&trailing); err != io.EOF {
			return fmt.Errorf("invalid trailing RTC_CREDENTIAL_PREVIOUS_KEYS data")
		}
	}
	return c.ValidateCredentialKeys()
}
