package rtc

import (
	"app/internal/store"
	"slices"
	"testing"
	"time"
)

func TestSnapshotDestinationsExcludeRevokedTargetGrants(t *testing.T) {
	for _, standalone := range []bool{false, true} {
		for _, kind := range []string{"group", "user"} {
			for _, revoked := range []string{"inviter_left", "inviter_disabled", "viewer_left", "destination_dissolved", "destination_kind_changed"} {
				t.Run(map[bool]string{false: "expanded", true: "shared"}[standalone]+"/"+kind+"/"+revoked, func(t *testing.T) {
					s, _, actors, origin := setup(t, "group")
					host, cohost, guest := actors[0], actors[1], actors[3]
					must(t, s.db.Where("conversation_id=? AND member_id=?", origin, guest.UserID).Delete(&store.ConversationMember{}).Error)
					var v Snapshot
					if standalone {
						result, err := s.Mutate(t.Context(), host, "create", "", "", key(), Command{MediaMode: "audio", Targets: []store.RTCTarget{{Type: "group", ID: origin}}})
						must(t, err)
						v = result.(Snapshot)
					} else {
						v = create(t, s, host, origin, "audio")
					}
					reconcile(t, s, v.ID)
					must(t, s.db.Create(&store.RTCParticipant{SessionID: v.ID, UserID: cohost.UserID, Role: "cohost", PermissionVersion: 1}).Error)
					valid := store.RTCTarget{Type: "user", ID: guest.UserID, ConversationID: targetConversation(t, s, "direct", host, guest)}
					invalid := store.RTCTarget{Type: "group", ID: targetConversation(t, s, "group", cohost, guest)}
					invalid.ConversationID = invalid.ID
					if kind == "user" {
						valid = store.RTCTarget{Type: "group", ID: targetConversation(t, s, "group", host, guest)}
						valid.ConversationID = valid.ID
						invalid = store.RTCTarget{Type: "user", ID: guest.UserID, ConversationID: targetConversation(t, s, "direct", cohost, guest)}
					}
					_, err := s.Mutate(t.Context(), host, "invite", v.ID, "", key(), Command{Targets: []store.RTCTarget{valid}})
					must(t, err)
					_, err = s.Mutate(t.Context(), cohost, "invite", v.ID, "", key(), Command{Targets: []store.RTCTarget{invalid}})
					must(t, err)
					before, err := s.Snapshot(t.Context(), guest, v.ID)
					must(t, err)
					if len(before.ConversationIDs) != 2 || !slices.Contains(before.ConversationIDs, invalid.ConversationID) {
						t.Fatalf("valid grant missing before revocation: %v", before.ConversationIDs)
					}
					switch revoked {
					case "inviter_left", "viewer_left":
						user := cohost.UserID
						if revoked == "viewer_left" {
							user = guest.UserID
						}
						must(t, s.db.Model(&store.ConversationMember{}).Where("conversation_id=? AND member_id=?", invalid.ConversationID, user).Update("left_at", time.Now()).Error)
					case "inviter_disabled":
						must(t, s.db.Model(&store.User{}).Where("id=?", cohost.UserID).Update("status", store.UserStatusDisabled).Error)
					case "destination_dissolved":
						must(t, s.db.Model(&store.Conversation{}).Where("id=?", invalid.ConversationID).Update("status", "dissolved").Error)
					case "destination_kind_changed":
						changed := "direct"
						if kind == "user" {
							changed = "group"
						}
						must(t, s.db.Model(&store.Conversation{}).Where("id=?", invalid.ConversationID).Update("kind", changed).Error)
					}
					view, err := s.Snapshot(t.Context(), guest, v.ID)
					must(t, err)
					if len(view.ConversationIDs) != 1 || view.ConversationIDs[0] != valid.ConversationID || view.ConversationID != valid.ConversationID {
						t.Fatalf("snapshot advertises revoked destination: primary=%s all=%v", view.ConversationID, view.ConversationIDs)
					}
					if !slices.Contains(view.AllowedActions, "join") {
						t.Fatal("independent valid grant lost join permission")
					}
				})
			}
		}
	}
}
