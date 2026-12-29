package mobilepush

import (
	conversationapp "app/internal/application/conversation"
	"app/internal/store"
	"context"
	"github.com/google/uuid"
	"testing"
	"time"
)

func TestPostgresBadgeReadDoesNotReserveAnotherConnectionInsideInstallationLock(t *testing.T) {
	service, db, now := newPostgresPushTestService(t)
	sender := insertPushUser(t, db, "badge-sender@example.com")
	user := insertPushUser(t, db, "badge-recipient@example.com")
	conversation := insertPushConversation(t, db, user, sender, now)
	_, err := registerPushTestGrant(t, service, db, RegisterGrantCommand{UserID: user.ID, InstallationID: uuid.NewString(), GatewayGrantID: uuid.NewString(), SendToken: "badge-postgres-abcdefghijklmnopqrstuvwxyz", Platform: "android", ExpiresAt: now.Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	insertPostgresPushMessage(t, db, conversation.ID, sender.ID, 1, now)
	if _, err := service.ExpandEventBatch(t.Context(), 10); err != nil {
		t.Fatal(err)
	}
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	pool.SetMaxOpenConns(1)
	if err := db.Model(&store.Conversation{}).Where("id = ?", conversation.ID).Update("last_message_seq", 1).Error; err != nil {
		t.Fatal(err)
	}
	service.badges = conversationapp.NewService(conversationapp.Dependencies{DB: db})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if _, err := service.DispatchBatch(ctx, 10); err != nil {
		t.Fatal(err)
	}
	gateway := service.gateway.(*fakeGateway)
	if len(gateway.calls) != 1 || gateway.calls[0].Notification.Badge == nil || *gateway.calls[0].Notification.Badge != 1 {
		t.Fatal("badge lookup exhausted the one-connection pool")
	}
}
