package rtc

import (
	"app/internal/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"time"
)

func invitationNotifications(tx *gorm.DB, session store.RTCSession) error {
	if session.Status == "preparing" {
		return nil
	}
	var invitations []store.RTCInvitation
	if err := tx.Where("session_id = ?", session.ID).Find(&invitations).Error; err != nil {
		return err
	}
	now := time.Now().UTC()
	for _, invitation := range invitations {
		event := "rtc.invitation.created"
		deadline := invitation.ExpiresAt
		if invitation.Status != "pending" || session.Status == "ended" || !deadline.After(now) {
			event = "rtc.invitation.cancelled"
			deadline = now.Add(30 * time.Second)
			// Never notify a cancellation to devices which could not have been rung.
			var count int64
			if err := tx.Model(&store.RTCNotification{}).Where("invitation_id = ? AND event = ?", invitation.ID, "rtc.invitation.created").Count(&count).Error; err != nil {
				return err
			}
			if count == 0 {
				continue
			}
		}
		notification := store.RTCNotification{ID: uuid.NewSHA1(uuid.NameSpaceOID, []byte(invitation.ID+":"+event)).String(), SessionID: session.ID, InvitationID: invitation.ID, UserID: invitation.UserID, Event: event, CreatedAt: now, ExpiresAt: deadline}
		if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&notification).Error; err != nil {
			return err
		}
	}
	return nil
}
