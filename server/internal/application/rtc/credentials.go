package rtc

import (
	"app/internal/config"
	"app/internal/store"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"fmt"
	"time"

	"gorm.io/gorm"
)

func credentialKeyring(db *gorm.DB, cfg config.RTCConfig) (map[string]cipher.AEAD, error) {
	keys := map[string][]byte{cfg.CredentialKeyID: cfg.CredentialKey}
	for id, key := range cfg.CredentialPreviousKeys {
		keys[id] = key
	}
	result := map[string]cipher.AEAD{}
	for id, key := range keys {
		block, err := aes.NewCipher(key)
		if err != nil {
			return nil, err
		}
		aead, err := cipher.NewGCM(block)
		if err != nil {
			return nil, err
		}
		result[id] = aead
	}
	var required []string
	if err := db.Model(&store.RTCConnection{}).Where("credential IS NOT NULL AND credential_expires_at > ? AND status <> 'left'", time.Now().UTC()).Distinct().Pluck("credential_key_id", &required).Error; err != nil {
		return nil, err
	}
	for _, id := range required {
		if id == "" {
			id = "legacy"
		}
		if result[id] == nil {
			return nil, fmt.Errorf("RTC decryption key %q is required by unexpired credentials", id)
		}
	}
	return result, nil
}

func (s *Service) writerKeyID() string {
	if s.cfg.CredentialKeyID == "legacy" {
		return ""
	}
	return s.cfg.CredentialKeyID
}
func credentialAAD(id, keyID string) []byte {
	if keyID == "" {
		return []byte(id)
	}
	return []byte("magicchat-rtc:" + keyID + ":" + id)
}
func (s *Service) encrypt(token, id string) ([]byte, error) {
	aead := s.keys[s.cfg.CredentialKeyID]
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	return aead.Seal(nonce, nonce, []byte(token), credentialAAD(id, s.writerKeyID())), nil
}
func (s *Service) decrypt(c store.RTCConnection) (string, error) {
	id := c.CredentialKeyID
	if id == "" {
		id = "legacy"
	}
	aead := s.keys[id]
	if aead == nil || len(c.Credential) < aead.NonceSize() {
		return "", fail("credential_unavailable", 503)
	}
	n := aead.NonceSize()
	value, err := aead.Open(nil, c.Credential[:n], c.Credential[n:], credentialAAD(c.ID, c.CredentialKeyID))
	return string(value), err
}
