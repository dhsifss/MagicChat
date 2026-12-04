package rtc

import (
	"app/internal/application/directmessagepolicy"
	"app/internal/store"
	"gorm.io/gorm"
)

// The connection query already checks live membership, accounts, logins and
// participant removal. Only guests relying on a private grant need the extra
// direct-message policy; original members and valid group grants retain access.
func (s *Service) filterTargetConnectionEligibility(tx *gorm.DB, session store.RTCSession, connections []store.RTCConnection, eligible map[string]bool) error {
	users := []string{}
	for _, connection := range connections {
		if eligible[connection.ID] && connection.UserID != session.CreatedBy {
			users = append(users, connection.UserID)
		}
	}
	if len(users) == 0 {
		return nil
	}
	var members []string
	query := tx.Table("conversation_members m").Distinct("m.member_id").
		Joins("JOIN conversations c ON c.id=m.conversation_id AND c.status='active' AND c.kind IN ('direct','group')").
		Where("m.member_type='user' AND m.left_at IS NULL AND m.member_id IN ?", users)
	groupGrant := `(c.kind='group' AND EXISTS (
 SELECT 1 FROM rtc_targets t
 JOIN conversation_members h ON h.conversation_id=c.id AND h.member_type='user' AND h.member_id=COALESCE(t.inviter_id,?) AND h.left_at IS NULL
 JOIN users granting_user ON granting_user.id=h.member_id AND granting_user.status='active'
 WHERE t.session_id=? AND t.type='group' AND t.conversation_id=c.id
))`
	if session.Targeted {
		query = query.Where(groupGrant, session.CreatedBy, session.ID)
	} else {
		query = query.Where("(c.id=? OR "+groupGrant+")", session.ConversationID, session.CreatedBy, session.ID)
	}
	if err := query.Pluck("m.member_id", &members).Error; err != nil {
		return err
	}
	groupAccess := map[string]bool{session.CreatedBy: true}
	for _, user := range members {
		groupAccess[user] = true
	}
	directUsers := []string{}
	for _, user := range users {
		if !groupAccess[user] {
			directUsers = append(directUsers, user)
		}
	}
	if len(directUsers) == 0 {
		return nil
	}
	var grants []store.RTCTarget
	if err := tx.Select("id,inviter_id").Where("session_id=? AND type='user' AND id IN ?", session.ID, directUsers).Find(&grants).Error; err != nil {
		return err
	}
	pairs := []directmessagepolicy.Pair{}
	byUser := map[string]directmessagepolicy.Pair{}
	for _, grant := range grants {
		inviter := grant.InviterID
		if inviter == "" {
			inviter = session.CreatedBy
		}
		pair := directmessagepolicy.Pair{SenderID: inviter, RecipientID: grant.ID}
		pairs = append(pairs, pair)
		byUser[grant.ID] = pair
	}
	allowed, err := s.direct.AllowedPairs(tx, pairs)
	if err != nil {
		return err
	}
	for _, connection := range connections {
		if eligible[connection.ID] && !groupAccess[connection.UserID] {
			eligible[connection.ID] = allowed[byUser[connection.UserID]]
		}
	}
	return nil
}
