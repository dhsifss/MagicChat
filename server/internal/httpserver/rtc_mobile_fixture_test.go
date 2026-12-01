package httpserver

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"app/internal/store"
	"github.com/google/uuid"
	"github.com/labstack/echo/v4"
	lk "github.com/livekit/protocol/livekit"
	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

// Loopback-only fixture for the independently packaged native application test.
// All test control routes exist exclusively in this Go test binary.
func TestRTCMobileAppFixture(t *testing.T) {
	path, nonce := os.Getenv("LIVEKIT_MOBILE_FIXTURE_PATH"), os.Getenv("RTC_MOBILE_TEST_NONCE")
	if path == "" {
		t.Skip("LIVEKIT_MOBILE_FIXTURE_PATH is not configured")
	}
	if nonce == "" || os.Getenv("POSTGRES_TEST_DSN") == "" {
		t.Fatal("isolated PostgreSQL and test nonce required")
	}
	f := newRTCMediaFixture(t, "devkey", "secretsecretsecretsecretsecretsecret", nil, "direct")
	// The Go SDK uses a private WebSocket dialer. A loopback proxy trusts only
	// this fixture's CA and preserves the real gateway admission path.
	target, _ := url.Parse(f.server.URL)
	proxy := httputil.NewSingleHostReverseProxy(target)
	proxy.Transport = f.server.Client().Transport
	callerSignal := httptest.NewServer(proxy)
	defer callerSignal.Close()
	grantID, installationID := uuid.NewString(), uuid.NewString()
	var received atomic.Int64
	var mu sync.Mutex
	events := []map[string]any{}
	done := make(chan struct{}, 1)
	ctx, cancel := context.WithCancel(f.ctx)
	var peers sync.WaitGroup
	defer func() { cancel(); peers.Wait() }()
	request := func(user int, path string, body map[string]any) (map[string]any, error) {
		method := "GET"
		var raw []byte
		if body != nil {
			method = "POST"
			raw, _ = json.Marshal(body)
		}
		req, err := http.NewRequestWithContext(ctx, method, f.server.URL+"/api/client/rtc"+path, bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		req.AddCookie(f.cookies[user])
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-RTC-Device-ID", "native-fixture-caller")
		req.Header.Set("Idempotency-Key", uuid.Must(uuid.NewV7()).String())
		resp, err := f.server.Client().Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			return nil, fmt.Errorf("fixture RTC API status %d", resp.StatusCode)
		}
		var payload struct {
			Data map[string]any `json:"data"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
			return nil, err
		}
		return payload.Data, nil
	}
	wait := func(timeout time.Duration, check func() (bool, error)) error {
		deadline := time.NewTimer(timeout)
		defer deadline.Stop()
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		for {
			ok, err := check()
			if err != nil || ok {
				return err
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-deadline.C:
				return fmt.Errorf("native fixture state deadline exceeded")
			case <-ticker.C:
			}
		}
	}
	router := f.server.Config.Handler.(*echo.Echo)
	group := router.Group("/__rtc-mobile", func(next echo.HandlerFunc) echo.HandlerFunc {
		return func(c echo.Context) error {
			if c.Request().Header.Get("Authorization") != "Bearer "+nonce {
				return c.NoContent(http.StatusUnauthorized)
			}
			return next(c)
		}
	})
	group.GET("/bootstrap", func(c echo.Context) error {
		return c.JSON(200, map[string]any{"url": f.server.URL, "serverId": "rtc-native-fixture", "userId": f.users[1].ID,
			"email": f.users[1].Email, "password": "test-password", "grantId": grantID, "installationId": installationID})
	})
	group.POST("/observe", func(c echo.Context) error {
		var event map[string]any
		if err := c.Bind(&event); err != nil {
			return err
		}
		// Metrics contain only test state and packet counters, never credentials.
		for _, key := range []string{"token", "password", "refreshToken", "routeToken"} {
			if _, exists := event[key]; exists {
				return c.NoContent(400)
			}
		}
		mu.Lock()
		events = append(events, event)
		mu.Unlock()
		return c.NoContent(204)
	})
	group.GET("/status", func(c echo.Context) error {
		mu.Lock()
		defer mu.Unlock()
		var connections []store.RTCConnection
		if err := f.db.Find(&connections).Error; err != nil {
			return err
		}
		states := []map[string]any{}
		for _, connection := range connections {
			states = append(states, map[string]any{"status": connection.Status, "transport": connection.TransportStatus, "authorization": connection.MediaAuthorizationStatus, "sid": connection.SID})
		}
		var leases, rooms int64
		if err := f.db.Model(&store.RTCUserLease{}).Count(&leases).Error; err != nil {
			return err
		}
		if err := f.db.Model(&store.RTCRoom{}).Where("status <> 'closed' OR cleanup_status <> 'succeeded'").Count(&rooms).Error; err != nil {
			return err
		}
		return c.JSON(200, map[string]any{"events": events, "receivedPackets": received.Load(), "connections": states, "activeLeases": leases, "unconfirmedRooms": rooms})
	})
	group.POST("/incoming", func(c echo.Context) error {
		session, err := request(0, "/sessions", map[string]any{"conversation_id": f.conversation.ID, "media_mode": "audio"})
		if err != nil {
			return err
		}
		id := session["id"].(string)
		if err := wait(10*time.Second, func() (bool, error) {
			current, err := request(0, "/sessions/"+id, nil)
			return current["status"] == "ringing", err
		}); err != nil {
			return err
		}
		var invitation store.RTCInvitation
		if err := f.db.Where("session_id = ? AND user_id = ?", id, f.users[1].ID).First(&invitation).Error; err != nil {
			return err
		}
		var login store.UserSession
		if err := f.db.Where("user_id = ?", f.users[1].ID).Order("created_at DESC").First(&login).Error; err != nil {
			return err
		}
		now := time.Now().UTC()
		grant := store.UserPushGrant{ID: uuid.NewString(), UserID: f.users[1].ID, SessionID: login.ID, InstallationID: installationID,
			GatewayGrantID: grantID, SendTokenCiphertext: []byte{1}, Platform: "android", ExpiresAt: now.Add(time.Hour), Status: "active", LastSeenAt: now, CreatedAt: now, UpdatedAt: now}
		if err := f.db.Create(&grant).Error; err != nil {
			return err
		}
		var notification store.RTCNotification
		if err := f.db.Where("invitation_id = ? AND event = ?", invitation.ID, "rtc.invitation.created").First(&notification).Error; err != nil {
			return err
		}
		route := uuid.NewString() + uuid.NewString()
		digest := sha256.Sum256([]byte(route))
		delivery := store.RTCNotificationDelivery{ID: uuid.NewString(), NotificationID: notification.ID, GrantID: grant.ID, UserID: grant.UserID,
			RouteHash: digest[:], RouteCiphertext: []byte{1}, Status: "sent", NextAttemptAt: now, CreatedAt: now, UpdatedAt: now}
		if err := f.db.Create(&delivery).Error; err != nil {
			return err
		}
		peers.Add(1)
		go func() {
			defer peers.Done()
			if err := wait(30*time.Second, func() (bool, error) {
				current, err := request(0, "/sessions/"+id, nil)
				return current["status"] == "connecting" || current["status"] == "active", err
			}); err != nil {
				if ctx.Err() == nil {
					t.Error(err)
				}
				return
			}
			join, err := request(0, "/sessions/"+id+"/join", map[string]any{"intent": "initial"})
			if err != nil {
				if ctx.Err() == nil {
					t.Error(err)
				}
				return
			}
			room, err := lksdk.ConnectToRoomWithToken(callerSignal.URL+"/api/client/rtc/livekit", join["token"].(string), &lksdk.RoomCallback{ParticipantCallback: lksdk.ParticipantCallback{
				OnTrackSubscribed: func(track *webrtc.TrackRemote, _ *lksdk.RemoteTrackPublication, _ *lksdk.RemoteParticipant) {
					go func() {
						for {
							if _, _, err := track.ReadRTP(); err != nil {
								return
							}
							received.Add(1)
						}
					}()
				},
			}})
			if err != nil {
				t.Error(err)
				return
			}
			defer room.Disconnect()
			if err := wait(15*time.Second, func() (bool, error) {
				current, err := request(0, "/sessions/"+id, nil)
				connection, ok := current["connection"].(map[string]any)
				return ok && connection["connection_phase"] == "connected", err
			}); err != nil {
				if ctx.Err() == nil {
					t.Error(err)
				}
				return
			}
			track, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "microphone", "native-fixture")
			if err != nil {
				t.Error(err)
				return
			}
			if _, err = room.LocalParticipant.PublishTrack(track, &lksdk.TrackPublicationOptions{Source: lk.TrackSource_MICROPHONE}); err != nil {
				t.Error(err)
				return
			}
			ticker := time.NewTicker(20 * time.Millisecond)
			defer ticker.Stop()
			var sequence uint16
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					sequence++
					_ = track.WriteRTP(&rtp.Packet{Header: rtp.Header{Version: 2, SequenceNumber: sequence, Timestamp: uint32(sequence) * 960, SSRC: 1948}, Payload: []byte{0xf8, 0xff, 0xfe}})
				}
			}
		}()
		return c.JSON(200, map[string]any{"event": "rtc.invitation.created", "event_id": notification.ID, "grant_id": grantID,
			"call_uuid": invitation.ID, "route_token": route, "call_expires_at": invitation.ExpiresAt.UnixMilli(), "session_id": id})
	})
	group.POST("/stop", func(c echo.Context) error {
		select {
		case done <- struct{}{}:
		default:
		}
		return c.NoContent(204)
	})
	certificate := path + ".pem"
	if err := os.WriteFile(certificate, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: f.server.Certificate().Raw}), 0600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(certificate) })
	raw, _ := json.Marshal(map[string]string{"url": f.server.URL, "certificate": certificate})
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(path) })
	select {
	case <-done:
	case <-time.After(30 * time.Minute):
		t.Error("native application fixture timed out")
	}
}
