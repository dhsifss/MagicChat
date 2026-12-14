package httpserver

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"app/internal/application/rtc"
	"app/internal/config"
	"app/internal/store"
	"github.com/google/uuid"
	lk "github.com/livekit/protocol/livekit"
	"github.com/livekit/protocol/logger"
	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
	"google.golang.org/protobuf/proto"
	"gorm.io/gorm"
)

func init() {
	// SDK transports use the package logger, even with a per-Room logger.
	// The level-aware adapter avoids formatting mutable Pion tracks at debug
	// level during concurrent media negotiation. Configure it before clients run.
	mediaLogger, err := logger.NewZapLogger(&logger.Config{Level: "warn"})
	if err != nil {
		panic(err)
	}
	lksdk.SetLogger(mediaLogger)
}

// Runs the production signaling proxy and business workers against a real SFU.
// LIVEKIT_TEST_URL must point at an isolated LiveKit with devkey and the secret
// below. It must not point at a production deployment.
func TestRTCLiveKitMediaIntegration(t *testing.T) {
	runRTCLiveKitMediaIntegration(t, "devkey", "secretsecretsecretsecretsecretsecret", nil)
}

// The isolated SFU must additionally accept rotationkey with this secret.
func TestRTCLiveKitSigningRotationIntegration(t *testing.T) {
	secret := os.Getenv("LIVEKIT_TEST_ROTATION_SECRET")
	if secret == "" {
		t.Skip("LIVEKIT_TEST_ROTATION_SECRET is not configured")
	}
	runRTCLiveKitMediaIntegration(t, "rotationkey", secret, map[string]string{"devkey": "secretsecretsecretsecretsecretsecret"})
}

type rtcMediaFixture struct {
	db           *gorm.DB
	server       *httptest.Server
	cfg          config.Config
	ctx          context.Context
	users        []store.User
	conversation store.Conversation
	cookies      []*http.Cookie
	request      func(int, string, map[string]any) map[string]any
	patch        func(int, string, map[string]any) map[string]any
}

