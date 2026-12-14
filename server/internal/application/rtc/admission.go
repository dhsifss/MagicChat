package rtc

import (
	"app/internal/application/rtcaccess"
	"app/internal/store"
	"context"
	"errors"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"time"
)

type Admission struct {
	ID, ConnectionID, SessionID string
	Deadline                    time.Time
	Recovery                    bool
}

// Read current authority without caching. Callers may select a single connection
// or all connections in a meeting using the same eligibility rules.
func eligibleConnectionQuery(db *gorm.DB, now time.Time) *gorm.DB {
	return db.Table("rtc_connections AS c").
		Joins("JOIN rtc_sessions s ON s.id = c.session_id").
		Where(rtcaccess.Predicate("s", "c.user_id")).
		// The shared predicate already checks the live account. A second users
		// join adds planner work to every signaling check without another rule.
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
			admission = Admission{ConnectionID: c.ID, SessionID: c.SessionID, Deadline: d, Recovery: recovery}
			return nil
		}
		if !recovery && c.AdmissionID == "" {
			if e := s.resourceAvailable(tx, "admissions", s.cfg.MaxAdmissions, &store.RTCConnection{}, "admission_id <> '' AND sid = '' AND cleanup_status <> 'succeeded'"); e != nil {
				return e
			}
		}
		admission = Admission{ID: uuid.NewString(), ConnectionID: c.ID, SessionID: c.SessionID, Deadline: d, Recovery: recovery}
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
type admissionState struct {
	store.RTCConnection
	HasTargets       bool
	Targeted         bool
	SessionKind      string
	SessionCreatedBy string
	ConversationID   string
}

func (s *Service) admissionStates(ctx context.Context, ids []string) (map[string]admissionState, error) {
	var current []admissionState
	now := time.Now().UTC()
	err := eligibleConnectionQuery(s.db.WithContext(ctx), now).
		Select("c.*, s.kind AS session_kind, s.created_by AS session_created_by, s.conversation_id, s.targeted, s.has_targets").
		Where("c.id IN ?", ids).
		Find(&current).Error
	states := make(map[string]admissionState, len(current))
	for _, state := range current {
		states[state.ID] = state
	}
	if err != nil {
		return nil, err
	}
	// Reuse the room worker's bulk grant policy. Per-member direct-policy reads
	// would otherwise consume the entire batch deadline in a targeted meeting.
	bySession := make(map[string][]store.RTCConnection)
	for _, state := range current {
		if state.SessionKind == "meeting" && (state.Targeted || state.HasTargets) {
			bySession[state.SessionID] = append(bySession[state.SessionID], state.RTCConnection)
		}
	}
	for _, connections := range bySession {
		state := states[connections[0].ID]
		session := store.RTCSession{ID: state.SessionID, Kind: state.SessionKind, CreatedBy: state.SessionCreatedBy, ConversationID: state.ConversationID, Targeted: state.Targeted, HasTargets: state.HasTargets}
		eligible := make(map[string]bool, len(connections))
		for _, connection := range connections {
			eligible[connection.ID] = true
		}
		if err := s.filterTargetConnectionEligibility(s.db.WithContext(ctx), session, connections, eligible); err != nil {
			return nil, err
		}
		for id, allowed := range eligible {
			if !allowed {
				delete(states, id)
			}
		}
	}
	return states, err
}

func (s *Service) AdmissionValid(ctx context.Context, a Admission) bool {
	states, err := s.admissionStates(ctx, []string{a.ConnectionID})
	if err != nil {
		return false
	}
	current, ok := states[a.ConnectionID]
	return ok && s.admissionStateValid(ctx, a, current)
}

func (s *Service) admissionStateValid(ctx context.Context, a Admission, current admissionState) bool {
	if ctx.Err() != nil {
		return false
	}
	now := time.Now().UTC()
	c := current.RTCConnection
	if c.SID == "" && !a.Deadline.After(now) {
		return false
	}
	if current.SessionKind == "call" {
		// Direct calls additionally enforce the other member's eligibility and
		// current friendship/block policy through the shared policy service.
		v := store.RTCSession{Targeted: current.Targeted, HasTargets: current.HasTargets, ID: c.SessionID, Kind: current.SessionKind, CreatedBy: current.SessionCreatedBy, ConversationID: current.ConversationID}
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
