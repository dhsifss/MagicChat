package rtc

import (
	"testing"
	"time"

	"app/internal/store"
	"github.com/google/uuid"
)

func TestPendingTakeoverBelongsToRequestingDeviceAfterCleanup(t *testing.T) {
	for _, kind := range []string{"group", "direct"} {
		for _, phase := range []string{"joining", "connected"} {
			t.Run(kind+"/"+phase, func(t *testing.T) {
				s, f, actors, cid := setup(t, kind)
				v := create(t, s, actors[0], cid, "audio")
				reconcile(t, s, v.ID)
				actor := actors[0]
				if kind == "direct" {
					actor = actors[1]
					snap, err := s.Snapshot(t.Context(), actor, v.ID)
					must(t, err)
					_, err = s.Mutate(t.Context(), actor, "accept", snap.Invitations[0].ID, "", key(), Command{})
					must(t, err)
				}
				originalKey := key()
				raw, err := s.Mutate(t.Context(), actor, "join", v.ID, "", originalKey, Command{})
				must(t, err)
				original := raw.(JoinResult)
				var old store.RTCConnection
				must(t, s.db.First(&old, "id = ?", original.ConnectionID).Error)
				if phase == "connected" {
					now := time.Now().UTC()
					old.Status, old.TransportStatus, old.SID = "connected", "ready", "PA_original"
					old.FirstReadyAt = &now
					old.MediaAuthorizationStatus = "active"
					must(t, s.db.Save(&old).Error)
				}
				device := actor
				device.DeviceID = "takeover-device"
				takeoverKey := key()
				cmd := Command{RoomID: original.RoomID, Generation: original.Generation}
				raw, err = s.Mutate(t.Context(), device, "takeover", v.ID, "", takeoverKey, cmd)
				must(t, err)
				if raw.(JoinResult).CredentialStatus != "unavailable" {
					t.Fatal("replacement issued before confirmation of cleanup")
				}
				must(t, s.db.First(&old, "id = ?", old.ID).Error)
				if old.ReplacementDeviceID != device.DeviceID || old.ReplacementLoginSessionID != device.LoginSessionID {
					t.Fatal("takeover owner not persisted")
				}
				deadline := old.RecoveryDeadline
				reconcile(t, s, v.ID)
				must(t, s.db.First(&old, "id = ?", old.ID).Error)
				if old.CleanupStatus != "succeeded" {
					t.Fatal("fixture did not finish cleanup")
				}
				// A restarted replica must enforce the durable target, not local memory.
				peer, err := New(s.db, s.cfg, f, s.direct)
				must(t, err)
				attempts := []struct {
					op, key string
					cmd     Command
				}{
					{"join", key(), Command{Intent: "rejoin", RoomID: original.RoomID, Generation: original.Generation}},
					{"join", key(), Command{}},
					{"join", originalKey, Command{}},
					{"takeover", key(), cmd},
				}
				for _, attempt := range attempts {
					_, err := peer.Mutate(t.Context(), actor, attempt.op, v.ID, "", attempt.key, attempt.cmd)
					if err == nil {
						t.Fatalf("old device reclaimed pending takeover via %s %+v", attempt.op, attempt.cmd)
					}
				}
				// Matching the device ID alone is insufficient: login session is bound too.
				otherLogin := device
				otherLogin.LoginSessionID = uuid.NewString()
				must(t, s.db.Create(&store.UserSession{ID: otherLogin.LoginSessionID, UserID: actor.UserID, TokenHash: uuid.NewString(), ExpiresAt: time.Now().Add(time.Hour)}).Error)
				_, err = peer.Mutate(t.Context(), otherLogin, "join", v.ID, "", key(), Command{Intent: "rejoin", RoomID: original.RoomID, Generation: original.Generation})
				if err == nil {
					t.Fatal("different login session stole replacement")
				}
				raw, err = peer.Mutate(t.Context(), device, "takeover", v.ID, "", takeoverKey, cmd)
				must(t, err)
				replacement := raw.(JoinResult)
				if replacement.CredentialStatus != "issued" || replacement.Generation != original.Generation+1 {
					t.Fatalf("target did not get replacement: %+v", replacement)
				}
				var allocated store.RTCConnection
				must(t, s.db.First(&allocated, "id = ?", replacement.ConnectionID).Error)
				if allocated.DeviceID != device.DeviceID || allocated.LoginSessionID != device.LoginSessionID {
					t.Fatal("wrong replacement owner")
				}
				if deadline != nil && (allocated.RecoveryDeadline == nil || !allocated.RecoveryDeadline.Equal(*deadline)) {
					t.Fatal("takeover extended recovery deadline")
				}
				raw, err = peer.Mutate(t.Context(), device, "takeover", v.ID, "", takeoverKey, cmd)
				must(t, err)
				if raw.(JoinResult).ConnectionID != replacement.ConnectionID || raw.(JoinResult).Token != replacement.Token {
					t.Fatal("lost response retry allocated another replacement")
				}
			})
		}
	}
}
