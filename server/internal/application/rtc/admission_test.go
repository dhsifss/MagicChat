package rtc

import (
	"context"
	"testing"
	"time"

	"app/internal/application/directmessagepolicy"
	"app/internal/store"
	"gorm.io/gorm"
)

func monitorAdmission(t *testing.T, kind string) (*Service, []Actor, store.RTCConnection, Admission) {
	t.Helper()
	s, _, actors, cid := setup(t, kind)
	s.direct = directmessagepolicy.New(nil)
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	if kind == "direct" {
		snapshot, err := s.Snapshot(t.Context(), actors[1], v.ID)
		must(t, err)
		_, err = s.Mutate(t.Context(), actors[1], "accept", snapshot.Invitations[0].ID, "", key(), Command{})
		must(t, err)
	}
	j := join(t, s, actors[0], v.ID)
	a, err := s.Admit(t.Context(), j.Token, "", false, false)
	must(t, err)
	var c store.RTCConnection
	must(t, s.db.First(&c, "id = ?", j.ConnectionID).Error)
	// A connected transport outlives its initial credential and admission window.
	c.Status, c.SID = "connected", "PA_monitor"
	c.JoinDeadline = time.Now().UTC().Add(-time.Minute)
	c.CredentialExpiresAt = c.JoinDeadline
	a.Deadline = c.JoinDeadline
	must(t, s.db.Save(&c).Error)
	if !s.AdmissionValid(t.Context(), a) {
		t.Fatal("healthy connected transport rejected")
	}
	return s, actors, c, a
}

func TestAdmissionValidMeetingEligibility(t *testing.T) {
	for _, tc := range []struct {
		name   string
		valid  bool
		change func(*gorm.DB, store.RTCConnection, []Actor) error
	}{
		{name: "connected after credential expiry", valid: true},
		{name: "audio restrictions preserve signaling", valid: true, change: func(db *gorm.DB, c store.RTCConnection, _ []Actor) error {
			return db.Model(&store.RTCParticipant{}).Where("session_id = ? AND user_id = ?", c.SessionID, c.UserID).Updates(map[string]any{"audio_blocked": true, "microphone_blocked": true}).Error
		}},
		{name: "removed participant", change: func(db *gorm.DB, c store.RTCConnection, _ []Actor) error {
			return db.Model(&store.RTCParticipant{}).Where("session_id = ? AND user_id = ?", c.SessionID, c.UserID).Update("removed", true).Error
		}},
		{name: "disabled account", change: func(db *gorm.DB, c store.RTCConnection, _ []Actor) error {
			return db.Model(&store.User{}).Where("id = ?", c.UserID).Update("status", "disabled").Error
		}},
		{name: "expired login", change: func(db *gorm.DB, c store.RTCConnection, _ []Actor) error {
			return db.Model(&store.UserSession{}).Where("id = ?", c.LoginSessionID).Update("expires_at", time.Now().UTC().Add(-time.Second)).Error
		}},
		{name: "deleted login", change: func(db *gorm.DB, c store.RTCConnection, _ []Actor) error {
			return db.Delete(&store.UserSession{}, "id = ?", c.LoginSessionID).Error
		}},
		{name: "login belongs to another account", change: func(db *gorm.DB, c store.RTCConnection, actors []Actor) error {
			return db.Model(&store.UserSession{}).Where("id = ?", c.LoginSessionID).Update("user_id", actors[1].UserID).Error
		}},
		{name: "left group", change: func(db *gorm.DB, c store.RTCConnection, _ []Actor) error {
			return db.Model(&store.ConversationMember{}).Where("member_id = ?", c.UserID).Update("left_at", time.Now().UTC()).Error
		}},
		{name: "app membership is insufficient", change: func(db *gorm.DB, c store.RTCConnection, _ []Actor) error {
			return db.Model(&store.ConversationMember{}).Where("member_id = ?", c.UserID).Update("member_type", "app").Error
		}},
		{name: "dissolved conversation", change: func(db *gorm.DB, c store.RTCConnection, _ []Actor) error {
			return db.Model(&store.Conversation{}).Where("id = (SELECT conversation_id FROM rtc_sessions WHERE id = ?)", c.SessionID).Update("status", store.ConversationStatusDissolved).Error
		}},
		{name: "topic conversation", change: func(db *gorm.DB, c store.RTCConnection, _ []Actor) error {
			return db.Model(&store.Conversation{}).Where("id = (SELECT conversation_id FROM rtc_sessions WHERE id = ?)", c.SessionID).Update("kind", "topic").Error
		}},
		{name: "ended session", change: func(db *gorm.DB, c store.RTCConnection, _ []Actor) error {
			return db.Model(&store.RTCSession{}).Where("id = ?", c.SessionID).Update("status", "ended").Error
		}},
		{name: "left connection", change: func(db *gorm.DB, c store.RTCConnection, _ []Actor) error {
			return db.Model(&store.RTCConnection{}).Where("id = ?", c.ID).Update("status", "left").Error
		}},
		{name: "initial admission expired before SID binding", change: func(db *gorm.DB, c store.RTCConnection, _ []Actor) error {
			return db.Model(&store.RTCConnection{}).Where("id = ?", c.ID).Update("sid", "").Error
		}},
		{name: "recovery expired", change: func(db *gorm.DB, c store.RTCConnection, _ []Actor) error {
			return db.Model(&store.RTCConnection{}).Where("id = ?", c.ID).Updates(map[string]any{"status": "recovering", "recovery_deadline": time.Now().UTC().Add(-time.Second)}).Error
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, actors, c, a := monitorAdmission(t, "group")
			if tc.change != nil {
				must(t, tc.change(s.db, c, actors))
			}
			if got := s.AdmissionValid(t.Context(), a); got != tc.valid {
				t.Fatalf("AdmissionValid = %v, want %v", got, tc.valid)
			}
		})
	}
}

func TestAdmissionValidMeetingUsesOneQueryAndRejectsCancelledCheck(t *testing.T) {
	s, _, _, a := monitorAdmission(t, "group")
	queries := 0
	const callback = "rtc-monitor-query-count"
	must(t, s.db.Callback().Query().Before("gorm:query").Register(callback, func(*gorm.DB) { queries++ }))
	t.Cleanup(func() { _ = s.db.Callback().Query().Remove(callback) })
	if !s.AdmissionValid(t.Context(), a) || queries != 1 {
		t.Fatalf("healthy meeting monitor queries = %d, want one", queries)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if s.AdmissionValid(ctx, a) {
		t.Fatal("cancelled database check accepted")
	}
}

func TestAdmissionValidCallChecksOtherMember(t *testing.T) {
	s, actors, _, a := monitorAdmission(t, "direct")
	must(t, s.db.Model(&store.User{}).Where("id = ?", actors[1].UserID).Update("status", "disabled").Error)
	if s.AdmissionValid(t.Context(), a) {
		t.Fatal("call remained authorized after peer account was disabled")
	}
}

func TestAdmissionValidCallChecksCurrentBlockPolicy(t *testing.T) {
	s, actors, _, a := monitorAdmission(t, "direct")
	must(t, s.db.Create(&store.UserBlock{BlockerUserID: actors[1].UserID, BlockedUserID: actors[0].UserID, CreatedAt: time.Now().UTC()}).Error)
	if s.AdmissionValid(t.Context(), a) {
		t.Fatal("call remained authorized after the peer blocked the caller")
	}
}
