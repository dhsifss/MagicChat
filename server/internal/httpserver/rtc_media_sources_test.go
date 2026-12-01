package httpserver

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	lk "github.com/livekit/protocol/livekit"
	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

// A single 160x120 blue VP8 keyframe. Generated with:
// ffmpeg -f lavfi -i color=c=blue:s=160x120:r=10 -frames:v 1 -c:v libvpx -f ivf frame.ivf
// The IVF headers are removed. This verifies encoded packet transport, not visual quality.
const rtcVP8Keyframe = "EAcAnQEqoAB4AABHCIWFiJmEiAICAnWqA/gCBpORFXaVCcUtKhOKWlQnFLSoTilpUJxS0qE4paVCcUtKhOKWlKAA/v9NEv/8SqfxKp/Eqn/xKp/9GH8MP4Yf3hA="

type rtcSourceCounter struct {
	packets atomic.Int64
	last    atomic.Int64
}

func rtcRelayTestEnabled() bool { return os.Getenv("LIVEKIT_TEST_RELAY") == "true" }

func TestRTCLiveKitVideoSourcesIntegration(t *testing.T) { runRTCSourceIntegration(t, false) }
func TestRTCLiveKitRelaySourcesIntegration(t *testing.T) {
	if testing.Short() {
		t.Skip("real relay media integration")
	}
	// Requires an isolated SFU advertising a reachable TURN server.
	if !rtcRelayTestEnabled() {
		t.Skip("LIVEKIT_TEST_RELAY=true is not configured")
	}
	runRTCSourceIntegration(t, true)
}

func TestRTCLiveKitSignalRecoveryIntegration(t *testing.T) { runRTCSourceIntegration(t, false, true) }

