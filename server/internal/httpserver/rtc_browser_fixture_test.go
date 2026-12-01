package httpserver

import (
	"encoding/json"
	"net/http"
	"os"
	"testing"
	"time"

	"app/internal/store"
	"github.com/google/uuid"
	"github.com/labstack/echo/v4"
)

// Opt-in loopback fixture for tests/browser/rtc.html. It uses the real RTC API,
// workers and signaling gateway against an isolated SFU. Never enable on a
// deployed server; this endpoint exists only in the Go test binary.
func TestRTCBrowserFixture(t *testing.T) {
	path := os.Getenv("LIVEKIT_BROWSER_FIXTURE_PATH")
	if path == "" {
		t.Skip("LIVEKIT_BROWSER_FIXTURE_PATH is not configured")
	}
	if os.Getenv("POSTGRES_TEST_DSN") == "" {
		t.Fatal("browser fixture requires an isolated POSTGRES_TEST_DSN")
	}
	f := newRTCMediaFixture(t, "devkey", "secretsecretsecretsecretsecretsecret", nil, "group")

	now := time.Now().UTC()
	direct := store.Conversation{ID: uuid.NewString(), Name: "RTC browser direct", Kind: "direct", Status: "active", PostingPolicy: "open", CreatedByUserID: f.users[0].ID, CreatedAt: now, UpdatedAt: now}
	if err := f.db.Create(&direct).Error; err != nil {
		t.Fatal(err)
	}
	for _, user := range f.users {
		if err := f.db.Create(&store.ConversationMember{ConversationID: direct.ID, MemberType: "user", MemberID: user.ID, Role: "member", JoinedAt: now}).Error; err != nil {
			t.Fatal(err)
		}
	}
	done := make(chan struct{}, 1)
	router := f.server.Config.Handler.(*echo.Echo)
	router.GET("/__rtc-test/bootstrap", func(c echo.Context) error {
		index := 0
		if c.QueryParam("user") == "bob" {
			index = 1
		}
		cookie := *f.cookies[index]
		cookie.Secure = false
		cookie.Domain = ""
		cookie.Path = "/"
		c.SetCookie(&cookie)
		return c.JSON(http.StatusOK, map[string]any{"userId": f.users[index].ID, "peerId": f.users[1-index].ID, "groupId": f.conversation.ID, "directId": direct.ID, "name": f.users[index].Name})
	})
	router.POST("/__rtc-test/stop", func(c echo.Context) error {
		select {
		case done <- struct{}{}:
		default:
		}
		return c.NoContent(204)
	})
	router.GET("/__rtc-test/rtc-status", func(c echo.Context) error {
		var leases, rooms int64
		if err := f.db.Model(&store.RTCUserLease{}).Count(&leases).Error; err != nil {
			return err
		}
		if err := f.db.Model(&store.RTCRoom{}).Where("status <> 'closed' OR cleanup_status <> 'succeeded'").Count(&rooms).Error; err != nil {
			return err
		}
		return c.JSON(http.StatusOK, map[string]int64{"active_leases": leases, "unconfirmed_rooms": rooms})
	})
	raw, _ := json.Marshal(map[string]string{"url": f.server.URL})
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(path) })
	select {
	case <-done:
	case <-time.After(12 * time.Minute):
		t.Fatal("browser fixture timed out")
	}
}
