package oidcprovider

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	messageapp "app/internal/application/message"
	"app/internal/auth"
	"app/internal/store"
	"github.com/ory/fosite"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// Integration identity is the OIDC client ID, not another operator-maintained ID.
type NotificationTarget struct {
	Type string `json:"type"`
	ID   string `json:"id"`
}
type notificationBatchRequest struct {
	IntegrationID string               `json:"integration_id"`
	ResourceID    string               `json:"resource_id"`
	OperationKey  string               `json:"operation_key"`
	Targets       []NotificationTarget `json:"targets"`
}
type notificationTargetResult struct {
	NotificationTarget
	Status     string `json:"status"`
	MessageID  string `json:"message_id,omitempty"`
	Code       string `json:"code,omitempty"`
	Retryable  bool   `json:"retryable"`
	RetryAfter int    `json:"retry_after,omitempty"`
}
type notificationReceipt struct {
	Digest  string
	Results []notificationTargetResult
}

var documentResourceID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)

func validOperationKey(key string) bool {
	return len(key) > 0 && len(key) <= 128 && strings.IndexFunc(key, func(c rune) bool { return c < 33 || c > 126 }) < 0
}

func (s *Service) DocumentNotifications(w http.ResponseWriter, r *http.Request, deps IntegrationDependencies) func() {
	req, ok := s.integrationAuth(w, r, "messages.documents.send", true)
	if !ok {
		return nil
	}
	r.Body = http.MaxBytesReader(w, r.Body, 32<<10)
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		fail(w, 400, "invalid_request")
		return nil
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil {
		fail(w, 400, "invalid_request")
		return nil
	}
	r.Body = io.NopCloser(bytes.NewReader(raw))
	_, batch := fields["targets"]
	if _, exists := fields["operation_key"]; exists {
		batch = true
	}
	if _, exists := fields["integration_id"]; exists {
		batch = true
	}
	if !batch {
		return s.documentNotificationLegacyAtomic(w, r, deps, req, raw)
	}
	var input notificationBatchRequest
	if decodeJSON(r, &input) != nil || !documentResourceID.MatchString(input.ResourceID) || !validOperationKey(input.OperationKey) || len(input.Targets) < 1 || len(input.Targets) > 100 {
		fail(w, 400, "invalid_request")
		return nil
	}
	if !validDocumentIntegrationID(input.IntegrationID) {
		fail(w, 400, "invalid_request")
		return nil
	}
	if input.IntegrationID != req.GetClient().GetID() {
		fail(w, 403, "integration_mismatch")
		return nil
	}
	// An optional compatibility header cannot select a different operation.
	if keys := r.Header.Values("Idempotency-Key"); len(keys) > 1 || (len(keys) == 1 && keys[0] != input.OperationKey) {
		fail(w, 400, "invalid_idempotency_key")
		return nil
	}
	for _, target := range input.Targets {
		if (target.Type != "user" && target.Type != "group") || !validUUID(target.ID) {
			fail(w, 400, "invalid_request")
			return nil
		}
	}
	slices.SortFunc(input.Targets, func(a, b NotificationTarget) int {
		if cmp := strings.Compare(a.Type, b.Type); cmp != 0 {
			return cmp
		}
		return strings.Compare(a.ID, b.ID)
	})
	input.Targets = slices.Compact(input.Targets)
	encoded, _ := json.Marshal(input)
	digest := auth.HashSessionToken(string(encoded))
	reg, _ := s.Storage.Registration(input.IntegrationID)
	if reg.NotificationAppID == "" || deps.SendNotification == nil {
		fail(w, 503, "notification_app_not_configured")
		return nil
	}
	actor := req.GetSession().GetSubject()
	key := auth.HashSessionToken(input.IntegrationID + "\x00" + actor + "\x00" + input.OperationKey)
	var receipt notificationReceipt
	var callbacks []func()
	var operationFailure *notificationFailure
	// A lock per operation permits unrelated shares to proceed independently,
	// while retries on different replicas still share the same durable receipt.
	err = s.Storage.db(r.Context()).Transaction(func(tx *gorm.DB) error {
		initial := notificationReceipt{Digest: digest}
		for _, target := range input.Targets {
			initial.Results = append(initial.Results, notificationTargetResult{NotificationTarget: target, Retryable: true})
		}
		payload, _ := json.Marshal(initial)
		row := store.OIDCRecord{Kind: "integration_notice_batch", Key: key, ClientID: reg.ID, Subject: actor, ParentID: req.GetSession().(*Session).ParentID, Active: true, ExpiresAt: time.Now().UTC().Add(30 * 24 * time.Hour), Payload: string(payload)}
		if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&row).Error; err != nil {
			return err
		}
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&row, "kind = ? AND key = ?", "integration_notice_batch", key).Error; err != nil {
			return err
		}
		if legacy, err := legacyNotificationDigest(tx, key); err != nil {
			return err
		} else if legacy != "" {
			return &notificationFailure{409, "idempotency_conflict"}
		}
		// Keep the normalized operation reservation even when the reverse
		// check is temporarily unavailable. Roll back delivery work separately,
		// so a changed retry cannot repurpose the same key after a 503.
		workErr := tx.Transaction(func(tx *gorm.DB) error {
			ctx := context.WithValue(r.Context(), transactionKey{}, tx)
			if _, err := s.Authenticate(ctx, bearer(r), "messages.documents.send", true); err != nil {
				return notificationAuthenticationFailure(err)
			}
			if json.Unmarshal([]byte(row.Payload), &receipt) != nil {
				return errors.New("invalid notification receipt")
			}
			if receipt.Digest != digest {
				return &notificationFailure{409, "idempotency_conflict"}
			}
			if len(receipt.Results) != len(input.Targets) {
				return errors.New("incomplete notification receipt")
			}
			for i, result := range receipt.Results {
				if result.NotificationTarget != input.Targets[i] {
					return errors.New("invalid notification target receipt")
				}
			}
			pending := false
			for _, result := range receipt.Results {
				pending = pending || result.Retryable
			}
			if !pending {
				return nil
			}
			check := DocumentAccessRequest{IntegrationID: input.IntegrationID, Subject: actor, SID: s.SID(reg.ID, req.GetSession().(*Session).ParentID), ResourceID: input.ResourceID, OperationKey: input.OperationKey, Targets: input.Targets, RequestDigest: digest}
			if deps.PrepareDocumentCheck != nil {
				deps.PrepareDocumentCheck(check)
				return &notificationFailure{202, "document_check_pending"}
			}
			started := time.Now().UTC()
			verifyCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			var access DocumentAccessResult
			if deps.CheckDocument != nil {
				access, err = deps.CheckDocument(verifyCtx, check)
			} else {
				access, err = s.checkDocumentHTTP(verifyCtx, reg, check)
			}
			cancel()
			if err != nil {
				return &notificationFailure{503, "document_access_check_unavailable"}
			}
			if !access.Allowed {
				return &notificationFailure{403, "document_access_denied"}
			}
			access.ValidUntil = minTime(access.ValidUntil, started.Add(5*time.Second))
			if !validDocumentAccess(access, started) {
				return &notificationFailure{503, "document_access_check_unavailable"}
			}
			// Recheck after a potentially slow reverse call; it cannot extend an
			// expired user delegation or become a reusable permission cache.
			if _, err := s.Authenticate(ctx, bearer(r), "messages.documents.send", true); err != nil {
				return notificationAuthenticationFailure(err)
			}
			for i, target := range input.Targets {
				if !receipt.Results[i].Retryable {
					continue
				}
				if !access.ValidUntil.After(time.Now()) {
					return &notificationFailure{503, "document_access_check_expired"}
				}
				result := notificationTargetResult{NotificationTarget: target, Status: "failed"}
				visible, err := s.notificationTarget(ctx, req, target.Type, target.ID)
				if err != nil {
					return err
				}
				if !visible {
					result.Code = "target_unavailable"
					receipt.Results[i] = result
					continue
				}
				if target.Type == "group" {
					var group store.Conversation
					if err := tx.Select("posting_policy").First(&group, "id = ?", target.ID).Error; err != nil {
						return err
					}
					if group.PostingPolicy != store.ConversationPostingPolicyOpen {
						result.Code = "group_muted"
						receipt.Results[i] = result
						continue
					}
				}
				card, _ := json.Marshal(map[string]string{"type": "card", "title": access.Title, "description": documentFormatLabels[access.Format], "url": "/documents/external/" + url.PathEscape(reg.ID) + "/" + input.ResourceID})
				command := NotificationCommand{AppID: reg.NotificationAppID, ActorID: actor, IdempotencyKey: "oidc:" + auth.HashSessionToken(key+"\x00"+target.Type+"\x00"+target.ID), Body: card}
				if target.Type == "group" {
					command.ConversationID = target.ID
				} else {
					command.TargetUserID = target.ID
				}
				var sent NotificationResult
				var publish func()
				// Failed target writes are rolled back to a savepoint. Other targets
				// and the terminal/retryable result are committed together.
				err = tx.Transaction(func(targetTx *gorm.DB) error {
					var sendErr error
					sent, publish, sendErr = deps.SendNotification(context.WithValue(ctx, transactionKey{}, targetTx), targetTx, command)
					return sendErr
				})
				if err == nil {
					if sent.MessageID == "" {
						return errors.New("notification sender omitted message ID")
					}
					result.Status, result.MessageID = "sent", sent.MessageID
					if publish != nil {
						callbacks = append(callbacks, publish)
					}
				} else {
					result.Code, result.Retryable, result.RetryAfter = notificationSendFailure(err)
				}
				receipt.Results[i] = result
			}
			if !access.ValidUntil.After(time.Now()) {
				return &notificationFailure{503, "document_access_check_expired"}
			}
			if _, err := s.Authenticate(ctx, bearer(r), "messages.documents.send", true); err != nil {
				return notificationAuthenticationFailure(err)
			}
			payload, err = json.Marshal(receipt)
			if err != nil {
				return err
			}
			return tx.Model(&store.OIDCRecord{}).Where("kind = ? AND key = ?", "integration_notice_batch", key).Update("payload", string(payload)).Error
		})
		if errors.As(workErr, &operationFailure) {
			return nil
		}
		return workErr
	})
	if err == nil && operationFailure != nil {
		if operationFailure.status == 401 {
			w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
		}
		fail(w, operationFailure.status, operationFailure.code)
		return nil
	}
	if err != nil {
		var failure *notificationFailure
		if errors.As(err, &failure) {
			fail(w, failure.status, failure.code)
		} else {
			fail(w, 500, "server_error")
		}
		return nil
	}
	sent, retryAfter := 0, 0
	for _, result := range receipt.Results {
		if result.Status == "sent" {
			sent++
		}
		if result.RetryAfter > 0 && (retryAfter == 0 || result.RetryAfter < retryAfter) {
			retryAfter = result.RetryAfter
		}
	}
	if retryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
	}
	writeJSON(w, 200, map[string]any{"sent": sent, "results": receipt.Results})
	if len(callbacks) == 0 {
		return nil
	}
	return func() {
		for _, publish := range callbacks {
			publish()
		}
	}
}