func newRTCMediaFixture(t *testing.T, apiKey, apiSecret string, previous map[string]string, kind string) *rtcMediaFixture {
	t.Helper()
	upstream := os.Getenv("LIVEKIT_TEST_URL")
	if upstream == "" {
		t.Skip("LIVEKIT_TEST_URL is not configured")
	}
	_, db := newTestRouter(t)
	if dsn := os.Getenv("POSTGRES_TEST_DSN"); dsn != "" {
		base, err := store.OpenPostgres(dsn)
		if err != nil {
			t.Fatal(err)
		}
		schema := "rtc_media_" + strings.ReplaceAll(uuid.NewString(), "-", "")
		if err = base.Exec("CREATE SCHEMA " + schema).Error; err != nil {
			t.Fatal(err)
		}
		u, err := url.Parse(dsn)
		if err != nil {
			t.Fatal(err)
		}
		q := u.Query()
		q.Set("search_path", schema)
		u.RawQuery = q.Encode()
		db, err = store.OpenPostgres(u.String())
		if err != nil {
			t.Fatal(err)
		}
		if err = store.RunGooseMigrations(db, "postgres", "../../migrations"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			sql, _ := db.DB()
			_ = sql.Close()
			_ = base.Exec("DROP SCHEMA " + schema + " CASCADE").Error
			sql, _ = base.DB()
			_ = sql.Close()
		})
	} else {
		sqlDB, _ := db.DB()
		sqlDB.SetMaxOpenConns(1)
	}
	if db.Dialector.Name() != "postgres" {
		if e := db.AutoMigrate(&store.RTCNotification{}, &store.RTCNotificationDelivery{}, &store.RTCSession{}, &store.RTCTarget{}, &store.RTCRoom{}, &store.RTCParticipant{}, &store.RTCConnection{}, &store.RTCInvitation{}, &store.RTCUserLease{}, &store.RTCIdempotency{}, &store.RTCRequestPermit{}, &store.RTCOutbox{}, &store.RTCWebhookInbox{}, &store.RTCPreference{}, &store.RTCDevicePreference{}); e != nil {
			t.Fatal(e)
		}
	}

	address := "127.0.0.1:0"
	if os.Getenv("LIVEKIT_BROWSER_FIXTURE_PATH") != "" || os.Getenv("LIVEKIT_MOBILE_FIXTURE_PATH") != "" {
		address = "127.0.0.1:17490"
	}
	// The simulation publishes this container port only on the host's loopback.
	// Keep the advertised signaling URL reachable both inside and outside it.
	containerFixture := os.Getenv("LIVEKIT_BROWSER_CONTAINER") == "true" && os.Getenv("LIVEKIT_BROWSER_FIXTURE_PATH") != ""
	if containerFixture {
		address = "0.0.0.0:17490"
	}
	listener, e := net.Listen("tcp", address)
	if e != nil {
		t.Fatal(e)
	}
	cfg := config.Config{Server: config.ServerConfig{PublicHostname: "localhost", ClientHTTPSPort: 443, AdminHTTPSPort: 1443}, Admin: config.AdminConfig{Password: "test"}, Apps: config.AppsConfig{AIAssistantSecret: "test-ai-assistant-secret"}, RTC: config.RTCConfig{Enabled: true, CapacityVerified: true, MaxRooms: 10, MaxSeats: rtc.MaxMeetingParticipants, MaxAdmissions: 10, MaxInvitations: 10, MaxNotificationDeliveries: 10, LiveKitURL: "ws://" + listener.Addr().String() + "/api/client/rtc/livekit", InternalURL: upstream, APIKey: apiKey, APISecret: apiSecret, PreviousAPIKeys: previous, CredentialKey: make([]byte, 32)}}
	if containerFixture {
		cfg.RTC.LiveKitURL = "ws://127.0.0.1:17490/api/client/rtc/livekit"
	}
	if os.Getenv("LIVEKIT_MOBILE_FIXTURE_PATH") != "" {
		cfg.RTC.LiveKitURL = "wss://" + listener.Addr().String() + "/api/client/rtc/livekit"
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	router, flush := NewRouterWithTaskReminderWorker(ctx, db, cfg)
	t.Cleanup(func() { cancel(); _ = flush(context.Background()) })
	server := httptest.NewUnstartedServer(router)
	server.Listener = listener
	if os.Getenv("LIVEKIT_MOBILE_FIXTURE_PATH") != "" {
		server.StartTLS()
	} else {
		server.Start()
	}
	server.Client().Timeout = 10 * time.Second
	t.Cleanup(server.Close)
	now := time.Now().UTC()
	alice := insertTestUser(t, db, "rtc-alice@test.invalid", "Alice", "active", now)
	bob := insertTestUser(t, db, "rtc-bob@test.invalid", "Bob", "active", now)
	conversation := store.Conversation{ID: uuid.NewString(), Name: "RTC integration", Kind: kind, Status: "active", PostingPolicy: "open", CreatedByUserID: alice.ID, CreatedAt: now, UpdatedAt: now}
	if e = db.Create(&conversation).Error; e != nil {
		t.Fatal(e)
	}
	for _, user := range []store.User{alice, bob} {
		role := "member"
		if user.ID == alice.ID {
			role = "owner"
		}
		if e = db.Create(&store.ConversationMember{ConversationID: conversation.ID, MemberType: "user", MemberID: user.ID, Role: role, JoinedAt: now}).Error; e != nil {
			t.Fatal(e)
		}
	}
	var cookies []*http.Cookie
	for _, user := range []store.User{alice, bob} {
		if os.Getenv("LIVEKIT_MOBILE_FIXTURE_PATH") == "" {
			cookies = append(cookies, loginAsUser(t, server, user.Email))
			continue
		}
		resp, body := postJSON(t, server, "/api/client/auth/login", map[string]any{"email": user.Email, "password": "test-password"})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("TLS fixture login: %d", resp.StatusCode)
		}
		requireSuccess(t, body)
		var cookie *http.Cookie
		for _, value := range resp.Cookies() {
			if value.Name == "user_session" {
				cookie = value
			}
		}
		if cookie == nil || !cookie.Secure || !cookie.HttpOnly {
			t.Fatal("TLS fixture session cookie invalid")
		}
		cookies = append(cookies, cookie)
	}
	fixture := &rtcMediaFixture{db: db, server: server, cfg: cfg, ctx: ctx, users: []store.User{alice, bob}, conversation: conversation, cookies: cookies}
	send := func(user int, method, path string, body map[string]any) map[string]any {
		t.Helper()
		var reader io.Reader
		if body != nil {
			raw, _ := json.Marshal(body)
			reader = bytes.NewReader(raw)
		}
		req, _ := http.NewRequest(method, server.URL+"/api/client/rtc"+path, reader)
		req.AddCookie(fixture.cookies[user])
		req.Header.Set("Origin", server.URL)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-RTC-Device-ID", "test-device")
		req.Header.Set("Idempotency-Key", uuid.Must(uuid.NewV7()).String())
		resp, e := server.Client().Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer resp.Body.Close()
		var payload struct {
			Data  map[string]any `json:"data"`
			Error any            `json:"error"`
		}
		if e = json.NewDecoder(resp.Body).Decode(&payload); e != nil {
			t.Fatal(e)
		}
		if resp.StatusCode != 200 {
			t.Fatalf("%s %s: %d %+v", method, path, resp.StatusCode, payload.Error)
		}
		return payload.Data
	}
	fixture.request = func(user int, path string, body map[string]any) map[string]any {
		method := "POST"
		if body == nil {
			method = "GET"
		}
		return send(user, method, path, body)
	}
	fixture.patch = func(user int, path string, body map[string]any) map[string]any {
		return send(user, "PATCH", path, body)
	}
	return fixture
}

