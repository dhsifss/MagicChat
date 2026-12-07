package rtc

import (
	"app/internal/store"
	"context"
	"encoding/json"
	"fmt"
	"github.com/google/uuid"
	"slices"
	"testing"
	"time"
)

func TestTargetedMeetingSupportsMaximumInitialInvitationBatch(t *testing.T) {
	for _, mode := range []string{"audio", "video"} {
		for _, tc := range []struct{ total, burst int }{{total: 99}, {total: 100}, {total: 99, burst: 64}, {total: 33, burst: 32}} {
			t.Run(fmt.Sprintf("%s/users=%d/custom_burst=%d", mode, tc.total, tc.burst), func(t *testing.T) {
				s, _, actors, group := setup(t, "group")
				if tc.burst > 0 {
					s.cfg.InviteBurst = tc.burst
				}
				total := tc.total
				cmd := Command{MediaMode: mode}
				for i := 0; i < total; i++ {
					guest := Actor{UserID: uuid.NewString()}
					must(t, s.db.Create(&store.User{ID: guest.UserID, Email: guest.UserID + "@test.invalid", Name: "Guest", Status: "active"}).Error)
					cmd.Targets = append(cmd.Targets, store.RTCTarget{Type: "user", ID: guest.UserID, ConversationID: targetConversation(t, s, "direct", actors[0], guest)})
				}
				if total == 99 {
					cmd.Targets = append(cmd.Targets, store.RTCTarget{Type: "group", ID: group})
				}
				requestKey := key()
				created, err := s.Mutate(t.Context(), actors[0], "create", "", "", requestKey, cmd)
				if tc.burst > 0 || total == 100 {
					want := "rate_limited"
					if total == 100 {
						want = "capacity_reached"
					}
					if _, code := ErrorInfo(err); code != want {
						t.Fatalf("rejected batch: got %v, want %s", err, want)
					}
					for _, model := range []any{&store.RTCSession{}, &store.RTCTarget{}, &store.RTCInvitation{}, &store.RTCRoom{}, &store.RTCUserLease{}, &store.RTCNotification{}} {
						var count int64
						must(t, s.db.Model(model).Count(&count).Error)
						if count != 0 {
							t.Fatalf("limited batch left partial %T", model)
						}
					}
					return
				}
				must(t, err)
				view := created.(Snapshot)
				retried, err := s.Mutate(t.Context(), actors[0], "create", "", "", requestKey, cmd)
				must(t, err)
				if retried.(Snapshot).ID != view.ID {
					t.Fatal("creation retry duplicated the meeting")
				}
				var invitations, permits, cost int64
				must(t, s.db.Model(&store.RTCInvitation{}).Where("session_id=? AND status='pending'", view.ID).Count(&invitations).Error)
				must(t, s.db.Model(&store.RTCRequestPermit{}).Where("user_id=? AND category='invite'", actors[0].UserID).Count(&permits).Error)
				must(t, s.db.Model(&store.RTCRequestPermit{}).Where("user_id=? AND category='invite'", actors[0].UserID).Select("COALESCE(SUM(cost),0)").Scan(&cost).Error)
				if invitations != int64(total) || permits != int64(total) || cost != int64(total) {
					t.Fatalf("invitations=%d permits=%d cost=%d, want %d", invitations, permits, cost, total)
				}
			})
		}
	}
}

func targetConversation(t *testing.T, s *Service, kind string, actors ...Actor) string {
	t.Helper()
	id := uuid.NewString()
	must(t, s.db.Create(&store.Conversation{ID: id, Kind: kind, Status: "active", PostingPolicy: "open", CreatedByUserID: actors[0].UserID}).Error)
	for i, a := range actors {
		role := "member"
		if i == 0 {
			role = "owner"
		}
		must(t, s.db.Create(&store.ConversationMember{ConversationID: id, MemberID: a.UserID, MemberType: "user", Role: role}).Error)
	}
	return id
}

