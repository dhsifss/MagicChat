package oidcprovider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	messageapp "app/internal/application/message"
	"app/internal/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type integrationFixture struct {
	*fixture
	group                   store.Conversation
	app                     store.App
	other                   store.User
	project                 store.Project
	userToken, machineToken string
}

func integrationSetup(t *testing.T) *integrationFixture {
	t.Helper()
	f := setup(t)
	if f.db.Dialector.Name() == "sqlite" {
		if err := f.db.AutoMigrate(&store.AppSettings{}, &store.UserFriendship{}, &store.UserBlock{}, &store.Conversation{}, &store.ConversationMember{}, &store.App{}, &store.Project{}, &store.ProjectGroup{}); err != nil {
			t.Fatal(err)
		}
	}
	other := store.User{ID: uuid.NewString(), Name: "Bob", Email: "bob@private.test", Status: store.UserStatusActive}
	app := store.App{ID: uuid.NewString(), Name: "Document notifier", ConnectionSecret: uuid.NewString(), Enabled: true, Visibility: "public"}
	group := store.Conversation{ID: uuid.NewString(), Name: "Team", Kind: store.ConversationKindGroup, Status: store.ConversationStatusActive, PostingPolicy: store.ConversationPostingPolicyOpen, CreatedByUserID: f.user.ID, Visibility: store.ConversationVisibilityPrivate}
	project := store.Project{ID: uuid.NewString(), Name: "Project", OwnerUserID: f.user.ID, CreatedByUserID: f.user.ID}
	for _, value := range []any{&other, &app, &group, &project, &store.AppSettings{ID: store.AppSettingsID, ContactDirectoryMode: store.ContactDirectoryModeOrganization},
		&store.ConversationMember{ConversationID: group.ID, MemberType: store.ConversationMemberTypeUser, MemberID: f.user.ID, Role: "owner"},
		&store.ConversationMember{ConversationID: group.ID, MemberType: store.ConversationMemberTypeApp, MemberID: app.ID, Role: "member"},
	} {
		if err := f.db.Clauses(clause.OnConflict{DoNothing: true}).Create(value).Error; err != nil {
			t.Fatal(err)
		}
	}
	f.s.Config.Clients[0].NotificationAppID = app.ID
	f.s.Config.Clients[0].Scopes = []string{"openid", "profile", "directory.users.read", "directory.groups.read", "messages.documents.send"}
	f.s.Config.Clients[0].ServiceScopes = []string{"identity.sessions.check", "directory.memberships.check", "directory.projects.check"}
	q := authorizeQuery()
	q.Set("scope", strings.Join(f.s.Config.Clients[0].Scopes, " "))
	rec := f.authorize(t, q)
	u, _ := url.Parse(rec.Header().Get("Location"))
	if u.Query().Get("code") == "" {
		t.Fatalf("authorize: %s %s", rec.Body.String(), rec.Header().Get("Location"))
	}
	user := f.exchange(t, u.Query().Get("code"))["access_token"].(string)
	machine := tokens(t, f.post(t, "/oidc/token", url.Values{"grant_type": {"client_credentials"}, "scope": {strings.Join(f.s.Config.Clients[0].ServiceScopes, " ")}}))["access_token"].(string)
	return &integrationFixture{f, group, app, other, project, user, machine}
}
func integrationRequest(handler http.HandlerFunc, method, path, token, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "https://chat.example"+path, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+token)
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	handler(w, r)
	return w
}
func checkResponse(t *testing.T, r *httptest.ResponseRecorder, status int) map[string]any {
	t.Helper()
	if r.Code != status {
		t.Fatalf("status %d, want %d: %s", r.Code, status, r.Body.String())
	}
	var data map[string]any
	if err := json.Unmarshal(r.Body.Bytes(), &data); err != nil {
		t.Fatal(err)
	}
	return data
}
func TestIntegrationDirectoriesHonorVisibilityAndTokenClasses(t *testing.T) {
	f := integrationSetup(t)
	w := integrationRequest(f.s.DirectoryUsers, "GET", "/integrations/v1/users?limit=1", f.userToken, "")
	data := checkResponse(t, w, 200)
	if len(data["items"].([]any)) != 1 || data["next_cursor"] == "" {
		t.Fatalf("pagination: %s", w.Body.String())
	}
	next := integrationRequest(f.s.DirectoryUsers, "GET", "/integrations/v1/users?limit=1&cursor="+data["next_cursor"].(string), f.userToken, "")
	checkResponse(t, next, 200)
	checkResponse(t, integrationRequest(f.s.DirectoryUsers, "GET", "/users?limit=1&query=Bob&cursor="+data["next_cursor"].(string), f.userToken, ""), 400)
	exact := checkResponse(t, integrationRequest(f.s.DirectoryUsers, "GET", "/users?ids="+f.other.ID+"&ids="+uuid.NewString(), f.userToken, ""), 200)["items"].([]any)
	if len(exact) != 1 || exact[0].(map[string]any)["sub"] != f.other.ID {
		t.Fatal("exact user filter failed")
	}
	checkResponse(t, integrationRequest(f.s.DirectoryUsers, "GET", "/users?ids="+f.other.ID+"&query=Bob", f.userToken, ""), 400)
	light := checkResponse(t, integrationRequest(f.s.DirectoryGroups, "GET", "/groups?fields=id,member&ids="+f.group.ID, f.userToken, ""), 200)["items"].([]any)
	if len(light) != 1 || len(light[0].(map[string]any)) != 2 || light[0].(map[string]any)["id"] != f.group.ID {
		t.Fatal("invalid lightweight group list")
	}

	if strings.Contains(w.Body.String(), "private.test") || strings.Contains(next.Body.String(), "email") || strings.Contains(next.Body.String(), "phone") {
		t.Fatal("private fields leaked")
	}
	for _, handler := range []http.HandlerFunc{f.s.DirectoryUsers, f.s.DirectoryGroups, f.s.DirectoryProjects} {
		checkResponse(t, integrationRequest(handler, "GET", "/integrations/v1/users", f.machineToken, ""), 401)
	}
	checkResponse(t, integrationRequest(f.s.DirectoryUsers, "GET", "/integrations/v1/users?limit=101", f.userToken, ""), 400)
	checkResponse(t, integrationRequest(f.s.DirectoryUsers, "GET", "/integrations/v1/users?cursor=invalid", f.userToken, ""), 400)
	checkResponse(t, integrationRequest(f.s.DirectoryUsers, "GET", "/integrations/v1/users?query=%25", f.userToken, ""), 200)
	if err := f.db.Model(&store.AppSettings{}).Where("id = ?", store.AppSettingsID).Update("contact_directory_mode", store.ContactDirectoryModeFriends).Error; err != nil {
		t.Fatal(err)
	}
	friends := integrationRequest(f.s.DirectoryUsers, "GET", "/integrations/v1/users", f.userToken, "")
	if len(checkResponse(t, friends, 200)["items"].([]any)) != 1 || strings.Contains(friends.Body.String(), f.other.ID) {
		t.Fatal("friends directory leaked unapproved user")
	}
	low, high := f.user.ID, f.other.ID
	if low > high {
		low, high = high, low
	}
	if err := f.db.Create(&store.UserFriendship{UserIDLow: low, UserIDHigh: high}).Error; err != nil {
		t.Fatal(err)
	}
	listed := integrationRequest(f.s.DirectoryUsers, "GET", "/integrations/v1/users?query=Bob", f.userToken, "")
	if len(checkResponse(t, listed, 200)["items"].([]any)) != 1 {
		t.Fatal("friend missing")
	}
	r := httptest.NewRequest("GET", "https://chat.example/integrations/v1/users", nil)
	r.Header.Set("Authorization", "Bearer "+f.userToken)
	r.Header.Set("Origin", "https://docs.example")
	blocked := httptest.NewRecorder()
	f.s.DirectoryUsers(blocked, r)
	checkResponse(t, blocked, 403)
	f.s.Config.Clients[0].Scopes = []string{"openid"}
	checkResponse(t, integrationRequest(f.s.DirectoryUsers, "GET", "/integrations/v1/users", f.userToken, ""), 401)
}
func TestIntegrationRelationshipsRequireClientCandidatesAndCurrentMembership(t *testing.T) {
	f := integrationSetup(t)
	sid := f.s.SID("magicdoc", f.parent.ID)
	groupBody := fmt.Sprintf(`{"checks":[{"subject":%q,"sid":%q,"group_id":%q}]}`, f.user.ID, sid, f.group.ID)
	projectBody := fmt.Sprintf(`{"checks":[{"subject":%q,"sid":%q,"project_id":%q}]}`, f.user.ID, sid, f.project.ID)
	active := func(handler http.HandlerFunc, body string, want bool) {
		t.Helper()
		w := integrationRequest(handler, "POST", "/integrations/v1/check", f.machineToken, body)
		data := checkResponse(t, w, 200)
		list, field := "items", "member"
		if strings.Contains(body, "project_id") {
			list, field = "checks", "active"
		}
		if data[list].([]any)[0].(map[string]any)[field] != want {
			t.Fatalf("relationship: %s", w.Body.String())
		}
	}
	active(f.s.MembershipsCheck, groupBody, true)
	checkResponse(t, integrationRequest(f.s.DirectoryGroups, "GET", "/integrations/v1/groups", f.userToken, ""), 200)
	active(f.s.MembershipsCheck, groupBody, true)
	active(f.s.ProjectRelationshipsCheck, projectBody, false)
	checkResponse(t, integrationRequest(f.s.DirectoryProjects, "GET", "/integrations/v1/projects", f.userToken, ""), 200)
	active(f.s.ProjectRelationshipsCheck, projectBody, true)
	checkResponse(t, integrationRequest(f.s.MembershipsCheck, "POST", "/integrations/v1/check", f.userToken, groupBody), 401)
	if err := f.db.Model(&store.ConversationMember{}).Where("conversation_id = ? AND member_type = ? AND member_id = ?", f.group.ID, store.ConversationMemberTypeUser, f.user.ID).Update("left_at", time.Now().UTC()).Error; err != nil {
		t.Fatal(err)
	}
	active(f.s.MembershipsCheck, groupBody, false)
	// Another client cannot use parent/candidate state from this one.
	badSID := strings.Replace(groupBody, sid, strings.Repeat("a", 64), 1)
	active(f.s.MembershipsCheck, badSID, false)
	if err := f.db.Delete(&store.UserSession{}, "id = ?", f.parent.ID).Error; err != nil {
		t.Fatal(err)
	}
	active(f.s.ProjectRelationshipsCheck, projectBody, false)
}
func TestIntegrationRelationCandidatesExpireAndUnapprovedObjectsAreIndistinguishable(t *testing.T) {
	f := integrationSetup(t)
	checkResponse(t, integrationRequest(f.s.DirectoryProjects, "GET", "/projects", f.userToken, ""), 200)
	if err := f.db.Model(&store.OIDCRecord{}).Where("kind = ?", "integration_candidate").Update("expires_at", time.Now().UTC().Add(-time.Second)).Error; err != nil {
		t.Fatal(err)
	}
	body := fmt.Sprintf(`{"checks":[{"subject":%q,"sid":%q,"project_id":%q}]}`, f.user.ID, f.s.SID("magicdoc", f.parent.ID), f.project.ID)
	w := integrationRequest(f.s.ProjectRelationshipsCheck, "POST", "/check", f.machineToken, body)
	if checkResponse(t, w, 200)["checks"].([]any)[0].(map[string]any)["active"] != false {
		t.Fatal("expired candidate accepted")
	}
	checkResponse(t, integrationRequest(f.s.MembershipsCheck, "POST", "/check", f.machineToken, `{"checks":[]}`), 400)
	checkResponse(t, integrationRequest(f.s.MembershipsCheck, "POST", "/check", f.machineToken, `{"checks":[],"unknown":true}`), 400)
}
func TestIntegrationNotificationsAreIdempotentScopedAndTransactional(t *testing.T) {
	f := integrationSetup(t)
	input := documentNotificationRequest{TargetType: "group", TargetID: f.group.ID, ResourceID: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", Title: "Test document", URL: "https://docs.example/studio/docs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
	body, _ := json.Marshal(input)
	calls := 0
	published := 0
	deps := IntegrationDependencies{VerifyDocument: allowIntegrationDocument, SendNotification: func(_ context.Context, tx *gorm.DB, cmd NotificationCommand) (NotificationResult, func(), error) {
		calls++
		if cmd.ActorID != f.user.ID || cmd.AppID != f.app.ID || cmd.ConversationID != f.group.ID {
			t.Fatalf("wrong notification command: %#v", cmd)
		}
		return NotificationResult{MessageID: "message-one", ConversationID: f.group.ID, Created: true}, func() { published++ }, nil
	}}
	send := func(token, key, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "https://chat.example/integrations/v1/document-notifications", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+token)
		r.Header.Set("Idempotency-Key", key)
		w := httptest.NewRecorder()
		publish := f.s.DocumentNotifications(w, r, deps)
		if publish != nil {
			publish()
		}
		return w
	}
	checkResponse(t, send(f.machineToken, "one", string(body)), 401)
	checkResponse(t, send(f.userToken, "", string(body)), 400)
	deps.VerifyDocument = nil
	checkResponse(t, send(f.userToken, "unavailable", string(body)), 503)
	deps.VerifyDocument = func(context.Context, string, string, string, string) (string, bool, error) { return "", false, nil }
	checkResponse(t, send(f.userToken, "denied", string(body)), 403)
	if calls != 0 {
		t.Fatal("notification without resource approval reached sender")
	}
	deps.VerifyDocument = allowIntegrationDocument

	checkResponse(t, send(f.userToken, "one", string(body)), 201)
	checkResponse(t, send(f.userToken, "one", string(body)), 200)
	if calls != 1 || published != 1 {
		t.Fatalf("duplicate delivery: %d %d", calls, published)
	}
	input.Title = "Changed"
	changed, _ := json.Marshal(input)
	checkResponse(t, send(f.userToken, "one", string(changed)), 409)
	input.URL = "https://evil.example/studio/docs/" + input.ResourceID
	bad, _ := json.Marshal(input)
	checkResponse(t, send(f.userToken, "two", string(bad)), 403)
	input.URL = "https://docs.example/studio/docs/" + input.ResourceID + "?token=bad"
	bad, _ = json.Marshal(input)
	checkResponse(t, send(f.userToken, "two", string(bad)), 400)
	deps.SendNotification = func(_ context.Context, tx *gorm.DB, _ NotificationCommand) (NotificationResult, func(), error) {
		if err := tx.Create(&store.OIDCRecord{Kind: "integration-test", Key: "marker", Payload: "{}", ExpiresAt: time.Now().UTC()}).Error; err != nil {
			t.Fatal(err)
		}
		return NotificationResult{}, nil, errors.New("write failed")
	}
	checkResponse(t, send(f.userToken, "rollback", string(body)), 500)
	var n int64
	f.db.Model(&store.OIDCRecord{}).Where("kind = ?", "integration-test").Count(&n)
	if n != 0 {
		t.Fatal("partial transaction persisted")
	}
	if err := f.db.Model(&store.ConversationMember{}).Where("conversation_id = ? AND member_id = ?", f.group.ID, f.user.ID).Update("left_at", time.Now().UTC()).Error; err != nil {
		t.Fatal(err)
	}
	checkResponse(t, send(f.userToken, "three", string(body)), 403)
}
func TestIntegrationRateBudgetIsSharedInDatabase(t *testing.T) {
	f := integrationSetup(t)
	now := time.Now().UTC()
	// Prime this minute's counter rather than issuing 120 expensive directory requests.
	w := integrationRequest(f.s.DirectoryUsers, "GET", "/users", f.userToken, "")
	checkResponse(t, w, 200)
	if err := f.db.Model(&store.OIDCRecord{}).Where("kind = ? AND expires_at > ?", "integration_rate", now).Update("payload", "120").Error; err != nil {
		t.Fatal(err)
	}
	limited := integrationRequest(f.s.DirectoryGroups, "GET", "/groups", f.userToken, "")
	checkResponse(t, limited, 429)
	if limited.Header().Get("Retry-After") == "" {
		t.Fatal("missing retry hint")
	}
}

