package rtc

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"app/internal/store"
)

func TestExpandedMeetingRosterRespectsOriginalGroupAccess(t *testing.T) {
	for _, destination := range []string{"user", "group", "former-member"} {
		t.Run(destination, func(t *testing.T) {
			s, f, actors, group := setup(t, "group")
			guest := actors[3]
			if destination != "former-member" {
				must(t, s.db.Where("conversation_id=? AND member_id=?", group, guest.UserID).Delete(&store.ConversationMember{}).Error)
			}
			must(t, s.db.Model(&store.User{}).Where("id=?", actors[2].UserID).Updates(map[string]any{"name": "Private roster member", "avatar": "/private-roster-avatar.webp"}).Error)
			v := create(t, s, actors[0], group, "audio")
			reconcile(t, s, v.ID)
			connectMember(t, s, f, actors[1], v.ID)
			var target store.RTCTarget
			if destination == "group" {
				target = store.RTCTarget{Type: "group", ID: targetConversation(t, s, "group", actors[0], guest)}
			} else {
				target = store.RTCTarget{Type: "user", ID: guest.UserID, ConversationID: targetConversation(t, s, "direct", actors[0], guest)}
			}
			_, err := s.Mutate(t.Context(), actors[0], "invite", v.ID, "", key(), Command{Targets: []store.RTCTarget{target}})
			must(t, err)
			if destination == "former-member" {
				must(t, s.db.Where("conversation_id=? AND member_id=?", group, guest.UserID).Delete(&store.ConversationMember{}).Error)
			}
			view, err := s.Snapshot(t.Context(), guest, v.ID)
			must(t, err)
			active, err := s.Active(t.Context(), guest, "", 0)
			must(t, err)
			if len(active) != 1 {
				t.Fatalf("active=%d", len(active))
			}
			for _, snapshot := range []Snapshot{view, active[0]} {
				if slices.ContainsFunc(snapshot.Members, func(m Member) bool { return m.UserID == actors[2].UserID }) {
					t.Fatalf("external viewer received an uninvited group member: %+v", snapshot.Members)
				}
				if !slices.ContainsFunc(snapshot.Members, func(m Member) bool { return m.UserID == actors[1].UserID }) {
					t.Fatal("meeting participant name is missing")
				}
				body, err := json.Marshal(snapshot)
				must(t, err)
				if strings.Contains(string(body), "Private roster member") || strings.Contains(string(body), "/private-roster-avatar.webp") {
					t.Fatal("private roster details escaped through snapshot serialization")
				}
			}
			owner, err := s.Snapshot(t.Context(), actors[0], v.ID)
			must(t, err)
			if !slices.ContainsFunc(owner.Members, func(m Member) bool { return m.UserID == actors[2].UserID }) {
				t.Fatal("original group member lost their permitted roster")
			}
		})
	}
}

func TestExpandedMeetingSurvivesOriginalGroupDissolution(t *testing.T) {
	s, f, actors, group := setup(t, "group")
	v := create(t, s, actors[0], group, "video")
	reconcile(t, s, v.ID)
	originalOnly := connectMember(t, s, f, actors[2], v.ID)
	added := targetConversation(t, s, "group", actors[0], actors[1])
	_, err := s.Mutate(t.Context(), actors[0], "invite", v.ID, "", key(), Command{Targets: []store.RTCTarget{{Type: "group", ID: added}}})
	must(t, err)
	host := connectMember(t, s, f, actors[0], v.ID)
	guest := connectMember(t, s, f, actors[1], v.ID)
	must(t, s.db.Model(&store.Conversation{}).Where("id=?", group).Update("status", store.ConversationStatusDissolved).Error)
	reconcile(t, s, v.ID)
	var session store.RTCSession
	must(t, s.db.First(&session, "id=?", v.ID).Error)
	if session.Status == "ended" {
		t.Fatalf("expanded meeting ended: %s", session.EndReason)
	}
	for i, connection := range []store.RTCConnection{host, guest} {
		var current store.RTCConnection
		must(t, s.db.First(&current, "id=?", connection.ID).Error)
		if current.Status == "left" {
			t.Fatalf("authorized member disconnected: %s", current.LeftReason)
		}
		if !s.AdmissionValid(t.Context(), Admission{ConnectionID: current.ID, Deadline: time.Now().Add(time.Minute)}) {
			t.Fatal("active added destination lost admission")
		}
		view, err := s.Snapshot(t.Context(), actors[i], v.ID)
		must(t, err)
		if slices.Contains(view.ConversationIDs, group) {
			t.Fatal("dissolved destination remained visible")
		}
	}
	var revoked store.RTCConnection
	must(t, s.db.First(&revoked, "id=?", originalOnly.ID).Error)
	if revoked.Status != "left" || revoked.LeftReason != "permission_revoked" {
		t.Fatalf("original-only member retained access: %+v", revoked)
	}
	if _, err = s.Snapshot(t.Context(), actors[2], v.ID); err == nil {
		t.Fatal("original-only member can still read the meeting")
	}
}

func TestOrdinaryMeetingStillEndsWhenItsOnlyGroupDissolves(t *testing.T) {
	s, _, actors, group := setup(t, "group")
	v := create(t, s, actors[0], group, "audio")
	reconcile(t, s, v.ID)
	must(t, s.db.Model(&store.Conversation{}).Where("id=?", group).Update("status", store.ConversationStatusDissolved).Error)
	reconcile(t, s, v.ID)
	var session store.RTCSession
	must(t, s.db.First(&session, "id=?", v.ID).Error)
	if session.Status != "ended" || session.EndReason != "permission_revoked" {
		t.Fatalf("session=%+v", session)
	}
}
