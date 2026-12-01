package rtc

import (
	"app/internal/application/directmessagepolicy"
	"app/internal/store"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"gorm.io/gorm"
)

func TestActivePrivateCallStillChecksRecipientPolicy(t *testing.T) {
	s, _, actors, cid := setup(t, "direct")
	s.direct = directmessagepolicy.New(nil)
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	before, err := s.Active(t.Context(), actors[1], "", 0)
	must(t, err)
	if len(before) != 1 || len(before[0].AllowedActions) == 0 {
		t.Fatal("valid private call has no actions")
	}
	must(t, s.db.Create(&store.UserBlock{BlockerUserID: actors[1].UserID, BlockedUserID: actors[0].UserID}).Error)
	after, err := s.Active(t.Context(), actors[1], "", 0)
	must(t, err)
	if len(after) != 1 || len(after[0].AllowedActions) != 0 {
		t.Fatal("private call policy bypassed during batch snapshot construction")
	}
}

func TestActiveSnapshotsUseBoundedReads(t *testing.T) {
	for _, count := range []int{1, 10, 100} {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			s, _, actors, cid := setup(t, "group")
			for i := 0; i < count; i++ {
				conversation := cid
				if i > 0 {
					conversation = additionalGroup(t, s, actors[0])
				}
				now := time.Now().UTC()
				session := store.RTCSession{ID: key(), ConversationID: conversation, Kind: "meeting", MediaMode: "audio", CreatedBy: actors[0].UserID, Status: "active", Version: 1, CreatedAt: now}
				must(t, s.db.Create(&session).Error)
				must(t, s.db.Create(&store.RTCRoom{ID: key(), SessionID: session.ID, Name: key(), Status: "ready", CleanupStatus: "none", NextAttemptAt: now}).Error)
			}
			reads := 0
			must(t, s.db.Callback().Query().Before("gorm:query").Register("test:rtc_active_reads", func(*gorm.DB) { reads++ }))
			t.Cleanup(func() { _ = s.db.Callback().Query().Remove("test:rtc_active_reads") })
			views, err := s.Active(t.Context(), actors[0], "", 0)
			must(t, err)
			if len(views) != count || reads > 12 {
				t.Fatalf("sessions=%d reads=%d: expected %d sessions within a fixed read budget", len(views), reads, count)
			}
			t.Logf("active_sessions=%d gorm_reads=%d", count, reads)
		})
	}
}

func TestActiveSnapshotsPreservePermissionsAndPrivateFields(t *testing.T) {
	for _, scenario := range []string{"member", "cohost", "removed", "locked", "other-device", "device-disabled", "account-disabled", "left-member"} {
		t.Run(scenario, func(t *testing.T) {
			s, _, actors, cid := setup(t, "group")
			v := create(t, s, actors[0], cid, "video")
			viewer := actors[1]
			participant := store.RTCParticipant{SessionID: v.ID, UserID: viewer.UserID, Role: "member", PermissionVersion: 1}
			if scenario == "cohost" {
				participant.Role = "cohost"
			}
			participant.Removed = scenario == "removed"
			must(t, s.db.Create(&participant).Error)
			must(t, s.db.Model(&store.RTCSession{}).Where("id = ?", v.ID).Updates(map[string]any{"status": "active", "locked": scenario == "locked" || scenario == "other-device"}).Error)
			for _, user := range []string{viewer.UserID, actors[2].UserID} {
				must(t, s.db.Create(&store.RTCInvitation{ID: key(), SessionID: v.ID, UserID: user, InviterID: actors[0].UserID, Status: "pending", ExpiresAt: time.Now().UTC().Add(time.Minute)}).Error)
			}
			if scenario == "other-device" {
				now := time.Now().UTC()
				must(t, s.db.Create(&store.RTCConnection{ID: key(), SessionID: v.ID, RoomID: v.RoomID, UserID: viewer.UserID, LoginSessionID: viewer.LoginSessionID, DeviceID: "other-device", Identity: key(), Generation: 1, Status: "connected", TransportStatus: "ready", MediaAuthorizationStatus: "active", AllocatedAt: now, JoinDeadline: now.Add(time.Second), CredentialExpiresAt: now.Add(time.Minute), PermissionVersion: 1, CleanupStatus: "none"}).Error)
			}
			if scenario == "device-disabled" {
				must(t, s.saveDevicePreference(s.db, viewer, false))
			}
			if scenario == "account-disabled" {
				must(t, s.db.Model(&store.User{}).Where("id = ?", viewer.UserID).Update("status", "disabled").Error)
			}
			if scenario == "left-member" {
				must(t, s.db.Model(&store.ConversationMember{}).Where("conversation_id = ? AND member_id = ?", cid, viewer.UserID).Update("left_at", time.Now().UTC()).Error)
			}
			views, err := s.Active(t.Context(), viewer, "", 0)
			must(t, err)
			if scenario == "account-disabled" || scenario == "left-member" {
				if len(views) != 0 {
					t.Fatal("inaccessible session leaked")
				}
				return
			}
			if len(views) != 1 {
				t.Fatalf("sessions=%d", len(views))
			}
			view := views[0]
			if len(view.Invitations) != 1 || view.Invitations[0].UserID != viewer.UserID || view.Connection != nil {
				t.Fatal("another user's invitation or device connection leaked")
			}
			want := []string{"join", "leave", "accept", "reject"}
			if scenario == "cohost" {
				want = append([]string{"end", "manage", "invite"}, want...)
			} else if scenario == "removed" {
				want = []string{}
			} else if scenario == "locked" {
				want = []string{"leave", "accept", "reject"}
			}
			actual, _ := json.Marshal(view.AllowedActions)
			expected, _ := json.Marshal(want)
			if string(actual) != string(expected) || view.DeviceRingEnabled != (scenario != "device-disabled") {
				t.Fatalf("permissions=%s want=%s ring=%v", actual, expected, view.DeviceRingEnabled)
			}
			individual, err := s.Snapshot(t.Context(), viewer, v.ID)
			must(t, err)
			individual.ServerTime = view.ServerTime
			batchJSON, err := json.Marshal(view)
			must(t, err)
			singleJSON, err := json.Marshal(individual)
			must(t, err)
			if string(batchJSON) != string(singleJSON) {
				t.Fatal("single and batch snapshots differ")
			}
		})
	}
}

