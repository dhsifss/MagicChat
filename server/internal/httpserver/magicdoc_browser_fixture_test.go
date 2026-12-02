package httpserver

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	documentapp "app/internal/application/document"
	"app/internal/auth"
	"app/internal/config"
	"app/internal/store"
	"github.com/glebarez/sqlite"
	"github.com/google/uuid"
	"github.com/labstack/echo/v4"
	"gorm.io/gorm"
)

// Test-only, opt-in loopback fixture. The real API and storage adapter run
// against an isolated in-memory S3 transport and an isolated DocumentServer.
func TestMagicDocBrowserFixture(t *testing.T) {
	path := os.Getenv("MAGICDOC_BROWSER_FIXTURE_PATH")
	if path == "" {
		t.Skip("MAGICDOC_BROWSER_FIXTURE_PATH not configured")
	}
	db, err := gorm.Open(sqlite.Open("file:"+uuid.NewString()+"?mode=memory&cache=shared"), &gorm.Config{Logger: newTestDatabaseLogger(t)})
	if err != nil {
		t.Fatal(err)
	}
	if err = migrateTestSchema(db); err != nil {
		t.Fatal(err)
	}
	if err = db.AutoMigrate(&store.DocumentOfficeContent{}, &store.DocumentOfficeRevision{}, &store.DocumentOfficeSession{}, &store.DocumentOfficeParticipant{}, &store.DocumentOfficeSaveRequest{}, &store.DocumentOfficeCallback{}, &store.DocumentOfficeIdempotency{}, &store.DocumentOfficeEvent{}, &store.DocumentMigration{}); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	blobs := map[string][]byte{}
	s3 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Method == "PUT" {
			data, err := io.ReadAll(r.Body)
			if err != nil {
				w.WriteHeader(500)
				return
			}
			blobs[r.URL.Path] = data
			w.Header().Set("ETag", `"test"`)
			w.WriteHeader(200)
			return
		}
		data, ok := blobs[r.URL.Path]
		if !ok {
			w.WriteHeader(404)
			return
		}
		w.Write(data)
	}))
	defer s3.Close()
	listener, err := net.Listen("tcp", "127.0.0.1:28080")
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{Server: config.ServerConfig{PublicHostname: "localhost", ClientHTTPSPort: 443, AdminHTTPSPort: 1443}, Storage: config.StorageConfig{Provider: "s3", Endpoint: s3.URL, Region: "us-east-1", AccessKeyID: "test", SecretAccessKey: "test-secret", ForcePathStyle: true, Buckets: config.StorageBucketsConfig{Public: "public", Private: "private", Temporary: "temporary"}}, MagicDoc: config.MagicDocConfig{Enabled: true, ProjectIDs: []string{"*"}, EditorURL: "http://127.0.0.1:28084", InternalURL: "http://localhost:28084", HostURL: "http://host.docker.internal:28080", JWTSecret: "magicdoc-integration-test-jwt-123456789012345", BridgeSecret: "magicdoc-integration-test-bridge-1234567890", SaveInterval: 5 * time.Second}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	router, shutdown := NewRouterWithTaskReminderWorker(ctx, db, cfg)
	defer func() {
		cancel()
		shutdownCtx, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		if err := shutdown(shutdownCtx); err != nil {
			t.Error(err)
		}
	}()
	server := &http.Server{Handler: router}
	go server.Serve(listener)
	defer server.Close()
	now := time.Now().UTC()
	var users []store.User
	var tokens []string
	for _, name := range []string{"alice", "bob", "viewer"} {
		user := insertTestUser(t, db, name+"@magicdoc.test", name, store.UserStatusActive, now)
		token := "magicdoc-browser-" + name
		login := store.UserSession{ID: uuid.NewString(), UserID: user.ID, TokenHash: auth.HashSessionToken(token), ExpiresAt: now.Add(time.Hour), CreatedAt: now, LastSeenAt: now}
		if err = db.Create(&login).Error; err != nil {
			t.Fatal(err)
		}
		users = append(users, user)
		tokens = append(tokens, token)
	}
	project := insertProjectFixture(t, db, projectFixtureInput{Owner: users[0], Name: "MagicDoc integration", UpdatedAt: now})
	group := store.Conversation{ID: uuid.NewString(), Kind: "group", Name: "Office members", CreatedByUserID: users[0].ID, Status: "active", PostingPolicy: "open", Visibility: "private", CreatedAt: now, UpdatedAt: now}
	if err = db.Create(&group).Error; err != nil {
		t.Fatal(err)
	}
	for _, user := range users {
		if err = db.Create(&store.ConversationMember{ConversationID: group.ID, MemberType: "user", MemberID: user.ID, Role: "member", JoinedAt: now}).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err = db.Create(&store.ProjectGroup{ProjectID: project.ID, ConversationID: group.ID, LinkedByUserID: users[0].ID, CreatedAt: now}).Error; err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest("POST", "/api/client/projects/"+project.ID+"/documents", strings.NewReader(`{"kind":"document","title":"MagicDoc 验证"}`))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Idempotency-Key", uuid.NewString())
	request.AddCookie(&http.Cookie{Name: "user_session", Value: tokens[0]})
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)
	if recorder.Code != 201 {
		t.Fatalf("create document: %d %s", recorder.Code, recorder.Body.String())
	}
	var created struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err = json.Unmarshal(recorder.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	md, err := documentapp.NewService(documentapp.Dependencies{DB: db}).Create(ctx, documentapp.CreateCommand{AccountID: users[0].ID, ProjectID: project.ID, Kind: documentapp.Field[string]{Present: true, Value: "document"}, DocumentType: documentapp.Field[string]{Present: true, Value: "markdown"}, Title: documentapp.Field[string]{Present: true, Value: "Markdown 保留"}})
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{}, 1)
	router.GET("/api/client/__magicdoc-test/bootstrap", func(c echo.Context) error {
		index := 0
		if c.QueryParam("user") == "bob" {
			index = 1
		}
		if c.QueryParam("user") == "viewer" {
			index = 2
		}
		c.SetCookie(&http.Cookie{Name: "user_session", Value: tokens[index], Path: "/", HttpOnly: true})
		return c.JSON(200, map[string]string{"document_id": created.Data.ID, "project_id": project.ID, "markdown_id": md.ID, "user_id": users[index].ID})
	})
	router.POST("/api/client/__magicdoc-test/revoke", func(c echo.Context) error {
		return db.Model(&store.User{}).Where("id = ?", users[1].ID).Update("status", "disabled").Error
	})
	router.POST("/api/client/__magicdoc-test/stop", func(c echo.Context) error {
		select {
		case done <- struct{}{}:
		default:
		}
		return c.NoContent(204)
	})
	metadata, _ := json.Marshal(map[string]string{"url": "http://localhost:28080", "document_id": created.Data.ID, "markdown_id": md.ID, "project_id": project.ID})
	if err = os.WriteFile(path, metadata, 0600); err != nil {
		t.Fatal(err)
	}
	defer os.Remove(path)
	select {
	case <-done:
	case <-time.After(25 * time.Minute):
		t.Fatal("MagicDoc browser fixture timed out")
	}
}