func TestIntegrationNotificationQuotaIncludesRetryAfterAndNoReceipt(t *testing.T) {
	f := integrationSetup(t)
	body := fmt.Sprintf(`{"target_type":"group","target_id":%q,"resource_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","title":"Document","url":"https://docs.example/studio/docs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`, f.group.ID)
	for _, tc := range []struct {
		name    string
		seconds int
		want    string
	}{{"sender delay", 37, "37"}, {"fallback", 0, "1"}} {
		t.Run(tc.name, func(t *testing.T) {
			deps := IntegrationDependencies{VerifyDocument: allowIntegrationDocument, SendNotification: func(context.Context, *gorm.DB, NotificationCommand) (NotificationResult, func(), error) {
				return NotificationResult{}, nil, fmt.Errorf("send: %w", &messageapp.Error{Code: messageapp.CodeRateLimited, RetryAfterSeconds: tc.seconds})
			}}
			r := httptest.NewRequest("POST", "https://chat.example/integrations/v1/document-notifications", strings.NewReader(body))
			r.Header.Set("Authorization", "Bearer "+f.userToken)
			r.Header.Set("Idempotency-Key", strings.ReplaceAll(tc.name, " ", "-"))
			w := httptest.NewRecorder()
			if publish := f.s.DocumentNotifications(w, r, deps); publish != nil {
				t.Fatal("rate-limited notification returned a publication")
			}
			data := checkResponse(t, w, http.StatusTooManyRequests)
			if w.Header().Get("Retry-After") != tc.want || data["code"] != "rate_limited" || data["request_id"] != w.Header().Get("X-Request-ID") || data["request_id"] == "" {
				t.Fatalf("invalid quota response: headers=%v body=%s", w.Header(), w.Body.String())
			}
			var receipts int64
			if err := f.db.Model(&store.OIDCRecord{}).Where("kind = ?", "integration_notice").Count(&receipts).Error; err != nil {
				t.Fatal(err)
			}
			if receipts != 0 {
				t.Fatal("failed send persisted a successful retry receipt")
			}
		})
	}
}

