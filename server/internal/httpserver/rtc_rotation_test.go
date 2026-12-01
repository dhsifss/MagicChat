package httpserver

import (
	"app/internal/application/rtc"
	"app/internal/config"
	"app/internal/store"
	"crypto/sha256"
	"encoding/base64"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/labstack/echo/v4"
	"github.com/livekit/protocol/auth"
)

func TestRTCWebhookSigningRotationChecksBothKeysAndExactPayload(t *testing.T) {
	_, db := newTestRouter(t)
	if err := db.AutoMigrate(&store.RTCWebhookInbox{}); err != nil {
		t.Fatal(err)
	}
	cfg := config.RTCConfig{APIKey: "new", APISecret: "new-secret-01234567890123456789012", PreviousAPIKeys: map[string]string{"old": "old-secret-01234567890123456789012"}}
	s := &Server{db: db, cfg: config.Config{RTC: cfg}, rtc: &rtc.Service{}}
	e := echo.New()
	for _, tc := range []struct {
		key, secret, body string
		want              int
	}{
		{"new", cfg.APISecret, `{"id":"new-event","event":"room_finished"}`, 200},
		{"old", cfg.PreviousAPIKeys["old"], `{"id":"old-event","event":"room_finished"}`, 200},
		{"old", cfg.APISecret, `{"id":"wrong-secret"}`, 401},
		{"unknown", cfg.APISecret, `{"id":"unknown-key"}`, 401},
	} {
		for _, tampered := range []bool{false, true} {
			sum := sha256.Sum256([]byte(tc.body))
			token, err := auth.NewAccessToken(tc.key, tc.secret).SetSha256(base64.StdEncoding.EncodeToString(sum[:])).ToJWT()
			if err != nil {
				t.Fatal(err)
			}
			body := tc.body
			want := tc.want
			if tampered {
				body += " "
				want = 401
			}
			req := httptest.NewRequest("POST", "/rtc/livekit/webhook", strings.NewReader(body))
			req.Header.Set("Authorization", token)
			rec := httptest.NewRecorder()
			if err := s.rtcWebhook(e.NewContext(req, rec)); err != nil || rec.Code != want {
				t.Fatalf("key=%s tampered=%v status=%d err=%v", tc.key, tampered, rec.Code, err)
			}
		}
	}
	delete(s.cfg.RTC.PreviousAPIKeys, "old")
	body := `{"id":"retired"}`
	sum := sha256.Sum256([]byte(body))
	token, _ := auth.NewAccessToken("old", "old-secret-01234567890123456789012").SetSha256(base64.StdEncoding.EncodeToString(sum[:])).ToJWT()
	req := httptest.NewRequest("POST", "/rtc/livekit/webhook", strings.NewReader(body))
	req.Header.Set("Authorization", token)
	rec := httptest.NewRecorder()
	if err := s.rtcWebhook(e.NewContext(req, rec)); err != nil || rec.Code != 401 {
		t.Fatal("retired webhook key accepted", rec.Code, err)
	}
}