func (s *Service) documentNotificationLegacyAtomic(w http.ResponseWriter, r *http.Request, deps IntegrationDependencies, req fosite.AccessRequester, raw []byte) func() {
	reg, _ := s.Storage.Registration(req.GetClient().GetID())
	if reg.NotificationAppID == "" || deps.SendNotification == nil {
		return s.documentNotificationLegacy(w, r, deps, req)
	}
	validation := r.Clone(r.Context())
	validation.Body = io.NopCloser(bytes.NewReader(raw))
	input, key, validationFailure := parseLegacyNotification(w, validation, reg)
	if validationFailure != nil {
		fail(w, validationFailure.status, validationFailure.code)
		return nil
	}
	canonical, _ := json.Marshal(input)
	digest := "legacy:" + auth.HashSessionToken(string(canonical))
	client, actor := req.GetClient().GetID(), req.GetSession().GetSubject()
	recordKey := auth.HashSessionToken(client + "\x00" + actor + "\x00" + key)
	rec := httptest.NewRecorder()
	for k, v := range w.Header() {
		rec.Header()[k] = slices.Clone(v)
	}
	var publish func()
	err := s.Storage.db(r.Context()).Transaction(func(tx *gorm.DB) error {
		payload, _ := json.Marshal(notificationReceipt{Digest: digest})
		row := store.OIDCRecord{Kind: "integration_notice_batch", Key: recordKey, ClientID: client, Subject: actor, Active: true, ExpiresAt: time.Now().UTC().Add(30 * 24 * time.Hour), Payload: string(payload)}
		if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&row).Error; err != nil {
			return err
		}
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&row, "kind = ? AND key = ?", "integration_notice_batch", recordKey).Error; err != nil {
			return err
		}
		if legacy, err := legacyNotificationDigest(tx, recordKey); err != nil {
			return err
		} else if legacy != "" && "legacy:"+legacy != digest {
			return &notificationFailure{409, "idempotency_conflict"}
		}
		var receipt notificationReceipt
		if json.Unmarshal([]byte(row.Payload), &receipt) != nil {
			return errors.New("invalid notification reservation")
		}
		if receipt.Digest != digest {
			return &notificationFailure{409, "idempotency_conflict"}
		}
		publish = s.documentNotificationLegacy(rec, r.WithContext(context.WithValue(r.Context(), transactionKey{}, tx)), deps, req)
		return nil
	})
	if err != nil {
		var failure *notificationFailure
		if errors.As(err, &failure) {
			fail(w, failure.status, failure.code)
		} else {
			fail(w, 500, "server_error")
		}
		return nil
	}
	for k, v := range rec.Header() {
		w.Header()[k] = v
	}
	w.WriteHeader(rec.Code)
	_, _ = w.Write(rec.Body.Bytes())
	return publish
}

