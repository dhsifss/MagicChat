package conversation

import (
	"app/internal/config"
	"app/internal/store"
	"testing"
	"time"
)

func TestUnreadBadgeFollowsVisibleUnmutedConversationProjection(t *testing.T) {
	db := openConversationTestDB(t)
	now := time.Now().UTC()
	alice := insertConversationTestUser(t, db, "badge-alice@example.com", "Alice", now)
	bob := insertConversationTestUser(t, db, "badge-bob@example.com", "Bob", now)
	first := insertPinTestConversation(t, db, alice, bob, "first", now, now)
	second := insertPinTestConversation(t, db, alice, bob, "second", now, now)
	for _, id := range []string{first.ID, second.ID} {
		if err := db.Model(&store.Conversation{}).Where("id = ?", id).Update("last_message_seq", 4).Error; err != nil {
			t.Fatal(err)
		}
	}
	service := NewService(Dependencies{DB: db, Apps: config.AppsConfig{AIAssistantSecret: "test-secret"}})
	if count, err := service.UnreadBadgeCount(t.Context(), alice.ID); err != nil || count != 8 {
		t.Fatal(count, err)
	}
	var conversations int64
	if err := db.Model(&store.Conversation{}).Count(&conversations).Error; err != nil || conversations != 2 {
		t.Fatal("badge projection created a conversation", conversations, err)
	}
	if _, err := service.SetMuted(t.Context(), SetMuteCommand{AccountID: alice.ID, ConversationID: second.ID, Muted: true}); err != nil {
		t.Fatal(err)
	}
	if count, err := service.UnreadBadgeCount(t.Context(), alice.ID); err != nil || count != 4 {
		t.Fatal(count, err)
	}
	if count, err := service.UnreadBadgeCount(t.Context(), bob.ID); err != nil || count != 8 {
		t.Fatal("badge not user scoped", count, err)
	}
	seq := int64(4)
	if _, err := service.MarkRead(t.Context(), ReadCommand{AccountID: alice.ID, ConversationID: first.ID, UpToSeq: &seq}); err != nil {
		t.Fatal(err)
	}
	if count, err := service.UnreadBadgeCount(t.Context(), alice.ID); err != nil || count != 0 {
		t.Fatal("read did not clear badge", count, err)
	}
}

func TestUnreadBadgeHasNoConversationPageLimitAndHonorsTopicVisibility(t *testing.T) {
	db := openConversationTestDB(t)
	now := time.Now().UTC()
	alice := insertConversationTestUser(t, db, "badge-many@example.com", "Alice", now)
	bob := insertConversationTestUser(t, db, "badge-many-peer@example.com", "Bob", now)
	for i := 0; i < 35; i++ {
		conversation := insertPinTestConversation(t, db, alice, bob, "unread", now, now)
		if err := db.Model(&store.Conversation{}).Where("id=?", conversation.ID).Update("last_message_seq", 1).Error; err != nil {
			t.Fatal(err)
		}
	}
	service := NewService(Dependencies{DB: db})
	if count, err := service.UnreadBadgeCount(t.Context(), alice.ID); err != nil || count != 35 {
		t.Fatal("badge was paginated", count, err)
	}
	parent, source := insertConversationTopicFixture(t, db, alice, bob, now)
	topic, err := service.CreateTopic(t.Context(), CreateTopicCommand{Actor: actorFromTestUser(alice), ParentConversationID: parent.ID, SourceMessageID: source.ID})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&store.ConversationMember{}).Where("conversation_id=? AND member_id=?", parent.ID, alice.ID).Update("last_read_seq", parent.LastMessageSeq).Error; err != nil {
		t.Fatal(err)
	}
	setTopicListState(t, db, alice.ID, topic.Conversation.ID, now, 4, 1)
	if count, err := service.UnreadBadgeCount(t.Context(), alice.ID); err != nil || count != 38 {
		t.Fatal("topic cursor missing", count, err)
	}
	if err := db.Model(&store.ConversationTopic{}).Where("conversation_id=?", topic.Conversation.ID).Update("archived_at", now).Error; err != nil {
		t.Fatal(err)
	}
	if count, err := service.UnreadBadgeCount(t.Context(), alice.ID); err != nil || count != 35 {
		t.Fatal("archived topic counted", count, err)
	}
	if err := db.Model(&store.ConversationTopic{}).Where("conversation_id=?", topic.Conversation.ID).Update("archived_at", nil).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&store.ConversationMember{}).Where("conversation_id=? AND member_id=?", parent.ID, alice.ID).Update("left_at", now).Error; err != nil {
		t.Fatal(err)
	}
	if count, err := service.UnreadBadgeCount(t.Context(), alice.ID); err != nil || count != 35 {
		t.Fatal("inaccessible topic counted", count, err)
	}
}
