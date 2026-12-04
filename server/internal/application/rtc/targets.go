package rtc

import (
	"app/internal/store"
	"errors"
	"fmt"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"time"
)

func (s *Service) validateTargets(tx *gorm.DB, a Actor, cmd Command) ([]store.RTCTarget, error) {
	if len(cmd.Targets) == 0 || len(cmd.Targets) > 50 || cmd.ConversationID != "" || len(cmd.UserIDs) > 0 {
		return nil, fail("invalid_request", 400)
	}
	seen := map[string]bool{}
	keys := map[string]bool{}
	result := []store.RTCTarget{}
	users := 0
	for _, target := range cmd.Targets {
		key := target.Type + ":" + target.ID
		if keys[key] {
			continue
		}
		keys[key] = true
		if _, err := uuid.Parse(target.ID); err != nil {
			return nil, fail("invalid_request", 400)
		}
		if target.Type == "group" {
			target.ConversationID = target.ID
		}
		if _, err := uuid.Parse(target.ConversationID); err != nil {
			return nil, fail("invalid_request", 400)
		}
		conversation, _, err := s.member(tx, target.ConversationID, a.UserID)
		if err != nil {
			return nil, err
		}
		switch target.Type {
		case "group":
			if conversation.Kind != "group" {
				return nil, fail("forbidden", 403)
			}
		case "user":
			if target.ID == a.UserID || conversation.Kind != "direct" {
				return nil, fail("forbidden", 403)
			}
			if _, _, err := s.member(tx, target.ConversationID, target.ID); err != nil {
				return nil, err
			}
			var count int64
			if err := tx.Model(&store.ConversationMember{}).Where("conversation_id=? AND member_type='user' AND left_at IS NULL", conversation.ID).Count(&count).Error; err != nil {
				return nil, err
			}
			if count != 2 {
				return nil, fail("forbidden", 403)
			}
			if err := s.direct.Require(tx, a.UserID, target.ID); err != nil {
				return nil, fail("forbidden", 403)
			}
			users++
		default:
			return nil, fail("invalid_request", 400)
		}
		if seen[target.ConversationID] {
			continue
		}
		seen[target.ConversationID] = true
		target.SessionID = ""
		target.InviterID = a.UserID
		result = append(result, target)
	}
	limit := 49
	if cmd.MediaMode == "video" {
		limit = 15
	}
	if users > limit {
		return nil, fail("capacity_reached", 409)
	}
	return result, nil
}

func (s *Service) createTargeted(tx *gorm.DB, a Actor, cmd Command) (store.RTCSession, error) {
	var session store.RTCSession
	targets, err := s.validateTargets(tx, a, cmd)
	if err != nil {
		return session, err
	}
	if cmd.MediaMode != "audio" && cmd.MediaMode != "video" {
		return session, fail("invalid_media_mode", 400)
	}
	if err = s.controlAvailable(tx); err != nil {
		return session, err
	}
	if err = s.resourceAvailable(tx, "rooms", s.cfg.MaxRooms, &store.RTCRoom{}, "status <> 'closed' OR cleanup_status <> 'succeeded'"); err != nil {
		return session, err
	}
	now := time.Now().UTC()
	deadline := now.Add(10 * time.Second)
	session = store.RTCSession{ID: uuid.NewString(), Targeted: true, Kind: "meeting", MediaMode: cmd.MediaMode, CreatedBy: a.UserID, Status: "preparing", CreatedAt: now, Deadline: &deadline}
	if err = tx.Omit("ConversationID").Create(&session).Error; err != nil {
		return session, err
	}
	for i := range targets {
		targets[i].SessionID = session.ID
	}
	if err = tx.Create(&targets).Error; err != nil {
		return session, err
	}
	if err = tx.Create(&store.RTCRoom{ID: uuid.NewString(), SessionID: session.ID, Name: "mc_" + uuid.NewString(), Status: "preparing", CleanupStatus: "none", NextAttemptAt: now}).Error; err != nil {
		return session, err
	}
	if err = tx.Create(&store.RTCParticipant{SessionID: session.ID, UserID: a.UserID, Role: "host", PermissionVersion: 1}).Error; err != nil {
		return session, err
	}
	if err = s.reserve(tx, a.UserID, session.ID); err != nil {
		return session, err
	}
	if err = s.notifyTargetUsers(tx, a, &session, targets, true); err != nil {
		return session, err
	}

	return session, emit(tx, &session, "rtc.session.updated")
}

func (s *Service) notifyTargetUsers(tx *gorm.DB, a Actor, session *store.RTCSession, targets []store.RTCTarget, charge bool) error {
	var err error
	for _, target := range targets {
		if target.Type != "user" {
			continue
		}
		if err = s.canRing(tx, a.UserID, target.ID); err != nil {
			var business *Error
			if errors.As(err, &business) && (business.Code == "recipient_unavailable" || business.Code == "forbidden") {
				continue
			}
			return err
		}
		var busy int64
		if err = tx.Model(&store.RTCUserLease{}).Where("user_id=?", target.ID).Count(&busy).Error; err != nil {
			return err
		}
		if busy > 0 {
			continue
		}
		if charge {
			if _, err = s.limitRequest(tx, a, "invite", session.ID, fmt.Sprintf("initial-target:%s:%s", session.ID, target.ID), session.ID, session.ID, Command{UserIDs: []string{target.ID}}); err != nil {
				return err
			}
		}
		if err = s.inviteUsers(tx, a, session, []string{target.ID}); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) inviteTargets(tx *gorm.DB, a Actor, session *store.RTCSession, cmd Command) error {
	if session.Status == "preparing" {
		return fail("not_ready", 503)
	}
	cmd.MediaMode = session.MediaMode
	targets, err := s.validateTargets(tx, a, cmd)
	if err != nil {
		return err
	}
	for i := range targets {
		targets[i].SessionID = session.ID
	}
	// A renewed user grant must use the same inviter and private conversation.
	if err = tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "session_id"}, {Name: "type"}, {Name: "id"}}, DoUpdates: clause.AssignmentColumns([]string{"inviter_id", "conversation_id"})}).Create(&targets).Error; err != nil {
		return err
	}
	users := []string{}
	for _, target := range targets {
		if target.Type == "user" {
			users = append(users, target.ID)
		}
	}
	// Pending notifications refer to this invitation, so replace its inviter
	// along with the grant without creating another call or extending its TTL.
	if len(users) > 0 {
		if err = tx.Model(&store.RTCInvitation{}).Where("session_id=? AND user_id IN ? AND status='pending' AND expires_at > ?", session.ID, users, time.Now().UTC()).Update("inviter_id", a.UserID).Error; err != nil {
			return err
		}
	}
	session.HasTargets = true
	if err = tx.Model(&store.RTCSession{}).Where("id=?", session.ID).Update("has_targets", true).Error; err != nil {
		return err
	}
	if err = s.notifyTargetUsers(tx, a, session, targets, false); err != nil {
		return err
	}
	for _, target := range targets {
		if err = recordMessageAt(tx, *session, "meeting_started", target.ConversationID); err != nil {
			return err
		}
	}
	return nil
}
