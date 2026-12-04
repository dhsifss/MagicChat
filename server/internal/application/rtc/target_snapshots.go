package rtc

import (
	"app/internal/application/rtcaccess"
	"app/internal/store"
	"gorm.io/gorm"
)

type targetViewData struct {
	conversations []string
	members       []Member
}

func (s *Service) targetedViewData(tx *gorm.DB, a Actor, sessions []store.RTCSession) (map[string]*targetViewData, error) {
	data := map[string]*targetViewData{}
	ids := []string{}
	for _, session := range sessions {
		if session.Targeted || session.HasTargets {
			ids = append(ids, session.ID)
		}
	}
	if len(ids) == 0 {
		return data, nil
	}
	var allowed []string
	if err := tx.Table("rtc_sessions s").Joins("JOIN users viewer ON viewer.id=?", a.UserID).
		Where("s.id IN ?", ids).Where(rtcaccess.Predicate("s", "viewer.id")).Pluck("s.id", &allowed).Error; err != nil {
		return nil, err
	}
	if len(allowed) == 0 {
		return data, nil
	}
	for _, id := range allowed {
		data[id] = &targetViewData{conversations: []string{}, members: []Member{}}
	}
	var destinations []struct{ SessionID, ConversationID string }
	if err := tx.Table("rtc_targets t").Select("t.session_id,t.conversation_id").
		Joins("JOIN rtc_sessions s ON s.id=t.session_id").
		Joins("JOIN conversations c ON c.id=t.conversation_id AND c.status='active'").
		Joins("JOIN conversation_members m ON m.conversation_id=c.id AND m.member_type='user' AND m.member_id=? AND m.left_at IS NULL", a.UserID).
		Joins("JOIN conversation_members h ON h.conversation_id=c.id AND h.member_type='user' AND h.member_id=COALESCE(t.inviter_id,s.created_by) AND h.left_at IS NULL").
		Joins("JOIN users granting_user ON granting_user.id=h.member_id AND granting_user.status='active'").
		Where("(t.type='group' AND c.kind='group') OR (t.type='user' AND c.kind='direct')").
		Where("t.session_id IN ? AND (t.type='group' OR t.id=? OR s.created_by=? OR t.inviter_id=?)", allowed, a.UserID, a.UserID, a.UserID).
		Order("t.conversation_id").Find(&destinations).Error; err != nil {
		return nil, err
	}
	for _, destination := range destinations {
		data[destination.SessionID].conversations = append(data[destination.SessionID].conversations, destination.ConversationID)
	}
	var members []struct{ SessionID, UserID, Name, Avatar string }
	// Membership grants stay in the destination groups. The snapshot only lists
	// explicit invitees and participants rather than expanding every group.
	if err := tx.Raw(`SELECT p.session_id,u.id AS user_id,CASE WHEN u.nickname<>'' THEN u.nickname ELSE u.name END AS name,u.avatar
 FROM rtc_participants p JOIN users u ON u.id=p.user_id AND u.status='active' WHERE p.session_id IN ? AND p.removed=false
 UNION SELECT t.session_id,u.id AS user_id,CASE WHEN u.nickname<>'' THEN u.nickname ELSE u.name END AS name,u.avatar
 FROM rtc_targets t JOIN users u ON u.id=t.id AND u.status='active' WHERE t.session_id IN ? AND t.type='user'`, allowed, allowed).Scan(&members).Error; err != nil {
		return nil, err
	}
	for _, member := range members {
		data[member.SessionID].members = append(data[member.SessionID].members, Member{UserID: member.UserID, Name: member.Name, Avatar: member.Avatar})
	}
	return data, nil
}
