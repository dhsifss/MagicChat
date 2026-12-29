package conversation

import (
	"app/internal/store"
	"context"
)

// UnreadBadgeCount reads all visible unmuted cursors without a UI page limit,
// profile loading or assistant creation. Topics use their own read cursor and
// require current access to the parent/source history, just like List.
func (s *Service) UnreadBadgeCount(ctx context.Context, userID string) (int, error) {
	db := s.db.WithContext(ctx)
	parents := db.Table("conversations c").Select("c.last_message_seq AS last_seq, cm.last_read_seq AS read_seq").
		Joins("JOIN conversation_members cm ON cm.conversation_id=c.id").
		Joins("LEFT JOIN conversation_user_preferences pref ON pref.conversation_id=c.id AND pref.user_id=?", userID).
		Where("cm.member_type=? AND cm.member_id=? AND cm.left_at IS NULL", store.ConversationMemberTypeUser, userID).
		Where("c.kind<>? AND c.status=?", store.ConversationKindTopic, store.ConversationStatusActive).
		Where("COALESCE(pref.notification_muted,false)=false AND (pref.hidden_through_seq IS NULL OR c.last_message_seq>pref.hidden_through_seq)")
	topics := db.Table("conversations c").Select("c.last_message_seq AS last_seq, participant.last_read_seq AS read_seq").
		Joins("JOIN conversation_topics topic ON topic.conversation_id=c.id").
		Joins("JOIN conversations parent ON parent.id=topic.parent_conversation_id").
		Joins("JOIN conversation_members member ON member.conversation_id=parent.id").
		Joins("JOIN conversation_topic_participants participant ON participant.conversation_id=c.id").
		Joins("LEFT JOIN conversation_user_preferences pref ON pref.conversation_id=c.id AND pref.user_id=?", userID).
		Where("participant.participant_type=? AND participant.participant_id=?", store.ConversationMemberTypeUser, userID).
		Where("member.member_type=? AND member.member_id=? AND member.left_at IS NULL", store.ConversationMemberTypeUser, userID).
		Where("c.kind=? AND c.status=? AND parent.status=? AND topic.archived_at IS NULL", store.ConversationKindTopic, store.ConversationStatusActive, store.ConversationStatusActive).
		Where("topic.source_message_seq >= CASE WHEN member.history_visible_from_seq<1 THEN 1 ELSE member.history_visible_from_seq END").
		Where("COALESCE(pref.notification_muted,false)=false AND (pref.hidden_through_seq IS NULL OR c.last_message_seq>pref.hidden_through_seq)")
	rows, err := db.Raw("SELECT last_seq, read_seq FROM (?) AS parent_badges UNION ALL SELECT last_seq, read_seq FROM (?) AS topic_badges", parents, topics).Rows()
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	var total int64
	for rows.Next() {
		var last, read int64
		if err := rows.Scan(&last, &read); err != nil {
			return 0, err
		}
		total += min(unreadCount(last, read), int64(2147483647)-total)
		if total >= 2147483647 {
			return 2147483647, nil
		}
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}
	return int(total), nil
}