func TestActiveExcludesInaccessibleConversationsBeforePagination(t *testing.T) {
	s, _, actors, cid := setup(t, "group")
	valid := create(t, s, actors[0], cid, "audio")
	// These retained sessions are newer than the valid call and would fill the
	// first page if inaccessible conversations were only filtered after LIMIT.
	for i := 0; i < 101; i++ {
		other := additionalGroup(t, s, actors[0])
		must(t, s.db.Create(&store.RTCSession{
			ID: key(), ConversationID: other, Kind: "meeting", MediaMode: "audio",
			CreatedBy: actors[0].UserID, Status: "active", CreatedAt: time.Now().UTC(),
		}).Error)
		must(t, s.db.Model(&store.Conversation{}).Where("id = ?", other).Update("status", store.ConversationStatusDissolved).Error)
	}
	for _, conversation := range []string{"", cid} {
		active, err := s.Active(t.Context(), actors[0], conversation, 0)
		must(t, err)
		if len(active) != 1 || active[0].ID != valid.ID {
			t.Fatalf("unrelated call lost: %+v", active)
		}
	}
}

func TestActiveToleratesAccessLossAfterListing(t *testing.T) {
	s, _, actors, cid := setup(t, "group")
	valid := create(t, s, actors[0], cid, "audio")
	other := additionalGroup(t, s, actors[1])
	must(t, s.db.Create(&store.ConversationMember{ConversationID: other, MemberType: "user", MemberID: actors[0].UserID, Role: "member"}).Error)
	inaccessible := create(t, s, actors[1], other, "audio")
	changed := false
	must(t, s.db.Callback().Query().After("gorm:query").Register("test:rtc_access_loss", func(tx *gorm.DB) {
		if _, listing := tx.Statement.Dest.(*[]store.RTCSession); !listing || changed {
			return
		}
		changed = true
		must(t, s.db.Model(&store.ConversationMember{}).Where("conversation_id = ? AND member_id = ?", other, actors[0].UserID).Update("left_at", time.Now().UTC()).Error)
	}))
	t.Cleanup(func() { _ = s.db.Callback().Query().Remove("test:rtc_access_loss") })
	active, err := s.Active(t.Context(), actors[0], "", 0)
	must(t, err)
	if !changed || len(active) != 1 || active[0].ID != valid.ID {
		t.Fatalf("access loss invalidated active calls: changed=%v active=%+v", changed, active)
	}
	if _, err = s.Snapshot(t.Context(), actors[0], inaccessible.ID); err == nil {
		t.Fatal("inaccessible session still visible")
	}
}
