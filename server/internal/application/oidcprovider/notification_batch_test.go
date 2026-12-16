package oidcprovider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	messageapp "app/internal/application/message"
	"app/internal/auth"
	"app/internal/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

func allowDocumentBatch(context.Context, DocumentAccessRequest) (DocumentAccessResult, error) {
	return DocumentAccessResult{Allowed: true, Title: "Trusted document", Format: "document", ValidUntil: time.Now().UTC().Add(4 * time.Second)}, nil
}
func sendDocumentBatch(s *Service, token string, input notificationBatchRequest, deps IntegrationDependencies) (*httptest.ResponseRecorder, func()) {
	data, _ := json.Marshal(input)
	r := httptest.NewRequest("POST", "https://chat.example/integrations/v1/document-notifications", strings.NewReader(string(data)))
	r.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	return w, s.DocumentNotifications(w, r, deps)
}
func TestNotificationBatchCanonicalRetriesRetainPerTargetResults(t *testing.T) {
	f := integrationSetup(t)
	if err := f.db.Model(&store.Conversation{}).Where("id = ?", f.group.ID).Update("posting_policy", store.ConversationPostingPolicyMuted).Error; err != nil {
		t.Fatal(err)
	}
	input := notificationBatchRequest{IntegrationID: "magicdoc", ResourceID: "d1", OperationKey: "share-01", Targets: []NotificationTarget{{"user", f.other.ID}, {"group", f.group.ID}, {"user", f.user.ID}, {"user", f.other.ID}}}
	calls := map[string]int{}
	checks, published := 0, 0
	deps := IntegrationDependencies{CheckDocument: func(ctx context.Context, req DocumentAccessRequest) (DocumentAccessResult, error) {
		checks++
		if req.Subject != f.user.ID || req.SID != f.s.SID("magicdoc", f.parent.ID) || req.IntegrationID != "magicdoc" || len(req.Targets) != 3 || len(req.RequestDigest) != 64 {
			t.Fatalf("invalid access-check: %#v", req)
		}
		return allowDocumentBatch(ctx, req)
	}, SendNotification: func(_ context.Context, tx *gorm.DB, cmd NotificationCommand) (NotificationResult, func(), error) {
		if cmd.AppID != f.app.ID || cmd.ActorID != f.user.ID || cmd.ConversationID != "" {
			t.Fatalf("invalid sender: %#v", cmd)
		}
		var card struct{ Title, URL string }
		if json.Unmarshal(cmd.Body, &card) != nil || card.Title != "Trusted document" || card.URL != "/documents/external/magicdoc/d1" {
			t.Fatalf("untrusted card: %s", cmd.Body)
		}
		calls[cmd.TargetUserID]++
		if err := tx.Create(&store.OIDCRecord{Kind: "batch-test-write", Key: cmd.TargetUserID, Payload: "{}", ExpiresAt: time.Now().Add(time.Hour)}).Error; err != nil {
			return NotificationResult{}, nil, err
		}
		if cmd.TargetUserID == f.other.ID && calls[f.other.ID] == 1 {
			return NotificationResult{}, nil, &messageapp.Error{Code: messageapp.CodeRateLimited, RetryAfterSeconds: 7}
		}
		return NotificationResult{MessageID: "message-" + cmd.TargetUserID, Created: true}, func() { published++ }, nil
	}}
	w, publish := sendDocumentBatch(f.s, f.userToken, input, deps)
	first := checkResponse(t, w, 200)
	if first["sent"] != float64(1) || len(first["results"].([]any)) != 3 || w.Header().Get("Retry-After") != "7" {
		t.Fatalf("partial batch: %s", w.Body.String())
	}
	if published != 0 || publish == nil {
		t.Fatal("publication did not wait for commit")
	}
	publish()
	var n int64
	if err := f.db.Model(&store.OIDCRecord{}).Where("kind = ?", "batch-test-write").Count(&n).Error; err != nil || n != 1 {
		t.Fatalf("failed target writes persisted: %d %v", n, err)
	}
	// A permanent failure stays final for this operation, even if the group later changes.
	if err := f.db.Model(&store.Conversation{}).Where("id = ?", f.group.ID).Update("posting_policy", store.ConversationPostingPolicyOpen).Error; err != nil {
		t.Fatal(err)
	}
	input.Targets = []NotificationTarget{{"group", f.group.ID}, {"user", f.user.ID}, {"user", f.other.ID}}
	w, publish = sendDocumentBatch(f.s, f.userToken, input, deps)
	second := checkResponse(t, w, 200)
	if second["sent"] != float64(2) || publish == nil {
		t.Fatalf("retry: %s", w.Body.String())
	}
	publish()
	// A new provider instance must recover the same receipt without another send.
	service, err := New(f.db, f.s.Config)
	if err != nil {
		t.Fatal(err)
	}
	w, publish = sendDocumentBatch(service, f.userToken, input, deps)
	third := checkResponse(t, w, 200)
	if third["sent"] != float64(2) || publish != nil || published != 2 || checks != 2 || calls[f.user.ID] != 1 || calls[f.other.ID] != 2 {
		t.Fatalf("duplicate retry: %s checks=%d sends=%v published=%d", w.Body.String(), checks, calls, published)
	}
	results := third["results"].([]any)
	if results[0].(map[string]any)["code"] != "group_muted" || results[0].(map[string]any)["retryable"] != false {
		t.Fatalf("lost permanent result: %v", results[0])
	}
	input.ResourceID = "other"
	w, _ = sendDocumentBatch(f.s, f.userToken, input, deps)
	checkResponse(t, w, 409)
	if checks != 2 {
		t.Fatal("conflicting request reached the document provider")
	}
}

