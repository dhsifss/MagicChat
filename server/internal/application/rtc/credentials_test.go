package rtc

import (
	"app/internal/store"
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/json"
	"testing"
	"time"
)

func TestCredentialRotationPreservesTokensAndSupportsRollingRollback(t *testing.T) {
	s, f, actors, cid := setup(t, "group")
	ctx := context.Background()
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	k := key()
	raw, err := s.Mutate(ctx, actors[0], "join", v.ID, "", k, Command{})
	must(t, err)
	old := raw.(JoinResult)
	currentKey := bytes.Repeat([]byte{2}, 32)
	cfg := s.cfg
	cfg.CredentialKeyID = "key-2026-11"
	cfg.CredentialKey = currentKey
	cfg.CredentialPreviousKeys = map[string][]byte{"legacy": s.cfg.CredentialKey}
	rotated, err := New(s.db, cfg, f, s.direct)
	must(t, err)
	retry, err := rotated.Mutate(ctx, actors[0], "join", v.ID, "", k, Command{})
	must(t, err)
	if retry.(JoinResult).Token != old.Token {
		t.Fatal("rotation issued a different token on retry")
	}
	newKey := key()
	raw, err = rotated.Mutate(ctx, actors[1], "join", v.ID, "", newKey, Command{})
	must(t, err)
	fresh := raw.(JoinResult)
	var connection store.RTCConnection
	must(t, s.db.First(&connection, "id = ?", fresh.ConnectionID).Error)
	if connection.CredentialKeyID != "key-2026-11" {
		t.Fatal("new credential did not bind the active key")
	}
	rollbackCfg := s.cfg
	rollbackCfg.CredentialPreviousKeys = map[string][]byte{"key-2026-11": currentKey}
	rollback, err := New(s.db, rollbackCfg, f, s.direct)
	must(t, err)
	retry, err = rollback.Mutate(ctx, actors[1], "join", v.ID, "", newKey, Command{})
	must(t, err)
	if retry.(JoinResult).Token != fresh.Token {
		t.Fatal("rolling rollback cannot decrypt an issued credential")
	}
	missing := cfg
	missing.CredentialPreviousKeys = nil
	if _, err = New(s.db, missing, f, s.direct); err == nil {
		t.Fatal("retired a key still needed by unexpired credentials")
	}
	must(t, s.db.Model(&store.RTCConnection{}).Where("id = ?", old.ConnectionID).Update("credential_expires_at", time.Now().UTC().Add(-time.Second)).Error)
	if _, err = New(s.db, missing, f, s.direct); err != nil {
		t.Fatal("expired credential prevented key retirement", err)
	}
	encoded, err := json.Marshal(connection)
	must(t, err)
	if bytes.Contains(encoded, []byte("credential_key")) || bytes.Contains(encoded, []byte(fresh.Token)) {
		t.Fatal("snapshot leaked credential material or key metadata")
	}
}

func TestCredentialCompatibilityAndAuthenticatedKeyBinding(t *testing.T) {
	s, f, _, _ := setup(t, "group")
	// Rows written before key IDs used connection ID alone as AEAD data.
	block, err := aes.NewCipher(s.cfg.CredentialKey)
	must(t, err)
	oldCipher, err := cipher.NewGCM(block)
	must(t, err)
	nonce := make([]byte, oldCipher.NonceSize())
	_, err = rand.Read(nonce)
	must(t, err)
	legacy := store.RTCConnection{ID: "legacy-connection", Credential: oldCipher.Seal(nonce, nonce, []byte("old-token"), []byte("legacy-connection"))}
	plain, err := s.decrypt(legacy)
	must(t, err)
	if plain != "old-token" {
		t.Fatal("legacy ciphertext cannot be read")
	}
	cfg := s.cfg
	cfg.CredentialKeyID = "new-key"
	cfg.CredentialPreviousKeys = map[string][]byte{"same-material-other-id": cfg.CredentialKey}
	rotated, err := New(s.db, cfg, f, s.direct)
	must(t, err)
	c := store.RTCConnection{ID: "bound-connection", CredentialKeyID: "new-key"}
	c.Credential, err = rotated.encrypt("new-token", c.ID)
	must(t, err)
	c.CredentialKeyID = "same-material-other-id"
	if _, err = rotated.decrypt(c); err == nil {
		t.Fatal("altering key ID did not fail authentication")
	}
	c.CredentialKeyID = "new-key"
	c.ID = "other-connection"
	if _, err = rotated.decrypt(c); err == nil {
		t.Fatal("ciphertext was transferable across connections")
	}
}
