package oidcprovider

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"app/internal/auth"
	"app/internal/config"
	"app/internal/store"
	"github.com/google/uuid"
	"github.com/ory/fosite"
	"github.com/ory/fosite/handler/openid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type Session struct {
	Generation int64 `json:"generation"`
	*openid.DefaultSession
	ParentID       string    `json:"parent_id"`
	SID            string    `json:"sid"`
	AbsoluteExpiry time.Time `json:"absolute_expiry"`
}

func newSession() *Session { return &Session{DefaultSession: openid.NewDefaultSession()} }
func (s *Session) Clone() fosite.Session {
	return &Session{DefaultSession: s.DefaultSession.Clone().(*openid.DefaultSession), ParentID: s.ParentID, SID: s.SID, AbsoluteExpiry: s.AbsoluteExpiry, Generation: s.Generation}
}
func (s *Session) SetExpiresAt(k fosite.TokenType, t time.Time) {
	if !s.AbsoluteExpiry.IsZero() && t.After(s.AbsoluteExpiry) {
		t = s.AbsoluteExpiry
	}
	s.DefaultSession.SetExpiresAt(k, t)
}

type transactionKey struct{}
type clientKey struct{}

// Fosite requests PKCE deletion during validation. Token stages that deletion
// until issuance, so retryable response failures can restore the entire grant.
type pendingPKCEKey struct{}
type Storage struct {
	DB     *gorm.DB
	Config *config.OIDCConfig
}

func (s *Storage) db(ctx context.Context) *gorm.DB {
	if tx, ok := ctx.Value(transactionKey{}).(*gorm.DB); ok {
		return tx
	}
	return s.DB.WithContext(ctx)
}
func (s *Storage) Registration(id string) (config.OIDCClient, bool) {
	for _, c := range s.Config.Clients {
		if c.ID == id && !c.Disabled {
			return c, true
		}
	}
	return config.OIDCClient{}, false
}
func (s *Storage) GetClient(_ context.Context, id string) (fosite.Client, error) {
	c, ok := s.Registration(id)
	if !ok {
		return nil, fosite.ErrNotFound
	}
	scopes := append(append([]string{}, c.Scopes...), c.ServiceScopes...)
	return &fosite.DefaultOpenIDConnectClient{DefaultClient: &fosite.DefaultClient{ID: c.ID, RedirectURIs: c.RedirectURIs, GrantTypes: []string{"authorization_code", "refresh_token", "client_credentials"}, ResponseTypes: []string{"code"}, Scopes: scopes, Audience: []string{Audience}}, JSONWebKeys: &c.JWKS, TokenEndpointAuthMethod: "private_key_jwt", TokenEndpointAuthSigningAlgorithm: "RS256"}, nil
}
func (s *Storage) ClientAssertionJWTValid(ctx context.Context, jti string) error {
	var count int64
	e := s.db(ctx).Model(&store.OIDCRecord{}).Where("kind = ? AND key = ? AND expires_at > ?", "assertion", auth.HashSessionToken(jti), time.Now()).Count(&count).Error
	if e != nil {
		return e
	}
	if count > 0 {
		return fosite.ErrJTIKnown
	}
	return nil
}
func (s *Storage) SetClientAssertionJWT(ctx context.Context, jti string, exp time.Time) error {
	if !exp.After(time.Now()) || exp.After(time.Now().Add(60*time.Second)) {
		return fosite.ErrInvalidClient
	}
	result := s.db(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&store.OIDCRecord{Kind: "assertion", Key: auth.HashSessionToken(jti), Active: true, ExpiresAt: exp, Payload: "{}"})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return fosite.ErrJTIKnown
	}
	return nil
}