func TestNotificationBatchRejectsUntrustedOrExpiredDocumentChecks(t *testing.T) {
	f := integrationSetup(t)
	input := notificationBatchRequest{IntegrationID: "magicdoc", ResourceID: "d1", OperationKey: "operation", Targets: []NotificationTarget{{"group", f.group.ID}}}
	sends := 0
	deps := IntegrationDependencies{SendNotification: func(context.Context, *gorm.DB, NotificationCommand) (NotificationResult, func(), error) {
		sends++
		return NotificationResult{MessageID: "never"}, nil, nil
	}}
	for _, tc := range []struct {
		name   string
		check  func(context.Context, DocumentAccessRequest) (DocumentAccessResult, error)
		status int
	}{
		{"missing", nil, 503},
		{"offline", func(context.Context, DocumentAccessRequest) (DocumentAccessResult, error) {
			return DocumentAccessResult{}, errors.New("offline")
		}, 503},
		{"denied", func(context.Context, DocumentAccessRequest) (DocumentAccessResult, error) {
			return DocumentAccessResult{Allowed: false}, nil
		}, 403},
		{"expired", func(context.Context, DocumentAccessRequest) (DocumentAccessResult, error) {
			return DocumentAccessResult{Allowed: true, Title: "title", Format: "document", ValidUntil: time.Now().Add(-time.Second)}, nil
		}, 503},
		{"invalid-title", func(context.Context, DocumentAccessRequest) (DocumentAccessResult, error) {
			return DocumentAccessResult{Allowed: true, Title: "title\n", Format: "document", ValidUntil: time.Now().Add(time.Second)}, nil
		}, 503},
		{"unknown-format", func(context.Context, DocumentAccessRequest) (DocumentAccessResult, error) {
			return DocumentAccessResult{Allowed: true, Title: "title", Format: "executable", ValidUntil: time.Now().Add(time.Second)}, nil
		}, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			deps.CheckDocument = tc.check
			w, publish := sendDocumentBatch(f.s, f.userToken, input, deps)
			checkResponse(t, w, tc.status)
			if publish != nil {
				t.Fatal("invalid check returned a publication")
			}
		})
	}
	var receipts int64
	if err := f.db.Model(&store.OIDCRecord{}).Where("kind = ?", "integration_notice_batch").Count(&receipts).Error; err != nil || receipts != 1 || sends != 0 {
		t.Fatalf("operation reservation or denied sends incorrect: receipts=%d sends=%d err=%v", receipts, sends, err)
	}
	changed := input
	changed.ResourceID = "different"
	w, _ := sendDocumentBatch(f.s, f.userToken, changed, deps)
	checkResponse(t, w, 409)
	input.IntegrationID = "another-client"
	w, _ = sendDocumentBatch(f.s, f.userToken, input, deps)
	checkResponse(t, w, 403)
	input.IntegrationID = "magicdoc"
	w, _ = sendDocumentBatch(f.s, f.machineToken, input, deps)
	checkResponse(t, w, 401)
}

