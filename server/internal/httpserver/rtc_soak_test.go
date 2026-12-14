package httpserver

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"app/internal/application/rtc"
	"app/internal/store"
	"github.com/google/uuid"
	lk "github.com/livekit/protocol/livekit"
	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

// Sample only the test process (business workers and all synthetic clients).
// SFU and PostgreSQL server resources must be measured separately on their hosts.
type rtcSoakResources struct {
	heapStart, heapEnd, heapPeak, heapSysPeak uint64
	goroutinesPeak, dbOpenPeak, dbInUsePeak   int
	dbStart, dbEnd                            sql.DBStats
}

func (r *rtcSoakResources) sample(db *sql.DB) {
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	r.heapEnd = mem.HeapAlloc
	r.heapPeak = max(r.heapPeak, mem.HeapAlloc)
	r.heapSysPeak = max(r.heapSysPeak, mem.HeapSys)
	r.goroutinesPeak = max(r.goroutinesPeak, runtime.NumGoroutine())
	r.dbEnd = db.Stats()
	r.dbOpenPeak = max(r.dbOpenPeak, r.dbEnd.OpenConnections)
	r.dbInUsePeak = max(r.dbInUsePeak, r.dbEnd.InUse)
}

func rtcSoakMediaHealth(mode string, audio, video [][]rtcSourceCounter, now time.Time) error {
	total := len(audio)
	for receiver := range audio {
		for publisher := range audio[receiver] {
			distance := (publisher - receiver + total) % total
			// Hidden video is forbidden throughout the run, including before all
			// expected audio sources become ready.
			if (mode != "video" || distance == 0 || distance > 4) && video[receiver][publisher].packets.Load() != 0 {
				return fmt.Errorf("unexpected video: receiver=%d publisher=%d", receiver, publisher)
			}
		}
	}
	for receiver := range audio {
		for publisher := range audio[receiver] {
			if receiver == publisher {
				continue
			}
			check := func(source string, counter *rtcSourceCounter) error {
				packets := counter.packets.Load()
				age := now.Sub(time.Unix(0, counter.last.Load()))
				if packets < 5 || age > 5*time.Second {
					return fmt.Errorf("media not ready or stalled: source=%s receiver=%d publisher=%d packets=%d last_packet_age=%s", source, receiver, publisher, packets, age)
				}
				return nil
			}
			if err := check("microphone", &audio[receiver][publisher]); err != nil {
				return err
			}
			distance := (publisher - receiver + total) % total
			if mode == "video" && distance <= 4 {
				if err := check("camera", &video[receiver][publisher]); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// This intentionally requires opt-in: it starts 100 real clients. Encoded media
// is synthetic; it measures packet transport, not client decoding or device heat.
func TestRTCLiveKitParticipantSoak(t *testing.T) {
	if os.Getenv("LIVEKIT_TEST_SOAK") != "true" {
		t.Skip("LIVEKIT_TEST_SOAK=true is not configured")
	}
	if os.Getenv("POSTGRES_TEST_DSN") == "" {
		t.Fatal("soak test requires an isolated POSTGRES_TEST_DSN")
	}
	duration := 60 * time.Second
	if raw := os.Getenv("LIVEKIT_TEST_SOAK_DURATION"); raw != "" {
		var err error
		duration, err = time.ParseDuration(raw)
		if err != nil || duration < 5*time.Second || duration > 24*time.Hour {
			t.Fatal("LIVEKIT_TEST_SOAK_DURATION must be between 5s and 24h")
		}
	}
	for _, tc := range []struct {
		mode    string
		members int
	}{{"audio", rtc.MaxMeetingParticipants}, {"video", rtc.MaxMeetingParticipants}} {
		t.Run(tc.mode, func(t *testing.T) { runRTCParticipantSoak(t, tc.mode, tc.members, duration) })
	}
}

func runRTCParticipantSoak(t *testing.T, mode string, total int, duration time.Duration) {
	f := newRTCMediaFixture(t, "devkey", "secretsecretsecretsecretsecretsecret", nil, "group")
	// The extra eligible member exercises the business limit after all seats fill.
	for len(f.users) <= total {
		index := len(f.users)
		now := time.Now().UTC()
		// Test accounts share a password; reuse its hash to keep setup independent
		// of repeated KDF work. Every account still logs in through the real API.
		user := store.User{ID: uuid.NewString(), Avatar: store.DefaultUserAvatar, Email: fmt.Sprintf("soak-%d@test.invalid", index), Name: fmt.Sprintf("Member %d", index), PasswordHash: f.users[0].PasswordHash, Status: "active", CreatedAt: now, UpdatedAt: now}
		if err := f.db.Create(&user).Error; err != nil {
			t.Fatal(err)
		}
		if err := f.db.Create(&store.ConversationMember{ConversationID: f.conversation.ID, MemberType: "user", MemberID: user.ID, Role: "member", JoinedAt: time.Now().UTC()}).Error; err != nil {
			t.Fatal(err)
		}
		f.users = append(f.users, user)
		f.cookies = append(f.cookies, loginAsUser(t, f.server, user.Email))
	}
	id := f.request(0, "/sessions", map[string]any{"conversation_id": f.conversation.ID, "media_mode": mode})["id"].(string)
	waitRTC(t, 15*time.Second, func() bool { return f.request(0, "/sessions/"+id, nil)["status"] == "open" })
	rooms := make([]*lksdk.Room, total)
	identities := make(map[string]int, total)
	audio := make([][]rtcSourceCounter, total)
	video := make([][]rtcSourceCounter, total)
	for i := range rooms {
		audio[i] = make([]rtcSourceCounter, total)
		video[i] = make([]rtcSourceCounter, total)
	}
	for i := range rooms {
		index := i
		cb := &lksdk.RoomCallback{}
		cb.OnTrackPublished = func(pub *lksdk.RemoteTrackPublication, peer *lksdk.RemoteParticipant) {
			// Identities are fully populated before anyone publishes a track.
			publisher, ok := identities[peer.Identity()]
			if !ok {
				return
			}
			visible := (publisher - index + total) % total
			subscribe := pub.Source() == lk.TrackSource_MICROPHONE || (pub.Source() == lk.TrackSource_CAMERA && visible > 0 && visible <= 4)
			if subscribe {
				if err := pub.SetSubscribed(true); err != nil {
					t.Errorf("subscribe member=%d publisher=%d: %v", index, publisher, err)
				}
			}
		}
		cb.OnTrackSubscribed = func(track *webrtc.TrackRemote, pub *lksdk.RemoteTrackPublication, peer *lksdk.RemoteParticipant) {
			publisher, ok := identities[peer.Identity()]
			if !ok {
				return
			}
			counter := &audio[index][publisher]
			if pub.Source() == lk.TrackSource_CAMERA {
				counter = &video[index][publisher]
			}
			go func() {
				for {
					packet, _, err := track.ReadRTP()
					if err != nil {
						return
					}
					if len(packet.Payload) > 0 {
						counter.packets.Add(1)
						counter.last.Store(time.Now().UnixNano())
					}
				}
			}()
		}
		join := f.request(i, "/sessions/"+id+"/join", map[string]any{})
		identity := join["snapshot"].(map[string]any)["connection"].(map[string]any)["identity"].(string)
		identities[identity] = i
		room, err := lksdk.ConnectToRoomWithToken(f.cfg.RTC.LiveKitURL, join["token"].(string), cb, lksdk.WithAutoSubscribe(false), lksdk.WithConnectTimeout(12*time.Second))
		if err != nil {
			t.Fatalf("join member=%d: %v", i, err)
		}
		rooms[i] = room
		t.Cleanup(room.Disconnect)
		waitRTC(t, 20*time.Second, func() bool {
			return f.request(i, "/sessions/"+id, nil)["connection"].(map[string]any)["connection_phase"] == "connected"
		})
	}
	// Try an actual authenticated join from the extra account.
	req, _ := http.NewRequest("POST", f.server.URL+"/api/client/rtc/sessions/"+id+"/join", bytes.NewBufferString("{}"))
	req.AddCookie(f.cookies[total])
	req.Header.Set("Origin", f.server.URL)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-RTC-Device-ID", "extra-device")
	req.Header.Set("Idempotency-Key", fmt.Sprintf("extra-%s", mode))
	response, err := f.server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var rejected struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	err = json.NewDecoder(response.Body).Decode(&rejected)
	_ = response.Body.Close()
	if err != nil || response.StatusCode != 409 || rejected.Error.Code != "capacity_reached" {
		t.Fatalf("extra participant not rejected at %d: status=%d code=%s err=%v", total, response.StatusCode, rejected.Error.Code, err)
	}
	ctx, cancel := context.WithCancel(f.ctx)
	var writers sync.WaitGroup
	defer func() { cancel(); writers.Wait() }()
	vp8, _ := base64.StdEncoding.DecodeString(rtcVP8Keyframe)
	var writeErrors atomic.Int64
	publish := func(i int, source lk.TrackSource, data []byte, interval time.Duration) {
		codec := webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}
		if source == lk.TrackSource_CAMERA {
			codec = webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000}
		}
		track, err := webrtc.NewTrackLocalStaticSample(codec, fmt.Sprintf("source-%d-%d", i, source), "soak")
		if err != nil {
			t.Fatal(err)
		}
		if _, err = rooms[i].LocalParticipant.PublishTrack(track, &lksdk.TrackPublicationOptions{Source: source}); err != nil {
			t.Fatal(err)
		}
		writers.Add(1)
		go func() {
			defer writers.Done()
			ticker := time.NewTicker(interval)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					if err := track.WriteSample(media.Sample{Data: data, Duration: interval}); err != nil {
						writeErrors.Add(1)
					}
				}
			}
		}()
	}
	for i := range rooms {
		publish(i, lk.TrackSource_MICROPHONE, []byte{0xf8, 0xff, 0xfe}, 20*time.Millisecond)
		if mode == "video" {
			publish(i, lk.TrackSource_CAMERA, vp8, 100*time.Millisecond)
		}
	}
	var readinessError error
	t.Cleanup(func() {
		if t.Failed() && readinessError != nil {
			t.Logf("initial media readiness: %v", readinessError)
		}
	})
	waitRTC(t, 45*time.Second, func() bool {
		readinessError = rtcSoakMediaHealth(mode, audio, video, time.Now())
		return readinessError == nil
	})
	countPackets := func() (audioPackets, videoPackets int64) {
		for receiver := range rooms {
			for publisher := range rooms {
				audioPackets += audio[receiver][publisher].packets.Load()
				videoPackets += video[receiver][publisher].packets.Load()
			}
		}
		return
	}
	initialAudio, initialVideo := countPackets()
	started := time.Now()
	db, err := f.db.DB()
	if err != nil {
		t.Fatal(err)
	}
	resources := rtcSoakResources{}
	resources.sample(db)
	resources.heapStart = resources.heapEnd
	resources.dbStart = resources.dbEnd
	defer func() {
		resources.sample(db)
		t.Logf("resource_scope=test_process sampling_interval=1s phases=steady_and_cleanup mode=%s heap_start_bytes=%d heap_end_bytes=%d heap_peak_sampled_bytes=%d heap_reserved_peak_sampled_bytes=%d goroutines_peak_sampled=%d db_open_peak_sampled=%d db_in_use_peak_sampled=%d db_wait_count=%d db_wait_duration=%s",
			mode, resources.heapStart, resources.heapEnd, resources.heapPeak, resources.heapSysPeak, resources.goroutinesPeak, resources.dbOpenPeak, resources.dbInUsePeak, resources.dbEnd.WaitCount-resources.dbStart.WaitCount, resources.dbEnd.WaitDuration-resources.dbStart.WaitDuration)
	}()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	nextProgress := time.Minute
	for time.Since(started) < duration {
		<-ticker.C
		resources.sample(db)
		if err := rtcSoakMediaHealth(mode, audio, video, time.Now()); err != nil {
			t.Fatal(err)
		}
		for i, room := range rooms {
			if room.ConnectionState() != lksdk.ConnectionStateConnected {
				t.Fatalf("member %d left during soak", i)
			}
		}
		if elapsed := time.Since(started); elapsed >= nextProgress {
			t.Logf("soak_progress mode=%s members=%d elapsed=%s target=%s", mode, total, elapsed.Round(time.Second), duration)
			nextProgress += time.Minute
		}
	}
	audioPackets, videoPackets := countPackets()
	if writeErrors.Load() > 0 {
		t.Fatalf("media writes failed: %d", writeErrors.Load())
	}
	t.Logf("mode=%s members=%d steady_duration=%s audio_packets=%d video_packets=%d visible_video_per_client=%d runtime=%s platform=%s/%s", mode, total, time.Since(started).Round(time.Millisecond), audioPackets, videoPackets, map[string]int{"audio": 0, "video": 4}[mode], runtime.Version(), runtime.GOOS, runtime.GOARCH)
	t.Logf("steady_audio_packets=%d steady_video_packets=%d mode=%s", audioPackets-initialAudio, videoPackets-initialVideo, mode)
	ended := time.Now()
	f.request(0, "/sessions/"+id+"/end", map[string]any{})
	waitRTC(t, 15*time.Second, func() bool {
		var leases int64
		if err := f.db.Model(&store.RTCUserLease{}).Where("session_id = ?", id).Count(&leases).Error; err != nil {
			return false
		}
		return leases == 0
	})
	t.Logf("cleanup_duration=%s mode=%s members=%d", time.Since(ended).Round(time.Millisecond), mode, total)
}
