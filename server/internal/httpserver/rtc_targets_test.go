package httpserver

import (
	"app/internal/realtime"
	"app/internal/store"
	"context"
	"encoding/json"
	"github.com/google/uuid"
	"testing"
	"time"
)

func TestSharedRTCEventsStayWithinEachNotificationDestination(t *testing.T) {
	_, db := newTestRouter(t)
	if err := db.AutoMigrate(&store.RTCSession{}, &store.RTCTarget{}, &store.RTCOutbox{}); err != nil {
		t.Fatal(err)
	}
	pool := realtime.NewConnectionPool(realtime.Options{})
	connections := []*realtime.Connection{}
	users := []string{}
	for i := 0; i < 5; i++ {
		id := uuid.NewString()
		users = append(users, id)
		if err := db.Create(&store.User{ID: id, Email: id + "@test.invalid", Name: "RTC test", Status: "active"}).Error; err != nil {
			t.Fatal(err)
		}
		connection := realtime.NewConnection(uuid.NewString(), id, 16, nil)
		pool.Register(connection)
		connections = append(connections, connection)
		defer pool.Unregister(connection)
	}
	session := store.RTCSession{ID: uuid.NewString(), Targeted: true, Kind: "meeting", MediaMode: "audio", Status: "open", CreatedBy: users[0], CreatedAt: time.Now()}
	if err := db.Omit("ConversationID").Create(&session).Error; err != nil {
		t.Fatal(err)
	}
	conversations := []string{}
	for i := 1; i < 4; i++ {
		id := uuid.NewString()
		conversations = append(conversations, id)
		kind := "group"
		targetID := id
		if i == 3 {
			kind = "direct"
			targetID = users[i]
		}
		if err := db.Create(&store.Conversation{ID: id, Kind: kind, Status: "active", CreatedByUserID: users[0]}).Error; err != nil {
			t.Fatal(err)
		}
		for _, user := range []string{users[0], users[i]} {
			if err := db.Create(&store.ConversationMember{ConversationID: id, MemberID: user, MemberType: "user", Role: "member"}).Error; err != nil {
				t.Fatal(err)
			}
		}
		targetType := "group"
		if i == 3 {
			targetType = "user"
		}
		if err := db.Create(&store.RTCTarget{SessionID: session.ID, Type: targetType, ID: targetID, ConversationID: id}).Error; err != nil {
			t.Fatal(err)
		}
		message := store.Message{ID: uuid.NewString(), ConversationID: id, Seq: 1, SenderType: "system", Body: json.RawMessage(`{"type":"text","content":"meeting"}`), CreatedAt: time.Now()}
		if err := db.Create(&message).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&store.RTCOutbox{ID: uuid.NewString(), SessionID: session.ID, Event: "rtc.message.created", MessageID: message.ID, CreatedAt: time.Now().Add(time.Second)}).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Create(&store.RTCOutbox{ID: uuid.NewString(), SessionID: session.ID, Event: realtime.EventRTCSessionUpdated, CreatedAt: time.Now().Add(time.Second)}).Error; err != nil {
		t.Fatal(err)
	}
	s := &Server{db: db, realtime: pool}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); s.runRTCEvents(ctx) }()
	defer func() { cancel(); <-done }()
	for i, connection := range connections[:4] {
		count := 2
		if i == 0 {
			count = 4
		}
		messages := 0
		updates := 0
		for j := 0; j < count; j++ {
			select {
			case event := <-connection.Outgoing():
				if event.Event == realtime.EventMessageCreated {
					var payload messageCreatedEventPayload
					if err := json.Unmarshal(event.Payload, &payload); err != nil {
						t.Fatal(err)
					}
					if i > 0 && payload.Message.ConversationID != conversations[i-1] {
						t.Fatalf("user %d received another destination: %s", i, event.Payload)
					}
					messages++
				} else if event.Event == realtime.EventRTCSessionUpdated {
					updates++
				} else {
					t.Fatalf("unexpected event: %s", event.Event)
				}
			case <-time.After(3 * time.Second):
				t.Fatalf("user %d missed event %d", i, j)
			}
		}
		if updates != 1 || (i > 0 && messages != 1) {
			t.Fatalf("user %d messages=%d updates=%d", i, messages, updates)
		}
	}
	select {
	case event := <-connections[4].Outgoing():
		t.Fatalf("outsider received: %+v", event)
	default:
	}
}
