package rtc

import (
	"app/internal/store"
	"fmt"
	"slices"
	"testing"
	"time"
)

func TestMeetingSurvivesCreatorDisablementWithIndependentSuccessorGrants(t *testing.T) {
	for _, standalone := range []bool{false, true} {
		for _, kind := range []string{"group", "user"} {
			for _, handedOver := range []bool{false, true} {
				t.Run(fmt.Sprintf("shared=%t/%s/handed_over=%t", standalone, kind, handedOver), func(t *testing.T) {
					s, f, actors, origin := setup(t, "group")
					creator, successor, oldGuest, guest := actors[0], actors[1], actors[2], actors[3]
					must(t, s.db.Where("conversation_id=? AND member_id IN ?", origin, []string{oldGuest.UserID, guest.UserID}).Delete(&store.ConversationMember{}).Error)
					var v Snapshot
					if standalone {
						result, err := s.Mutate(t.Context(), creator, "create", "", "", key(), Command{MediaMode: "audio", Targets: []store.RTCTarget{{Type: "group", ID: origin}}})
						must(t, err)
						v = result.(Snapshot)
					} else {
						v = create(t, s, creator, origin, "audio")
					}
					reconcile(t, s, v.ID)
					creatorConnection := connectMember(t, s, f, creator, v.ID)
					successorConnection := connectMember(t, s, f, successor, v.ID)
					view, err := s.Snapshot(t.Context(), creator, v.ID)
					must(t, err)
					role := "cohost"
					_, err = s.Mutate(t.Context(), creator, "participant", v.ID, successor.UserID, key(), Command{ExpectedVersion: view.Version, Role: &role})
					must(t, err)
					oldDirect := targetConversation(t, s, "direct", creator, oldGuest)
					_, err = s.Mutate(t.Context(), creator, "invite", v.ID, "", key(), Command{Targets: []store.RTCTarget{{Type: "user", ID: oldGuest.UserID, ConversationID: oldDirect}}})
					must(t, err)
					oldConnection := connectMember(t, s, f, oldGuest, v.ID)
					// The successor renews their own group grant and independently
					// invites an external guest from their own destination.
					target := store.RTCTarget{Type: "group", ID: targetConversation(t, s, "group", successor, guest)}
					target.ConversationID = target.ID
					if kind == "user" {
						target = store.RTCTarget{Type: "user", ID: guest.UserID, ConversationID: targetConversation(t, s, "direct", successor, guest)}
					}
					_, err = s.Mutate(t.Context(), successor, "invite", v.ID, "", key(), Command{Targets: []store.RTCTarget{{Type: "group", ID: origin}, target}})
					must(t, err)
					guestConnection := connectMember(t, s, f, guest, v.ID)
					if handedOver {
						_, err = s.Mutate(t.Context(), creator, "leave", v.ID, "", key(), Command{})
						must(t, err)
						reconcile(t, s, v.ID)
					}
					must(t, s.db.Model(&store.User{}).Where("id=?", creator.UserID).Update("status", store.UserStatusDisabled).Error)
					view, err = s.Snapshot(t.Context(), guest, v.ID)
					must(t, err)
					if !slices.Contains(view.AllowedActions, "join") || !slices.Contains(view.ConversationIDs, target.ConversationID) {
						t.Fatalf("independent guest lost entry or authority: %+v", view)
					}
					active, err := s.Active(t.Context(), guest, "", 0)
					must(t, err)
					if len(active) != 1 || !s.AdmissionValid(t.Context(), Admission{ConnectionID: guestConnection.ID, Deadline: time.Now().UTC().Add(time.Minute)}) {
						t.Fatal("independent guest lost meeting discovery or admission")
					}
					if _, err = s.Snapshot(t.Context(), oldGuest, v.ID); err == nil || s.AdmissionValid(t.Context(), Admission{ConnectionID: oldConnection.ID, Deadline: time.Now().UTC().Add(time.Minute)}) {
						t.Fatal("disabled creator's private grant retained access")
					}
					reconcile(t, s, v.ID)
					var session store.RTCSession
					must(t, s.db.First(&session, "id=?", v.ID).Error)
					if session.Status != "active" || session.CreatedBy != creator.UserID {
						t.Fatalf("creator disablement changed the shared meeting: %+v", session)
					}
					view, err = s.Snapshot(t.Context(), successor, v.ID)
					must(t, err)
					if !slices.Contains(view.AllowedActions, "manage") || !slices.ContainsFunc(view.Participants, func(p store.RTCParticipant) bool { return p.UserID == successor.UserID && p.Role == "host" }) {
						t.Fatal("successor lost hosting authority")
					}
					for _, connection := range []store.RTCConnection{successorConnection, guestConnection, oldConnection, creatorConnection} {
						var current store.RTCConnection
						must(t, s.db.First(&current, "id=?", connection.ID).Error)
						valid := connection.UserID == successor.UserID || connection.UserID == guest.UserID
						if valid && current.Status != "connected" {
							t.Fatalf("independent participant disconnected: %+v", current)
						}
						if !valid && current.Status != "left" {
							t.Fatalf("revoked participant stayed connected: %+v", current)
						}
					}
				})
			}
		}
	}
}

