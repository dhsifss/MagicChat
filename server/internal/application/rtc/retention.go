package rtc

import (
	"app/internal/store"
	"gorm.io/gorm"
	"time"
)

// The terminal session summary and chat records outlive transport diagnostics.
// Every tier independently requires confirmed media cleanup; unknown outcomes
// and unfinished deliveries retain their original records without a TTL escape.
const retainedSafeSessions = `SELECT s.id FROM rtc_sessions s JOIN rtc_rooms r ON r.session_id=s.id
 WHERE s.status='ended' AND r.status='closed' AND r.cleanup_status='succeeded' AND r.operation=''
 AND NOT EXISTS(SELECT 1 FROM rtc_user_leases l WHERE l.session_id=s.id)
 AND NOT EXISTS(SELECT 1 FROM rtc_connections c WHERE c.session_id=s.id AND (c.status<>'left' OR c.cleanup_status<>'succeeded'))
 AND NOT EXISTS(SELECT 1 FROM rtc_outboxes o WHERE o.session_id=s.id AND o.completed_at IS NULL)
 AND NOT EXISTS(SELECT 1 FROM rtc_notification_deliveries d JOIN rtc_notifications n ON n.id=d.notification_id WHERE n.session_id=s.id AND d.status IN ('queued','retry','sending'))`

func maintainTiers(tx *gorm.DB, now time.Time) error {
	week := now.Add(-7 * 24 * time.Hour)
	month := now.Add(-30 * 24 * time.Hour)
	var deliveries []store.RTCNotificationDelivery
	if err := tx.Select("id").Where("status IN ? AND updated_at < ? AND notification_id IN (SELECT id FROM rtc_notifications WHERE expires_at < ? AND session_id IN ("+retainedSafeSessions+"))", []string{"sent", "failed", "expired", "suppressed"}, week, week).Limit(500).Find(&deliveries).Error; err != nil {
		return err
	}
	for _, row := range deliveries {
		if err := tx.Delete(&row).Error; err != nil {
			return err
		}
	}
	var notifications []store.RTCNotification
	if err := tx.Select("id").Where("expires_at < ? AND session_id IN ("+retainedSafeSessions+") AND NOT EXISTS(SELECT 1 FROM rtc_notification_deliveries d WHERE d.notification_id=rtc_notifications.id)", week).Limit(500).Find(&notifications).Error; err != nil {
		return err
	}
	for _, row := range notifications {
		if err := tx.Delete(&row).Error; err != nil {
			return err
		}
	}
	var events []store.RTCOutbox
	if err := tx.Select("id").Where("completed_at < ? AND session_id IN ("+retainedSafeSessions+") AND (message_id='' OR EXISTS(SELECT 1 FROM messages m WHERE CAST(m.id AS TEXT)=rtc_outboxes.message_id))", week).Limit(500).Find(&events).Error; err != nil {
		return err
	}
	for _, row := range events {
		if err := tx.Delete(&row).Error; err != nil {
			return err
		}
	}
	var connections []store.RTCConnection
	if err := tx.Select("id").Where("status='left' AND cleanup_status='succeeded' AND cleaned_at < ? AND (admission_deadline IS NULL OR admission_deadline < ?) AND session_id IN ("+retainedSafeSessions+") AND NOT EXISTS(SELECT 1 FROM rtc_idempotencies k WHERE k.connection_id=CAST(rtc_connections.id AS TEXT))", month, now).Limit(500).Find(&connections).Error; err != nil {
		return err
	}
	for _, row := range connections {
		if err := tx.Delete(&row).Error; err != nil {
			return err
		}
	}
	var invitations []store.RTCInvitation
	if err := tx.Select("id").Where("status<>'pending' AND resolved_at < ? AND session_id IN ("+retainedSafeSessions+") AND NOT EXISTS(SELECT 1 FROM rtc_notifications n WHERE n.invitation_id=rtc_invitations.id) AND NOT EXISTS(SELECT 1 FROM rtc_idempotencies k WHERE k.session_id=CAST(rtc_invitations.session_id AS TEXT))", month).Limit(500).Find(&invitations).Error; err != nil {
		return err
	}
	for _, row := range invitations {
		if err := tx.Delete(&row).Error; err != nil {
			return err
		}
	}
	return nil
}