func legacyNotificationDigest(db *gorm.DB, key string) (string, error) {
	var row store.OIDCRecord
	err := db.Select("payload").First(&row, "kind = ? AND key = ?", "integration_notice", key).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	var saved struct{ Digest string }
	if json.Unmarshal([]byte(row.Payload), &saved) != nil || saved.Digest == "" {
		return "", errors.New("invalid legacy notification receipt")
	}
	return saved.Digest, nil
}

func validDocumentIntegrationID(id string) bool {
	return id != "" && len(id) <= 120 && id != "." && id != ".." && strings.IndexFunc(id, func(c rune) bool {
		return unicode.IsControl(c) || unicode.IsSpace(c) || strings.ContainsRune("/\\?#", c)
	}) < 0
}

type notificationFailure struct {
	status int
	code   string
}

func (e *notificationFailure) Error() string { return e.code }

func notificationAuthenticationFailure(err error) error {
	var storageErr *providerStorageError
	if errors.As(err, &storageErr) {
		return &notificationFailure{503, "temporarily_unavailable"}
	}
	return &notificationFailure{401, "invalid_token"}
}

func notificationSendFailure(err error) (code string, retryable bool, retryAfter int) {
	switch messageapp.ErrorCodeOf(err) {
	case messageapp.CodeForbidden, messageapp.CodeNotFound, messageapp.CodeDirectFriendshipRequired, messageapp.CodeDirectMessageUnavailable:
		return "target_unavailable", false, 0
	case messageapp.CodeInvalidRequest, messageapp.CodeConflict:
		return "delivery_rejected", false, 0
	case messageapp.CodeRateLimited:
		seconds := 1
		var sendErr *messageapp.Error
		if errors.As(err, &sendErr) && sendErr.RetryAfterSeconds > 0 {
			seconds = sendErr.RetryAfterSeconds
		}
		return "rate_limited", true, seconds
	default:
		return "temporarily_unavailable", true, 1
	}
}

func validDocumentAccess(result DocumentAccessResult, started time.Time) bool {
	return strings.TrimSpace(result.Title) != "" && utf8.ValidString(result.Title) && utf8.RuneCountInString(result.Title) <= 500 && strings.IndexFunc(result.Title, unicode.IsControl) < 0 &&
		slices.Contains([]string{"document", "markdown", "spreadsheet", "presentation", "pdf", "diagram"}, result.Format) &&
		result.ValidUntil.After(time.Now()) && !result.ValidUntil.After(started.Add(5*time.Second))
}

var documentFormatLabels = map[string]string{"document": "Word 文档", "markdown": "Markdown 文档", "spreadsheet": "Excel 表格", "presentation": "PowerPoint 演示文稿", "pdf": "PDF 文档", "diagram": "图表文档"}
