package rtc

import (
	"app/internal/store"
	"context"
	"slices"
	"testing"
)

func TestInviteDestinationsExtendTheCurrentMeeting(t *testing.T) {
	for _, standalone := range []bool{false, true} {
		t.Run(map[bool]string{false: "group", true: "shared"}[standalone], func(t *testing.T) {
			s, _, actors, group := setup(t, "group")
			ctx := context.Background()
			must(t, s.db.Where("conversation_id=? AND member_id=?", group, actors[3].UserID).Delete(&store.ConversationMember{}).Error)
			must(t, s.db.Model(&store.User{}).Where("id=?", actors[3].UserID).Update("avatar", "/avatars/guest.webp").Error)
			var v Snapshot
			if standalone {
				result, err := s.Mutate(ctx, actors[0], "create", "", "", key(), Command{MediaMode: "audio", Targets: []store.RTCTarget{{Type: "group", ID: group}}})
				must(t, err)
				v = result.(Snapshot)
			} else {
				v = create(t, s, actors[0], group, "audio")
			}
			reconcile(t, s, v.ID)
			must(t, s.db.Create(&store.RTCParticipant{SessionID: v.ID, UserID: actors[1].UserID, Role: "cohost", PermissionVersion: 1}).Error)
			other := targetConversation(t, s, "group", actors[1], actors[3])
			direct := targetConversation(t, s, "direct", actors[1], actors[3])
			cmd := Command{Targets: []store.RTCTarget{{Type: "group", ID: other}, {Type: "user", ID: actors[3].UserID, ConversationID: direct}, {Type: "group", ID: other}}}
			requestKey := key()
			for i := 0; i < 2; i++ {
				_, err := s.Mutate(ctx, actors[1], "invite", v.ID, "", requestKey, cmd)
				must(t, err)
			}
			view, err := s.Snapshot(ctx, actors[3], v.ID)
			must(t, err)
			if !slices.Contains(view.AllowedActions, "join") || len(view.ConversationIDs) != 2 {
				t.Fatalf("guest view=%+v", view)
			}
			member := slices.IndexFunc(view.Members, func(m Member) bool { return m.UserID == actors[3].UserID })
			if member < 0 || view.Members[member].Avatar != "/avatars/guest.webp" {
				t.Fatalf("member avatars=%+v", view.Members)
			}
			var invitations, records, rooms int64
			must(t, s.db.Model(&store.RTCInvitation{}).Where("session_id=? AND user_id=?", v.ID, actors[3].UserID).Count(&invitations).Error)
			must(t, s.db.Model(&store.Message{}).Count(&records).Error)
			must(t, s.db.Model(&store.RTCRoom{}).Count(&rooms).Error)
			if invitations != 1 || records != 3 || rooms != 1 {
				t.Fatalf("invitations=%d records=%d rooms=%d", invitations, records, rooms)
			}
			original, err := s.Snapshot(ctx, actors[0], v.ID)
			must(t, err)
			if !slices.Contains(original.AllowedActions, "manage") {
				t.Fatal("host lost management access")
			}
			must(t, s.db.Where("conversation_id=? AND member_id=?", other, actors[3].UserID).Delete(&store.ConversationMember{}).Error)
			if _, err = s.Snapshot(ctx, actors[3], v.ID); err != nil {
				t.Fatalf("explicit user lost independent access: %v", err)
			}
			must(t, s.db.Where("conversation_id=? AND member_id=?", direct, actors[3].UserID).Delete(&store.ConversationMember{}).Error)
			if _, err = s.Snapshot(ctx, actors[3], v.ID); err == nil {
				t.Fatal("revoked destinations retained access")
			}
		})
	}
}

func TestInviteDestinationsRequireManagementAndLeaveNoPartialMessages(t *testing.T) {
	s, _, actors, group := setup(t, "group")
	v := create(t, s, actors[0], group, "audio")
	reconcile(t, s, v.ID)
	other := targetConversation(t, s, "group", actors[2], actors[3])
	_, err := s.Mutate(context.Background(), actors[2], "invite", v.ID, "", key(), Command{Targets: []store.RTCTarget{{Type: "group", ID: other}}})
	if status, _ := ErrorInfo(err); status != 403 {
		t.Fatalf("error=%v", err)
	}
	var count int64
	must(t, s.db.Model(&store.RTCTarget{}).Where("session_id=?", v.ID).Count(&count).Error)
	if count != 0 {
		t.Fatalf("unauthorized destinations=%d", count)
	}
}

func TestInviteDestinationsKeepsCurrentParticipantsInTheirMeeting(t *testing.T) {
	s, f, actors, group := setup(t, "group")
	v := create(t, s, actors[0], group, "audio")
	reconcile(t, s, v.ID)
	connectMember(t, s, f, actors[1], v.ID)
	direct := targetConversation(t, s, "direct", actors[0], actors[1])
	_, err := s.Mutate(context.Background(), actors[0], "invite", v.ID, "", key(), Command{Targets: []store.RTCTarget{{Type: "user", ID: actors[1].UserID, ConversationID: direct}}})
	must(t, err)
	var invitations int64
	must(t, s.db.Model(&store.RTCInvitation{}).Where("session_id=? AND user_id=?", v.ID, actors[1].UserID).Count(&invitations).Error)
	if invitations != 0 {
		t.Fatal("current participant received another incoming invitation")
	}
}
