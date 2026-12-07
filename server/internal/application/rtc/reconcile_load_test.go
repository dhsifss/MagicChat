package rtc

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"app/internal/application/directmessagepolicy"
	"app/internal/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

func TestExpandedMeetingReconcileHasBoundedQueries(t *testing.T) {
	for _, standalone := range []bool{false, true} {
		for _, kind := range []string{"group", "user"} {
			for _, total := range []int{2, 100} {
				t.Run(fmt.Sprintf("shared=%t/%s/%d", standalone, kind, total), func(t *testing.T) {
					s, f, actors, v, room := stableMeeting(t, total)
					settings := &rtcDirectorySettings{mode: store.ContactDirectoryModeFriends}
					s.direct = directmessagepolicy.New(settings)
					targets := []store.RTCTarget{}
					for _, guest := range actors[1:] {
						target := store.RTCTarget{SessionID: v.ID, Type: kind, ID: guest.UserID, InviterID: actors[0].UserID}
						if kind == "user" {
							addRTCFriendship(t, s, actors[0].UserID, guest.UserID)
							target.ConversationID = targetConversation(t, s, "direct", actors[0], guest)
							must(t, s.db.Where("conversation_id=? AND member_id=?", v.ConversationID, guest.UserID).Delete(&store.ConversationMember{}).Error)
						} else {
							target.ID = targetConversation(t, s, "group", actors[0], guest)
							target.ConversationID = target.ID
						}
						targets = append(targets, target)
					}
					must(t, s.db.Create(&targets).Error)
					must(t, s.db.Model(&store.RTCSession{}).Where("id=?", v.ID).Update("has_targets", true).Error)
					if standalone {
						must(t, s.db.Model(&store.RTCSession{}).Where("id=?", v.ID).Updates(map[string]any{"targeted": true, "conversation_id": nil}).Error)
					}
					reads := 0
					const callback = "rtc-expanded-reads"
					must(t, s.db.Callback().Query().Before("gorm:query").Register(callback, func(*gorm.DB) { reads++ }))
					updates := f.updates
					must(t, s.reconcile(t.Context(), room.ID))
					must(t, s.db.Callback().Query().Remove(callback))
					t.Logf("members=%d reads=%d", total, reads)
					if reads > 24 || f.updates != updates || settings.calls > 1 {
						t.Fatalf("expanded reconciliation repeated member work: reads=%d media_updates=%d", reads, f.updates-updates)
					}
					var connected int64
					must(t, s.db.Model(&store.RTCConnection{}).Where("session_id=? AND status='connected'", v.ID).Count(&connected).Error)
					if connected != int64(total) {
						t.Fatalf("batch eligibility disconnected valid members: %d", connected)
					}
				})
			}
		}
	}
}

func stableMeeting(t *testing.T, total int) (*Service, *fakeRooms, []Actor, Snapshot, store.RTCRoom) {
	t.Helper()
	s, f, actors, v := microphoneFixture(t)
	actors = actors[:2]
	var room store.RTCRoom
	must(t, s.db.First(&room, "session_id = ?", v.ID).Error)
	var template store.RTCConnection
	must(t, s.db.First(&template, "session_id = ? AND user_id = ?", v.ID, actors[0].UserID).Error)
	for len(actors) < total {
		a := Actor{UserID: uuid.NewString(), LoginSessionID: uuid.NewString(), DeviceID: fmt.Sprint("stable-", len(actors))}
		actors = append(actors, a)
		must(t, s.db.Create(&store.User{ID: a.UserID, Email: a.UserID + "@test.invalid", Name: "Stable member", Status: "active"}).Error)
		must(t, s.db.Create(&store.UserSession{ID: a.LoginSessionID, UserID: a.UserID, TokenHash: a.UserID, ExpiresAt: time.Now().UTC().Add(time.Hour)}).Error)
		must(t, s.db.Create(&store.ConversationMember{ConversationID: v.ConversationID, MemberType: "user", MemberID: a.UserID, Role: "member"}).Error)
		c := template
		c.ID, c.UserID, c.LoginSessionID, c.DeviceID = uuid.NewString(), a.UserID, a.LoginSessionID, a.DeviceID
		c.Identity, c.SID = uuid.NewString(), uuid.NewString()
		p := store.RTCParticipant{SessionID: v.ID, UserID: a.UserID, Role: "member", PermissionVersion: c.PermissionVersion}
		must(t, s.db.Create(&p).Error)
		must(t, s.db.Create(&c).Error)
		must(t, s.db.Create(&store.RTCUserLease{UserID: a.UserID, SessionID: v.ID, ConnectionID: c.ID, Status: "active", UpdatedAt: time.Now().UTC()}).Error)
		f.mu.Lock()
		r := f.rooms[room.Name]
		r.Participants = append(r.Participants, RemoteParticipant{Identity: c.Identity, SID: c.SID, Active: true, Policy: Policy(v.MediaMode, p)})
		f.rooms[room.Name] = r
		f.mu.Unlock()
	}
	return s, f, actors, v, room
}

