package rtc

import (
	"app/internal/store"
	"context"
	"log/slog"
	"time"

	"gorm.io/gorm"
)

// Matches the initial meeting join window, independent of session activity.
const reservationLifetime = 5 * time.Minute

// Business deadlines must still advance while every media RPC is blocked.
func (s *Service) runExpiry(ctx context.Context) {
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		if err := s.expireDue(ctx, time.Now().UTC()); err != nil && ctx.Err() == nil {
			slog.Error("RTC deadline processing", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (s *Service) expireDue(ctx context.Context, now time.Time) error {
	var ids []string
	err := s.db.WithContext(ctx).Model(&store.RTCSession{}).Where(`status <> 'ended' AND (
 deadline <= ? OR id IN (SELECT session_id FROM rtc_connections WHERE status <> 'left' AND
 (recovery_deadline <= ? OR activation_deadline <= ? OR (status = 'joining' AND join_deadline <= ?)))
 OR id IN (SELECT session_id FROM rtc_invitations WHERE status = 'pending' AND expires_at <= ?)
 OR id IN (SELECT session_id FROM rtc_participants WHERE microphone_request_expires_at <= ?)
 OR id IN (SELECT session_id FROM rtc_user_leases WHERE status = 'reserved' AND connection_id = '' AND updated_at <= ?))`, now, now, now, now, now, now, now.Add(-reservationLifetime)).
		Order("COALESCE(deadline,created_at) ASC, id ASC").Limit(128).Pluck("id", &ids).Error
	if err != nil {
		return err
	}
	for _, id := range ids {
		if err := s.transaction(ctx, func(tx *gorm.DB) error {
			var session store.RTCSession
			if err := tx.First(&session, "id = ?", id).Error; err != nil {
				return err
			}
			return s.expire(tx, &session)
		}); err != nil {
			return err
		}
	}
	return nil
}