func TestIntegrationDisabledAppAndDissolvedGroupsFailClosed(t *testing.T) {
	f := integrationSetup(t)
	listed := integrationRequest(f.s.DirectoryGroups, "GET", "/groups", f.userToken, "")
	data := checkResponse(t, listed, 200)
	if data["items"].([]any)[0].(map[string]any)["can_notify"] != true {
		t.Fatal("enabled app not available")
	}
	if err := f.db.Model(&store.App{}).Where("id = ?", f.app.ID).Update("enabled", false).Error; err != nil {
		t.Fatal(err)
	}
	data = checkResponse(t, integrationRequest(f.s.DirectoryGroups, "GET", "/groups", f.userToken, ""), 200)
	if len(data["items"].([]any)) != 0 {
		t.Fatal("disabled app allowed sharing")
	}
	if err := f.db.Model(&store.Conversation{}).Where("id = ?", f.group.ID).Update("status", "dissolved").Error; err != nil {
		t.Fatal(err)
	}
	data = checkResponse(t, integrationRequest(f.s.DirectoryGroups, "GET", "/groups", f.userToken, ""), 200)
	if len(data["items"].([]any)) != 0 {
		t.Fatal("dissolved group returned")
	}
}

func TestIntegrationNotificationsHonorDirectoryAndBlockedRecipient(t *testing.T) {
	f := integrationSetup(t)
	if err := f.db.Model(&store.AppSettings{}).Where("id = ?", store.AppSettingsID).Update("contact_directory_mode", store.ContactDirectoryModeFriends).Error; err != nil {
		t.Fatal(err)
	}
	input := documentNotificationRequest{TargetType: "user", TargetID: f.other.ID, ResourceID: strings.Repeat("b", 32), Title: "Document", URL: "https://docs.example/studio/docs/" + strings.Repeat("b", 32)}
	body, _ := json.Marshal(input)
	calls := 0
	deps := IntegrationDependencies{VerifyDocument: allowIntegrationDocument, SendNotification: func(_ context.Context, _ *gorm.DB, _ NotificationCommand) (NotificationResult, func(), error) {
		calls++
		return NotificationResult{MessageID: "personal", Created: true}, nil, nil
	}}
	send := func() *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "https://chat.example/integrations/v1/document-notifications", strings.NewReader(string(body)))
		r.Header.Set("Authorization", "Bearer "+f.userToken)
		r.Header.Set("Idempotency-Key", "personal")
		w := httptest.NewRecorder()
		f.s.DocumentNotifications(w, r, deps)
		return w
	}
	checkResponse(t, send(), 403)
	low, high := f.user.ID, f.other.ID
	if low > high {
		low, high = high, low
	}
	if err := f.db.Create(&store.UserFriendship{UserIDLow: low, UserIDHigh: high}).Error; err != nil {
		t.Fatal(err)
	}
	if err := f.db.Create(&store.UserBlock{BlockerUserID: f.other.ID, BlockedUserID: f.user.ID}).Error; err != nil {
		t.Fatal(err)
	}
	checkResponse(t, send(), 403)
	if calls != 0 {
		t.Fatal("forbidden recipient reached sender")
	}
	if err := f.db.Where("blocker_user_id = ?", f.other.ID).Delete(&store.UserBlock{}).Error; err != nil {
		t.Fatal(err)
	}
	checkResponse(t, send(), 201)
}

