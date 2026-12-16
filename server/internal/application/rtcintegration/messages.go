package rtcintegration

import (
	"app/internal/application/message"
	"context"
	"encoding/json"
	"errors"
	"unicode/utf8"

	"gorm.io/gorm"
)

type EventNotification struct {
	ActorID        string          `json:"actor_id"`
	ActorSID       string          `json:"actor_sid"`
	ConversationID string          `json:"conversation_id"`
	MessageType    string          `json:"message_type"`
	Content        json.RawMessage `json:"content"`
}
type NotificationWriter func(context.Context, *gorm.DB, message.IntegrationNotificationCommand) (message.CreateResult, func(), error)

func (s *EventReceiver) recordMessage(ctx context.Context, tx *gorm.DB, n *EventNotification, id, client string) error {
	if n == nil || s.WriteMessage == nil {
		return errors.New("notification content/writer required")
	}
	var body struct {
		Type string `json:"type"`
	}
	if len(n.Content) > 16<<10 || !utf8.Valid(n.Content) || json.Unmarshal(n.Content, &body) != nil || body.Type != n.MessageType || (n.MessageType != "text" && n.MessageType != "markdown" && n.MessageType != "card") {
		return errors.New("invalid notification content")
	}
	_, _, err := s.WriteMessage(ctx, tx, message.IntegrationNotificationCommand{ClientID: client, ActorID: n.ActorID, ConversationID: n.ConversationID, ClientMessageID: "event:" + id, MessageID: id, Body: n.Content})
	return err
}
