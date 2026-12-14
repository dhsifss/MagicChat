package rtc

import (
	"testing"
	"time"

	"app/internal/application/directmessagepolicy"
	"app/internal/store"
)

func TestGroupGrantRequiresActiveInviterBeforeSkippingDirectPolicy(t *testing.T) {
	for _, tc := range []struct {
		name                                    string
		disableGroupInviter, blockDirectInviter bool
		allowed                                 bool
	}{
		{name: "active group grant", blockDirectInviter: true, allowed: true},
		{name: "valid direct grant", disableGroupInviter: true, allowed: true},
		{name: "both grants revoked", disableGroupInviter: true, blockDirectInviter: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, f, actors, origin := setup(t, "group")
			s.direct = directmessagepolicy.New(nil)
			host, cohost, guest := actors[0], actors[1], actors[3]
			must(t, s.db.Where("conversation_id=? AND member_id=?", origin, guest.UserID).Delete(&store.ConversationMember{}).Error)
			v := create(t, s, host, origin, "audio")
			reconcile(t, s, v.ID)
			must(t, s.db.Create(&store.RTCParticipant{SessionID: v.ID, UserID: cohost.UserID, Role: "cohost", PermissionVersion: 1}).Error)
			group := targetConversation(t, s, "group", cohost, guest)
			_, err := s.Mutate(t.Context(), cohost, "invite", v.ID, "", key(), Command{Targets: []store.RTCTarget{{Type: "group", ID: group}}})
			must(t, err)
			direct := targetConversation(t, s, "direct", host, guest)
			_, err = s.Mutate(t.Context(), host, "invite", v.ID, "", key(), Command{Targets: []store.RTCTarget{{Type: "user", ID: guest.UserID, ConversationID: direct}}})
			must(t, err)
			connection := connectMember(t, s, f, guest, v.ID)
			if tc.disableGroupInviter {
				must(t, s.db.Model(&store.User{}).Where("id=?", cohost.UserID).Update("status", store.UserStatusDisabled).Error)
			}
			if tc.blockDirectInviter {
				must(t, s.db.Create(&store.UserBlock{BlockerUserID: guest.UserID, BlockedUserID: host.UserID}).Error)
			}
			if got := s.AdmissionValid(t.Context(), Admission{ConnectionID: connection.ID, Deadline: time.Now().Add(time.Minute)}); got != tc.allowed {
				t.Errorf("admission=%v, want %v", got, tc.allowed)
			}
			watchGroup := manualAdmissionGroup(t, s, Admission{ConnectionID: connection.ID, SessionID: v.ID, Deadline: time.Now().Add(time.Minute)})
			var watched *admissionWatch
			for w := range watchGroup.watches {
				watched = w
			}
			s.checkAdmissionWatchGroup("test", watchGroup)
			select {
			case <-watched.invalid:
				if tc.allowed {
					t.Fatal("batch monitor rejected a valid grant")
				}
			default:
				if !tc.allowed {
					t.Fatal("batch monitor retained revoked group/direct grants")
				}
			}
			var room store.RTCRoom
			must(t, s.db.First(&room, "id=?", connection.RoomID).Error)
			token, err := f.Token(room.Name, connection.Identity, time.Now().Add(time.Minute))
			must(t, err)
			_, err = s.Admit(t.Context(), token, connection.SID, true, true)
			if tc.allowed {
				must(t, err)
			} else if status, _ := ErrorInfo(err); status != 403 {
				t.Errorf("revoked grant admitted: %v", err)
			}
			reconcile(t, s, v.ID)
			var current store.RTCConnection
			must(t, s.db.First(&current, "id=?", connection.ID).Error)
			if tc.allowed {
				if current.Status == "left" {
					t.Fatalf("valid grant disconnected: %s", current.LeftReason)
				}
			} else if current.Status != "left" || current.LeftReason != "permission_revoked" {
				t.Fatalf("revoked grants retained connection: %+v", current)
			}
		})
	}
}