func TestStableMeetingReconcileStillRevokesAuthority(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(*gorm.DB, store.RTCConnection) error
	}{
		{name: "disabled user", change: func(db *gorm.DB, c store.RTCConnection) error {
			return db.Model(&store.User{}).Where("id = ?", c.UserID).Update("status", "disabled").Error
		}},
		{name: "expired login", change: func(db *gorm.DB, c store.RTCConnection) error {
			return db.Model(&store.UserSession{}).Where("id = ?", c.LoginSessionID).Update("expires_at", time.Now().UTC().Add(-time.Second)).Error
		}},
		{name: "left group", change: func(db *gorm.DB, c store.RTCConnection) error {
			return db.Model(&store.ConversationMember{}).Where("member_id = ?", c.UserID).Update("left_at", time.Now().UTC()).Error
		}},
		{name: "removed participant", change: func(db *gorm.DB, c store.RTCConnection) error {
			return db.Model(&store.RTCParticipant{}).Where("session_id = ? AND user_id = ?", c.SessionID, c.UserID).Update("removed", true).Error
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, f, actors, v, room := stableMeeting(t, 2)
			var c store.RTCConnection
			must(t, s.db.First(&c, "session_id = ? AND user_id = ?", v.ID, actors[1].UserID).Error)
			must(t, tc.change(s.db, c))
			must(t, s.reconcile(t.Context(), room.ID))
			must(t, s.db.First(&c, "id = ?", c.ID).Error)
			if c.Status != "left" || c.LeftReason != "permission_revoked" {
				t.Fatalf("revoked member retained connection: %+v", c)
			}
			f.mu.Lock()
			remote := f.rooms[room.Name]
			f.mu.Unlock()
			if len(remote.Participants) != 1 || remote.Participants[0].Identity == c.Identity {
				t.Fatal("revoked media identity remained in room")
			}
			must(t, s.reconcile(t.Context(), room.ID))
			var leases int64
			must(t, s.db.Model(&store.RTCUserLease{}).Where("user_id = ?", c.UserID).Count(&leases).Error)
			if leases != 0 {
				t.Fatal("confirmed cleanup retained revoked member lease")
			}
		})
	}
}

func TestStableMeetingReconcileConfirmsPendingPermission(t *testing.T) {
	s, _, actors, v, room := stableMeeting(t, 2)
	var c store.RTCConnection
	must(t, s.db.First(&c, "session_id = ? AND user_id = ?", v.ID, actors[1].UserID).Error)
	stamp := time.Now().UTC().Add(-10 * time.Second)
	must(t, s.db.Model(&c).Update("permission_pending_since", stamp).Error)
	must(t, s.reconcile(t.Context(), room.ID))
	var after store.RTCConnection
	must(t, s.db.First(&after, "id = ?", c.ID).Error)
	if after.PermissionPendingSince != nil || after.Status != "connected" {
		t.Fatal("pending permission was skipped instead of confirmed")
	}
}

func TestStableMeetingReconcileRepairsMediaPolicyDrift(t *testing.T) {
	s, f, _, _, room := stableMeeting(t, 2)
	f.mu.Lock()
	r := f.rooms[room.Name]
	r.Participants[1].Policy.CanPublishData = true
	f.rooms[room.Name] = r
	f.updateErr = errors.New("injected uncertain policy update")
	f.mu.Unlock()
	if err := s.reconcile(t.Context(), room.ID); err == nil {
		t.Fatal("unexpected media authority was treated as stable")
	}
	f.mu.Lock()
	f.updateErr = nil
	f.mu.Unlock()
	must(t, s.reconcile(t.Context(), room.ID))
	var c store.RTCConnection
	must(t, s.db.First(&c, "identity = ?", r.Participants[1].Identity).Error)
	if c.Status != "left" || c.LeftReason != "outcome_unknown" {
		t.Fatal("uncertain update was reused instead of retired")
	}
}

