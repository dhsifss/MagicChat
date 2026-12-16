package oidcprovider

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	messageapp "app/internal/application/message"
	"app/internal/auth"
	"app/internal/config"
	"app/internal/store"
	"github.com/ory/fosite"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type NotificationCommand struct {
	AppID, ActorID, ConversationID, TargetUserID, IdempotencyKey string
	Body                                                         json.RawMessage
}
type NotificationResult struct {
	MessageID      string `json:"message_id"`
	ConversationID string `json:"conversation_id"`
	Created        bool   `json:"created"`
}
type documentNotificationRequest struct {
	TargetType string `json:"target_type"`
	TargetID   string `json:"target_id"`
	ResourceID string `json:"resource_id"`
	Title      string `json:"title"`
	URL        string `json:"url"`
}

func parseLegacyNotification(w http.ResponseWriter, r *http.Request, reg config.OIDCClient) (documentNotificationRequest, string, *notificationFailure) {
	var input documentNotificationRequest
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	if decodeJSON(r, &input) != nil || !validUUID(input.TargetID) || (input.TargetType != "user" && input.TargetType != "group") ||
		strings.TrimSpace(input.Title) == "" || !utf8.ValidString(input.Title) || utf8.RuneCountInString(input.Title) > 500 ||
		len(input.ResourceID) != 32 || strings.Trim(input.ResourceID, "0123456789abcdef") != "" || len(input.URL) > 2048 || strings.IndexFunc(input.Title, unicode.IsControl) >= 0 {
		return input, "", &notificationFailure{400, "invalid_request"}
	}
	key := r.Header.Get("Idempotency-Key")
	if len(r.Header.Values("Idempotency-Key")) != 1 || len(key) < 1 || len(key) > 128 || strings.IndexFunc(key, func(c rune) bool { return c < 33 || c > 126 }) >= 0 {
		return input, "", &notificationFailure{400, "invalid_idempotency_key"}
	}
	target, err := url.Parse(input.URL)
	if err != nil || target.User != nil || target.Fragment != "" || target.RawQuery != "" || target.ForceQuery ||
		(target.Scheme != "http" && target.Scheme != "https") || target.Path != "/studio/docs/"+input.ResourceID ||
		strings.ContainsAny(input.ResourceID, "/\\?#%") || target.RawPath != "" {
		return input, "", &notificationFailure{400, "invalid_resource_url"}
	}
	approvedOrigin := false
	for _, callback := range reg.RedirectURIs {
		u, err := url.Parse(callback)
		if err == nil && u.Scheme == target.Scheme && u.Host == target.Host {
			approvedOrigin = true
		}
	}
	if !approvedOrigin {
		return input, "", &notificationFailure{403, "resource_origin_not_registered"}
	}
	return input, key, nil
}

