package httpserver

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	documentapp "app/internal/application/document"
	"app/internal/auth"
	"app/internal/config"
	"app/internal/infrastructure/filestorage"
	"app/internal/objectstore"
	"app/internal/store"
	"github.com/google/uuid"
	"github.com/labstack/echo/v4"
)

// Opt-in isolated acceptance host, never included in the application binary.
// The business database, S3 objects and fixture identity survive full restarts.
func TestMagicDocDurableFixture(t *testing.T) {
	path := os.Getenv("MAGICDOC_QA_READY_PATH")
	if path == "" {
		t.Skip("MAGICDOC_QA_READY_PATH not configured")
	}
	dsn, err := url.Parse(os.Getenv("MAGICDOC_QA_DSN"))
	if err != nil || (dsn.Hostname() != "127.0.0.1" && dsn.Hostname() != "localhost") || dsn.Path != "/magicdoc-qa" {
		t.Fatal("fixture requires loopback magicdoc-qa database")
	}
	base, err := store.OpenPostgres(dsn.String())
	if err != nil {
		t.Fatal(err)
	}
	if err = base.Exec("CREATE SCHEMA IF NOT EXISTS magicdoc_qa").Error; err != nil {
		t.Fatal(err)
	}
	baseSQL, _ := base.DB()
	baseSQL.Close()
	query := dsn.Query()
	query.Set("search_path", "magicdoc_qa")
	dsn.RawQuery = query.Encode()
	db, err := store.OpenPostgres(dsn.String())
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	defer sqlDB.Close()
	migrations, err := store.FindMigrationsDir()
	if err != nil {
		t.Fatal(err)
	}
	if err = store.RunPostgresMigrations(db, migrations); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var storageFailure, outputFailure atomic.Bool
	var expireOutput atomic.Bool
	var expiredQuery atomic.Pointer[string]
	var expiredReads atomic.Int64
	s3URL, err := url.Parse(os.Getenv("MAGICDOC_QA_S3_URL"))
	if err != nil || s3URL.Hostname() != "127.0.0.1" {
		t.Fatal("fixture requires loopback S3 endpoint")
	}
	s3Proxy := httputil.NewSingleHostReverseProxy(s3URL)
	s3 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if storageFailure.Load() && r.Method == "PUT" {
			w.WriteHeader(503)
			return
		}
		// This pinned MinIO release requires the legacy MD5 header for
		// lifecycle configuration; current AWS SDKs use newer checksums.
		if r.Method == "PUT" && r.URL.Query().Has("lifecycle") {
			body, err := io.ReadAll(r.Body)
			if err != nil {
				w.WriteHeader(500)
				return
			}
			sum := md5.Sum(body)
			r.Header.Set("Content-MD5", base64.StdEncoding.EncodeToString(sum[:]))
			r.Body = io.NopCloser(bytes.NewReader(body))
		}
		s3Proxy.ServeHTTP(w, r)
	}))
	defer s3.Close()
	editorURL, _ := url.Parse("http://127.0.0.1:28084")
	editorProxy := httputil.NewSingleHostReverseProxy(editorURL)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if outputFailure.Load() && strings.HasPrefix(r.URL.Path, "/cache/files/") {
			w.WriteHeader(503)
			return
		}
		if expireOutput.Load() && strings.HasPrefix(r.URL.Path, "/cache/files/") {
			query := r.URL.RawQuery
			expiredQuery.CompareAndSwap(nil, &query)
			if original := expiredQuery.Load(); original != nil && *original == query {
				expiredReads.Add(1)
				w.WriteHeader(403)
				return
			}
		}
		editorProxy.ServeHTTP(w, r)
	}))
	defer backend.Close()
	cfg := config.Config{Server: config.ServerConfig{PublicHostname: "localhost", ClientHTTPSPort: 443, AdminHTTPSPort: 1443}, Storage: config.StorageConfig{Provider: "s3", Endpoint: s3.URL, Region: "us-east-1", AccessKeyID: "magicdoc-qa", SecretAccessKey: "magicdoc-qa-storage-secret", ForcePathStyle: true, Buckets: config.StorageBucketsConfig{Public: "magicdoc-qa-public", Private: "magicdoc-qa-private", Temporary: "magicdoc-qa-temporary"}, Lifecycle: config.StorageLifecycleConfig{TemporaryExpireDays: 180, LargeTemporaryExpireDays: 180, AbortMultipartDays: 7}}, MagicDoc: config.MagicDocConfig{Enabled: true, ProjectIDs: []string{"*"}, EditorURL: "http://127.0.0.1:28084", InternalURL: backend.URL, HostURL: "http://host.docker.internal:28080", JWTSecret: "magicdoc-integration-test-jwt-123456789012345", BridgeSecret: "magicdoc-integration-test-bridge-1234567890", SaveInterval: 5 * time.Second}}
	objects, err := objectstore.New(ctx, cfg.Storage)
	if err != nil {
		t.Fatal(err)
	}
	bootstrapCtx, stop := context.WithTimeout(ctx, 30*time.Second)
	err = objects.Bootstrap(bootstrapCtx)
	stop()
	if err != nil {
		t.Fatal(err)
	}
	type seedData struct {
		DocumentID string   `json:"document_id"`
		MarkdownID string   `json:"markdown_id"`
		LegacyID   string   `json:"legacy_id"`
		ProjectID  string   `json:"project_id"`
		Users      []string `json:"users"`
	}
	var seed seedData
	seedPath := path + ".seed.json"
	if data, readErr := os.ReadFile(seedPath); readErr == nil {
		if err = json.Unmarshal(data, &seed); err != nil {
			t.Fatal(err)
		}
	} else if !os.IsNotExist(readErr) {
		t.Fatal(readErr)
	}
	if seed.DocumentID == "" {
		now := time.Now().UTC()
		var users []store.User
		var logins []store.UserSession
		for _, name := range []string{"alice", "bob", "viewer"} {
			user := insertTestUser(t, db, name+"@durable.magicdoc.test", name, store.UserStatusActive, now)
			login := store.UserSession{ID: uuid.NewString(), UserID: user.ID, TokenHash: auth.HashSessionToken("magicdoc-browser-" + name), ExpiresAt: now.Add(24 * time.Hour), CreatedAt: now, LastSeenAt: now}
			if err = db.Create(&login).Error; err != nil {
				t.Fatal(err)
			}
			users = append(users, user)
			logins = append(logins, login)
			seed.Users = append(seed.Users, user.ID)
		}
		project := insertProjectFixture(t, db, projectFixtureInput{Owner: users[0], Name: "MagicDoc durable acceptance", UpdatedAt: now})
		seed.ProjectID = project.ID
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
		office := documentapp.NewOfficeService(db, cfg.MagicDoc, filestorage.NewPrivate(cfg.Storage))
		service := documentapp.NewService(documentapp.Dependencies{DB: db, Office: office})
		doc, createErr := service.Create(ctx, documentapp.CreateCommand{AccountID: users[0].ID, SessionID: logins[0].ID, IdempotencyKey: uuid.NewString(), ProjectID: project.ID, Kind: documentapp.Field[string]{Present: true, Value: "document"}, Title: documentapp.Field[string]{Present: true, Value: "持久恢复验收"}})
		if createErr != nil {
			t.Fatal(createErr)
		}
		seed.DocumentID = doc.ID
		legacyService := documentapp.NewService(documentapp.Dependencies{DB: db})
		for _, kind := range []string{"markdown", "document"} {
			doc, createErr = legacyService.Create(ctx, documentapp.CreateCommand{AccountID: users[0].ID, ProjectID: project.ID, Kind: documentapp.Field[string]{Present: true, Value: "document"}, DocumentType: documentapp.Field[string]{Present: true, Value: kind}, Title: documentapp.Field[string]{Present: true, Value: "迁移与兼容验收"}})
			if createErr != nil {
				t.Fatal(createErr)
			}
			if kind == "markdown" {
				seed.MarkdownID = doc.ID
			} else {
				seed.LegacyID = doc.ID
				source, _ := base64.StdEncoding.DecodeString("AQT/3em4AgAEAQV0aXRsZQnljp/mlofmoaMHAQRib2R5AwlwYXJhZ3JhcGgHAP/d6bgCAwYEAP/d6bgCBBfov4Hnp7vkv53nlZnlhoXlrrkg8J+YgAA=")
				if err = db.Create(&store.DocumentCollabState{DocumentID: doc.ID, YDocState: source, StateRevision: 1, SchemaVersion: 1, UpdatedAt: now}).Error; err != nil {
					t.Fatal(err)
				}
			}
		}
		data, _ := json.Marshal(seed)
		if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(seedPath, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	router, shutdown := NewRouterWithTaskReminderWorker(ctx, db, cfg)
	defer func() {
		cancel()
		closeCtx, stop := context.WithTimeout(context.Background(), 10*time.Second)
		defer stop()
		if err := shutdown(closeCtx); err != nil {
			t.Error(err)
		}
	}()
	done := make(chan struct{}, 1)
	router.GET("/api/client/__magicdoc-test/bootstrap", func(c echo.Context) error {
		index := 0
		if c.QueryParam("user") == "bob" {
			index = 1
		}
		if c.QueryParam("user") == "viewer" {
			index = 2
		}
		c.SetCookie(&http.Cookie{Name: "user_session", Value: "magicdoc-browser-" + []string{"alice", "bob", "viewer"}[index], Path: "/", HttpOnly: true})
		return c.JSON(200, seed)
	})
	router.POST("/api/client/__magicdoc-test/fault", func(c echo.Context) error {
		storageFailure.Store(c.QueryParam("storage") == "1")
		outputFailure.Store(c.QueryParam("output") == "1")
		expiredQuery.Store(nil)
		expireOutput.Store(c.QueryParam("output") == "expired")
		return c.NoContent(204)
	})
	router.GET("/api/client/__magicdoc-test/diagnostics", func(c echo.Context) error {
		var requests []store.DocumentOfficeSaveRequest
		var callbacks []map[string]any
		db.Order("created_at DESC").Limit(10).Find(&requests)
		db.Table("document_office_callbacks").Select("id,status,state,last_error,revision_id").Order("created_at DESC").Limit(10).Find(&callbacks)
		return c.JSON(200, map[string]any{"requests": requests, "callbacks": callbacks, "expired_output_reads": expiredReads.Load()})
	})
	router.POST("/api/client/__magicdoc-test/stop", func(c echo.Context) error {
		select {
		case done <- struct{}{}:
		default:
		}
		return c.NoContent(204)
	})
	listener, err := net.Listen("tcp", "127.0.0.1:28080")
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: router}
	go server.Serve(listener)
	defer server.Close()
	data, _ := json.Marshal(seed)
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	defer os.Remove(path)
	select {
	case <-done:
	case <-time.After(45 * time.Minute):
		t.Fatal("durable acceptance fixture timed out")
	}
}