func (s *Storage) put(ctx context.Context, kind, key string, r fosite.Requester) error {
	// Fosite sanitizes forms; allow only the fields needed to reconstruct grants.
	clean := r.Sanitize([]string{"redirect_uri", "code_challenge", "code_challenge_method", "nonce", "prompt", "max_age"})
	data, e := json.Marshal(clean)
	if e != nil {
		return e
	}
	sess := r.GetSession().(*Session)
	expiry := time.Now().Add(24 * time.Hour)
	if !sess.AbsoluteExpiry.IsZero() {
		expiry = sess.AbsoluteExpiry
	}
	return s.db(ctx).Create(&store.OIDCRecord{Kind: kind, Key: auth.HashSessionToken(key), ClientID: r.GetClient().GetID(), RequestID: r.GetID(), Subject: sess.Subject, ParentID: sess.ParentID, Active: true, ExpiresAt: expiry, Payload: string(data)}).Error
}
func (s *Storage) get(ctx context.Context, kind, key string) (fosite.Requester, error) {
	var row store.OIDCRecord
	if e := s.db(ctx).Where("kind = ? AND key = ?", kind, auth.HashSessionToken(key)).First(&row).Error; e != nil {
		if errors.Is(e, gorm.ErrRecordNotFound) {
			return nil, fosite.ErrNotFound
		}
		return nil, e
	}
	if expected, ok := ctx.Value(clientKey{}).(string); ok && expected != row.ClientID {
		return nil, fosite.ErrNotFound
	}
	r := &fosite.Request{Client: &fosite.DefaultOpenIDConnectClient{DefaultClient: &fosite.DefaultClient{}}, Session: newSession()}
	if e := json.Unmarshal([]byte(row.Payload), r); e != nil {
		return nil, e
	}
	current, e := s.GetClient(ctx, row.ClientID)
	if e != nil {
		return nil, fosite.ErrNotFound
	}
	r.Client = current
	if !row.Active {
		if kind == "code" {
			return r, fosite.ErrInvalidatedAuthorizeCode
		}
		return r, fosite.ErrInactiveToken
	}
	if !row.ExpiresAt.After(time.Now()) {
		return nil, fosite.ErrNotFound
	}
	sess := r.Session.(*Session)
	if sess.ParentID != "" {
		if _, _, e := s.Parent(ctx, sess.ParentID, sess.Subject); e != nil {
			return nil, fosite.ErrNotFound
		}
	}
	reg, _ := s.Registration(row.ClientID)
	if sess.Generation != reg.Generation {
		return nil, fosite.ErrNotFound
	}
	allowed := reg.Scopes
	if sess.Subject == "" {
		allowed = reg.ServiceScopes
	}
	for _, scope := range r.GrantedScope {
		if !contains(allowed, scope) {
			return nil, fosite.ErrNotFound
		}
	}
	return r, nil
}
func (s *Storage) remove(ctx context.Context, kind, key string) error {
	return s.db(ctx).Where("kind = ? AND key = ?", kind, auth.HashSessionToken(key)).Delete(&store.OIDCRecord{}).Error
}
func (s *Storage) deactivate(ctx context.Context, kind, key string) error {
	res := s.db(ctx).Model(&store.OIDCRecord{}).Where("kind = ? AND key = ? AND active = ?", kind, auth.HashSessionToken(key), true).Update("active", false)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected != 1 {
		return fosite.ErrInactiveToken
	}
	return nil
}
func (s *Storage) CreateAuthorizeCodeSession(c context.Context, k string, r fosite.Requester) error {
	return s.put(c, "code", k, r)
}
func (s *Storage) GetAuthorizeCodeSession(c context.Context, k string, _ fosite.Session) (fosite.Requester, error) {
	return s.get(c, "code", k)
}
func (s *Storage) InvalidateAuthorizeCodeSession(c context.Context, k string) error {
	return s.deactivate(c, "code", k)
}
func (s *Storage) CreateOpenIDConnectSession(c context.Context, k string, r fosite.Requester) error {
	return s.put(c, "openid", k, r)
}
func (s *Storage) GetOpenIDConnectSession(c context.Context, k string, _ fosite.Requester) (fosite.Requester, error) {
	request, err := s.get(c, "openid", k)
	if err != nil {
		return nil, err
	}
	// Fosite signs the ID Token from this persisted OpenID request, separately
	// from the access request. Its header must follow the current signer snapshot.
	request.GetSession().(*Session).IDTokenHeaders().Add("kid", s.Config.SigningKeys[0].KeyID)
	return request, nil
}
func (s *Storage) DeleteOpenIDConnectSession(c context.Context, k string) error {
	return s.remove(c, "openid", k)
}
func (s *Storage) CreatePKCERequestSession(c context.Context, k string, r fosite.Requester) error {
	return s.put(c, "pkce", k, r)
}
func (s *Storage) GetPKCERequestSession(c context.Context, k string, _ fosite.Session) (fosite.Requester, error) {
	return s.get(c, "pkce", k)
}
func (s *Storage) DeletePKCERequestSession(c context.Context, k string) error {
	if pending, ok := c.Value(pendingPKCEKey{}).(*[]string); ok {
		*pending = append(*pending, k)
		return nil
	}
	return s.remove(c, "pkce", k)
}
func (s *Storage) CreateAccessTokenSession(c context.Context, k string, r fosite.Requester) error {
	return s.put(c, "access", k, r)
}
func (s *Storage) GetAccessTokenSession(c context.Context, k string, _ fosite.Session) (fosite.Requester, error) {
	return s.get(c, "access", k)
}
func (s *Storage) DeleteAccessTokenSession(c context.Context, k string) error {
	return s.remove(c, "access", k)
}
func (s *Storage) CreateRefreshTokenSession(c context.Context, k, _ string, r fosite.Requester) error {
	return s.put(c, "refresh", k, r)
}
func (s *Storage) GetRefreshTokenSession(c context.Context, k string, _ fosite.Session) (fosite.Requester, error) {
	return s.get(c, "refresh", k)
}