func TestTargetedMeetingSharesOneSessionAcrossExistingDestinations(t *testing.T) {
	s, f, actors, group := setup(t, "group")
	ctx := context.Background()
	must(t, s.db.Where("conversation_id=? AND member_id=?", group, actors[3].UserID).Delete(&store.ConversationMember{}).Error)
	second := targetConversation(t, s, "group", actors[0], actors[3])
	direct := targetConversation(t, s, "direct", actors[0], actors[1])
	must(t, s.db.Model(&store.ConversationMember{}).Where("conversation_id=? AND member_id=?", second, actors[3].UserID).Update("role", "admin").Error)
	cmd := Command{MediaMode: "audio", Targets: []store.RTCTarget{
		{Type: "group", ID: group}, {Type: "group", ID: second}, {Type: "group", ID: group},
		{Type: "user", ID: actors[1].UserID, ConversationID: direct}, {Type: "user", ID: actors[1].UserID, ConversationID: direct},
	}}
	idempotency := key()
	result, err := s.Mutate(ctx, actors[0], "create", "", "", idempotency, cmd)
	must(t, err)
	v := result.(Snapshot)
	if !v.Targeted || v.Kind != "meeting" {
		t.Fatalf("session=%+v", v)
	}
	var stored store.RTCSession
	must(t, s.db.First(&stored, "id=?", v.ID).Error)
	if stored.ConversationID != "" {
		t.Fatalf("unexpected primary destination: %s", stored.ConversationID)
	}
	reconcile(t, s, v.ID)
	reconcile(t, s, v.ID)
	_, err = s.Mutate(ctx, actors[0], "create", "", "", idempotency, cmd)
	must(t, err)
	var groupCount, invitations, messages int64
	must(t, s.db.Model(&store.Conversation{}).Where("kind='group'").Count(&groupCount).Error)
	must(t, s.db.Model(&store.RTCInvitation{}).Where("session_id=?", v.ID).Count(&invitations).Error)
	must(t, s.db.Model(&store.Message{}).Count(&messages).Error)
	if groupCount != 2 || invitations != 1 || messages != 3 {
		t.Fatalf("groups=%d invitations=%d messages=%d", groupCount, invitations, messages)
	}
	var records []store.Message
	must(t, s.db.Find(&records).Error)
	for _, m := range records {
		var body struct {
			RTC struct {
				SessionID string `json:"session_id"`
			} `json:"rtc"`
		}
		must(t, json.Unmarshal(m.Body, &body))
		if body.RTC.SessionID != v.ID {
			t.Fatalf("wrong shared session: %s", m.Body)
		}
	}
	for _, a := range actors {
		view, err := s.Snapshot(ctx, a, v.ID)
		must(t, err)
		if !slices.Contains(view.AllowedActions, "join") {
			t.Fatalf("missing join for %s: %+v", a.UserID, view)
		}
		active, err := s.Active(ctx, a, "", 0)
		must(t, err)
		if len(active) != 1 {
			t.Fatalf("active=%d", len(active))
		}
	}
	other, err := s.Snapshot(ctx, actors[3], v.ID)
	must(t, err)
	if len(other.ConversationIDs) != 1 || other.ConversationIDs[0] != second || slices.Contains(other.AllowedActions, "manage") {
		t.Fatalf("cross-destination access=%+v", other)
	}
	connection := connectMember(t, s, f, actors[3], v.ID)
	if !s.AdmissionValid(ctx, Admission{ConnectionID: connection.ID, Deadline: time.Now().Add(time.Minute)}) {
		t.Fatal("valid target member was rejected")
	}
	must(t, s.db.Where("conversation_id=? AND member_id=?", second, actors[3].UserID).Delete(&store.ConversationMember{}).Error)
	if s.AdmissionValid(ctx, Admission{ConnectionID: connection.ID, Deadline: time.Now().Add(time.Minute)}) {
		t.Fatal("removed target member retained admission")
	}
	if _, err = s.Snapshot(ctx, actors[3], v.ID); err == nil {
		t.Fatal("removed target member retained snapshot")
	}
	_, err = s.Mutate(ctx, actors[0], "end", v.ID, "", key(), Command{})
	must(t, err)
	must(t, s.db.Model(&store.Message{}).Count(&messages).Error)
	if messages != 6 {
		t.Fatalf("terminal messages=%d", messages)
	}
}

func TestTargetedMeetingNotifiesAvailableUsersIndependently(t *testing.T) {
	s, _, actors, group := setup(t, "group")
	cmd := Command{MediaMode: "video", Targets: []store.RTCTarget{{Type: "group", ID: group}}}
	for _, a := range actors[1:] {
		cmd.Targets = append(cmd.Targets, store.RTCTarget{Type: "user", ID: a.UserID, ConversationID: targetConversation(t, s, "direct", actors[0], a)})
	}
	must(t, s.db.Create(&store.RTCPreference{UserID: actors[1].UserID, ReceiveCalls: "members", DoNotDisturb: true}).Error)
	busy := create(t, s, actors[2], group, "audio")
	result, err := s.Mutate(context.Background(), actors[0], "create", "", "", key(), cmd)
	must(t, err)
	v := result.(Snapshot)
	var invitations []store.RTCInvitation
	must(t, s.db.Where("session_id=?", v.ID).Find(&invitations).Error)
	if len(invitations) != 1 || invitations[0].UserID != actors[3].UserID {
		t.Fatalf("invitations=%+v busy=%s", invitations, busy.ID)
	}
	reconcile(t, s, v.ID)
	var messages int64
	must(t, s.db.Model(&store.Message{}).Count(&messages).Error)
	if messages != 4 {
		t.Fatalf("destination messages=%d", messages)
	}
}

func TestTargetedMeetingRejectsForgedDestinationsAtomically(t *testing.T) {
	for _, kind := range []string{"group", "user"} {
		t.Run(kind, func(t *testing.T) {
			s, _, actors, group := setup(t, "group")
			foreign := targetConversation(t, s, "group", actors[2], actors[3])
			target := store.RTCTarget{Type: kind, ID: foreign, ConversationID: foreign}
			if kind == "user" {
				target.ID = actors[2].UserID
				target.ConversationID = group
			}
			_, err := s.Mutate(context.Background(), actors[0], "create", "", "", key(), Command{MediaMode: "audio", Targets: []store.RTCTarget{{Type: "group", ID: group}, target}})
			if status, _ := ErrorInfo(err); status != 403 {
				t.Fatalf("error=%v", err)
			}
			for _, model := range []any{&store.RTCSession{}, &store.RTCTarget{}, &store.RTCRoom{}, &store.Message{}} {
				var count int64
				must(t, s.db.Model(model).Count(&count).Error)
				if count != 0 {
					t.Fatalf("partial %T: %d", model, count)
				}
			}
		})
	}
}
