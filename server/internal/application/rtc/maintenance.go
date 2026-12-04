package rtc

import (
	"app/internal/store"
	"context"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"log/slog"
	"time"
)

type QueueMetrics struct {
	Sessions                map[string]int64
	Cleanup                 map[string]int64
	Leases                  map[string]int64
	Notifications           map[string]int64
	OldestQuarantineSeconds float64
	OldestReconcileSeconds  float64
	Backlog                 map[string]int64
	OldestQueuedSeconds     map[string]float64
	Usage                   map[string]int64
	Limits                  map[string]int64
	Control                 ControlSnapshot
	PendingPermissions      int64
	OldestPermissionSeconds float64
}

func (s *Service) Metrics(ctx context.Context) (QueueMetrics, error) {
	m := QueueMetrics{Sessions: map[string]int64{}, Cleanup: map[string]int64{}, Leases: map[string]int64{}, Notifications: map[string]int64{}}
	for _, q := range []struct {
		model  any
		column string
		values map[string]int64
	}{{&store.RTCSession{}, "status", m.Sessions}, {&store.RTCRoom{}, "cleanup_status", m.Cleanup}, {&store.RTCUserLease{}, "status", m.Leases}, {&store.RTCNotificationDelivery{}, "status", m.Notifications}} {
		var rows []struct {
			Status string
			Count  int64
		}
		if err := s.db.WithContext(ctx).Model(q.model).Select(q.column + " AS status,count(*) AS count").Group(q.column).Scan(&rows).Error; err != nil {
			return m, err
		}
		for _, r := range rows {
			q.values[r.Status] = r.Count
		}
	}
	now := time.Now().UTC()
	var lease store.RTCUserLease
	result := s.db.WithContext(ctx).Where("status = 'quarantined'").Order("updated_at ASC").Limit(1).Find(&lease)
	if result.Error != nil {
		return m, result.Error
	}
	if result.RowsAffected > 0 {
		m.OldestQuarantineSeconds = max(0, now.Sub(lease.UpdatedAt).Seconds())
	}
	var oldest struct {
		LastReconciledAt *time.Time
		CreatedAt        time.Time
	}
	if err := s.db.WithContext(ctx).Table("rtc_rooms r").Select("r.last_reconciled_at,ss.created_at").Joins("JOIN rtc_sessions ss ON ss.id=r.session_id").Where("r.status <> 'closed' OR r.cleanup_status <> 'succeeded'").Order("COALESCE(r.last_reconciled_at,ss.created_at) ASC").Limit(1).Scan(&oldest).Error; err != nil {
		return m, err
	}
	if !oldest.CreatedAt.IsZero() {
		stamp := oldest.CreatedAt
		if oldest.LastReconciledAt != nil {
			stamp = *oldest.LastReconciledAt
		}
		m.OldestReconcileSeconds = max(0, now.Sub(stamp).Seconds())
	}
	m.Backlog = map[string]int64{"cleanup": 0, "activation": 0, "stable": 0}
	m.OldestQueuedSeconds = map[string]float64{"cleanup": 0, "activation": 0, "stable": 0}
	var queues []struct {
		Priority int
		Count    int64
	}
	if err := s.db.WithContext(ctx).Table("rtc_rooms r").Select(roomPrioritySQL+" AS priority, COUNT(*) AS count").Where("r.next_attempt_at <= ? AND (r.status <> 'closed' OR r.cleanup_status <> 'succeeded')", now).Group("priority").Scan(&queues).Error; err != nil {
		return m, err
	}
	for _, q := range queues {
		name := priorityName(q.Priority)
		m.Backlog[name] = q.Count
		var first store.RTCRoom
		if err := s.db.WithContext(ctx).Table("rtc_rooms r").Select("r.*").Where("r.next_attempt_at <= ? AND (r.status <> 'closed' OR r.cleanup_status <> 'succeeded') AND ("+roomPrioritySQL+") = ?", now, q.Priority).Order("r.next_attempt_at ASC").Limit(1).Find(&first).Error; err != nil {
			return m, err
		}
		if first.ID != "" {
			m.OldestQueuedSeconds[name] = max(0, now.Sub(first.NextAttemptAt).Seconds())
		}
	}
	m.Usage = map[string]int64{}
	m.Limits = map[string]int64{"rooms": int64(s.cfg.MaxRooms), "seats": int64(s.cfg.MaxSeats), "admissions": int64(s.cfg.MaxAdmissions), "invitations": int64(s.cfg.MaxInvitations), "notification_deliveries": int64(s.cfg.MaxNotificationDeliveries)}
	for _, resource := range []struct {
		name      string
		model     any
		condition string
		args      []any
	}{
		{"rooms", &store.RTCRoom{}, "status <> 'closed' OR cleanup_status <> 'succeeded'", nil},
		{"seats", &store.RTCUserLease{}, "1=1", nil},
		{"admissions", &store.RTCConnection{}, "admission_id <> '' AND sid = '' AND cleanup_status <> 'succeeded'", nil},
		{"invitations", &store.RTCInvitation{}, "status = 'pending' AND expires_at > ?", []any{now}},
		{"notification_deliveries", &store.RTCNotificationDelivery{}, "status IN ('queued','retry','sending') AND notification_id IN (SELECT id FROM rtc_notifications WHERE event='rtc.invitation.created')", nil},
	} {
		var n int64
		if err := s.db.WithContext(ctx).Model(resource.model).Where(resource.condition, resource.args...).Count(&n).Error; err != nil {
			return m, err
		}
		m.Usage[resource.name] = n
	}
	m.Control = s.control.snapshot()
	if err := s.db.WithContext(ctx).Model(&store.RTCConnection{}).Where("(status <> 'left' OR cleanup_status <> 'succeeded') AND permission_pending_since IS NOT NULL").Count(&m.PendingPermissions).Error; err != nil {
		return m, err
	}
	var pending store.RTCConnection
	if err := s.db.WithContext(ctx).Where("(status <> 'left' OR cleanup_status <> 'succeeded') AND permission_pending_since IS NOT NULL").Order("permission_pending_since ASC").Limit(1).Find(&pending).Error; err != nil {
		return m, err
	}
	if pending.PermissionPendingSince != nil {
		m.OldestPermissionSeconds = max(0, now.Sub(*pending.PermissionPendingSince).Seconds())
	}
	return m, nil
}

