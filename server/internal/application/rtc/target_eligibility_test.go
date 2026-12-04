package rtc

import (
	"app/internal/application/directmessagepolicy"
	"app/internal/store"
	"context"
	"errors"
	"testing"
	"time"

	"gorm.io/gorm"
)

type rtcDirectorySettings struct {
	mode  string
	err   error
	calls int
}

func (s *rtcDirectorySettings) ContactDirectoryMode(context.Context) (string, error) {
	s.calls++
	return s.mode, s.err
}

func addRTCFriendship(t *testing.T, s *Service, first, second string) {
	t.Helper()
	if first > second {
		first, second = second, first
	}
	must(t, s.db.Create(&store.UserFriendship{UserIDLow: first, UserIDHigh: second}).Error)
}

func TestExpandedMeetingBatchRechecksDirectGuestAuthority(t *testing.T) {
	for _, change := range []string{"blocked", "friendship_removed", "inviter_left", "inviter_disabled", "recipient_left", "login_expired", "participant_removed", "directory_failure", "blocks_failure", "friends_failure"} {
		t.Run(change, func(t *testing.T) {
			s, f, actors, v, room := stableMeeting(t, 3)
			host, cohost, guest := actors[0], actors[1], actors[2]
			must(t, s.db.Model(&store.RTCParticipant{}).Where("session_id=? AND user_id=?", v.ID, cohost.UserID).Update("role", "cohost").Error)
			direct := targetConversation(t, s, "direct", cohost, guest)
			_, err := s.Mutate(t.Context(), cohost, "invite", v.ID, "", key(), Command{Targets: []store.RTCTarget{{Type: "user", ID: guest.UserID, ConversationID: direct}}})
			must(t, err)
			must(t, s.db.Where("conversation_id=? AND member_id=?", v.ConversationID, guest.UserID).Delete(&store.ConversationMember{}).Error)
			addRTCFriendship(t, s, cohost.UserID, guest.UserID)
			settings := &rtcDirectorySettings{mode: store.ContactDirectoryModeFriends}
			s.direct = directmessagepolicy.New(settings)
			must(t, s.reconcile(t.Context(), room.ID))
			var connection store.RTCConnection
			must(t, s.db.First(&connection, "session_id=? AND user_id=?", v.ID, guest.UserID).Error)
			if connection.Status != "connected" {
				t.Fatal("valid private grant lost media access")
			}
			injected := errors.New("eligibility lookup unavailable")
			failure := false
			switch change {
			case "blocked":
				must(t, s.db.Create(&store.UserBlock{BlockerUserID: guest.UserID, BlockedUserID: cohost.UserID}).Error)
			case "friendship_removed":
				must(t, s.db.Where("user_id_low IN ? AND user_id_high IN ?", []string{guest.UserID, cohost.UserID}, []string{guest.UserID, cohost.UserID}).Delete(&store.UserFriendship{}).Error)
			case "inviter_left", "recipient_left":
				user := cohost.UserID
				if change == "recipient_left" {
					user = guest.UserID
				}
				must(t, s.db.Model(&store.ConversationMember{}).Where("conversation_id=? AND member_id=?", direct, user).Update("left_at", time.Now()).Error)
			case "inviter_disabled":
				must(t, s.db.Model(&store.User{}).Where("id=?", cohost.UserID).Update("status", "disabled").Error)
			case "login_expired":
				must(t, s.db.Model(&store.UserSession{}).Where("id=?", guest.LoginSessionID).Update("expires_at", time.Now().UTC().Add(-time.Second)).Error)
			case "participant_removed":
				must(t, s.db.Model(&store.RTCParticipant{}).Where("session_id=? AND user_id=?", v.ID, guest.UserID).Update("removed", true).Error)
			case "directory_failure":
				settings.err, failure = injected, true
			case "blocks_failure", "friends_failure":
				failure = true
				table := "user_blocks"
				if change == "friends_failure" {
					table = "user_friendships"
				}
				must(t, s.db.Callback().Query().Before("gorm:query").Register("target-policy-failure", func(tx *gorm.DB) {
					if tx.Statement.Table == table {
						tx.AddError(injected)
					}
				}))
			}
			err = s.reconcile(t.Context(), room.ID)
			if change == "blocks_failure" || change == "friends_failure" {
				must(t, s.db.Callback().Query().Remove("target-policy-failure"))
			}
			if failure {
				if !errors.Is(err, injected) {
					t.Fatalf("lookup error=%v", err)
				}
			} else {
				must(t, err)
			}
			must(t, s.db.First(&connection, "id=?", connection.ID).Error)
			if failure {
				if connection.Status != "connected" {
					t.Fatal("lookup failure disconnected a valid guest")
				}
			} else if connection.Status != "left" || connection.LeftReason != "permission_revoked" {
				t.Fatalf("revoked private grant retained connection: %+v", connection)
			}
			var remaining int64
			must(t, s.db.Model(&store.RTCConnection{}).Where("session_id=? AND user_id=? AND status='connected'", v.ID, host.UserID).Count(&remaining).Error)
			if remaining != 1 {
				t.Fatal("guest revocation affected the host")
			}
			if !failure {
				f.mu.Lock()
				for _, remote := range f.rooms[room.Name].Participants {
					if remote.Identity == connection.Identity {
						t.Error("revoked guest retained media identity")
					}
				}
				f.mu.Unlock()
			}
		})
	}
}