func TestNotificationBatchBoundariesAndDelegationRevocation(t *testing.T) {
	f := integrationSetup(t)
	deps := IntegrationDependencies{CheckDocument: allowDocumentBatch, SendNotification: func(context.Context, *gorm.DB, NotificationCommand) (NotificationResult, func(), error) {
		return NotificationResult{MessageID: "one"}, nil, nil
	}}
	input := notificationBatchRequest{IntegrationID: "magicdoc", ResourceID: "d1", OperationKey: "boundaries"}
	for _, n := range []int{0, 1, 100, 101} {
		input.Targets = make([]NotificationTarget, n)
		for i := range input.Targets {
			input.Targets[i] = NotificationTarget{"group", f.group.ID}
		}
		w, _ := sendDocumentBatch(f.s, f.userToken, input, deps)
		status := 200
		if n == 0 || n > 100 {
			status = 400
		}
		checkResponse(t, w, status)
	}
	input.Targets = []NotificationTarget{{"group", f.group.ID}}
	// A receipt is never an alternate authentication credential after logout.
	if err := f.db.Delete(&store.UserSession{}, "id = ?", f.parent.ID).Error; err != nil {
		t.Fatal(err)
	}
	w, _ := sendDocumentBatch(f.s, f.userToken, input, deps)
	checkResponse(t, w, 401)
}

func TestNotificationBatchSendsOneHundredDistinctTargetsOnce(t *testing.T) {
	f := integrationSetup(t)
	input := notificationBatchRequest{IntegrationID: "magicdoc", ResourceID: "d1", OperationKey: "full-batch"}
	users := make([]store.User, 100)
	for i := range users {
		id := uuid.NewString()
		users[i] = store.User{ID: id, Name: "Recipient", Email: id + "@example.test", Status: store.UserStatusActive}
		input.Targets = append(input.Targets, NotificationTarget{"user", id})
	}
	if err := f.db.CreateInBatches(users, 100).Error; err != nil {
		t.Fatal(err)
	}
	keys := map[string]bool{}
	deps := IntegrationDependencies{CheckDocument: allowDocumentBatch, SendNotification: func(_ context.Context, _ *gorm.DB, cmd NotificationCommand) (NotificationResult, func(), error) {
		if keys[cmd.IdempotencyKey] {
			t.Fatal("target idempotency key reused")
		}
		keys[cmd.IdempotencyKey] = true
		return NotificationResult{MessageID: "message-" + cmd.TargetUserID}, nil, nil
	}}
	w, _ := sendDocumentBatch(f.s, f.userToken, input, deps)
	data := checkResponse(t, w, 200)
	if data["sent"] != float64(100) || len(data["results"].([]any)) != 100 {
		t.Fatalf("full batch: %s", w.Body.String())
	}
	for i, j := 0, len(input.Targets)-1; i < j; i, j = i+1, j-1 {
		input.Targets[i], input.Targets[j] = input.Targets[j], input.Targets[i]
	}
	w, _ = sendDocumentBatch(f.s, f.userToken, input, deps)
	checkResponse(t, w, 200)
	if len(keys) != 100 {
		t.Fatal("full batch retry created duplicate messages")
	}
}