// Keep consumed tokens as tombstones until the family expires so any replay revokes the family.
func (s *Storage) DeleteRefreshTokenSession(c context.Context, k string) error { return nil }
func (s *Storage) RevokeRefreshToken(c context.Context, id string) error {
	return s.db(c).Model(&store.OIDCRecord{}).Where("request_id = ? AND kind = ?", id, "refresh").Update("active", false).Error
}
func (s *Storage) RevokeAccessToken(c context.Context, id string) error {
	return s.db(c).Model(&store.OIDCRecord{}).Where("request_id = ? AND kind = ?", id, "access").Update("active", false).Error
}
func (s *Storage) RotateRefreshToken(c context.Context, id, k string) error {
	if e := s.deactivate(c, "refresh", k); e != nil {
		return e
	}
	return s.RevokeAccessToken(c, id)
}

// Parent uses the device refresh lifecycle, not its rotating one-hour access token.
func (s *Storage) Parent(ctx context.Context, id, subject string) (store.UserSession, time.Time, error) {
	var p store.UserSession
	if _, err := uuid.Parse(id); err != nil {
		return p, time.Time{}, fosite.ErrLoginRequired
	}
	if e := s.db(ctx).First(&p, "id = ?", id).Error; e != nil {
		if errors.Is(e, gorm.ErrRecordNotFound) {
			return p, time.Time{}, fosite.ErrLoginRequired
		}
		return p, time.Time{}, e
	}
	if p.ParentSessionID != nil {
		return s.Parent(ctx, *p.ParentSessionID, subject)
	}
	if subject != "" && p.UserID != subject {
		return p, time.Time{}, fosite.ErrLoginRequired
	}
	expiry := p.ExpiresAt
	if p.RefreshTokenHash != nil {
		if p.RefreshExpiresAt == nil || p.RefreshAbsoluteExpiresAt == nil {
			return p, time.Time{}, fosite.ErrLoginRequired
		}
		expiry = *p.RefreshExpiresAt
		if p.RefreshAbsoluteExpiresAt.Before(expiry) {
			expiry = *p.RefreshAbsoluteExpiresAt
		}
	}
	var user store.User
	if !expiry.After(time.Now()) {
		return p, time.Time{}, fosite.ErrLoginRequired
	}
	if e := s.db(ctx).First(&user, "id = ? AND status = ?", p.UserID, store.UserStatusActive).Error; e != nil {
		if errors.Is(e, gorm.ErrRecordNotFound) {
			return p, time.Time{}, fosite.ErrLoginRequired
		}
		return p, time.Time{}, e
	}
	return p, expiry, nil
}
func contains(values []string, v string) bool {
	for _, x := range values {
		if x == v {
			return true
		}
	}
	return false
}

// ReconcileApprovals runs before routes are exposed after an operator changes
// registration. Withdrawal is durable: re-registering a client/scope cannot make
// an old code or token valid again.
func (s *Storage) ReconcileApprovals(ctx context.Context) error {
	cursorKind, cursorKey := "", ""
	for {
		var rows []store.OIDCRecord
		err := s.DB.WithContext(ctx).Where("active = ? AND kind IN ? AND (kind > ? OR (kind = ? AND key > ?))", true, []string{"code", "openid", "pkce", "access", "refresh"}, cursorKind, cursorKind, cursorKey).Order("kind, key").Limit(200).Find(&rows).Error
		if err != nil {
			return err
		}
		if len(rows) == 0 {
			return nil
		}
		for _, row := range rows {
			cursorKind, cursorKey = row.Kind, row.Key
			reg, approved := s.Registration(row.ClientID)
			var snapshot struct {
				Scopes  []string `json:"grantedScopes"`
				Session struct {
					Subject string `json:"subject"`
				} `json:"session"`
			}
			if err := json.Unmarshal([]byte(row.Payload), &snapshot); err != nil {
				return err
			}
			allowed := reg.Scopes
			if snapshot.Session.Subject == "" {
				allowed = reg.ServiceScopes
			}
			for _, scope := range snapshot.Scopes {
				if !contains(allowed, scope) {
					approved = false
				}
			}
			if approved {
				continue
			}
			if err := s.DB.WithContext(ctx).Model(&store.OIDCRecord{}).Where("client_id = ? AND request_id = ? AND kind IN ?", row.ClientID, row.RequestID, []string{"code", "openid", "pkce", "access", "refresh"}).Update("active", false).Error; err != nil {
				return err
			}
		}
		if len(rows) < 200 {
			return nil
		}
	}
}