// Cleanup only terminal, independently confirmed data. It never expires leases
// or unknown external operations and uses small, serialized transactions.
func (s *Service) Maintain(ctx context.Context, now time.Time) error {
	return s.transaction(ctx, func(tx *gorm.DB) error {
		var permits []store.RTCRequestPermit
		if err := tx.Select("scope,key").Where("created_at <= ?", now.Add(-24*time.Hour)).Limit(500).Find(&permits).Error; err != nil {
			return err
		}
		for _, permit := range permits {
			if err := tx.Where("scope = ? AND key = ?", permit.Scope, permit.Key).Delete(&store.RTCRequestPermit{}).Error; err != nil {
				return err
			}
		}
		// Ciphertext has no value once the initial credential expires.
		var credentials []store.RTCConnection
		if err := tx.Select("id").Where("credential_expires_at <= ? AND credential IS NOT NULL", now).Limit(500).Find(&credentials).Error; err != nil {
			return err
		}
		for _, connection := range credentials {
			if err := tx.Model(&store.RTCConnection{}).Where("id = ? AND credential_expires_at <= ?", connection.ID, now).Update("credential", nil).Error; err != nil {
				return err
			}
		}
		var inbox []store.RTCWebhookInbox
		if err := tx.Select("id").Where("processed_at IS NOT NULL AND processed_at < ?", now.Add(-30*24*time.Hour)).Limit(100).Find(&inbox).Error; err != nil {
			return err
		}
		for _, i := range inbox {
			if err := tx.Delete(&i).Error; err != nil {
				return err
			}
		}
		var payloads []store.RTCWebhookInbox
		if err := tx.Select("id").Where("processed_at IS NOT NULL AND processed_at < ? AND payload IS NOT NULL", now.Add(-7*24*time.Hour)).Limit(500).Find(&payloads).Error; err != nil {
			return err
		}
		for _, inbox := range payloads {
			if err := tx.Model(&store.RTCWebhookInbox{}).Where("id = ?", inbox.ID).Update("payload", nil).Error; err != nil {
				return err
			}
		}
		var keys []store.RTCIdempotency
		if err := tx.Where("created_at < ? AND session_id IN (SELECT CAST(id AS TEXT) FROM rtc_sessions WHERE status = 'ended' AND ended_at < ?) AND session_id IN (SELECT CAST(session_id AS TEXT) FROM rtc_rooms WHERE cleanup_status = 'succeeded' AND operation = '') AND session_id NOT IN (SELECT CAST(session_id AS TEXT) FROM rtc_user_leases)", now.Add(-24*time.Hour), now.Add(-time.Hour)).Limit(100).Find(&keys).Error; err != nil {
			return err
		}
		for _, key := range keys {
			if err := tx.Where("scope = ? AND key = ?", key.Scope, key.Key).Delete(&store.RTCIdempotency{}).Error; err != nil {
				return err
			}
		}
		var sessions []store.RTCSession
		if err := maintainTiers(tx, now); err != nil {
			return err
		}
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).Where("status = 'ended' AND ended_at < ? AND id IN (SELECT session_id FROM rtc_rooms WHERE status = 'closed' AND cleanup_status = 'succeeded' AND operation = '') AND id NOT IN (SELECT session_id FROM rtc_user_leases) AND id NOT IN (SELECT session_id FROM rtc_connections WHERE status <> 'left' OR cleanup_status <> 'succeeded')", now.Add(-90*24*time.Hour)).Limit(20).Find(&sessions).Error; err != nil {
			return err
		}
		for _, session := range sessions {
			var n int64
			if err := tx.Model(&store.RTCOutbox{}).Where("session_id = ? AND completed_at IS NULL", session.ID).Count(&n).Error; err != nil {
				return err
			}
			if n > 0 {
				continue
			}
			if err := tx.Model(&store.RTCIdempotency{}).Where("session_id = ?", session.ID).Count(&n).Error; err != nil {
				return err
			}
			if n > 0 {
				continue
			}
			if err := tx.Model(&store.RTCNotificationDelivery{}).Where("notification_id IN (SELECT id FROM rtc_notifications WHERE session_id = ?) AND status IN ?", session.ID, []string{"queued", "retry", "sending"}).Count(&n).Error; err != nil {
				return err
			}
			if n > 0 {
				continue
			}
			if err := tx.Where("notification_id IN (SELECT id FROM rtc_notifications WHERE session_id = ?)", session.ID).Delete(&store.RTCNotificationDelivery{}).Error; err != nil {
				return err
			}
			for _, model := range []any{&store.RTCNotification{}, &store.RTCTarget{}, &store.RTCOutbox{}, &store.RTCConnection{}, &store.RTCInvitation{}, &store.RTCParticipant{}, &store.RTCRoom{}} {
				if err := tx.Where("session_id = ?", session.ID).Delete(model).Error; err != nil {
					return err
				}
			}
			if err := tx.Delete(&session).Error; err != nil {
				return err
			}
		}
		return nil
	})
}
func (s *Service) RunMaintenance(ctx context.Context) {
	ticker := time.NewTicker(time.Hour)
	defer ticker.Stop()
	for {
		if err := s.Maintain(ctx, time.Now().UTC()); err != nil && ctx.Err() == nil {
			slog.Error("RTC retention maintenance", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