func TestRTCLiveKitCallIntegration(t *testing.T) {
	if os.Getenv("POSTGRES_TEST_DSN") == "" {
		t.Skip("direct-call integration requires POSTGRES_TEST_DSN for directory policy reads")
	}
	runRTCLiveKitMediaIntegration(t, "devkey", "secretsecretsecretsecretsecretsecret", nil, "direct")
}

func runRTCLiveKitMediaIntegration(t *testing.T, apiKey, apiSecret string, previous map[string]string, kinds ...string) {
	kind := "group"
	if len(kinds) > 0 {
		kind = kinds[0]
	}
	f := newRTCMediaFixture(t, apiKey, apiSecret, previous, kind)
	request, conversation, cfg, ctx, db := f.request, f.conversation, f.cfg, f.ctx, f.db
	session := request(0, "/sessions", map[string]any{"conversation_id": conversation.ID, "media_mode": "audio"})
	id := session["id"].(string)
	ready := "open"
	if kind == "direct" {
		ready = "ringing"
	}
	waitRTC(t, 15*time.Second, func() bool { return request(0, "/sessions/"+id, nil)["status"] == ready })
	if kind == "direct" {
		invitations := request(1, "/sessions/"+id, nil)["invitations"].([]any)
		invitation := invitations[0].(map[string]any)
		request(1, "/invitations/"+invitation["id"].(string)+"/accept", map[string]any{})
	}
	joins := []map[string]any{request(0, "/sessions/"+id+"/join", map[string]any{}), request(1, "/sessions/"+id+"/join", map[string]any{})}
	received := make(chan *webrtc.TrackRemote, 1)
	rooms := make([]*lksdk.Room, 2)
	for i, j := range joins {
		cb := &lksdk.RoomCallback{}
		if i == 1 {
			cb.OnTrackSubscribed = func(track *webrtc.TrackRemote, _ *lksdk.RemoteTrackPublication, _ *lksdk.RemoteParticipant) {
				select {
				case received <- track:
				default:
				}
			}
		}
		r, e := lksdk.ConnectToRoomWithToken(cfg.RTC.LiveKitURL, j["token"].(string), cb)
		if e != nil {
			t.Fatal(e)
		}
		rooms[i] = r
		defer r.Disconnect()
	}
	waitRTC(t, 20*time.Second, func() bool {
		for i := range rooms {
			c := request(i, "/sessions/"+id, nil)["connection"].(map[string]any)
			if c["connection_phase"] != "connected" {
				return false
			}
		}
		return true
	})
	track, e := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "microphone", "rtc")
	if e != nil {
		t.Fatal(e)
	}
	if _, e = rooms[0].LocalParticipant.PublishTrack(track, &lksdk.TrackPublicationOptions{Source: lk.TrackSource_MICROPHONE}); e != nil {
		t.Fatal(e)
	}
	sendCtx, stop := context.WithCancel(ctx)
	defer stop()
	go func() {
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		var seq uint16
		for {
			select {
			case <-sendCtx.Done():
				return
			case <-ticker.C:
				seq++
				_ = track.WriteRTP(&rtp.Packet{Header: rtp.Header{Version: 2, SequenceNumber: seq, Timestamp: uint32(seq) * 960, SSRC: 1234}, Payload: []byte{0xf8, 0xff, 0xfe}})
			}
		}
	}()
	select {
	case remote := <-received:
		if e := remote.SetReadDeadline(time.Now().Add(5 * time.Second)); e != nil {
			t.Fatal(e)
		}
		if _, _, e = remote.ReadRTP(); e != nil {
			t.Fatal(e)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no remote Opus track")
	}
	request(0, "/sessions/"+id+"/end", map[string]any{})
	waitRTC(t, 15*time.Second, func() bool {
		var room store.RTCRoom
		if db.First(&room, "session_id = ?", id).Error != nil {
			return false
		}
		var leases int64
		if db.Model(&store.RTCUserLease{}).Where("session_id = ?", id).Count(&leases).Error != nil {
			return false
		}
		return room.Status == "closed" && room.CleanupStatus == "succeeded" && leases == 0 && request(0, "/sessions/"+id, nil)["status"] == "ended"
	})
	stale, e := lksdk.ConnectToRoomWithToken(cfg.RTC.LiveKitURL, joins[0]["token"].(string), &lksdk.RoomCallback{})
	if e == nil {
		stale.Disconnect()
		t.Fatal("ended token reentered")
	}
	if strings.Contains(e.Error(), joins[0]["token"].(string)) {
		t.Fatal("SDK error leaked credential")
	}
}
func waitRTC(t *testing.T, timeout time.Duration, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatal("RTC condition timed out")
}

