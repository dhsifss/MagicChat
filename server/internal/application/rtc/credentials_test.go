package rtc

import (
	"app/internal/application/directmessagepolicy"
	"app/internal/store"
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestExpandedSnapshotSeparatesPresentationFromCanonicalConversation(t *testing.T) {
	for _, targeted := range []bool{false, true} {
		t.Run(map[bool]string{false: "group", true: "shared"}[targeted], func(t *testing.T) {
			s, _, actors, origin := setup(t, "group")
			guest := actors[3]
			must(t, s.db.Where("conversation_id=? AND member_id=?", origin, guest.UserID).Delete(&store.ConversationMember{}).Error)
			var v Snapshot
			canonical := origin
			if targeted {
				created, err := s.Mutate(t.Context(), actors[0], "create", "", "", key(), Command{MediaMode: "audio", Targets: []store.RTCTarget{{Type: "group", ID: origin}}})
				must(t, err)
				v = created.(Snapshot)
				canonical = ""
			} else {
				v = create(t, s, actors[0], origin, "audio")
			}
			reconcile(t, s, v.ID)
			direct := targetConversation(t, s, "direct", actors[0], guest)
			_, err := s.Mutate(t.Context(), actors[0], "invite", v.ID, "", key(), Command{Targets: []store.RTCTarget{{Type: "user", ID: guest.UserID, ConversationID: direct}}})
			must(t, err)
			view, err := s.Snapshot(t.Context(), guest, v.ID)
			must(t, err)
			if view.RTCSession.ConversationID != canonical {
				t.Errorf("canonical conversation overwritten: %s", view.RTCSession.ConversationID)
			}
			if view.ConversationID != direct {
				t.Fatalf("viewer destination=%s", view.ConversationID)
			}
			encoded, err := json.Marshal(view)
			must(t, err)
			var payload struct {
				ConversationID string `json:"conversation_id"`
			}
			must(t, json.Unmarshal(encoded, &payload))
			if payload.ConversationID != direct || strings.Contains(string(encoded), origin) {
				t.Fatal("snapshot serialization leaked its canonical conversation")
			}
		})
	}
}

func TestRevokedExternalGuestCannotReplayJoinCredentials(t *testing.T) {
	s, _, actors, origin := setup(t, "group")
	s.direct = directmessagepolicy.New(nil)
	guest := actors[3]
	must(t, s.db.Where("conversation_id=? AND member_id=?", origin, guest.UserID).Delete(&store.ConversationMember{}).Error)
	v := create(t, s, actors[0], origin, "audio")
	reconcile(t, s, v.ID)
	direct := targetConversation(t, s, "direct", actors[0], guest)
	_, err := s.Mutate(t.Context(), actors[0], "invite", v.ID, "", key(), Command{Targets: []store.RTCTarget{{Type: "user", ID: guest.UserID, ConversationID: direct}}})
	must(t, err)
	joinKey := key()
	joined, err := s.Mutate(t.Context(), guest, "join", v.ID, "", joinKey, Command{})
	must(t, err)
	initial := joined.(JoinResult)
	if initial.CredentialStatus != "issued" || initial.Token == "" {
		t.Fatal("initial authorized join did not issue credentials")
	}
	must(t, s.db.Create(&store.UserBlock{BlockerUserID: guest.UserID, BlockedUserID: actors[0].UserID}).Error)
	view, err := s.Snapshot(t.Context(), guest, v.ID)
	must(t, err)
	if slices.Contains(view.AllowedActions, "join") {
		t.Fatal("revoked guest still has join permission")
	}
	replayed, err := s.Mutate(t.Context(), guest, "join", v.ID, "", joinKey, Command{})
	if status, _ := ErrorInfo(err); status != 403 {
		t.Errorf("revoked credential replay error=%v", err)
	}
	if result, ok := replayed.(JoinResult); ok && (result.Token != "" || result.CredentialStatus == "issued") {
		t.Error("revoked guest received saved credentials")
	}
	_, err = s.Mutate(t.Context(), guest, "join", v.ID, "", key(), Command{})
	if status, _ := ErrorInfo(err); status != 403 {
		t.Errorf("revoked fresh join error=%v", err)
	}
	must(t, s.db.Where("blocker_user_id=? AND blocked_user_id=?", guest.UserID, actors[0].UserID).Delete(&store.UserBlock{}).Error)
	retried, err := s.Mutate(t.Context(), guest, "join", v.ID, "", joinKey, Command{})
	must(t, err)
	if result := retried.(JoinResult); result.Token != initial.Token || result.ConnectionID != initial.ConnectionID {
		t.Fatal("restored permission replaced the saved connection")
	}
}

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