func TestStableMeetingReconcileEnforcesPublishedSources(t *testing.T) {
	s, f, _, _, room := stableMeeting(t, 2)
	f.mu.Lock()
	r := f.rooms[room.Name]
	r.Participants[1].PublishedSources = []string{"camera"}
	f.rooms[room.Name] = r
	f.updateErr = errors.New("injected forbidden source")
	f.mu.Unlock()
	if err := s.reconcile(t.Context(), room.ID); err == nil {
		t.Fatal("camera publication in an audio meeting was treated as stable")
	}
}

func TestStableMeetingReconcileAppliesNewPermissionVersion(t *testing.T) {
	s, f, actors, v, room := stableMeeting(t, 2)
	blocked := true
	_, err := s.Mutate(t.Context(), actors[0], "participant", v.ID, actors[1].UserID, key(), Command{ExpectedVersion: v.Version, MicrophoneBlocked: &blocked})
	must(t, err)
	updates := f.updates
	must(t, s.reconcile(t.Context(), room.ID))
	must(t, s.reconcile(t.Context(), room.ID))
	var c store.RTCConnection
	must(t, s.db.First(&c, "session_id = ? AND user_id = ?", v.ID, actors[1].UserID).Error)
	if f.updates != updates+1 || c.PermissionPendingSince != nil || c.AppliedPermissionVersion != c.PermissionVersion || c.Status != "connected" {
		t.Fatal("changed microphone policy did not converge")
	}
	f.mu.Lock()
	r := f.rooms[room.Name]
	f.mu.Unlock()
	for _, peer := range r.Participants {
		if peer.Identity == c.Identity && peer.Policy.CanPublish {
			t.Fatal("restricted microphone remained publishable")
		}
	}
	must(t, s.reconcile(t.Context(), room.ID))
	if f.updates != updates+1 {
		t.Fatal("confirmed policy was reapplied on a stable inspection")
	}
}

func TestMeetingEligibilityQueryFailureDoesNotRetireMembers(t *testing.T) {
	s, _, _, v, room := stableMeeting(t, 2)
	injected := errors.New("injected eligibility lookup failure")
	const callback = "rtc-eligibility-failure"
	must(t, s.db.Callback().Query().Before("gorm:query").Register(callback, func(db *gorm.DB) {
		if db.Statement.TableExpr != nil && db.Statement.TableExpr.SQL == "rtc_connections AS c" {
			db.AddError(injected)
		}
	}))
	err := s.reconcile(t.Context(), room.ID)
	must(t, s.db.Callback().Query().Remove(callback))
	if !errors.Is(err, injected) {
		t.Fatalf("lookup error = %v", err)
	}
	var connected int64
	must(t, s.db.Model(&store.RTCConnection{}).Where("session_id = ? AND status = 'connected'", v.ID).Count(&connected).Error)
	if connected != 2 {
		t.Fatal("lookup failure retired eligible members")
	}
}

func TestStableMeetingReconcileHasBoundedQueries(t *testing.T) {
	for _, total := range []int{2, 100} {
		t.Run(fmt.Sprint(total), func(t *testing.T) {
			s, f, _, v, room := stableMeeting(t, total)
			queries, connectionWrites := 0, 0
			const queryCallback = "rtc-stable-reads"
			const updateCallback = "rtc-stable-writes"
			must(t, s.db.Callback().Query().Before("gorm:query").Register(queryCallback, func(*gorm.DB) { queries++ }))
			must(t, s.db.Callback().Update().Before("gorm:update").Register(updateCallback, func(db *gorm.DB) {
				if db.Statement.Table == "rtc_connections" || db.Statement.Table == "rtc_user_leases" {
					connectionWrites++
				}
			}))
			t.Cleanup(func() {
				_ = s.db.Callback().Query().Remove(queryCallback)
				_ = s.db.Callback().Update().Remove(updateCallback)
			})
			beforeUpdates := f.updates
			started := time.Now()
			must(t, s.reconcile(t.Context(), room.ID))
			t.Logf("members=%d reads=%d connection_writes=%d elapsed=%s", total, queries, connectionWrites, time.Since(started))
			if queries > 24 || connectionWrites != 0 || f.updates != beforeUpdates {
				t.Fatalf("stable reconciliation repeated member work: queries=%d writes=%d media_updates=%d", queries, connectionWrites, f.updates-beforeUpdates)
			}
			var latest store.RTCSession
			must(t, s.db.First(&latest, "id = ?", v.ID).Error)
			if latest.Version != v.Version {
				t.Fatal("stable inspection changed the business version")
			}
		})
	}
}
