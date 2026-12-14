package oidc

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"app/internal/application/account"
	"app/internal/application/oidcprovider"
	"app/internal/config"
	"app/internal/store"
	"github.com/glebarez/sqlite"
	"github.com/go-jose/go-jose/v3"
	"github.com/google/uuid"
	"github.com/labstack/echo/v4"
	"gorm.io/gorm"
)

type authenticator struct {
	db          *gorm.DB
	id, subject string
}

func (a authenticator) AuthenticateSession(ctx context.Context, token string) (account.AuthenticatedSession, error) {
	var p store.UserSession
	if err := a.db.WithContext(ctx).First(&p, "id = ?", a.id).Error; err != nil {
		return account.AuthenticatedSession{}, err
	}
	return account.AuthenticatedSession{ID: a.id, Account: account.Account{ID: a.subject}}, nil
}
func TestRoutesAuthenticateBeforeProviderTransaction(t *testing.T) {
	db, e := gorm.Open(sqlite.Open("file:"+uuid.NewString()+"?mode=memory&cache=shared"), &gorm.Config{})
	if e != nil {
		t.Fatal(e)
	}
	sqlDB, _ := db.DB()
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if e := db.AutoMigrate(&store.User{}, &store.UserSession{}, &store.OIDCRecord{}, &store.OIDCClientLock{}); e != nil {
		t.Fatal(e)
	}
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	client, _ := rsa.GenerateKey(rand.Reader, 2048)
	cfg := &config.OIDCConfig{Issuer: "https://chat.example", SigningKeys: []jose.JSONWebKey{{Key: key, KeyID: "op", Algorithm: "RS256", Use: "sig"}}, TokenSecret: strings.Repeat("ab", 32), Clients: []config.OIDCClient{{ID: "docs", IntegrationID: "docs", RedirectURIs: []string{"https://docs.example/callback"}, Scopes: []string{"openid", "profile"}, JWKS: jose.JSONWebKeySet{Keys: []jose.JSONWebKey{{Key: &client.PublicKey, KeyID: "rp", Algorithm: "RS256", Use: "sig"}}}}}}
	provider, e := oidcprovider.New(db, cfg)
	if e != nil {
		t.Fatal(e)
	}
	user := store.User{ID: uuid.NewString(), Name: "Test", Email: "oidc@example.test", PasswordHash: "unused", Status: store.UserStatusActive}
	if e := db.Create(&user).Error; e != nil {
		t.Fatal(e)
	}
	parent := store.UserSession{ID: uuid.NewString(), UserID: user.ID, TokenHash: strings.Repeat("a", 64), ExpiresAt: time.Now().Add(time.Hour), CreatedAt: time.Now().Add(-time.Minute), LastSeenAt: time.Now()}
	if e := db.Create(&parent).Error; e != nil {
		t.Fatal(e)
	}
	router := echo.New()
	Register(router, provider, authenticator{db, parent.ID, user.ID})
	hash := sha256.Sum256([]byte(strings.Repeat("v", 64)))
	q := url.Values{"client_id": {"docs"}, "redirect_uri": {"https://docs.example/callback"}, "response_type": {"code"}, "scope": {"openid profile"}, "state": {"random-state-value"}, "nonce": {"random-nonce-value"}, "code_challenge": {base64.RawURLEncoding.EncodeToString(hash[:])}, "code_challenge_method": {"S256"}}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	r := httptest.NewRequest("GET", cfg.Issuer+"/oidc/authorize?"+q.Encode(), nil).WithContext(ctx)
	r.AddCookie(&http.Cookie{Name: "user_session", Value: "cookie"})
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, r)
	if rec.Code != 303 {
		t.Fatalf("authorize %d %s", rec.Code, rec.Body.String())
	}
	if ctx.Err() != nil {
		t.Fatal("database authentication deadlocked with transaction")
	}
	for _, path := range []string{"/.well-known/openid-configuration", "/oidc/jwks"} {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest("GET", cfg.Issuer+path, nil))
		if rec.Code != 200 {
			t.Fatalf("route %s: %d", path, rec.Code)
		}
		if strings.Contains(rec.Body.String(), `"d":`) {
			t.Fatal("private key exposed")
		}
	}
	for _, browser := range []bool{false, true} {
		rec := httptest.NewRecorder()
		r := httptest.NewRequest("POST", cfg.Issuer+"/api/client/auth/oidc-bootstrap", strings.NewReader("{}"))
		r.Header.Set("Content-Type", "application/json")
		if browser {
			r.Header.Set("Authorization", "Bearer native-token")
			r.Header.Set("Origin", cfg.Issuer)
		}
		router.ServeHTTP(rec, r)
		if rec.Code != 401 {
			t.Fatal("bootstrap accepted browser request")
		}
	}
}