func TestRTCSignalParametersV1PreserveReconnectIdentity(t *testing.T) {
	for _, compressed := range []bool{false, true} {
		payload, e := proto.Marshal(&lk.JoinRequest{Reconnect: true, ParticipantSid: "PA_bound"})
		if e != nil {
			t.Fatal(e)
		}
		compression := lk.WrappedJoinRequest_NONE
		if compressed {
			var b bytes.Buffer
			writer := gzip.NewWriter(&b)
			_, _ = writer.Write(payload)
			_ = writer.Close()
			payload = b.Bytes()
			compression = lk.WrappedJoinRequest_GZIP
		}
		raw, e := proto.Marshal(&lk.WrappedJoinRequest{Compression: compression, JoinRequest: payload})
		if e != nil {
			t.Fatal(e)
		}
		request := httptest.NewRequest("GET", "http://localhost/api/client/rtc/livekit/rtc/v1?join_request="+base64.RawURLEncoding.EncodeToString(raw), nil)
		sid, recovery, e := rtcSignalParameters(request)
		if e != nil || sid != "PA_bound" || !recovery {
			t.Fatalf("sid=%q recovery=%t error=%v", sid, recovery, e)
		}
	}
}
func TestRTCSignalParametersRejectOversizedExpansion(t *testing.T) {
	var b bytes.Buffer
	writer := gzip.NewWriter(&b)
	_, _ = writer.Write(make([]byte, (1<<20)+1))
	_ = writer.Close()
	raw, e := proto.Marshal(&lk.WrappedJoinRequest{Compression: lk.WrappedJoinRequest_GZIP, JoinRequest: b.Bytes()})
	if e != nil {
		t.Fatal(e)
	}
	request := httptest.NewRequest("GET", "http://localhost/api/client/rtc/livekit/rtc/v1?join_request="+base64.RawURLEncoding.EncodeToString(raw), nil)
	if _, _, e = rtcSignalParameters(request); e == nil {
		t.Fatal("accepted oversized expansion")
	}
}
