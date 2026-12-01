package livekit

import (
	"app/internal/application/rtc"
	"app/internal/config"
	"context"
	lk "github.com/livekit/protocol/livekit"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func rpcFixture(t *testing.T, handler func(string, []byte, bool) proto.Message) *Provider {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		json := strings.Contains(r.Header.Get("Content-Type"), "json")
		value := handler(r.URL.Path, body, json)
		var encoded []byte
		if json {
			w.Header().Set("Content-Type", "application/json")
			encoded, err = protojson.Marshal(value)
		} else {
			w.Header().Set("Content-Type", "application/protobuf")
			encoded, err = proto.Marshal(value)
		}
		if err != nil {
			t.Error(err)
			return
		}
		_, _ = w.Write(encoded)
	}))
	t.Cleanup(server.Close)
	return New(config.RTCConfig{InternalURL: server.URL, APIKey: "key", APISecret: "secretsecretsecretsecretsecretsecret"})
}
func TestUpdateChecksRemovedTrackSources(t *testing.T) {
	for _, test := range []struct {
		name    string
		source  lk.TrackSource
		allowed bool
	}{
		{"shared video remains", lk.TrackSource_SCREEN_SHARE, true},
		{"camera remains", lk.TrackSource_CAMERA, true},
		{"shared audio revoked", lk.TrackSource_SCREEN_SHARE_AUDIO, false},
		{"microphone revoked", lk.TrackSource_MICROPHONE, false},
		{"unknown rejected", lk.TrackSource_UNKNOWN, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			p := rpcFixture(t, func(path string, raw []byte, json bool) proto.Message {
				if !strings.HasSuffix(path, "/UpdateParticipant") {
					t.Fatalf("unexpected RPC %s", path)
				}
				var request lk.UpdateParticipantRequest
				var err error
				if json {
					err = protojson.Unmarshal(raw, &request)
				} else {
					err = proto.Unmarshal(raw, &request)
				}
				if err != nil {
					t.Fatal(err)
				}
				if request.Permission == nil || request.Permission.CanPublishData || len(request.Permission.CanPublishSources) != 2 {
					t.Fatalf("permission=%+v", request.Permission)
				}
				return &lk.ParticipantInfo{Identity: request.Identity, Tracks: []*lk.TrackInfo{{Sid: "track", Source: test.source, Muted: true}}}
			})
			policy := rtc.MediaPolicy{CanPublish: true, CanSubscribe: true, Sources: []string{"camera", "screen_share"}}
			err := p.Update(context.Background(), "room", "identity", policy)
			if (err == nil) != test.allowed {
				t.Fatalf("remaining source=%v err=%v", test.source, err)
			}
		})
	}
}
func TestInspectIncludesPublishedSourcesIndependentlyOfPermissions(t *testing.T) {
	p := rpcFixture(t, func(path string, _ []byte, _ bool) proto.Message {
		if strings.HasSuffix(path, "/ListRooms") {
			return &lk.ListRoomsResponse{Rooms: []*lk.Room{{Name: "room", Sid: "RM_one"}}}
		}
		if strings.HasSuffix(path, "/ListParticipants") {
			return &lk.ListParticipantsResponse{Participants: []*lk.ParticipantInfo{{Identity: "identity", Sid: "PA_one", State: lk.ParticipantInfo_ACTIVE, Permission: &lk.ParticipantPermission{CanPublish: true, CanSubscribe: true, CanPublishSources: []lk.TrackSource{lk.TrackSource_CAMERA}}, Tracks: []*lk.TrackInfo{{Source: lk.TrackSource_MICROPHONE}, {Source: lk.TrackSource_CAMERA}}}}}
		}
		t.Fatalf("unexpected RPC %s", path)
		return nil
	})
	room, err := p.Inspect(t.Context(), "room")
	if err != nil {
		t.Fatal(err)
	}
	if len(room.Participants) != 1 || len(room.Participants[0].PublishedSources) != 2 {
		t.Fatalf("room=%+v", room)
	}
	if rtc.AllowedPublishedSources(room.Participants[0].Policy, room.Participants[0].PublishedSources) {
		t.Fatal("permission metadata hid a forbidden published microphone")
	}
}