func runRTCSourceIntegration(t *testing.T, relay bool, recoverSignal ...bool) {
	f := newRTCMediaFixture(t, "devkey", "secretsecretsecretsecretsecretsecret", nil, "group")
	session := f.request(0, "/sessions", map[string]any{"conversation_id": f.conversation.ID, "media_mode": "video"})
	id := session["id"].(string)
	waitRTC(t, 15*time.Second, func() bool { return f.request(0, "/sessions/"+id, nil)["status"] == "open" })
	counters := make([]map[lk.TrackSource]*rtcSourceCounter, 2)
	sources := []lk.TrackSource{lk.TrackSource_MICROPHONE, lk.TrackSource_CAMERA, lk.TrackSource_SCREEN_SHARE, lk.TrackSource_SCREEN_SHARE_AUDIO}
	rooms := make([]*lksdk.Room, 2)
	var reconnecting, reconnected atomic.Int64
	for i := range rooms {
		counters[i] = map[lk.TrackSource]*rtcSourceCounter{}
		for _, source := range sources {
			counters[i][source] = &rtcSourceCounter{}
		}
		index := i
		cb := &lksdk.RoomCallback{}
		cb.OnSignalReconnecting = func() { reconnecting.Add(1) }
		cb.OnReconnecting = func() { reconnecting.Add(1) }
		cb.OnReconnected = func() { reconnected.Add(1) }
		cb.OnTrackSubscribed = func(track *webrtc.TrackRemote, pub *lksdk.RemoteTrackPublication, _ *lksdk.RemoteParticipant) {
			counter := counters[index][pub.Source()]
			if counter == nil {
				return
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
		j := f.request(i, "/sessions/"+id+"/join", map[string]any{})
		options := []lksdk.ConnectOption{lksdk.WithConnectTimeout(12 * time.Second)}
		if relay {
			options = append(options, lksdk.WithICETransportPolicy(webrtc.ICETransportPolicyRelay))
		}
		r, err := lksdk.ConnectToRoomWithToken(f.cfg.RTC.LiveKitURL, j["token"].(string), cb, options...)
		if err != nil {
			t.Fatal(err)
		}
		rooms[i] = r
		t.Cleanup(r.Disconnect)
	}
	waitRTC(t, 20*time.Second, func() bool {
		for i := range rooms {
			c := f.request(i, "/sessions/"+id, nil)["connection"].(map[string]any)
			if c["connection_phase"] != "connected" {
				return false
			}
		}
		return true
	})
	ctx, stop := context.WithCancel(f.ctx)
	var writers sync.WaitGroup
	defer func() { stop(); writers.Wait() }()
	vp8, err := base64.StdEncoding.DecodeString(rtcVP8Keyframe)
	if err != nil {
		t.Fatal(err)
	}
	for i, room := range rooms {
		for _, source := range sources {
			codec := webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}
			sample := []byte{0xf8, 0xff, 0xfe}
			interval := 20 * time.Millisecond
			if source == lk.TrackSource_CAMERA || source == lk.TrackSource_SCREEN_SHARE {
				codec = webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000}
				sample = vp8
				interval = 100 * time.Millisecond
			}
			track, err := webrtc.NewTrackLocalStaticSample(codec, fmt.Sprintf("%d-%d", i, source), "rtc-test")
			if err != nil {
				t.Fatal(err)
			}
			if _, err = room.LocalParticipant.PublishTrack(track, &lksdk.TrackPublicationOptions{Source: source}); err != nil {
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
						_ = track.WriteSample(media.Sample{Data: bytes.Clone(sample), Duration: interval})
					}
				}
			}()
		}
	}
	waitRTC(t, 15*time.Second, func() bool {
		for _, received := range counters {
			for _, source := range sources {
				if received[source].packets.Load() < 5 {
					return false
				}
			}
		}
		return true
	})
	if len(recoverSignal) > 0 && recoverSignal[0] {
		before := f.request(1, "/sessions/"+id, nil)["connection"].(map[string]any)
		originalSID := rooms[1].LocalParticipant.SID()
		initial := counters[0][lk.TrackSource_CAMERA].packets.Load()
		// The public SDK hook closes the real signaling socket; media keeps flowing.
		rooms[1].Simulate(lksdk.SimulateSignalReconnect)
		waitRTC(t, 15*time.Second, func() bool {
			return reconnecting.Load() > 0 && reconnected.Load() > 0 && counters[0][lk.TrackSource_CAMERA].packets.Load() > initial+10
		})
		after := f.request(1, "/sessions/"+id, nil)["connection"].(map[string]any)
		if after["id"] != before["id"] || after["generation"] != before["generation"] || rooms[1].LocalParticipant.SID() != originalSID {
			t.Fatal("signal recovery replaced the media identity")
		}
		t.Logf("signal recovered on original connection and SID; camera packets continued")
	}
	if relay {
		for _, room := range rooms {
			for _, pc := range []*webrtc.PeerConnection{room.LocalParticipant.GetPublisherPeerConnection(), room.LocalParticipant.GetSubscriberPeerConnection()} {
				if pc == nil || pc.SCTP() == nil {
					t.Fatal("missing transport for relay verification")
				}
				pair, err := pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
				if err != nil || pair == nil || pair.Local.Typ != webrtc.ICECandidateTypeRelay {
					t.Fatal("media did not use a relay candidate", pair, err)
				}
			}
		}
	}
	// Revoking Bob must stop his actual media while Alice continues publishing.
	fresh := f.request(0, "/sessions/"+id, nil)
	f.patch(0, "/sessions/"+id+"/participants/"+f.users[1].ID, map[string]any{"expected_version": fresh["version"], "removed": true})
	waitRTC(t, 10*time.Second, func() bool {
		for _, source := range sources {
			if time.Since(time.Unix(0, counters[0][source].last.Load())) < 700*time.Millisecond {
				return false
			}
		}
		return true
	})
	for _, source := range sources {
		before := counters[0][source].packets.Load()
		t.Logf("source %s received %d packets before removal", source, before)
	}
	f.request(0, "/sessions/"+id+"/end", map[string]any{})
}
