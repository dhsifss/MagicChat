package rtc

import (
	"app/internal/store"
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

func additionalGroup(t *testing.T, s *Service, a Actor) string {
	t.Helper()
	id := uuid.NewString()
	must(t, s.db.Create(&store.Conversation{ID: id, Kind: "group", Name: "capacity", Status: "active", PostingPolicy: "open", CreatedByUserID: a.UserID}).Error)
	must(t, s.db.Create(&store.ConversationMember{ConversationID: id, MemberType: "user", MemberID: a.UserID, Role: "owner"}).Error)
	return id
}

func TestDirectCallRoomLimit(t *testing.T) {
	for _, mode := range []string{"audio", "video"} {
		t.Run(mode, func(t *testing.T) {
			s, f, actors, group := setup(t, "direct")
			v := create(t, s, actors[0], group, mode)
			reconcile(t, s, v.ID)
			var room store.RTCRoom
			must(t, s.db.First(&room, "session_id = ?", v.ID).Error)
			f.mu.Lock()
			limit := f.limits[room.Name]
			f.mu.Unlock()
			if limit != 2 {
				t.Fatalf("direct call SFU limit=%d, want 2", limit)
			}
		})
	}
}

func TestMeetingUserInvitationCapacity(t *testing.T) {
	for _, mode := range []string{"audio", "video"} {
		for _, initial := range []bool{true, false} {
			for _, total := range []int{99, 100} {
				t.Run(fmt.Sprintf("%s/initial=%t/guests=%d", mode, initial, total), func(t *testing.T) {
					s, _, actors, group := setup(t, "group")
					users := make([]store.User, total)
					members := make([]store.ConversationMember, total)
					ids := make([]string, total)
					for i := range users {
						id := uuid.NewString()
						ids[i] = id
						users[i] = store.User{ID: id, Email: id + "@test.invalid", Name: "Guest", Status: "active"}
						members[i] = store.ConversationMember{ConversationID: group, MemberType: "user", MemberID: id, Role: "member"}
					}
					must(t, s.db.Create(&users).Error)
					must(t, s.db.Create(&members).Error)
					cmd := Command{ConversationID: group, MediaMode: mode, UserIDs: ids}
					op, sessionID := "create", ""
					if !initial {
						v := create(t, s, actors[0], group, mode)
						reconcile(t, s, v.ID)
						op, sessionID = "invite", v.ID
						cmd = Command{UserIDs: ids}
					}
					requestKey := key()
					result, err := s.Mutate(t.Context(), actors[0], op, sessionID, "", requestKey, cmd)
					if total == 100 {
						if _, code := ErrorInfo(err); code != "invalid_request" {
							t.Fatalf("over-capacity initial users: %v", err)
						}
						var sessions int64
						must(t, s.db.Model(&store.RTCSession{}).Count(&sessions).Error)
						wantSessions := int64(0)
						if !initial {
							wantSessions = 1
						}
						var invitations int64
						must(t, s.db.Model(&store.RTCInvitation{}).Count(&invitations).Error)
						if sessions != wantSessions || invitations != 0 {
							t.Fatalf("over-capacity request left state: sessions=%d invitations=%d", sessions, invitations)
						}
						return
					}
					must(t, err)
					replayed, err := s.Mutate(t.Context(), actors[0], op, sessionID, "", requestKey, cmd)
					must(t, err)
					if replayed.(Snapshot).ID != result.(Snapshot).ID {
						t.Fatal("initial invitation retry duplicated the session")
					}
					var invitations, cost int64
					must(t, s.db.Model(&store.RTCInvitation{}).Count(&invitations).Error)
					must(t, s.db.Model(&store.RTCRequestPermit{}).Where("category = 'invite'").Select("COALESCE(SUM(cost),0)").Scan(&cost).Error)
					if invitations != 99 || cost != 99 {
						t.Fatalf("invitations=%d cost=%d, want 99", invitations, cost)
					}
					if permitCount(t, s, actors[0].UserID, "invite") != 1 {
						t.Fatal("invitation batch was charged more than once")
					}
				})
			}
		}
	}
}

func TestInitialInvitationsDoNotCountTheirOwnUncommittedRoomAsBacklog(t *testing.T) {
	for _, targeted := range []bool{false, true} {
		t.Run(fmt.Sprintf("targeted=%t", targeted), func(t *testing.T) {
			s, _, actors, group := setup(t, "group")
			// Simulate a slow initial batch without sleeping: this room's worker
			// cannot act until the transaction commits, despite an old due time.
			const callback = "test-age-new-rtc-room"
			must(t, s.db.Callback().Create().After("gorm:create").Register(callback, func(tx *gorm.DB) {
				if tx.Statement.Table == "rtc_rooms" {
					tx.AddError(tx.Session(&gorm.Session{NewDB: true}).Model(&store.RTCRoom{}).Where("status = 'preparing'").Update("next_attempt_at", time.Now().UTC().Add(-2*time.Second)).Error)
				}
			}))
			t.Cleanup(func() { _ = s.db.Callback().Create().Remove(callback) })
			cmd := Command{ConversationID: group, MediaMode: "video", UserIDs: []string{actors[1].UserID}}
			if targeted {
				cmd.ConversationID = ""
				cmd.UserIDs = nil
				cmd.Targets = []store.RTCTarget{{Type: "user", ID: actors[1].UserID, ConversationID: targetConversation(t, s, "direct", actors[0], actors[1])}}
			}
			result, err := s.Mutate(t.Context(), actors[0], "create", "", "", key(), cmd)
			must(t, err)
			if !targeted {
				// A separate request must still obey backlog admission, even
				// while the existing meeting remains in the preparing state.
				must(t, s.db.Model(&store.RTCRoom{}).Where("session_id = ?", result.(Snapshot).ID).Update("next_attempt_at", time.Now().UTC().Add(-2*time.Second)).Error)
				_, err = s.Mutate(t.Context(), actors[0], "invite", result.(Snapshot).ID, "", key(), Command{UserIDs: []string{actors[2].UserID}})
				if _, code := ErrorInfo(err); code != "control_plane_overloaded" {
					t.Fatalf("later invitation bypassed control-plane admission: %v", err)
				}
			}
			var invitations int64
			must(t, s.db.Model(&store.RTCInvitation{}).Count(&invitations).Error)
			if invitations != 1 {
				t.Fatalf("invitations=%d, want 1", invitations)
			}
		})
	}
}

func TestDeploymentQuotaLastResourceAcrossReplicas(t *testing.T) {
	for _, resource := range []string{"rooms", "seats"} {
		t.Run(resource, func(t *testing.T) {
			s, f, actors, cid := setup(t, "group")
			if resource == "rooms" {
				s.cfg.MaxRooms = 1
			} else {
				s.cfg.MaxSeats = 1
			}
			peer, err := New(s.db, s.cfg, f, s.direct)
			must(t, err)
			other := additionalGroup(t, s, actors[1])
			var wg sync.WaitGroup
			results := make(chan error, 2)
			for i, group := range []string{cid, other} {
				wg.Add(1)
				go func(i int, cid string) {
					defer wg.Done()
					service := s
					if i == 1 {
						service = peer
					}
					_, err := service.Mutate(context.Background(), actors[i], "create", "", "", key(), Command{ConversationID: cid, MediaMode: "audio"})
					results <- err
				}(i, group)
			}
			wg.Wait()
			close(results)
			successes := 0
			for err := range results {
				if err == nil {
					successes++
				} else if _, code := ErrorInfo(err); code != "deployment_capacity_reached" {
					t.Fatal(err)
				}
			}
			if successes != 1 {
				t.Fatalf("allocated last %s %d times", resource, successes)
			}
			for _, model := range []any{&store.RTCRoom{}, &store.RTCUserLease{}, &store.RTCSession{}} {
				var n int64
				must(t, s.db.Model(model).Count(&n).Error)
				if n != 1 {
					t.Fatalf("rollback leaked quota: %T count=%d", model, n)
				}
			}
		})
	}
}

func TestPendingInvitationQuotaAndIdempotentReplay(t *testing.T) {
	s, _, actors, cid := setup(t, "group")
	s.cfg.MaxInvitations = 1
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	k := key()
	cmd := Command{UserIDs: []string{actors[0].UserID, actors[1].UserID, actors[1].UserID}}
	_, err := s.Mutate(context.Background(), actors[0], "invite", v.ID, "", k, cmd)
	must(t, err)
	_, err = s.Mutate(context.Background(), actors[0], "invite", v.ID, "", k, cmd)
	must(t, err)
	_, err = s.Mutate(context.Background(), actors[0], "invite", v.ID, "", key(), Command{UserIDs: []string{actors[2].UserID}})
	if _, code := ErrorInfo(err); code != "deployment_capacity_reached" {
		t.Fatal(err)
	}
	var invitation store.RTCInvitation
	must(t, s.db.First(&invitation, "session_id = ?", v.ID).Error)
	_, err = s.Mutate(context.Background(), actors[1], "reject", invitation.ID, "", key(), Command{})
	must(t, err)
	_, err = s.Mutate(context.Background(), actors[0], "invite", v.ID, "", key(), Command{UserIDs: []string{actors[2].UserID}})
	must(t, err)
}

func TestAdmissionQuotaValidationAndCleanup(t *testing.T) {
	s, _, actors, cid := setup(t, "group")
	s.cfg.MaxAdmissions = 1
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	a := join(t, s, actors[0], v.ID)
	b := join(t, s, actors[1], v.ID)
	ctx := context.Background()
	_, err := s.Admit(ctx, a.Token, "", false, false)
	must(t, err)
	_, err = s.Admit(ctx, b.Token, "", false, true)
	must(t, err)
	_, err = s.Admit(ctx, b.Token, "", false, false)
	if _, code := ErrorInfo(err); code != "deployment_capacity_reached" {
		t.Fatal(err)
	}
	// An unconfirmed attempt retains quota even after its signaling deadline.
	must(t, s.db.Model(&store.RTCConnection{}).Where("id = ?", a.ConnectionID).Update("admission_deadline", time.Now().UTC().Add(-time.Second)).Error)
	_, err = s.Admit(ctx, a.Token, "", false, false)
	must(t, err) // same identity doesn't consume another quota
	_, err = s.Mutate(ctx, actors[0], "leave", v.ID, "", key(), Command{})
	must(t, err)
	_, err = s.Admit(ctx, b.Token, "", false, false)
	if _, code := ErrorInfo(err); code != "deployment_capacity_reached" {
		t.Fatal(err)
	}
	must(t, s.db.Model(&store.RTCConnection{}).Where("id = ?", a.ConnectionID).Update("admission_deadline", time.Now().UTC().Add(-time.Second)).Error)
	reconcile(t, s, v.ID)
	_, err = s.Admit(ctx, b.Token, "", false, false)
	must(t, err)
}

func TestCapacityDoesNotBlockEndAndUnconfirmedRoomsKeepQuota(t *testing.T) {
	s, f, actors, cid := setup(t, "group")
	s.cfg.MaxRooms = 1
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	other := additionalGroup(t, s, actors[1])
	f.removeErr = errors.New("unavailable")
	_, err := s.Mutate(context.Background(), actors[0], "end", v.ID, "", key(), Command{})
	must(t, err)
	_, err = s.Mutate(context.Background(), actors[1], "create", "", "", key(), Command{ConversationID: other, MediaMode: "audio"})
	if _, code := ErrorInfo(err); code != "deployment_capacity_reached" {
		t.Fatal(err)
	}
	f.removeErr = nil
	reconcile(t, s, v.ID)
	_, err = s.Mutate(context.Background(), actors[1], "create", "", "", key(), Command{ConversationID: other, MediaMode: "audio"})
	must(t, err)
}

func TestControlPlaneBackpressurePreservesCurrentCallsAndEnd(t *testing.T) {
	for _, fault := range []string{"queue", "stale"} {
		t.Run(fault, func(t *testing.T) {
			s, f, actors, cid := setup(t, "group")
			v := create(t, s, actors[0], cid, "audio")
			reconcile(t, s, v.ID)
			connectMember(t, s, f, actors[0], v.ID)
			other := additionalGroup(t, s, actors[1])
			updates := map[string]any{"next_attempt_at": time.Now().UTC().Add(-2 * time.Second)}
			if fault == "stale" {
				updates = map[string]any{"last_reconciled_at": time.Now().UTC().Add(-7 * time.Second), "next_attempt_at": time.Now().UTC().Add(20 * time.Second)}
			}
			must(t, s.db.Model(&store.RTCRoom{}).Where("session_id = ?", v.ID).Updates(updates).Error)
			_, err := s.Mutate(context.Background(), actors[1], "create", "", "", key(), Command{ConversationID: other, MediaMode: "audio"})
			if _, code := ErrorInfo(err); code != "control_plane_overloaded" {
				t.Fatal(err)
			}
			_, err = s.Mutate(context.Background(), actors[1], "join", v.ID, "", key(), Command{})
			if _, code := ErrorInfo(err); code != "control_plane_overloaded" {
				t.Fatal(err)
			}
			_, err = s.Mutate(context.Background(), actors[0], "join", v.ID, "", key(), Command{})
			must(t, err)
			_, err = s.Mutate(context.Background(), actors[0], "end", v.ID, "", key(), Command{})
			must(t, err)
		})
	}
}
