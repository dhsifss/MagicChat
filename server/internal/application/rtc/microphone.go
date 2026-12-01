package rtc

import (
	"app/internal/store"
	"errors"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

func clearMicrophoneRequest(p *store.RTCParticipant) {
	p.MicrophoneRequestID = ""
	p.MicrophoneRequestedBy = ""
	p.MicrophoneRequestExpiresAt = nil
	p.MicrophoneRequestConnectionID = ""
}

// A request is a prompt for one connected device, never a media permission grant.
func (s *Service) microphoneRequest(tx *gorm.DB, a Actor, v store.RTCSession, target string, cmd Command, respond bool) error {
	if v.Kind != "meeting" {
		return fail("forbidden", 403)
	}
	if respond {
		target = a.UserID
	} else if !s.manager(tx, v, a.UserID) || target == a.UserID {
		return fail("forbidden", 403)
	}
	if err := s.eligible(tx, v, target); err != nil {
		return err
	}
	var p store.RTCParticipant
	if err := tx.First(&p, "session_id = ? AND user_id = ?", v.ID, target).Error; err != nil {
		return err
	}
	now := time.Now().UTC()
	if respond {
		if cmd.Accepted == nil || cmd.MicrophoneRequestID == "" {
			return fail("invalid_request", 400)
		}
		if cmd.MicrophoneRequestID != p.MicrophoneRequestID || p.MicrophoneRequestConnectionID == "" || p.MicrophoneRequestExpiresAt == nil || !p.MicrophoneRequestExpiresAt.After(now) {
			return fail("microphone_request_expired", 409)
		}
	}
	var c store.RTCConnection
	q := tx.Where("session_id = ? AND user_id = ? AND status = 'connected' AND recovery_deadline IS NULL", v.ID, target)
	if respond {
		q = q.Where("id = ? AND login_session_id = ? AND device_id = ?", p.MicrophoneRequestConnectionID, a.LoginSessionID, a.DeviceID)
	}
	if err := q.First(&c).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return fail("microphone_request_unavailable", 409)
		}
		return err
	}
	if err := s.loginValid(tx, c); err != nil {
		return err
	}
	if respond {
		if *cmd.Accepted && (p.AudioBlocked || p.MicrophoneBlocked || !s.manager(tx, v, p.MicrophoneRequestedBy) || s.eligible(tx, v, p.MicrophoneRequestedBy) != nil) {
			return fail("microphone_request_unavailable", 409)
		}
		clearMicrophoneRequest(&p)
	} else {
		if cmd.ExpectedVersion == 0 {
			return fail("expected_version_required", 400)
		}
		if p.AudioBlocked || p.MicrophoneBlocked {
			return fail("microphone_request_unavailable", 409)
		}
		// Repeated clicks while a prompt is pending do not renew its deadline.
		if p.MicrophoneRequestExpiresAt != nil && p.MicrophoneRequestExpiresAt.After(now) {
			return fail("microphone_request_pending", 409)
		}
		expires := now.Add(30 * time.Second)
		p.MicrophoneRequestID = uuid.NewString()
		p.MicrophoneRequestedBy = a.UserID
		p.MicrophoneRequestConnectionID = c.ID
		p.MicrophoneRequestExpiresAt = &expires
	}
	return tx.Save(&p).Error
}
