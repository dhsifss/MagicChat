package rtc

import (
	"app/internal/store"
	"errors"
	"math"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

func (s *Service) limitRequest(tx *gorm.DB, a Actor, op, id, scope, key, digest string, cmd Command) (*store.RTCRequestPermit, error) {
	category := op
	minute, burst, cost := 0, 0, 1
	switch op {
	case "create":
		minute, burst = s.cfg.CreatePerMinute, s.cfg.CreateBurst
	case "invite":
		minute, burst = s.cfg.InvitePerMinute, s.cfg.InviteBurst
	case "join", "takeover":
		category = "join"
		minute, burst = s.cfg.JoinPerMinute, s.cfg.JoinBurst
	default:
		return nil, nil
	}
	var permit store.RTCRequestPermit
	err := tx.First(&permit, "scope = ? AND key = ?", scope, key).Error
	if err == nil {
		if permit.Digest != digest {
			return nil, fail("idempotency_conflict", 409)
		}
		if permit.RejectedCode != "" {
			return nil, fail(permit.RejectedCode, permit.RejectedStatus)
		}
		return &permit, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	if op == "create" {
		if cmd.MediaMode != "audio" && cmd.MediaMode != "video" {
			return nil, fail("invalid_media_mode", 400)
		}
		if len(cmd.Targets) > 0 {
			if _, err := s.validateTargets(tx, a, cmd); err != nil {
				return nil, err
			}
		} else if _, _, err := s.member(tx, cmd.ConversationID, a.UserID); err != nil {
			return nil, err
		}
	} else {
		var session store.RTCSession
		if err := tx.First(&session, "id = ?", id).Error; err != nil {
			return nil, err
		}
		if err := s.eligible(tx, session, a.UserID); err != nil {
			return nil, err
		}
		if session.Status == "ended" {
			return nil, fail("session_ended", 409)
		}
		if op == "invite" {
			if session.Kind != "meeting" || !s.manager(tx, session, a.UserID) {
				return nil, fail("forbidden", 403)
			}
			if len(cmd.Targets) > 0 {
				cmd.MediaMode = session.MediaMode
				targets, err := s.validateTargets(tx, a, cmd)
				if err != nil {
					return nil, err
				}
				cost = len(targets)
			} else {
				targets, err := s.invitationTargets(tx, a, id, cmd.UserIDs)
				if err != nil {
					return nil, err
				}
				cost = len(targets)
				if cost == 0 {
					return nil, nil
				}
			}
		} else {
			if cmd.Intent != "" && cmd.Intent != "initial" && cmd.Intent != "rejoin" {
				return nil, fail("invalid_intent", 400)
			}
			var previous store.RTCConnection
			err := tx.Where("session_id = ? AND user_id = ?", id, a.UserID).Order("generation DESC").First(&previous).Error
			if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, err
			}
			// Credential retrieval and completion of an accepted replacement
			// belong to the same bounded connection attempt.
			if previous.ID != "" && previous.LoginSessionID == a.LoginSessionID && previous.DeviceID == a.DeviceID &&
				((op == "join" && cmd.Intent != "rejoin" && previous.Status != "left") || previous.LeftReason == "superseded") {
				return nil, nil
			}
		}
	}
	now := time.Now().UTC()
	wait := 0
	for _, window := range []struct {
		duration time.Duration
		limit    int
	}{{time.Minute, minute}, {10 * time.Second, burst}} {
		var entries []store.RTCRequestPermit
		if err := tx.Select("cost,created_at").Where("user_id = ? AND category = ? AND created_at > ?", a.UserID, category, now.Add(-window.duration)).Order("created_at ASC").Find(&entries).Error; err != nil {
			return nil, err
		}
		used := 0
		for _, entry := range entries {
			used += entry.Cost
		}
		needed := used + cost - window.limit
		if needed <= 0 {
			continue
		}
		if cost > window.limit {
			wait = max(wait, int(window.duration.Seconds()))
			continue
		}
		for _, entry := range entries {
			needed -= entry.Cost
			if needed <= 0 {
				wait = max(wait, max(1, int(math.Ceil(entry.CreatedAt.Add(window.duration).Sub(now).Seconds()))))
				break
			}
		}
	}
	if wait > 0 {
		s.control.rejected("request_" + category)
		return nil, &Error{Code: "rate_limited", Status: 429, RetryAfter: wait}
	}
	permit = store.RTCRequestPermit{Scope: scope, Key: key, Digest: digest, UserID: a.UserID, Category: category, Cost: cost, CreatedAt: now}
	if err := tx.Create(&permit).Error; err != nil {
		return nil, err
	}
	return &permit, nil
}

// Pending invitations keep their UUID and absolute deadline when selected again.
func (s *Service) invitationTargets(tx *gorm.DB, a Actor, session string, ids []string) ([]string, error) {
	if len(ids) == 0 || len(ids) > MaxMeetingParticipants-1 {
		return nil, fail("invalid_request", 400)
	}
	seen := map[string]bool{}
	targets := []string{}
	for _, id := range ids {
		parsed, err := uuid.Parse(id)
		if err != nil {
			return nil, fail("invalid_request", 400)
		}
		id = parsed.String()
		if id == a.UserID || seen[id] {
			continue
		}
		seen[id] = true
		var n int64
		if err := tx.Model(&store.RTCInvitation{}).Where("session_id = ? AND user_id = ? AND status = 'pending' AND expires_at > ?", session, id, time.Now().UTC()).Count(&n).Error; err != nil {
			return nil, err
		}
		if n == 0 {
			targets = append(targets, id)
		}
	}
	if len(seen) == 0 {
		return nil, fail("invalid_request", 400)
	}
	return targets, nil
}
