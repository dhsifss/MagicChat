package mobilepush

import (
	"context"
	"encoding/hex"
	"errors"
	"time"

	"app/internal/application/conversationaccess"
	"app/internal/application/rtcaccess"
	"app/internal/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// RTC delivery does not inherit chat mute, desktop-presence delays or read
// markers. Its absolute deadline comes from the committed invitation.
func (s *Service) DispatchRTCBatch(ctx context.Context, limit int) (int, error) {
	if !s.enabled || !s.rtcEnabled || limit <= 0 {
		return 0, nil
	}
	if err := s.expandRTCNotifications(ctx, limit); err != nil {
		return 0, err
	}
	now := s.now().UTC()
	var jobs []store.RTCNotificationDelivery
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Model(&store.RTCNotificationDelivery{}).Where("status = 'sending' AND locked_at < ?", now.Add(-10*time.Second)).Updates(map[string]any{"status": "retry", "lock_token": "", "locked_at": nil, "next_attempt_at": now}).Error; err != nil {
			return err
		}
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).Where("status IN ? AND next_attempt_at <= ?", []string{"queued", "retry"}, now).Order("CASE WHEN EXISTS (SELECT 1 FROM rtc_notifications rn WHERE rn.id=rtc_notification_deliveries.notification_id AND rn.event='rtc.invitation.cancelled') THEN 0 ELSE 1 END, created_at ASC,id ASC").Limit(limit).Find(&jobs).Error; err != nil {
			return err
		}
		for i := range jobs {
			jobs[i].Status = "sending"
			jobs[i].LockToken = uuid.NewString()
			jobs[i].LockedAt = &now
			jobs[i].Attempts++
			if err := tx.Save(&jobs[i]).Error; err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	for _, job := range jobs {
		if err := s.dispatchRTC(ctx, job); err != nil {
			return 0, err
		}
	}
	return len(jobs), nil
}
func (s *Service) expandRTCNotifications(ctx context.Context, limit int) error {
	now := s.now().UTC()
	var notifications []store.RTCNotification
	if err := s.db.WithContext(ctx).Where(`expires_at > ? AND EXISTS (
        SELECT 1 FROM user_push_grants g
        WHERE g.user_id = rtc_notifications.user_id AND g.status = ? AND g.expires_at > ?
        AND (rtc_notifications.event <> 'rtc.invitation.cancelled' OR EXISTS (
            SELECT 1 FROM rtc_notification_deliveries created_delivery
            JOIN rtc_notifications created_notification ON created_notification.id = created_delivery.notification_id
            WHERE created_notification.invitation_id = rtc_notifications.invitation_id
            AND created_notification.event = 'rtc.invitation.created' AND created_delivery.grant_id = g.id
        ))
        AND NOT EXISTS (
            SELECT 1 FROM rtc_notification_deliveries d
            WHERE d.notification_id = rtc_notifications.id AND d.grant_id = g.id
        )
    )`, now, GrantStatusActive, now).
		Order("CASE WHEN event='rtc.invitation.cancelled' THEN 0 ELSE 1 END, created_at ASC").
		Limit(limit * 4).Find(&notifications).Error; err != nil {
		return err
	}
	for _, notification := range notifications {
		var grants []store.UserPushGrant
		if err := s.db.WithContext(ctx).Where("user_id = ? AND status = ? AND expires_at > ?", notification.UserID, GrantStatusActive, now).Find(&grants).Error; err != nil {
			return err
		}
		for _, grant := range grants {
			quotaFull := false
			err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
				if err := lockRegistrationKey(tx, "rtc-notification-delivery-quota"); err != nil {
					return err
				}
				var count int64
				if err := tx.Model(&store.RTCNotificationDelivery{}).Where("notification_id = ? AND grant_id = ?", notification.ID, grant.ID).Count(&count).Error; err != nil || count > 0 {
					return err
				}
				if notification.Event == "rtc.invitation.cancelled" {
					if err := tx.Model(&store.RTCNotificationDelivery{}).Joins("JOIN rtc_notifications rn ON rn.id = rtc_notification_deliveries.notification_id").Where("rn.invitation_id = ? AND rn.event = ? AND grant_id = ?", notification.InvitationID, "rtc.invitation.created", grant.ID).Count(&count).Error; err != nil {
						return err
					}
					if count == 0 {
						return nil
					}
				}
				if notification.Event == "rtc.invitation.created" && s.rtcMaxDeliveries > 0 {
					if err := tx.Model(&store.RTCNotificationDelivery{}).Where("status IN ? AND notification_id IN (SELECT id FROM rtc_notifications WHERE event = 'rtc.invitation.created')", []string{"queued", "retry", "sending"}).Count(&count).Error; err != nil {
						return err
					}
					if count >= int64(s.rtcMaxDeliveries) {
						quotaFull = true
						return nil
					}
				}
				token, err := randomToken()
				if err != nil {
					return err
				}
				id := uuid.NewString()
				encrypted, err := s.cipher.Encrypt(token, []byte(id))
				if err != nil {
					return err
				}
				job := store.RTCNotificationDelivery{ID: id, NotificationID: notification.ID, GrantID: grant.ID, UserID: grant.UserID, RouteHash: tokenHash(token), RouteCiphertext: encrypted, Status: "queued", NextAttemptAt: now, CreatedAt: now, UpdatedAt: now}
				return tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&job).Error
			})
			if err != nil {
				return err
			}
			if quotaFull {
				return nil
			}
		}
	}
	return nil
}
func (s *Service) rtcEligible(ctx context.Context, n store.RTCNotification, grant store.UserPushGrant) (bool, error) {
	now := s.now().UTC()
	db := s.db.WithContext(ctx)
	if !n.ExpiresAt.After(now) || grant.Status != GrantStatusActive || !grant.ExpiresAt.After(now) {
		return false, nil
	}
	var count int64
	if err := db.Model(&store.UserSession{}).Joins("JOIN users ON users.id=user_sessions.user_id").Where("user_sessions.id = ? AND user_sessions.user_id = ? AND users.status = 'active' AND (user_sessions.expires_at > ? OR (user_sessions.refresh_expires_at > ? AND user_sessions.refresh_absolute_expires_at > ?))", grant.SessionID, n.UserID, now, now, now).Count(&count).Error; err != nil || count == 0 {
		return false, err
	}
	var invitation store.RTCInvitation
	if err := db.First(&invitation, "id = ? AND user_id = ?", n.InvitationID, n.UserID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return false, nil
		}
		return false, err
	}
	if n.Event == "rtc.invitation.cancelled" {
		return invitation.Status != "pending" || !invitation.ExpiresAt.After(now), nil
	}
	// An invitation can wait in the queue while the recipient enters another
	// call. All occupancy states reserve that account; cancellation still passes
	// through above so an already presented incoming call can be cleared.
	if err := db.Model(&store.RTCUserLease{}).Where("user_id = ? AND session_id <> ?", n.UserID, n.SessionID).Count(&count).Error; err != nil || count > 0 {
		return false, err
	}
	deviceID := grant.RTCDeviceID
	if deviceID == "" {
		deviceID = grant.InstallationID
	}
	var device store.RTCDevicePreference
	preferenceResult := db.Where("user_id = ? AND device_id = ?", n.UserID, deviceID).Limit(1).Find(&device)
	if preferenceResult.Error != nil {
		return false, preferenceResult.Error
	}
	if preferenceResult.RowsAffected > 0 && !device.RingEnabled {
		return false, nil
	}
	if invitation.Status != "pending" || !invitation.ExpiresAt.After(now) {
		return false, nil
	}
	var session store.RTCSession
	if err := db.First(&session, "id = ?", n.SessionID).Error; err != nil {
		return false, err
	}
	if session.Status == "preparing" || session.Status == "ended" {
		return false, nil
	}
	if session.Targeted || session.HasTargets {
		for _, user := range []string{n.UserID, invitation.InviterID} {
			allowed, err := rtcaccess.CanAccess(db, session.ID, user)
			if err != nil || !allowed {
				return false, err
			}
		}
	} else {
		access, err := conversationaccess.Load(db, session.ConversationID, false)
		if err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return false, nil
			}
			return false, err
		}
		if access.Conversation.Status != store.ConversationStatusActive {
			return false, nil
		}
		if _, err := conversationaccess.RequireUserMember(db, access, invitation.InviterID); err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return false, nil
			}
			return false, err
		}
		var inviterActive int64
		if err := db.Model(&store.User{}).Where("id = ? AND status = ?", invitation.InviterID, store.UserStatusActive).Count(&inviterActive).Error; err != nil || inviterActive == 0 {
			return false, err
		}

		if _, err = conversationaccess.RequireUserMember(db, access, n.UserID); err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return false, nil
			}
			return false, err
		}
	}
	var removed int64
	if err := db.Model(&store.RTCParticipant{}).Where("session_id = ? AND user_id = ? AND removed = ?", session.ID, n.UserID, true).Count(&removed).Error; err != nil || removed > 0 {
		return false, err
	}
	var preference store.RTCPreference
	result := db.Where("user_id = ?", n.UserID).Limit(1).Find(&preference)
	if result.Error != nil {
		return false, result.Error
	}
	if preference.DoNotDisturb || preference.ReceiveCalls == "nobody" {
		return false, nil
	}
	var err error
	// Re-evaluate block and friendship policy at actual send time.
	if err = db.Model(&store.UserBlock{}).Where("blocker_user_id = ? AND blocked_user_id = ?", n.UserID, invitation.InviterID).Count(&count).Error; err != nil || count > 0 {
		return false, err
	}
	if preference.ReceiveCalls == "friends" {
		lo, hi := n.UserID, invitation.InviterID
		if lo > hi {
			lo, hi = hi, lo
		}
		if err = db.Model(&store.UserFriendship{}).Where("user_id_low = ? AND user_id_high = ?", lo, hi).Count(&count).Error; err != nil || count == 0 {
			return false, err
		}
	}
	return true, nil
}
func (s *Service) dispatchRTC(ctx context.Context, job store.RTCNotificationDelivery) error {
	var n store.RTCNotification
	var grant store.UserPushGrant
	db := s.db.WithContext(ctx)
	if err := db.First(&n, "id = ?", job.NotificationID).Error; err != nil {
		return err
	}
	if err := db.First(&grant, "id = ?", job.GrantID).Error; err != nil {
		return err
	}
	eligible, err := s.rtcEligible(ctx, n, grant)
	if err != nil {
		return err
	}
	if !eligible {
		return s.finishRTC(ctx, job, "suppressed", "invitation_inactive", time.Time{})
	}
	token, err := s.cipher.Decrypt(job.RouteCiphertext, []byte(job.ID))
	if err != nil {
		return s.finishRTC(ctx, job, "failed", "credential_unavailable", time.Time{})
	}
	sendToken, err := s.cipher.Decrypt(grant.SendTokenCiphertext, []byte(grant.ID))
	if err != nil {
		return s.finishRTC(ctx, job, "failed", "credential_unavailable", time.Time{})
	}
	now := s.now().UTC()
	owned := db.Model(&store.RTCNotificationDelivery{}).
		Where("id = ? AND status = 'sending' AND lock_token = ?", job.ID, job.LockToken).
		Updates(map[string]any{"locked_at": now, "updated_at": now})
	if owned.Error != nil || owned.RowsAffected != 1 {
		return owned.Error
	}
	ttl := int(n.ExpiresAt.Sub(s.now().UTC()).Seconds())
	if ttl < 1 {
		return s.finishRTC(ctx, job, "expired", "ttl_expired", time.Time{})
	}
	digest := s.cipher.BlindIndex("rtc\x00" + n.InvitationID)
	sendCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	err = s.gateway.Send(sendCtx, grant.GatewayGrantID, sendToken, job.ID, NotificationRequest{PreferVoIP: n.Event == "rtc.invitation.created", CallUUID: n.InvitationID, CallExpiresAt: n.ExpiresAt.UnixMilli(), EventID: n.ID, Event: n.Event, RouteToken: token, CollapseKey: hex.EncodeToString(digest[:16]), TTLSeconds: ttl})
	if err == nil {
		return s.finishRTC(ctx, job, "sent", "", time.Time{})
	}
	var gatewayErr *GatewayError
	if errors.As(err, &gatewayErr) && gatewayErr.Kind != GatewayErrorRetry {
		return s.finishRTC(ctx, job, "failed", safeCode(gatewayErr.Code), time.Time{})
	}
	next := s.now().UTC().Add(time.Duration(1<<min(job.Attempts, 3)) * time.Second)
	if !next.Before(n.ExpiresAt) {
		return s.finishRTC(ctx, job, "expired", "ttl_expired", time.Time{})
	}
	return s.finishRTC(ctx, job, "retry", "gateway_unavailable", next)
}
func (s *Service) finishRTC(ctx context.Context, job store.RTCNotificationDelivery, status, code string, next time.Time) error {
	return s.db.WithContext(ctx).Model(&store.RTCNotificationDelivery{}).Where("id = ? AND status = 'sending' AND lock_token = ?", job.ID, job.LockToken).Updates(map[string]any{"status": status, "last_error_code": code, "next_attempt_at": next, "lock_token": "", "locked_at": nil, "updated_at": s.now().UTC()}).Error
}
func (s *Service) resolveRTC(ctx context.Context, user, token string) (Route, error) {
	var job store.RTCNotificationDelivery
	db := s.db.WithContext(ctx)
	if err := db.First(&job, "route_hash = ? AND user_id = ?", tokenHash(token), user).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return Route{}, failure("route_not_found", "来电通知已过期")
		}
		return Route{}, err
	}
	var n store.RTCNotification
	var grant store.UserPushGrant
	if err := db.First(&n, "id = ?", job.NotificationID).Error; err != nil {
		return Route{}, err
	}
	if err := db.First(&grant, "id = ?", job.GrantID).Error; err != nil {
		return Route{}, err
	}
	eligible, err := s.rtcEligible(ctx, n, grant)
	if err != nil {
		return Route{}, err
	}
	if !eligible {
		return Route{}, failure("route_not_found", "来电已结束或已在其他设备接听")
	}
	var session store.RTCSession
	if err = db.First(&session, "id = ?", n.SessionID).Error; err != nil {
		return Route{}, err
	}
	conversationID := session.ConversationID
	if session.Targeted || session.HasTargets {
		var targets []store.RTCTarget
		if err := db.Table("rtc_targets t").Select("t.*").
			Joins("JOIN conversations c ON c.id=t.conversation_id AND c.status='active'").
			Joins("JOIN conversation_members m ON m.conversation_id=c.id AND m.member_type='user' AND m.member_id=? AND m.left_at IS NULL", n.UserID).
			Joins("JOIN conversation_members a ON a.conversation_id=c.id AND a.member_type='user' AND a.member_id=COALESCE(t.inviter_id,?) AND a.left_at IS NULL", session.CreatedBy).
			Where("t.session_id=? AND (t.type='group' OR t.id=?)", session.ID, n.UserID).
			Order("t.type DESC,t.conversation_id").Limit(1).Find(&targets).Error; err != nil {
			return Route{}, err
		}
		if len(targets) > 0 {
			conversationID = targets[0].ConversationID
		}
	}

	return Route{ConversationID: conversationID, RTCSessionID: session.ID, RTCInvitationID: n.InvitationID}, nil
}
