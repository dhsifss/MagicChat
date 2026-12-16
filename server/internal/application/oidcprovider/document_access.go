package oidcprovider

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"app/internal/auth"
	"app/internal/config"
	jwt "github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
)

// RequestDigest binds the operation and its complete normalized target set.
// Allowed means the actor may notify these already-authorized share targets.
type DocumentAccessRequest struct {
	legacy        bool
	IntegrationID string               `json:"integration_id"`
	Subject       string               `json:"subject"`
	SID           string               `json:"sid"`
	ResourceID    string               `json:"resource_id"`
	OperationKey  string               `json:"operation_key"`
	Targets       []NotificationTarget `json:"targets"`
	RequestDigest string               `json:"request_digest"`
}
type DocumentAccessResult struct {
	Allowed    bool      `json:"allowed"`
	Title      string    `json:"title"`
	Format     string    `json:"format"`
	ValidUntil time.Time `json:"valid_until"`
}

// Reverse checks run between provider transactions: MagicDoc can call back into
// sessions/check without contending with a connection held by this request.
func (s *Service) VerifyNotificationDocument(ctx context.Context, input DocumentAccessRequest, deps IntegrationDependencies) (DocumentAccessResult, error) {
	if input.legacy && deps.VerifyDocument != nil {
		started := time.Now().UTC()
		title, allowed, err := deps.VerifyDocument(ctx, input.IntegrationID, input.Subject, input.SID, input.ResourceID)
		return DocumentAccessResult{Allowed: allowed, Title: title, Format: "document", ValidUntil: started.Add(5 * time.Second)}, err
	}
	if deps.CheckDocument != nil {
		return deps.CheckDocument(ctx, input)
	}
	reg, ok := s.Storage.Registration(input.IntegrationID)
	if !ok {
		return DocumentAccessResult{}, fmt.Errorf("unregistered document provider")
	}
	return s.checkDocumentHTTP(ctx, reg, input)
}

type notificationContinuationKey struct{}
type notificationRequestIDKey struct{}

// A continuation authenticates again but pays the request quota only once.
func ContinueDocumentNotificationRequest(r *http.Request, requestID string) *http.Request {
	ctx := context.WithValue(r.Context(), notificationContinuationKey{}, true)
	ctx = context.WithValue(ctx, notificationRequestIDKey{}, requestID)
	return r.WithContext(ctx)
}

var documentAccessHTTP = &http.Client{
	Timeout: 2 * time.Second,
	// An operator-approved endpoint is exact, never a credential-forwarding redirect.
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func (s *Service) checkDocumentHTTP(ctx context.Context, reg config.OIDCClient, input DocumentAccessRequest) (DocumentAccessResult, error) {
	if reg.DocumentAccessCheckURI == "" {
		return DocumentAccessResult{}, fmt.Errorf("document access check is not configured")
	}
	data, err := json.Marshal(input)
	if err != nil {
		return DocumentAccessResult{}, err
	}
	// A dedicated JWT type/audience/scope prevents confusing this assertion with
	// an OIDC ID Token. MagicDoc verifies it with the existing issuer JWKS.
	now := time.Now().UTC()
	assertion := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{
		"iss": s.Config.Issuer, "sub": reg.ID, "aud": reg.DocumentAccessCheckURI,
		"iat": now.Unix(), "exp": now.Add(30 * time.Second).Unix(), "jti": uuid.NewString(),
		"scope": "documents.notifications.check", "request_digest": input.RequestDigest,
		"request_hash": auth.HashSessionToken(string(data)),
	})
	assertion.Header["typ"] = "magicchat-document-check+jwt"
	assertion.Header["kid"] = s.Config.SigningKeys[0].KeyID
	raw, err := assertion.SignedString(s.Config.SigningKeys[0].Key)
	if err != nil {
		return DocumentAccessResult{}, err
	}
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, reg.DocumentAccessCheckURI, bytes.NewReader(data))
	if err != nil {
		return DocumentAccessResult{}, err
	}
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Authorization", "Bearer "+raw)
	res, err := documentAccessHTTP.Do(r)
	if err != nil {
		return DocumentAccessResult{}, fmt.Errorf("document access check transport failed")
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return DocumentAccessResult{}, fmt.Errorf("document access check returned HTTP %d", res.StatusCode)
	}
	var response struct {
		DocumentAccessResult
		RequestDigest string `json:"request_digest"`
	}
	request := &http.Request{Body: http.MaxBytesReader(nil, res.Body, 16<<10)}
	if decodeJSON(request, &response) != nil || response.RequestDigest != input.RequestDigest {
		return DocumentAccessResult{}, fmt.Errorf("invalid document access check response")
	}
	return response.DocumentAccessResult, nil
}
