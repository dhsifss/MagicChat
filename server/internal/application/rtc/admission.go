package rtc

import (
	"app/internal/store"
	"context"
	"errors"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"time"
)

type Admission struct {
	ID, ConnectionID string
	Deadline         time.Time
	Recovery         bool
}

// Read current authority without caching. Callers may select a single connection
// or all connections in a meeting using the same eligibility rules.
func eligibleConnectionQuery(db *gorm.DB, now time.Time) *gorm.DB {
	return db.Table("rtc_connections AS c").
		Joins("JOIN rtc_sessions s ON s.id = c.session_id").
		Joins("JOIN conversations v ON v.id = s.conversation_id AND v.status = ? AND v.kind IN ?", store.ConversationStatusActive, []string{"direct", "group"}).
		Joins("JOIN conversation_members m ON m.conversation_id = v.id AND m.member_type = ? AND m.member_id = c.user_id AND m.left_at IS NULL", store.ConversationMemberTypeUser).
		Joins("JOIN users u ON u.id = c.user_id AND u.status = ?", store.UserStatusActive).
		Joins("JOIN user_sessions l ON l.id = c.login_session_id AND l.user_id = c.user_id AND l.expires_at > ?", now).
		Where("c.status <> 'left' AND s.status <> 'ended'").
		Where("NOT EXISTS (SELECT 1 FROM rtc_participants p WHERE p.session_id = c.session_id AND p.user_id = c.user_id AND p.removed = ?)", true)
}

func (s *Service) Admit(ctx context.Context, token, sid string, recovery, validate bool) (Admission, error) {
	identity, roomName, e := s.rooms.Verify(token)
	if e != nil {
		return Admission{}, fail("invalid_token", 401)
	}
	var admission Admission
	e = s.transaction(ctx, func(tx *gorm.DB) error {
		var room store.RTCRoom
		if e := tx.First(&room, "name = ? AND status = 'ready'", roomName).Error; e != nil {
			return fail("forbidden", 403)
		}
		var v store.RTCSession
		if e := tx.First(&v, "id = ?", room.SessionID).Error; e != nil {
			return e
		}
		if v.Status != "connecting" && v.Status != "active" && v.Status != "open" {
			return fail("forbidden", 403)
		}
		var c store.RTCConnection
		if e := tx.First(&c, "identity = ? AND room_id = ? AND status <> 'left'", identity, room.ID).Error; e != nil {
			return fail("forbidden", 403)
		}
		if e := s.eligible(tx, v, c.UserID); e != nil {
			return e
		}
		if e := s.loginValid(tx, c); e != nil {
			return e
		}
		if e := s.expire(tx, &v); e != nil {
			return e
		}
		if e := tx.First(&c, "id = ?", c.ID).Error; e != nil {
			return e
		}
		if c.Status == "left" || v.Status == "ended" {
			return fail("forbidden", 403)
		}
		now := time.Now().UTC()
		d := now.Add(10 * time.Second)
		if recovery {
			if sid == "" || c.SID != sid {
				return fail("full_reconnect_required", 404)
			}
			if c.RecoveryDeadline != nil && c.RecoveryDeadline.Before(d) {
				d = *c.RecoveryDeadline
			}
		} else {
			if c.SID != "" || hash([]byte(token)) != c.CredentialHash {
				return fail("forbidden", 403)
			}
			if c.JoinDeadline.Before(d) {
				d = c.JoinDeadline
			}
			if c.AdmissionDeadline != nil && c.AdmissionDeadline.After(now) {
				return fail("admission_in_progress", 503)
			}
		}
		if !d.After(now) {
			return fail("forbidden", 403)
		}
		if validate {
			admission = Admission{ConnectionID: c.ID, Deadline: d, Recovery: recovery}
			return nil
		}
		if !recovery && c.AdmissionID == "" {
			if e := s.resourceAvailable(tx, "admissions", s.cfg.MaxAdmissions, &store.RTCConnection{}, "admission_id <> '' AND sid = '' AND cleanup_status <> 'succeeded'"); e != nil {
				return e
			}
		}
		admission = Admission{ID: uuid.NewString(), ConnectionID: c.ID, Deadline: d, Recovery: recovery}
		if !recovery {
			c.AdmissionID = admission.ID
			c.AdmissionDeadline = &d
			return tx.Save(&c).Error
		}
		return nil
	})
	return admission, e
}

// Checked throughout the proxied WebSocket lifetime. Signaling health is kept
// separate from media health; losing a socket does not end a connected call.
func (s *Service) AdmissionValid(ctx context.Context, a Admission) bool {
	// One statement gives the monitor a consistent eligibility snapshot and one
	// pool checkout. Serial per-member reads can exhaust its fixed timeout under
	// load, needlessly closing otherwise healthy signaling sockets.
	var current struct {
		store.RTCConnection
		SessionKind      string
		SessionCreatedBy string
		ConversationID   string
	}
	now := time.Now().UTC()
	err := eligibleConnectionQuery(s.db.WithContext(ctx), now).
		Select("c.*, s.kind AS session_kind, s.created_by AS session_created_by, s.conversation_id").
		Where("c.id = ?", a.ConnectionID).
		Take(&current).Error
	if err != nil {
		return false
	}
	c := current.RTCConnection
	if c.SID == "" && !a.Deadline.After(now) {
		return false
	}
	if current.SessionKind == "call" {
		// Direct calls additionally enforce the other member's eligibility and
		// current friendship/block policy through the shared policy service.
		v := store.RTCSession{ID: c.SessionID, Kind: current.SessionKind, CreatedBy: current.SessionCreatedBy, ConversationID: current.ConversationID}
		if s.eligible(s.db.WithContext(ctx), v, c.UserID) != nil {
			return false
		}
	}
	if c.Status != "connected" {
		_, d := Phase(c)
		if d != nil && !d.After(now) {
			return false
		}
	}
	return true
}
func (s *Service) AdmissionClosed(ctx context.Context, a Admission) error {
	if a.Recovery {
		return nil
	}
	return s.transaction(ctx, func(tx *gorm.DB) error {
		var c store.RTCConnection
		if e := tx.First(&c, "id = ?", a.ConnectionID).Error; e != nil {
			if errors.Is(e, gorm.ErrRecordNotFound) {
				return nil
			}
			return e
		}
		if c.AdmissionID != a.ID {
			return nil
		}
		// Keep the original deadline for a transport which may still finish remotely.
		// A new initial attempt is admitted only after its fixed deadline expires.
		return nil
	})
}