func TestManagedRoutesUseLiveDatabaseConfiguration(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+uuid.NewString()+"?mode=memory&cache=shared"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := db.DB()
	pool.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = pool.Close() })
	if err := db.AutoMigrate(&store.User{}, &store.UserSession{}, &store.OIDCRecord{}, &store.OIDCClientLock{}, &store.OIDCSettings{}); err != nil {
		t.Fatal(err)
	}
	user := store.User{ID: uuid.NewString(), Name: "OIDC", Email: "managed@example.test", PasswordHash: "unused", Status: store.UserStatusActive}
	if err := db.Create(&user).Error; err != nil {
		t.Fatal(err)
	}
	parent := store.UserSession{ID: uuid.NewString(), UserID: user.ID, TokenHash: strings.Repeat("d", 64), ExpiresAt: time.Now().Add(time.Hour), CreatedAt: time.Now().Add(-time.Minute), LastSeenAt: time.Now()}
	if err := db.Create(&parent).Error; err != nil {
		t.Fatal(err)
	}
	manager := oidcprovider.NewManager(db, "https://chat.example")
	router := echo.New()
	RegisterManaged(router, manager, authenticator{db, parent.ID, user.ID})
	get := func(path string) *httptest.ResponseRecorder {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		r := httptest.NewRequest("GET", "https://chat.example"+path, nil).WithContext(ctx)
		r.AddCookie(&http.Cookie{Name: "user_session", Value: "valid"})
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, r)
		return rec
	}
	if rec := get("/.well-known/openid-configuration"); rec.Code != 503 {
		t.Fatalf("disabled discovery %d", rec.Code)
	}
	state, err := manager.Get(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	client := config.OIDCClient{ID: "docs", IntegrationID: "docs", RedirectURIs: []string{"https://docs.example/callback"}, Scopes: []string{"openid", "profile"}, JWKS: jose.JSONWebKeySet{Keys: []jose.JSONWebKey{{Key: &key.PublicKey, KeyID: "rp", Algorithm: "RS256", Use: "sig"}}}}
	state, err = manager.SaveClient(context.Background(), state.Version, client, true)
	if err != nil {
		t.Fatal(err)
	}
	state, err = manager.SetEnabled(context.Background(), state.Version, true)
	if err != nil {
		t.Fatal(err)
	}
	if rec := get("/.well-known/openid-configuration"); rec.Code != 200 {
		t.Fatalf("enabled discovery %d %s", rec.Code, rec.Body.String())
	}
	hash := sha256.Sum256([]byte(strings.Repeat("v", 64)))
	q := url.Values{"client_id": {"docs"}, "redirect_uri": {"https://docs.example/callback"}, "response_type": {"code"}, "scope": {"openid profile"}, "state": {"random-state-value"}, "nonce": {"random-nonce-value"}, "code_challenge": {base64.RawURLEncoding.EncodeToString(hash[:])}, "code_challenge_method": {"S256"}}
	rec := get("/oidc/authorize?" + q.Encode())
	if rec.Code != 303 {
		t.Fatalf("managed authorize %d %s", rec.Code, rec.Body.String())
	}
	u, _ := url.Parse(rec.Header().Get("Location"))
	if u.Query().Get("code") == "" {
		t.Fatal("managed authorize did not issue code")
	}
	if _, err := manager.SetEnabled(context.Background(), state.Version, false); err != nil {
		t.Fatal(err)
	}
	if rec := get("/oidc/authorize?" + q.Encode()); rec.Code != 503 {
		t.Fatal("managed route kept disabled config alive")
	}
	if rec := get("/oidc/jwks"); rec.Code != 200 {
		t.Fatal("disabling login hid verification keys needed by logout")
	}
}
