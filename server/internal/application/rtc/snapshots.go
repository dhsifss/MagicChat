package rtc

import (
	"app/internal/store"
	"time"

	"gorm.io/gorm"
)

// snapshotViews batches the read-only data for a page. Both the single-session
// API and active list use this builder so their permissions cannot diverge.
func (s *Service) snapshotViews(tx *gorm.DB, a Actor, sessions []store.RTCSession) ([]Snapshot, error) {
	views := []Snapshot{}
	if len(sessions) == 0 {
		return views, nil
	}
	targeted, err := s.targetedViewData(tx, a, sessions)
	if err != nil {
		return nil, err
	}
	conversationIDs := make([]string, 0, len(sessions))
	for _, session := range sessions {
		if !session.Targeted {
			conversationIDs = append(conversationIDs, session.ConversationID)
		}
	}
	var access []struct {
		ConversationID string
		MemberRole     string
	}
	if err := tx.Table("conversations c").Select("c.id AS conversation_id, cm.role AS member_role").
		Joins("JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.member_type = 'user' AND cm.member_id = ? AND cm.left_at IS NULL", a.UserID).
		Joins("JOIN users u ON u.id = cm.member_id AND u.status = ?", store.UserStatusActive).
		Where("c.id IN ? AND c.status = ? AND c.kind IN ?", conversationIDs, store.ConversationStatusActive, []string{"direct", "group"}).Find(&access).Error; err != nil {
		return nil, err
	}
	roles := make(map[string]string, len(access))
	for _, row := range access {
		roles[row.ConversationID] = row.MemberRole
	}
	ids := make([]string, 0, len(sessions))
	conversationIDs = conversationIDs[:0]
	for _, session := range sessions {
		_, ok := roles[session.ConversationID]
		if session.Targeted || session.HasTargets {
			_, ok = targeted[session.ID]
		}
		if ok {
			ids = append(ids, session.ID)
			if !session.Targeted {
				if _, member := roles[session.ConversationID]; member {
					conversationIDs = append(conversationIDs, session.ConversationID)
				}
			}
		}
	}
	if len(ids) == 0 {
		return views, nil
	}
	preferences, err := s.preferenceView(tx, a)
	if err != nil {
		return nil, err
	}
	var lease store.RTCUserLease
	leaseResult := tx.Where("user_id = ?", a.UserID).Limit(1).Find(&lease)
	if leaseResult.Error != nil {
		return nil, leaseResult.Error
	}
	var rooms []store.RTCRoom
	if err := tx.Where("session_id IN ?", ids).Find(&rooms).Error; err != nil {
		return nil, err
	}
	roomIDs := make(map[string]string, len(rooms))
	for _, room := range rooms {
		roomIDs[room.SessionID] = room.ID
	}
	var members []struct {
		ConversationID string
		UserID         string
		Name           string
		Avatar         string
	}
	if err := tx.Model(&store.ConversationMember{}).
		Select("conversation_members.conversation_id, users.id AS user_id, CASE WHEN users.nickname <> '' THEN users.nickname ELSE users.name END AS name, users.avatar").
		Joins("JOIN users ON users.id = conversation_members.member_id").
		Where("conversation_members.conversation_id IN ? AND conversation_members.member_type = 'user' AND conversation_members.left_at IS NULL", conversationIDs).Find(&members).Error; err != nil {
		return nil, err
	}
	membersByConversation := map[string][]Member{}
	for _, member := range members {
		membersByConversation[member.ConversationID] = append(membersByConversation[member.ConversationID], Member{UserID: member.UserID, Name: member.Name, Avatar: member.Avatar})
	}
	var participants []store.RTCParticipant
	if err := tx.Where("session_id IN ?", ids).Find(&participants).Error; err != nil {
		return nil, err
	}
	participantsBySession := map[string][]store.RTCParticipant{}
	for _, participant := range participants {
		participantsBySession[participant.SessionID] = append(participantsBySession[participant.SessionID], participant)
	}
	var connections []store.RTCConnection
	if err := tx.Where("session_id IN ? AND (status <> 'left' OR user_id = ?)", ids, a.UserID).Order("generation ASC").Find(&connections).Error; err != nil {
		return nil, err
	}
	connectionsBySession := map[string][]store.RTCConnection{}
	for _, connection := range connections {
		connectionsBySession[connection.SessionID] = append(connectionsBySession[connection.SessionID], connection)
	}
	var invitations []store.RTCInvitation
	if err := tx.Where("session_id IN ? AND user_id = ?", ids, a.UserID).Find(&invitations).Error; err != nil {
		return nil, err
	}
	invitationsBySession := map[string][]store.RTCInvitation{}
	for _, invitation := range invitations {
		invitationsBySession[invitation.SessionID] = append(invitationsBySession[invitation.SessionID], invitation)
	}
	now := time.Now().UTC()
	for _, session := range sessions {
		role, accessible := roles[session.ConversationID]
		if session.Targeted || session.HasTargets {
			_, accessible = targeted[session.ID]
			if role == "" {
				role = "member"
			}
		}
		roomID, hasRoom := roomIDs[session.ID]
		if !accessible || !hasRoom {
			continue
		}
		view := Snapshot{RTCSession: session, ConversationID: session.ConversationID, RoomID: roomID, DeviceRingEnabled: preferences.DeviceRingEnabled,
			Members: []Member{}, Participants: []store.RTCParticipant{}, Connections: []ConnectionView{}, Invitations: []store.RTCInvitation{}, AllowedActions: []string{}, ServerTime: now}
		if session.Targeted || session.HasTargets {
			data := targeted[session.ID]
			view.ConversationIDs = data.conversations
			if !session.Targeted {
				if _, ok := roles[session.ConversationID]; ok {
					view.ConversationIDs = append(view.ConversationIDs, session.ConversationID)
				}
			}
			if len(data.conversations) > 0 {
				view.ConversationID = data.conversations[0]
			}
			view.Members = append(view.Members, data.members...)
			if !session.Targeted {
				if _, member := roles[session.ConversationID]; member {
					view.Members = append(view.Members, membersByConversation[session.ConversationID]...)
				}
			}
			seen := map[string]bool{}
			unique := []Member{}
			for _, m := range view.Members {
				if !seen[m.UserID] {
					seen[m.UserID] = true
					unique = append(unique, m)
				}
			}
			view.Members = unique
		} else {
			view.ConversationIDs = []string{session.ConversationID}
			view.Members = append(view.Members, membersByConversation[session.ConversationID]...)
		}
		view.Participants = append(view.Participants, participantsBySession[session.ID]...)
		view.Invitations = append(view.Invitations, invitationsBySession[session.ID]...)
		if leaseResult.RowsAffected != 0 {
			view.Lease = &lease
		}
		for _, connection := range connectionsBySession[session.ID] {
			phase, deadline := Phase(connection)
			cv := ConnectionView{connection, phase, deadline}
			view.Connections = append(view.Connections, cv)
			if connection.UserID == a.UserID && connection.LoginSessionID == a.LoginSessionID && connection.DeviceID == a.DeviceID {
				view.Connection = &cv
			}
		}
		manager := role == "owner" || role == "admin"
		eligible := true
		for _, participant := range view.Participants {
			if participant.UserID == a.UserID {
				eligible = !participant.Removed
				manager = manager || (!participant.Removed && (participant.Role == "host" || participant.Role == "cohost"))
				break
			}
		}
		// Direct calls also depend on the other user's membership, account and
		// friendship/block policy. Keep the authoritative shared policy check.
		if eligible && (session.Kind == "call" || session.Targeted || session.HasTargets) && session.Status != "ended" && session.Status != "preparing" {
			eligible = s.eligible(tx, session, a.UserID) == nil
		}
		if session.Status == "preparing" && (session.CreatedBy == a.UserID || (session.Kind == "meeting" && manager)) {
			view.AllowedActions = append(view.AllowedActions, "end")
		}
		if eligible && session.Status != "ended" && session.Status != "preparing" {
			if session.Kind == "call" {
				view.AllowedActions = append(view.AllowedActions, "end")
			} else if manager {
				view.AllowedActions = append(view.AllowedActions, "end", "manage", "invite")
			}
			if session.Status != "ringing" {
				if !session.Locked || manager || hasConnection(connectionsBySession[session.ID], a.UserID) {
					view.AllowedActions = append(view.AllowedActions, "join")
				}
				view.AllowedActions = append(view.AllowedActions, "leave")
			}
			for _, invitation := range view.Invitations {
				if invitation.Status == "pending" && invitation.ExpiresAt.After(now) {
					view.AllowedActions = append(view.AllowedActions, "accept", "reject")
					break
				}
			}
		}
		views = append(views, view)
	}
	return views, nil
}