func (s *Service) documentNotificationLegacy(w http.ResponseWriter, r *http.Request, deps IntegrationDependencies, req fosite.AccessRequester) (afterCommit func()) {
	reg, _ := s.Storage.Registration(req.GetClient().GetID())
	if reg.NotificationAppID == "" || deps.SendNotification == nil {
		fail(w, 503, "notification_app_not_configured")
		return nil
	}
	input, key, validationFailure := parseLegacyNotification(w, r, reg)
	if validationFailure != nil {
		fail(w, validationFailure.status, validationFailure.code)
		return nil
	}
	db := s.Storage.db(r.Context())
	// Serialize retry records per registered client, across replicas.
	if err := db.Clauses(clause.OnConflict{DoNothing: true}).Create(&store.OIDCClientLock{ID: reg.ID}).Error; err != nil {
		fail(w, 500, "server_error")
		return nil
	}
	var lock store.OIDCClientLock
	if err := db.Clauses(clause.Locking{Strength: "UPDATE"}).First(&lock, "id = ?", reg.ID).Error; err != nil {
		fail(w, 500, "server_error")
		return nil
	}
	actor := req.GetSession().GetSubject()
	// Authenticate again after the lock: a concurrent refresh/logout may have
	// invalidated this delegation while the request was waiting.
	if _, err := s.Authenticate(r.Context(), bearer(r), "messages.documents.send", true); err != nil {
		failIntegrationAuthentication(w, err)
		return nil
	}
	visible, err := s.notificationTarget(r.Context(), req, input.TargetType, input.TargetID)
	if err != nil {
		fail(w, 500, "server_error")
		return nil
	}
	if !visible {
		fail(w, 403, "target_unavailable")
		return nil
	}
	encoded, _ := json.Marshal(input)
	digest := auth.HashSessionToken(string(encoded))
	recordKey := auth.HashSessionToken(reg.ID + "\x00" + actor + "\x00" + key)
	var record store.OIDCRecord
	err = db.First(&record, "kind = ? AND key = ?", "integration_notice", recordKey).Error
	if err == nil {
		var saved struct {
			Digest string
			Result NotificationResult
		}
		if json.Unmarshal([]byte(record.Payload), &saved) != nil {
			fail(w, 500, "server_error")
			return nil
		}
		if saved.Digest != digest {
			fail(w, 409, "idempotency_conflict")
			return nil
		}
		saved.Result.Created = false
		writeJSON(w, 200, saved.Result)
		return nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		fail(w, 500, "server_error")
		return nil
	}
	sess := req.GetSession().(*Session)
	check := DocumentAccessRequest{legacy: true, IntegrationID: reg.ID, Subject: actor, SID: s.SID(reg.ID, sess.ParentID), ResourceID: input.ResourceID, OperationKey: key, Targets: []NotificationTarget{{Type: input.TargetType, ID: input.TargetID}}, RequestDigest: digest}
	if deps.PrepareDocumentCheck != nil {
		deps.PrepareDocumentCheck(check)
		fail(w, 202, "document_check_pending")
		return nil
	}
	started := time.Now().UTC()
	approvalValidUntil := started.Add(5 * time.Second)
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	var title string
	var allowed bool
	var verifyErr error
	if deps.VerifyDocument != nil {
		title, allowed, verifyErr = deps.VerifyDocument(ctx, reg.ID, actor, s.SID(reg.ID, sess.ParentID), input.ResourceID)
	} else {
		var access DocumentAccessResult
		if deps.CheckDocument != nil {
			access, verifyErr = deps.CheckDocument(ctx, check)
		} else {
			access, verifyErr = s.checkDocumentHTTP(ctx, reg, check)
		}
		access.ValidUntil = minTime(access.ValidUntil, started.Add(5*time.Second))
		approvalValidUntil = access.ValidUntil
		if verifyErr == nil && access.Allowed && !validDocumentAccess(access, started) {
			verifyErr = errors.New("invalid document access check")
		}
		title, allowed = access.Title, access.Allowed
	}
	cancel()
	if verifyErr != nil {
		fail(w, 503, "document_access_check_unavailable")
		return nil
	}
	if !allowed {
		fail(w, 403, "document_access_denied")
		return nil
	}
	if strings.TrimSpace(title) == "" || !utf8.ValidString(title) || utf8.RuneCountInString(title) > 500 || strings.IndexFunc(title, unicode.IsControl) >= 0 {
		fail(w, 503, "document_access_check_unavailable")
		return nil
	}
	if _, err := s.Authenticate(r.Context(), bearer(r), "messages.documents.send", true); err != nil {
		failIntegrationAuthentication(w, err)
		return nil
	}
	if !validDocumentIntegrationID(reg.ID) {
		fail(w, 503, "invalid_document_integration")
		return nil
	}
	command := NotificationCommand{AppID: reg.NotificationAppID, ActorID: actor, IdempotencyKey: "oidc:" + recordKey, Body: notificationBody(title, "/documents/external/"+url.PathEscape(reg.ID)+"/"+input.ResourceID)}
	if input.TargetType == "group" {
		command.ConversationID = input.TargetID
	} else {
		command.TargetUserID = input.TargetID
	}
	// Message and durable retry receipt share one database transaction. An error
	// rolls back both; publishing notifications waits for the outer commit.
	var result NotificationResult
	var publish func()
	err = db.Transaction(func(tx *gorm.DB) error {
		var err error
		result, publish, err = deps.SendNotification(r.Context(), tx, command)
		if err != nil {
			return err
		}
		if !approvalValidUntil.After(time.Now()) {
			return &notificationFailure{503, "document_access_check_expired"}
		}
		payload, _ := json.Marshal(struct {
			Digest string
			Result NotificationResult
		}{digest, result})
		return tx.Create(&store.OIDCRecord{Kind: "integration_notice", Key: recordKey, ClientID: reg.ID, Subject: actor, ParentID: req.GetSession().(*Session).ParentID, Active: true, ExpiresAt: time.Now().UTC().Add(100 * 365 * 24 * time.Hour), Payload: string(payload)}).Error
	})
	if err != nil {
		var expired *notificationFailure
		if errors.As(err, &expired) {
			fail(w, expired.status, expired.code)
			return nil
		}
		status := 500
		code := "server_error"
		switch messageapp.ErrorCodeOf(err) {
		case messageapp.CodeForbidden, messageapp.CodeNotFound, messageapp.CodeDirectFriendshipRequired, messageapp.CodeDirectMessageUnavailable:
			status = 403
			code = "target_unavailable"
		case messageapp.CodeRateLimited:
			status = 429
			code = "rate_limited"
			retryAfter := 1
			var sendErr *messageapp.Error
			if errors.As(err, &sendErr) && sendErr.RetryAfterSeconds > 0 {
				retryAfter = sendErr.RetryAfterSeconds
			}
			w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
		case messageapp.CodeConflict:
			status = 409
			code = "conflict"
		}
		fail(w, status, code)
		return nil
	}
	writeJSON(w, 201, result)
	return publish
}
func (s *Service) notificationTarget(ctx context.Context, req fosite.AccessRequester, kind, id string) (bool, error) {
	db := s.Storage.db(ctx)
	actor := req.GetSession().GetSubject()
	if kind == "group" {
		var n int64
		if err := s.groupMember(db, actor, id).Count(&n).Error; err != nil || n == 0 {
			return false, err
		}
		reg, _ := s.Storage.Registration(req.GetClient().GetID())
		return s.integrationGroup(db, reg, id)
	}
	var n int64
	if err := s.directoryUsers(db, actor).Where("users.id = ?", id).Count(&n).Error; err != nil || n == 0 {
		return false, err
	}
	// Respect the same friendship/recipient-block boundary as user notifications.
	var blocks int64
	if err := db.Model(&store.UserBlock{}).Where("(blocker_user_id = ? AND blocked_user_id = ?) OR (blocker_user_id = ? AND blocked_user_id = ?)", id, actor, actor, id).Count(&blocks).Error; err != nil {
		return false, err
	}
	return blocks == 0, nil
}