func TestNotificationOperationCannotBeReusedAcrossRequestFormats(t *testing.T) {
	f := integrationSetup(t)
	calls := 0
	deps := IntegrationDependencies{CheckDocument: allowDocumentBatch, SendNotification: func(context.Context, *gorm.DB, NotificationCommand) (NotificationResult, func(), error) {
		calls++
		return NotificationResult{MessageID: fmt.Sprintf("message-%d", calls), Created: true}, nil, nil
	}}
	resource := strings.Repeat("a", 32)
	input := notificationBatchRequest{IntegrationID: "magicdoc", ResourceID: resource, OperationKey: "new-first", Targets: []NotificationTarget{{"group", f.group.ID}}}
	sendLegacy := func(key string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(documentNotificationRequest{TargetType: "group", TargetID: f.group.ID, ResourceID: resource, Title: "Legacy", URL: "https://docs.example/studio/docs/" + resource})
		r := httptest.NewRequest("POST", "https://chat.example/integrations/v1/document-notifications", strings.NewReader(string(body)))
		r.Header.Set("Authorization", "Bearer "+f.userToken)
		r.Header.Set("Idempotency-Key", key)
		w := httptest.NewRecorder()
		f.s.DocumentNotifications(w, r, deps)
		return w
	}
	w, _ := sendDocumentBatch(f.s, f.userToken, input, deps)
	checkResponse(t, w, 200)
	checkResponse(t, sendLegacy("new-first"), 409)
	checkResponse(t, sendLegacy("old-first"), 201)
	// An installation upgraded from the old API has a success receipt but no
	// shared reservation yet. It must still reject a cross-format duplicate.
	key := auth.HashSessionToken("magicdoc\x00" + f.user.ID + "\x00old-first")
	if err := f.db.Where("kind = ? AND key = ?", "integration_notice_batch", key).Delete(&store.OIDCRecord{}).Error; err != nil {
		t.Fatal(err)
	}
	input.OperationKey = "old-first"
	w, _ = sendDocumentBatch(f.s, f.userToken, input, deps)
	checkResponse(t, w, 409)
	checkResponse(t, sendLegacy("old-first"), 200)
	if calls != 2 {
		t.Fatalf("cross-format retry duplicated messages: %d", calls)
	}
}

func TestPostgresNotificationBatchConcurrentRetries(t *testing.T) {
	f := integrationSetup(t)
	if f.db.Dialector.Name() != "postgres" {
		t.Skip("PostgreSQL only")
	}
	pool, _ := f.db.DB()
	pool.SetMaxOpenConns(8)
	pool.SetMaxIdleConns(8)
	var sends, publishes atomic.Int32
	deps := IntegrationDependencies{CheckDocument: allowDocumentBatch, SendNotification: func(context.Context, *gorm.DB, NotificationCommand) (NotificationResult, func(), error) {
		sends.Add(1)
		return NotificationResult{MessageID: "one"}, func() { publishes.Add(1) }, nil
	}}
	input := notificationBatchRequest{IntegrationID: "magicdoc", ResourceID: "d1", OperationKey: "concurrent", Targets: []NotificationTarget{{"group", f.group.ID}}}
	start := make(chan struct{})
	results := make(chan error, 4)
	for i := 0; i < 4; i++ {
		go func() {
			<-start
			w, publish := sendDocumentBatch(f.s, f.userToken, input, deps)
			if w.Code != 200 {
				results <- fmt.Errorf("%d %s", w.Code, w.Body.String())
				return
			}
			if publish != nil {
				publish()
			}
			results <- nil
		}()
	}
	close(start)
	for i := 0; i < 4; i++ {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	if sends.Load() != 1 || publishes.Load() != 1 {
		t.Fatalf("duplicate delivery: sends=%d publishes=%d", sends.Load(), publishes.Load())
	}
}