func TestPostgresIntegrationConcurrentNotificationRetries(t *testing.T) {
	if os.Getenv("POSTGRES_TEST_DSN") == "" {
		t.Skip("PostgreSQL only")
	}
	f := integrationSetup(t)
	pool, _ := f.db.DB()
	pool.SetMaxOpenConns(8)
	body := fmt.Sprintf(`{"target_type":"group","target_id":%q,"resource_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","title":"Concurrent","url":"https://docs.example/studio/docs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`, f.group.ID)
	var sends atomic.Int32
	deps := IntegrationDependencies{VerifyDocument: allowIntegrationDocument, SendNotification: func(_ context.Context, _ *gorm.DB, _ NotificationCommand) (NotificationResult, func(), error) {
		sends.Add(1)
		return NotificationResult{MessageID: "one", Created: true}, nil, nil
	}}
	start := make(chan struct{})
	results := make(chan *httptest.ResponseRecorder, 4)
	errs := make(chan error, 4)
	for i := 0; i < 4; i++ {
		go func() {
			<-start
			r := httptest.NewRequest("POST", "https://chat.example/integrations/v1/document-notifications", strings.NewReader(body))
			r.Header.Set("Authorization", "Bearer "+f.userToken)
			r.Header.Set("Idempotency-Key", "concurrent")
			w := httptest.NewRecorder()
			err := f.db.Transaction(func(tx *gorm.DB) error {
				f.s.DocumentNotifications(w, r.WithContext(context.WithValue(r.Context(), transactionKey{}, tx)), deps)
				return nil
			})
			errs <- err
			results <- w
		}()
	}
	close(start)
	created := 0
	for i := 0; i < 4; i++ {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
		w := <-results
		if w.Code == 201 {
			created++
		} else if w.Code != 200 {
			t.Fatalf("concurrent result %d %s", w.Code, w.Body.String())
		}
	}
	if created != 1 || sends.Load() != 1 {
		t.Fatalf("created=%d sends=%d", created, sends.Load())
	}
}

