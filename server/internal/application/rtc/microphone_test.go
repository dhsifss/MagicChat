package rtc

import (
	"app/internal/store"
	"context"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

func connectMember(t *testing.T, s *Service, f *fakeRooms, a Actor, id string) store.RTCConnection {
	t.Helper()
	j := join(t, s, a, id)
	_, err := s.Admit(context.Background(), j.Token, "", false, false)
	must(t, err)
	var c store.RTCConnection
	var room store.RTCRoom
	must(t, s.db.First(&c, "id = ?", j.ConnectionID).Error)
	must(t, s.db.First(&room, "id = ?", j.RoomID).Error)
	f.mu.Lock()
	r := f.rooms[room.Name]
	r.Participants = append(r.Participants, RemoteParticipant{Identity: c.Identity, SID: uuid.NewString(), Active: true})
	f.rooms[room.Name] = r
	f.mu.Unlock()
	reconcile(t, s, id)
	reconcile(t, s, id)
	must(t, s.db.First(&c, "id = ?", c.ID).Error)
	return c
}

func microphoneFixture(t *testing.T) (*Service, *fakeRooms, []Actor, Snapshot) {
	t.Helper()
	s, f, actors, cid := setup(t, "group")
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	connectMember(t, s, f, actors[0], v.ID)
	connectMember(t, s, f, actors[1], v.ID)
	v, err := s.Snapshot(context.Background(), actors[0], v.ID)
	must(t, err)
	return s, f, actors, v
}

func requestMic(t *testing.T, s *Service, actors []Actor, id string) store.RTCParticipant {
	t.Helper()
	v, err := s.Snapshot(context.Background(), actors[0], id)
	must(t, err)
	_, err = s.Mutate(context.Background(), actors[0], "request_microphone", id, actors[1].UserID, key(), Command{ExpectedVersion: v.Version})
	must(t, err)
	var p store.RTCParticipant
	must(t, s.db.First(&p, "session_id = ? AND user_id = ?", id, actors[1].UserID).Error)
	return p
}

func TestMicrophoneRequestConsentAndIdempotency(t *testing.T) {
	for _, accepted := range []bool{false, true} {
		t.Run(map[bool]string{true: "accept", false: "decline"}[accepted], func(t *testing.T) {
			s, _, actors, v := microphoneFixture(t)
			ctx := context.Background()
			k := key()
			cmd := Command{ExpectedVersion: v.Version}
			_, err := s.Mutate(ctx, actors[0], "request_microphone", v.ID, actors[1].UserID, k, cmd)
			must(t, err)
			var p store.RTCParticipant
			must(t, s.db.First(&p, "session_id = ? AND user_id = ?", v.ID, actors[1].UserID).Error)
			if p.MicrophoneRequestID == "" || p.MicrophoneRequestedBy != actors[0].UserID || p.MicrophoneRequestConnectionID == "" || p.MicrophoneRequestExpiresAt == nil {
				t.Fatalf("missing durable prompt: %+v", p)
			}
			deadline := *p.MicrophoneRequestExpiresAt
			_, err = s.Mutate(ctx, actors[0], "request_microphone", v.ID, actors[1].UserID, k, cmd)
			must(t, err)
			latest, err := s.Snapshot(ctx, actors[0], v.ID)
			must(t, err)
			_, err = s.Mutate(ctx, actors[0], "request_microphone", v.ID, actors[1].UserID, key(), Command{ExpectedVersion: latest.Version})
			if _, code := ErrorInfo(err); code != "microphone_request_pending" {
				t.Fatal(err)
			}
			var again store.RTCParticipant
			must(t, s.db.First(&again, "session_id = ? AND user_id = ?", v.ID, actors[1].UserID).Error)
			if again.MicrophoneRequestID != p.MicrophoneRequestID || !again.MicrophoneRequestExpiresAt.Equal(deadline) {
				t.Fatal("retry renewed prompt")
			}
			var c store.RTCConnection
			must(t, s.db.First(&c, "id = ?", p.MicrophoneRequestConnectionID).Error)
			if c.PermissionVersion != p.PermissionVersion || c.AppliedPermissionVersion != p.PermissionVersion {
				t.Fatal("prompt changed media grants")
			}
			responseKey := key()
			response := Command{MicrophoneRequestID: p.MicrophoneRequestID, Accepted: &accepted}
			_, err = s.Mutate(ctx, actors[1], "respond_microphone", v.ID, "", responseKey, response)
			must(t, err)
			_, err = s.Mutate(ctx, actors[1], "respond_microphone", v.ID, "", responseKey, response)
			must(t, err)
			var after store.RTCParticipant
			must(t, s.db.First(&after, "session_id = ? AND user_id = ?", v.ID, actors[1].UserID).Error)
			if after.MicrophoneRequestID != "" || after.MicrophoneRequestExpiresAt != nil || after.PermissionVersion != p.PermissionVersion {
				t.Fatalf("response changed permission: %+v", after)
			}
		})
	}
}

func TestMicrophoneRequestRejectsStaleOrUnauthorizedActions(t *testing.T) {
	for _, scenario := range []string{"ordinary_sender", "wrong_device", "wrong_user", "stale_id", "expired", "blocked", "removed", "left", "takeover", "issuer_lost_role", "ended"} {
		t.Run(scenario, func(t *testing.T) {
			s, _, actors, v := microphoneFixture(t)
			ctx := context.Background()
			if scenario == "ordinary_sender" {
				_, err := s.Mutate(ctx, actors[1], "request_microphone", v.ID, actors[0].UserID, key(), Command{ExpectedVersion: v.Version})
				if _, code := ErrorInfo(err); code != "forbidden" {
					t.Fatal(err)
				}
				return
			}
			p := requestMic(t, s, actors, v.ID)
			actor := actors[1]
			accepted := true
			cmd := Command{MicrophoneRequestID: p.MicrophoneRequestID, Accepted: &accepted}
			switch scenario {
			case "wrong_device":
				actor.DeviceID = "another-device"
			case "wrong_user":
				actor = actors[0]
			case "stale_id":
				cmd.MicrophoneRequestID = uuid.NewString()
			case "expired":
				must(t, s.db.Model(&p).Update("microphone_request_expires_at", time.Now().UTC().Add(-time.Second)).Error)
			case "blocked", "removed":
				current, err := s.Snapshot(ctx, actors[0], v.ID)
				must(t, err)
				flag := true
				change := Command{ExpectedVersion: current.Version, AudioBlocked: &flag}
				if scenario == "removed" {
					change = Command{ExpectedVersion: current.Version, Removed: &flag}
				}
				_, err = s.Mutate(ctx, actors[0], "participant", v.ID, actors[1].UserID, key(), change)
				must(t, err)
			case "left":
				_, err := s.Mutate(ctx, actor, "leave", v.ID, "", key(), Command{})
				must(t, err)
			case "takeover":
				var c store.RTCConnection
				must(t, s.db.First(&c, "id = ?", p.MicrophoneRequestConnectionID).Error)
				other := actor
				other.DeviceID = "new-device"
				_, err := s.Mutate(ctx, other, "takeover", v.ID, "", key(), Command{RoomID: c.RoomID, Generation: c.Generation})
				must(t, err)
			case "issuer_lost_role":
				must(t, s.db.Model(&store.ConversationMember{}).Where("conversation_id = ? AND member_id = ?", v.ConversationID, actors[0].UserID).Update("role", "member").Error)
				must(t, s.db.Model(&store.RTCParticipant{}).Where("session_id = ? AND user_id = ?", v.ID, actors[0].UserID).Update("role", "member").Error)
			case "ended":
				_, err := s.Mutate(ctx, actors[0], "end", v.ID, "", key(), Command{})
				must(t, err)
			}
			_, err := s.Mutate(ctx, actor, "respond_microphone", v.ID, "", key(), cmd)
			if status, _ := ErrorInfo(err); err == nil || status >= 500 {
				t.Fatalf("accepted invalid response: %v", err)
			}
		})
	}
}

func TestMicrophoneRequestConcurrentDevices(t *testing.T) {
	s, _, actors, v := microphoneFixture(t)
	p := requestMic(t, s, actors, v.ID)
	other := actors[1]
	other.DeviceID = "other-device"
	accepted := true
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, actor := range []Actor{actors[1], other} {
		wg.Add(1)
		go func(a Actor) {
			defer wg.Done()
			_, err := s.Mutate(context.Background(), a, "respond_microphone", v.ID, "", key(), Command{MicrophoneRequestID: p.MicrophoneRequestID, Accepted: &accepted})
			results <- err
		}(actor)
	}
	wg.Wait()
	close(results)
	successes := 0
	for err := range results {
		if err == nil {
			successes++
		}
	}
	if successes != 1 {
		t.Fatalf("responses accepted on %d devices", successes)
	}
}