func TestUserTargetReinvitationKeepsDestinationAndInviterTogether(t *testing.T) {
	for _, connected := range []bool{false, true} {
		t.Run(map[bool]string{false: "pending guest", true: "connected guest"}[connected], func(t *testing.T) {
			s, f, actors, origin := setup(t, "group")
			s.direct = directmessagepolicy.New(nil)
			host, first, second, guest := actors[0], actors[1], actors[2], actors[3]
			must(t, s.db.Where("conversation_id=? AND member_id=?", origin, guest.UserID).Delete(&store.ConversationMember{}).Error)
			v := create(t, s, host, origin, "video")
			reconcile(t, s, v.ID)
			for _, cohost := range []Actor{first, second} {
				must(t, s.db.Create(&store.RTCParticipant{SessionID: v.ID, UserID: cohost.UserID, Role: "cohost", PermissionVersion: 1}).Error)
			}
			oldDirect := targetConversation(t, s, "direct", first, guest)
			_, err := s.Mutate(t.Context(), first, "invite", v.ID, "", key(), Command{Targets: []store.RTCTarget{{Type: "user", ID: guest.UserID, ConversationID: oldDirect}}})
			must(t, err)
			var originalInvitation store.RTCInvitation
			must(t, s.db.First(&originalInvitation, "session_id=? AND user_id=?", v.ID, guest.UserID).Error)
			var connection store.RTCConnection
			if connected {
				connection = connectMember(t, s, f, guest, v.ID)
			}
			newDirect := targetConversation(t, s, "direct", second, guest)
			cmd := Command{Targets: []store.RTCTarget{{Type: "user", ID: guest.UserID, ConversationID: newDirect}}}
			requestKey := key()
			for i := 0; i < 2; i++ {
				_, err = s.Mutate(t.Context(), second, "invite", v.ID, "", requestKey, cmd)
				must(t, err)
			}
			var target store.RTCTarget
			must(t, s.db.First(&target, "session_id=? AND type='user' AND id=?", v.ID, guest.UserID).Error)
			if target.InviterID != second.UserID || target.ConversationID != newDirect {
				t.Fatalf("grant has mixed inviter and destination: %+v", target)
			}
			var invitation store.RTCInvitation
			must(t, s.db.First(&invitation, "id=?", originalInvitation.ID).Error)
			if !invitation.ExpiresAt.Equal(originalInvitation.ExpiresAt) {
				t.Fatal("re-inviting extended the invitation deadline")
			}
			if invitation.Status != "pending" || invitation.InviterID != second.UserID {
				t.Fatalf("pending invitation does not match replacement grant: %+v", invitation)
			}
			var notifications []store.RTCNotification
			must(t, s.db.Where("session_id=? AND event='rtc.invitation.created'", v.ID).Find(&notifications).Error)
			if len(notifications) != 1 || notifications[0].InvitationID != originalInvitation.ID || !notifications[0].ExpiresAt.Equal(originalInvitation.ExpiresAt) {
				t.Fatal("re-inviting replaced or duplicated the incoming notification")
			}
			must(t, s.db.Create(&store.UserBlock{BlockerUserID: guest.UserID, BlockedUserID: first.UserID}).Error)
			view, err := s.Snapshot(t.Context(), guest, v.ID)
			must(t, err)
			if len(view.ConversationIDs) != 1 || view.ConversationIDs[0] != newDirect {
				t.Fatalf("guest destinations=%v", view.ConversationIDs)
			}
			if !connected {
				must(t, s.db.Model(&store.User{}).Where("id=?", first.UserID).Update("status", store.UserStatusDisabled).Error)
				assertReplacementInvitationPush(t, s, guest, second, originalInvitation, newDirect)
				connection = connectMember(t, s, f, guest, v.ID)
			}
			if !s.AdmissionValid(t.Context(), Admission{ConnectionID: connection.ID, Deadline: time.Now().Add(time.Minute)}) {
				t.Fatal("re-invited guest lost media access")
			}
			reconcile(t, s, v.ID)
			var current store.RTCConnection
			must(t, s.db.First(&current, "id=?", connection.ID).Error)
			if current.Status == "left" {
				t.Fatalf("re-invited guest disconnected: %s", current.LeftReason)
			}
			var entries, targets int64
			must(t, s.db.Model(&store.Message{}).Where("conversation_id=?", newDirect).Count(&entries).Error)
			must(t, s.db.Model(&store.RTCTarget{}).Where("session_id=? AND type='user' AND id=?", v.ID, guest.UserID).Count(&targets).Error)
			if entries != 1 || targets != 1 {
				t.Fatalf("entries=%d targets=%d", entries, targets)
			}
		})
	}
}
