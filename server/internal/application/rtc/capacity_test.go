package rtc

import (
	"app/internal/store"
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

func additionalGroup(t *testing.T, s *Service, a Actor) string {
	t.Helper()
	id := uuid.NewString()
	must(t, s.db.Create(&store.Conversation{ID: id, Kind: "group", Name: "capacity", Status: "active", PostingPolicy: "open", CreatedByUserID: a.UserID}).Error)
	must(t, s.db.Create(&store.ConversationMember{ConversationID: id, MemberType: "user", MemberID: a.UserID, Role: "owner"}).Error)
	return id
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