func TestInitialInvitationDeadlineStartsAtRoomReadiness(t *testing.T) {
	for _, kind := range []string{"call", "group", "shared"} {
		t.Run(kind, func(t *testing.T) {
			conversationKind := "group"
			if kind == "call" {
				conversationKind = "direct"
			}
			s, _, actors, origin := setup(t, conversationKind)
			cmd := Command{MediaMode: "audio", ConversationID: origin}
			if kind == "shared" {
				cmd.ConversationID = ""
				cmd.Targets = []store.RTCTarget{{Type: "group", ID: origin}, {Type: "user", ID: actors[1].UserID, ConversationID: targetConversation(t, s, "direct", actors[0], actors[1])}}
			} else if kind == "group" {
				cmd.UserIDs = []string{actors[1].UserID}
			}
			requestKey := key()
			result, err := s.Mutate(t.Context(), actors[0], "create", "", "", requestKey, cmd)
			must(t, err)
			v := result.(Snapshot)
			var invitation store.RTCInvitation
			must(t, s.db.First(&invitation, "session_id=?", v.ID).Error)
			created := time.Now().UTC().Add(-8 * time.Second)
			must(t, s.db.Model(&store.RTCSession{}).Where("id=?", v.ID).Updates(map[string]any{"created_at": created, "deadline": created.Add(10 * time.Second)}).Error)
			must(t, s.db.Model(&store.RTCInvitation{}).Where("id=?", invitation.ID).Update("expires_at", created.Add(30*time.Second)).Error)
			var notifications int64
			must(t, s.db.Model(&store.RTCNotification{}).Where("session_id=?", v.ID).Count(&notifications).Error)
			if notifications != 0 {
				t.Fatal("invitation was notified before room readiness")
			}
			before := time.Now().UTC()
			reconcile(t, s, v.ID)
			after := time.Now().UTC()
			var ready store.RTCInvitation
			must(t, s.db.First(&ready, "id=?", invitation.ID).Error)
			if ready.Status != "pending" || ready.ExpiresAt.Before(before.Add(30*time.Second)) || ready.ExpiresAt.After(after.Add(30*time.Second)) {
				t.Fatalf("initial invitation did not receive its full ringing window: %+v", ready)
			}
			var notification store.RTCNotification
			must(t, s.db.First(&notification, "invitation_id=? AND event='rtc.invitation.created'", ready.ID).Error)
			if !notification.ExpiresAt.Equal(ready.ExpiresAt) {
				t.Fatal("notification deadline differs from invitation deadline")
			}
			reconcile(t, s, v.ID)
			_, err = s.Mutate(t.Context(), actors[0], "create", "", "", requestKey, cmd)
			must(t, err)
			var retried store.RTCInvitation
			must(t, s.db.First(&retried, "id=?", ready.ID).Error)
			if !retried.ExpiresAt.Equal(ready.ExpiresAt) {
				t.Fatal("reconciliation or creation replay extended the initial invitation")
			}
		})
	}
}
