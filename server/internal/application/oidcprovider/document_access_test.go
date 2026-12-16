package oidcprovider

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"app/internal/auth"
	jwt "github.com/golang-jwt/jwt/v5"
)

func TestDocumentAccessHTTPBindsServiceAssertionToExactRequest(t *testing.T) {
	f := integrationSetup(t)
	var endpoint string
	requests := 0
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		if r.Method != http.MethodPost || r.URL.Path != "/access-check" || r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("wrong request: %s %s", r.Method, r.URL)
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		claims := jwt.MapClaims{}
		token, err := jwt.ParseWithClaims(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), claims, func(token *jwt.Token) (any, error) {
			if token.Header["typ"] != "magicchat-document-check+jwt" || token.Header["kid"] != f.s.Config.SigningKeys[0].KeyID {
				t.Error("incorrect assertion type or key")
			}
			return f.s.Config.SigningKeys[0].Public().Key, nil
		}, jwt.WithValidMethods([]string{"RS256"}), jwt.WithIssuer(f.s.Config.Issuer), jwt.WithAudience(endpoint), jwt.WithExpirationRequired())
		if err != nil || !token.Valid {
			t.Errorf("invalid service authentication: %v", err)
			w.WriteHeader(401)
			return
		}
		if claims["scope"] != "documents.notifications.check" || claims["request_hash"] != auth.HashSessionToken(string(body)) || claims["sub"] != "magicdoc" || claims["jti"] == "" {
			t.Errorf("unbound assertion claims: %#v", claims)
		}
		var req DocumentAccessRequest
		if json.Unmarshal(body, &req) != nil || req.Subject != f.user.ID || req.SID != f.s.SID("magicdoc", f.parent.ID) || req.RequestDigest != claims["request_digest"] {
			t.Errorf("incorrect access-check body: %s", body)
		}
		writeJSON(w, 200, map[string]any{"allowed": true, "title": "Trusted title", "format": "markdown", "valid_until": time.Now().UTC().Add(4 * time.Second), "request_digest": req.RequestDigest})
	}))
	defer provider.Close()
	endpoint = provider.URL + "/access-check"
	reg := f.s.Config.Clients[0]
	reg.DocumentAccessCheckURI = endpoint
	input := DocumentAccessRequest{IntegrationID: reg.ID, Subject: f.user.ID, SID: f.s.SID(reg.ID, f.parent.ID), ResourceID: "d1", OperationKey: "share-01", Targets: []NotificationTarget{{"group", f.group.ID}}, RequestDigest: strings.Repeat("a", 64)}
	result, err := f.s.checkDocumentHTTP(context.Background(), reg, input)
	if err != nil || !result.Allowed || result.Title != "Trusted title" || result.Format != "markdown" || requests != 1 {
		t.Fatalf("access-check failed: %#v %v requests=%d", result, err, requests)
	}
}

func TestDocumentAccessHTTPRejectsRedirectsAndInvalidResponses(t *testing.T) {
	f := integrationSetup(t)
	leaked := 0
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { leaked++ }))
	defer other.Close()
	for _, tc := range []struct {
		name, body string
		status     int
		redirect   bool
	}{
		{"redirect", "", 302, true},
		{"unavailable", "", 503, false},
		{"wrong-digest", `{"allowed":true,"request_digest":"wrong"}`, 200, false},
		{"unknown-field", `{"allowed":true,"request_digest":"expected","unexpected":true}`, 200, false},
		{"oversized", strings.Repeat("x", 17<<10), 200, false},
		{"trailing", `{"request_digest":"expected"}{}`, 200, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tc.redirect {
					w.Header().Set("Location", other.URL)
				}
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer server.Close()
			reg := f.s.Config.Clients[0]
			reg.DocumentAccessCheckURI = server.URL + "/access-check"
			if _, err := f.s.checkDocumentHTTP(context.Background(), reg, DocumentAccessRequest{RequestDigest: "expected"}); err == nil {
				t.Fatal("invalid reverse check accepted")
			}
		})
	}
	if leaked != 0 {
		t.Fatal("reverse credentials followed a redirect")
	}
}