func allowIntegrationDocument(context.Context, string, string, string, string) (string, bool, error) {
	return "Verified title", true, nil
}

func TestIntegrationStorageOutagesAreRetryableNotInvalidCredentials(t *testing.T) {
	for _, table := range []string{"oidc_records", "user_sessions", "users"} {
		t.Run(table, func(t *testing.T) {
			f := integrationSetup(t)
			if err := f.db.Callback().Query().Before("gorm:query").Register("test:identity-outage", func(tx *gorm.DB) {
				if tx.Statement.Table == table {
					tx.AddError(errors.New("injected database outage"))
				}
			}); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { f.db.Callback().Query().Remove("test:identity-outage") })
			w := integrationRequest(f.s.DirectoryUsers, "GET", "/integrations/v1/users", f.userToken, "")
			data := checkResponse(t, w, 503)
			if data["code"] != "temporarily_unavailable" || data["request_id"] == "" || w.Header().Get("WWW-Authenticate") != "" {
				t.Fatalf("outage revoked the caller: %s", w.Body.String())
			}
		})
	}
}

func TestIntegrationRateBudgetIsolatesUsersAndSurvivesProviderRestart(t *testing.T) {
	f := integrationSetup(t)
	checkResponse(t, integrationRequest(f.s.DirectoryUsers, "GET", "/users", f.userToken, ""), 200)
	if err := f.db.Model(&store.OIDCRecord{}).Where("kind = ?", "integration_rate").Update("payload", "120").Error; err != nil {
		t.Fatal(err)
	}
	checkResponse(t, integrationRequest(f.s.DirectoryGroups, "GET", "/groups", f.userToken, ""), 429)
	parent := store.UserSession{ID: uuid.NewString(), UserID: f.other.ID, TokenHash: uuid.NewString(), CreatedAt: time.Now(), LastSeenAt: time.Now(), ExpiresAt: time.Now().Add(time.Hour)}
	if err := f.db.Create(&parent).Error; err != nil {
		t.Fatal(err)
	}
	other := *f.fixture
	other.parent = parent
	other.user = f.other
	query := authorizeQuery()
	query.Set("scope", strings.Join(f.s.Config.Clients[0].Scopes, " "))
	authorized := other.authorize(t, query)
	location, _ := url.Parse(authorized.Header().Get("Location"))
	userToken := other.exchange(t, location.Query().Get("code"))["access_token"].(string)
	restarted, err := New(f.db, f.s.Config)
	if err != nil {
		t.Fatal(err)
	}
	checkResponse(t, integrationRequest(restarted.DirectoryUsers, "GET", "/users", userToken, ""), 200)
	checkResponse(t, integrationRequest(restarted.DirectoryUsers, "GET", "/users", f.userToken, ""), 429)
}
