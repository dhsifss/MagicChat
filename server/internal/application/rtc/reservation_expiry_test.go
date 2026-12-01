package rtc

import (
	"testing"
	"time"

	"app/internal/store"
	"gorm.io/gorm"
)

func TestUnconnectedCreatorReservationExpiresWhileMeetingRemainsActive(t *testing.T) {
	for _, cleanup := range []string{"deadline_worker", "reconcile"} {
		t.Run(cleanup, func(t *testing.T) {
			s, f, actors, cid := setup(t, "group")
			v := create(t, s, actors[0], cid, "audio")
			reconcile(t, s, v.ID)
			connected := connectMember(t, s, f, actors[1], v.ID)
			var session store.RTCSession
			must(t, s.db.First(&session, "id = ?", v.ID).Error)
			if session.Status != "active" || session.Deadline != nil {
				t.Fatalf("meeting not active: %+v", session)
			}
			var reserved store.RTCUserLease
			must(t, s.db.First(&reserved, "user_id = ?", actors[0].UserID).Error)
			if reserved.ConnectionID != "" {
				t.Fatal("creator acquired a connection")
			}
			other := additionalGroup(t, s, actors[0])
			_, err := s.Mutate(t.Context(), actors[0], "create", "", "", key(), Command{ConversationID: other, MediaMode: "audio"})
			if _, code := ErrorInfo(err); code != "busy" {
				t.Fatalf("unexpired creator reservation not retained: %v", err)
			}
			// Repeated same-session reservations do not extend the original lifetime.
			original := reserved.UpdatedAt
			must(t, s.transaction(t.Context(), func(tx *gorm.DB) error { return s.reserve(tx, actors[0].UserID, v.ID) }))
			must(t, s.db.First(&reserved, "user_id = ?", actors[0].UserID).Error)
			if !reserved.UpdatedAt.Equal(original) {
				t.Fatal("reservation lifetime extended")
			}
			old := time.Now().UTC().Add(-reservationLifetime - time.Second)
			must(t, s.db.Model(&store.RTCUserLease{}).Where("user_id = ?", actors[0].UserID).Update("updated_at", old).Error)
			// Connected and quarantined seats must retain ownership even with old timestamps.
			must(t, s.db.Model(&store.RTCUserLease{}).Where("user_id = ?", actors[1].UserID).Update("updated_at", old).Error)
			if cleanup == "deadline_worker" {
				must(t, s.expireDue(t.Context(), time.Now().UTC()))
			} else {
				reconcile(t, s, v.ID)
			}
			var count int64
			must(t, s.db.Model(&store.RTCUserLease{}).Where("user_id = ?", actors[0].UserID).Count(&count).Error)
			if count != 0 {
				t.Fatal("abandoned creator reservation survived expiry")
			}
			var live store.RTCUserLease
			must(t, s.db.First(&live, "user_id = ?", actors[1].UserID).Error)
			if live.ConnectionID != connected.ID {
				t.Fatal("active participant lost ownership")
			}
			must(t, s.db.First(&session, "id = ?", v.ID).Error)
			if session.Status != "active" {
				t.Fatal("reservation expiry ended active meeting")
			}
			// Reclaimed deployment seat can be consumed by a new call.
			s.cfg.MaxSeats = 2
			create(t, s, actors[0], other, "audio")
		})
	}
}

func TestReservationExpiryRetainsAllocatedAndQuarantinedSeats(t *testing.T) {
	s, f, actors, cid := setup(t, "group")
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	connectMember(t, s, f, actors[1], v.ID)
	fresh := time.Now().UTC().Add(-reservationLifetime + time.Minute)
	must(t, s.db.Model(&store.RTCUserLease{}).Where("user_id = ?", actors[0].UserID).Update("updated_at", fresh).Error)
	joining := join(t, s, actors[2], v.ID)
	old := time.Now().UTC().Add(-reservationLifetime - time.Second)
	must(t, s.db.Model(&store.RTCUserLease{}).Where("user_id = ?", actors[2].UserID).Update("updated_at", old).Error)
	must(t, s.db.Create(&store.RTCUserLease{UserID: actors[3].UserID, SessionID: v.ID, ConnectionID: "cleanup-pending", Status: "quarantined", UpdatedAt: old}).Error)
	must(t, s.expireDue(t.Context(), time.Now().UTC()))
	for _, user := range []string{actors[0].UserID, actors[2].UserID, actors[3].UserID} {
		var lease store.RTCUserLease
		must(t, s.db.First(&lease, "user_id = ?", user).Error)
		if user == actors[2].UserID && lease.ConnectionID != joining.ConnectionID {
			t.Fatal("joining lease removed")
		}
	}
}

func TestExpiredCreatorCanJoinOriginalMeetingWithNewReservation(t *testing.T) {
	s, f, actors, cid := setup(t, "group")
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	connectMember(t, s, f, actors[1], v.ID)
	old := time.Now().UTC().Add(-reservationLifetime - time.Second)
	must(t, s.db.Model(&store.RTCUserLease{}).Where("user_id = ?", actors[0].UserID).Update("updated_at", old).Error)
	must(t, s.expireDue(t.Context(), time.Now().UTC()))
	creator := connectMember(t, s, f, actors[0], v.ID)
	var lease store.RTCUserLease
	must(t, s.db.First(&lease, "user_id = ?", actors[0].UserID).Error)
	if lease.Status != "active" || lease.ConnectionID != creator.ID {
		t.Fatal("creator could not reclaim an available seat")
	}
}
