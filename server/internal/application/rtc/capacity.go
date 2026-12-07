package rtc

import (
	"app/internal/store"
	"time"

	"gorm.io/gorm"
)

// MaxMeetingParticipants includes the host in both audio and video meetings.
// Deployment resource quotas still apply independently of this room limit.
const MaxMeetingParticipants = 100

const maxMeetingTargets = 100

func participantLimit(kind string) int {
	if kind == "call" {
		return 2
	}
	return MaxMeetingParticipants
}

// These checks run under the shared business advisory lock, in the same
// transaction which allocates resources. Unconfirmed cleanup keeps its quota.
func (s *Service) resourceAvailable(tx *gorm.DB, resource string, limit int, model any, condition string) error {
	if limit <= 0 {
		return nil
	} // drain without new creation retains old cleanup APIs
	var n int64
	if err := tx.Model(model).Where(condition).Count(&n).Error; err != nil {
		return err
	}
	if n >= int64(limit) {
		s.control.rejected(resource)
		return fail("deployment_capacity_reached", 503)
	}
	return nil
}

func (s *Service) invitationAvailable(tx *gorm.DB, requested int) error {
	if s.cfg.MaxInvitations <= 0 {
		return nil
	}
	var n int64
	if err := tx.Model(&store.RTCInvitation{}).Where("status = 'pending' AND expires_at > ?", time.Now().UTC()).Count(&n).Error; err != nil {
		return err
	}
	if n+int64(requested) > int64(s.cfg.MaxInvitations) {
		s.control.rejected("invitations")
		return fail("deployment_capacity_reached", 503)
	}
	return nil
}

func (s *Service) controlAvailable(tx *gorm.DB) error {
	now := time.Now().UTC()
	var n int64
	q := tx.Table("rtc_rooms r").Joins("JOIN rtc_sessions s ON s.id=r.session_id").
		Where(`(r.status <> 'closed' OR r.cleanup_status <> 'succeeded') AND (
 r.next_attempt_at < ? OR (r.status = 'ready' AND COALESCE(r.last_reconciled_at,s.created_at) < ?))`,
			now.Add(-time.Duration(s.cfg.MaxQueueDelayMS)*time.Millisecond), now.Add(-time.Duration(s.cfg.MaxReconcileAgeMS)*time.Millisecond))
	if err := q.Limit(1).Count(&n).Error; err != nil {
		return err
	}
	if n > 0 {
		s.control.rejected("control_plane")
		return fail("control_plane_overloaded", 503)
	}
	return nil
}

func (s *Service) activationFrozen(tx *gorm.DB, roomID string) (bool, error) {
	var n int64
	err := tx.Model(&store.RTCConnection{}).Where("room_id = ? AND (status IN ('connected','reconnecting') OR (status = 'left' AND cleanup_status <> 'succeeded')) AND permission_pending_since <= ?", roomID, time.Now().UTC().Add(-5*time.Second)).Count(&n).Error
	return n > 0, err
}
