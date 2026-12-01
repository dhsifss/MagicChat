package livekit

import (
	"app/internal/config"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/livekit/protocol/auth"
)

func TestSigningRotationVerifiesOldAndNewTokensAndRollsBack(t *testing.T) {
	oldCfg := config.RTCConfig{InternalURL: "http://localhost", APIKey: "old", APISecret: "old-secret-01234567890123456789012"}
	newCfg := config.RTCConfig{InternalURL: "http://localhost", APIKey: "new", APISecret: "new-secret-01234567890123456789012", PreviousAPIKeys: map[string]string{oldCfg.APIKey: oldCfg.APISecret}}
	old := New(oldCfg)
	rotated := New(newCfg)
	oldToken, err := old.Token("room", "old-user", time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	newToken, err := rotated.Token("room", "new-user", time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	for token, identity := range map[string]string{oldToken: "old-user", newToken: "new-user"} {
		got, room, err := rotated.Verify(token)
		if err != nil || got != identity || room != "room" {
			t.Fatal("rotation rejected valid token", err)
		}
	}
	verifier, err := auth.ParseAPIToken(newToken)
	if err != nil || verifier.APIKey() != "new" {
		t.Fatal("writer did not switch to active key", err)
	}
	oldCfg.PreviousAPIKeys = map[string]string{newCfg.APIKey: newCfg.APISecret}
	if _, _, err := New(oldCfg).Verify(newToken); err != nil {
		t.Fatal("rollback lost verification window", err)
	}
	newCfg.PreviousAPIKeys = nil
	if _, _, err := New(newCfg).Verify(oldToken); err == nil {
		t.Fatal("retired key still accepted")
	}
	wrong, _ := auth.NewAccessToken("old", newCfg.APISecret).SetIdentity("forged").SetVideoGrant(&auth.VideoGrant{RoomJoin: true, Room: "room"}).ToJWT()
	if _, _, err := rotated.Verify(wrong); err == nil {
		t.Fatal("issuer verified using another key's secret")
	}
	admin, _ := auth.NewAccessToken("old", oldCfg.APISecret).SetVideoGrant(&auth.VideoGrant{RoomAdmin: true, RoomJoin: true, Room: "room"}).ToJWT()
	if _, _, err := rotated.Verify(admin); err == nil {
		t.Fatal("retained management key bypassed participant grants")
	}
	expired, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{"iss": "old", "sub": "expired", "exp": time.Now().Add(-time.Hour).Unix(), "video": map[string]any{"roomJoin": true, "room": "room"}}).SignedString([]byte(oldCfg.APISecret))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := rotated.Verify(expired); err == nil {
		t.Fatal("retained signing key bypassed expiry")
	}
}

func TestManagementRequestsUseOnlyCurrentSigningKey(t *testing.T) {
	called := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		verifier, err := auth.ParseAPIToken(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		if err != nil || verifier.APIKey() != "current" {
			t.Error("management RPC used a retained key", err)
		}
		if err == nil {
			if _, _, err := verifier.Verify("current-secret-0123456789012345678"); err != nil {
				t.Error(err)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"rooms":[]}`))
	}))
	defer server.Close()
	p := New(config.RTCConfig{InternalURL: server.URL, APIKey: "current", APISecret: "current-secret-0123456789012345678", PreviousAPIKeys: map[string]string{"old": "old-secret-01234567890123456789012"}})
	_, _ = p.Inspect(t.Context(), "room")
	if !called {
		t.Fatal("management request not sent")
	}
}
