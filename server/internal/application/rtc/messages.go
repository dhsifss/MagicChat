package rtc

import (
	"app/internal/store"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"time"
)

func recordMessage(tx *gorm.DB, v store.RTCSession) error {
	purpose := ""
	if v.Status == "ringing" || v.Status == "open" {
		purpose = "meeting_started"
		if v.Kind == "call" {
			purpose = "call_started"
		}
	}
	if v.Status == "ended" {
		purpose = "session_ended"
	}
	if purpose == "" {
		return nil
	}
	if !v.Targeted {
		if err := recordMessageAt(tx, v, purpose, v.ConversationID); err != nil {
			return err
		}
		if !v.HasTargets {
			return nil
		}
	}
	var targets []store.RTCTarget
	if err := tx.Where("session_id=?", v.ID).Order("conversation_id").Find(&targets).Error; err != nil {
		return err
	}
	for _, target := range targets {
		if target.InviterID == "" {
			target.InviterID = v.CreatedBy
		}
		var count int64
		if err := tx.Model(&store.Conversation{}).Where("id=? AND status='active'", target.ConversationID).
			Where("EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id=conversations.id AND cm.member_type='user' AND cm.member_id=? AND cm.left_at IS NULL)", target.InviterID).Count(&count).Error; err != nil {
			return err
		}
		if count == 0 {
			continue
		}
		if err := recordMessageAt(tx, v, purpose, target.ConversationID); err != nil {
			return err
		}
	}
	return nil
}
func recordMessageAt(tx *gorm.DB, v store.RTCSession, purpose, conversationID string) error {
	key := "magicchat:rtc:" + v.ID + ":" + purpose
	if v.Targeted || conversationID != v.ConversationID {
		key += ":" + conversationID
	}
	id := uuid.NewSHA1(uuid.NameSpaceOID, []byte(key)).String()
	var n int64
	if e := tx.Model(&store.Message{}).Where("id = ?", id).Count(&n).Error; e != nil {
		return e
	}
	if n > 0 {
		return nil
	}
	var conversation store.Conversation
	if e := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&conversation, "id = ?", conversationID).Error; e != nil {
		return e
	}
	var creator store.User
	if e := tx.First(&creator, "id = ?", v.CreatedBy).Error; e != nil && !errors.Is(e, gorm.ErrRecordNotFound) {
		return e
	}
	name := creator.Nickname
	if name == "" {
		name = creator.Name
	}
	if name == "" {
		name = "成员"
	}
	kind := "语音会议"
	if v.Kind == "call" {
		kind = "语音通话"
		if v.MediaMode == "video" {
			kind = "视频通话"
		}
	} else if v.MediaMode == "video" {
		kind = "视频会议"
	}
	now := time.Now().UTC()
	content := fmt.Sprintf("%s发起了%s（%s）。", name, kind, v.CreatedAt.UTC().Format(time.RFC3339))
	if v.Status == "ended" {
		reason := map[string]string{"completed": "已结束", "rejected": "已拒绝", "cancelled": "已取消", "missed": "未接听", "busy": "忙线", "connection_failed": "连接失败", "service_unavailable": "服务暂不可用", "permission_revoked": "权限已撤销", "recovery_expired": "恢复超时", "join_expired": "连接超时"}[v.EndReason]
		if reason == "" {
			reason = "已结束"
		}
		duration := int64(0)
		if v.StartedAt != nil && v.EndedAt != nil {
			duration = int64(v.EndedAt.Sub(*v.StartedAt).Seconds())
			if duration < 0 {
				duration = 0
			}
		}
		content = fmt.Sprintf("%s发起的%s%s，通话时长 %02d:%02d（%s）。", name, kind, reason, duration/60, duration%60, now.Format(time.RFC3339))
	}
	body, _ := json.Marshal(map[string]any{"type": "text", "content": content, "rtc": map[string]any{"session_id": v.ID, "purpose": purpose, "version": v.Version}})
	message := store.Message{ID: id, ConversationID: conversation.ID, Seq: conversation.LastMessageSeq + 1, SenderType: store.MessageSenderTypeSystem, Body: body, Summary: content, CreatedAt: now, UpdatedAt: now}
	if e := tx.Create(&message).Error; e != nil {
		return e
	}
	if e := tx.Model(&store.Conversation{}).Where("id = ?", conversation.ID).Updates(map[string]any{"last_message_at": now, "last_message_id": id, "last_message_seq": message.Seq, "last_message_summary": content, "updated_at": now}).Error; e != nil {
		return e
	}
	return tx.Create(&store.RTCOutbox{ID: uuid.NewString(), SessionID: v.ID, Event: "rtc.message.created", Version: v.Version, MessageID: id, CreatedAt: now, CompletedAt: &now}).Error
}
