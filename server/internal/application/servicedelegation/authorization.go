package servicedelegation

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"app/internal/config"
	"app/internal/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

func sortStrings(v []string) { slices.Sort(v) }
func currentApproval(cfg Settings, clients []config.OIDCClient, o store.ServiceDelegationOrigin, t store.ServiceDelegationTarget, now time.Time) (Resource, Policy, bool) {
	source, sok := clientByID(clients, o.SourceClientID)
	target, tok := clientByID(clients, t.TargetClientID)
	if !cfg.Config.Enabled || !sok || !tok || o.ActivationGeneration != cfg.Activation || o.SourceInstance != source.InstanceID || o.SourceGeneration != source.Generation || o.CredentialGeneration != source.CredentialGeneration || cfg.Instances[source.ID] != source.InstanceID || t.TargetInstance != target.InstanceID || cfg.Instances[target.ID] != target.InstanceID || t.CredentialGeneration != target.CredentialGeneration || !o.ExpiresAt.After(now) || t.Revoked || t.ResourceGeneration != cfg.ResourceGenerations[target.ID] || t.PolicyGeneration != cfg.PolicyGenerations[edge(source.ID, target.ID)] {
		return Resource{}, Policy{}, false
	}
	var resource Resource
	for _, r := range cfg.Config.Resources {
		if r.ClientID == target.ID && r.Enabled && r.Audience == t.Audience {
			resource = r
		}
	}
	for _, p := range cfg.Config.Policies {
		if p.SourceClientID == source.ID && p.TargetClientID == target.ID && p.Enabled && approved(p, o.Subject) && resource.ClientID != "" {
			return resource, p, true
		}
	}
	return Resource{}, Policy{}, false
}
func (s *Service) Exchange(ctx context.Context, client config.OIDCClient, subject, audience string, scopes []string, jkt string) (map[string]any, error) {
	g, err := s.Identity.AuthenticateSource(ctx, subject, client.ID)
	if err != nil {
		return nil, err
	}
	_, cfg, err := ReadSettings(s.DB, "SHARE")
	if err != nil {
		return nil, err
	}
	var o store.ServiceDelegationOrigin
	err = s.DB.First(&o, "source_instance = ? AND grant_id = ?", client.InstanceID, g.GrantID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, reject("invalid_grant")
	}
	if err != nil {
		return nil, err
	}
	if o.Subject != g.Subject || o.ParentID != g.ParentID || o.SourceGeneration != g.Generation || o.CredentialGeneration != g.CredentialGeneration {
		return nil, reject("invalid_grant")
	}
	var t store.ServiceDelegationTarget
	err = s.DB.First(&t, "origin_id = ? AND audience = ?", o.ID, audience).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, reject("invalid_target")
	}
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	r, p, ok := currentApproval(cfg, s.Identity.Clients(), o, t, now)
	if !ok {
		return nil, reject("unauthorized_client")
	}
	if !validResourceScopes(audience, scopes) || !subset(scopes, strings.Fields(t.Scopes)) || !subset(scopes, p.Scopes) || !subset(scopes, r.Scopes) {
		return nil, reject("invalid_scope")
	}
	active, err := s.Identity.CheckSourceGrant(ctx, []Grant{originGrant(o)})
	if err != nil {
		return nil, err
	}
	until, ok := active[grantKey(originGrant(o))]
	if !ok {
		return nil, reject("invalid_grant")
	}
	exp := earliest(now.Add(300*time.Second), g.ExpiresAt, o.ExpiresAt, until).Truncate(time.Second)
	if !exp.After(now) {
		return nil, reject("invalid_grant")
	}
	var count int64
	if err = s.DB.Model(&store.ServiceDelegationToken{}).Where("target_id = ? AND revoked = ? AND expires_at > ?", t.ID, false, now).Count(&count).Error; err != nil {
		return nil, err
	}
	if count >= int64(configuredRate("MAGICCHAT_DELEGATION_MAX_TOKENS", 256)) {
		return nil, &ProtocolError{"rate_limited", 429}
	}
	token := store.ServiceDelegationToken{JTI: uuid.NewString(), TargetID: t.ID, Scopes: normalized(scopes), JKT: jkt, IssuedAt: now.Truncate(time.Second), ExpiresAt: exp}
	raw, err := signToken(cfg, s.Issuer, o, t, token)
	if err != nil {
		return nil, err
	}
	if err = s.DB.Create(&token).Error; err != nil {
		return nil, err
	}
	audit(ctx, "issued", o, t, token)
	return map[string]any{"access_token": raw, "issued_token_type": AccessTokenType, "token_type": "DPoP", "expires_in": int64(exp.Sub(now) / time.Second), "scope": token.Scopes}, nil
}

type Check struct {
	Subject string `json:"subject"`
	SID     string `json:"sid"`
	TokenID string `json:"token_id"`
}
type CheckResult struct {
	Subject           string     `json:"subject"`
	SID               string     `json:"sid"`
	TokenID           string     `json:"token_id"`
	Active            bool       `json:"active"`
	DelegationActive  bool       `json:"delegation_active"`
	ClientID          string     `json:"client_id,omitempty"`
	Audience          string     `json:"audience,omitempty"`
	Scope             string     `json:"scope,omitempty"`
	DPoPJKT           string     `json:"dpop_jkt,omitempty"`
	TokenExpiresAt    *time.Time `json:"token_expires_at,omitempty"`
	ValidUntil        time.Time  `json:"valid_until"`
	MembershipContext bool       `json:"-"`
}

func (s *Service) Check(ctx context.Context, target config.OIDCClient, checks []Check, started time.Time) ([]CheckResult, error) {
	if s.Replay == nil {
		return nil, &ProtocolError{"temporarily_unavailable", 503}
	}
	if e := s.Replay.CheckReady(s.DB, s.Issuer); e != nil {
		return nil, e
	}
	_, cfg, err := ReadSettings(s.DB, "")
	if err != nil {
		return nil, err
	}
	ids := []string{}
	for _, c := range checks {
		ids = append(ids, c.TokenID)
	}
	var tokens []store.ServiceDelegationToken
	if err = s.DB.Where("jti IN ?", ids).Find(&tokens).Error; err != nil {
		return nil, err
	}
	tids := []string{}
	byToken := map[string]store.ServiceDelegationToken{}
	for _, t := range tokens {
		byToken[t.JTI] = t
		tids = append(tids, t.TargetID)
	}
	var targets []store.ServiceDelegationTarget
	if len(tids) > 0 {
		if err = s.DB.Where("id IN ? AND target_instance = ?", tids, target.InstanceID).Find(&targets).Error; err != nil {
			return nil, err
		}
	}
	oids := []string{}
	byTarget := map[string]store.ServiceDelegationTarget{}
	for _, t := range targets {
		byTarget[t.ID] = t
		oids = append(oids, t.OriginID)
	}
	var origins []store.ServiceDelegationOrigin
	if len(oids) > 0 {
		if err = s.DB.Where("id IN ?", oids).Find(&origins).Error; err != nil {
			return nil, err
		}
	}
	grants := []Grant{}
	byOrigin := map[string]store.ServiceDelegationOrigin{}
	for _, o := range origins {
		byOrigin[o.ID] = o
		grants = append(grants, originGrant(o))
	}
	active, err := s.Identity.CheckSourceGrant(ctx, grants)
	if err != nil {
		return nil, err
	}
	jkts := []string{}
	for _, t := range tokens {
		jkts = append(jkts, t.JKT)
	}
	var keys []store.ServiceDelegationSenderKey
	if len(jkts) > 0 {
		if err = s.DB.Where("jkt IN ? AND active = ?", jkts, true).Find(&keys).Error; err != nil {
			return nil, err
		}
	}
	keyMap := map[string]store.ServiceDelegationSenderKey{}
	for _, k := range keys {
		keyMap[k.JKT] = k
	}
	now := time.Now().UTC()
	result := make([]CheckResult, 0, len(checks))
	for _, c := range checks {
		item := CheckResult{Subject: c.Subject, SID: c.SID, TokenID: c.TokenID, ValidUntil: started}
		token, ok := byToken[c.TokenID]
		t, tok := byTarget[token.TargetID]
		o, ook := byOrigin[t.OriginID]
		k, kok := keyMap[token.JKT]
		r, p, approved := currentApproval(cfg, s.Identity.Clients(), o, t, now)
		grantUntil, alive := active[grantKey(originGrant(o))]
		if ok && tok && ook && kok && !token.Revoked && c.Subject == o.Subject && c.SID == t.SID && t.TargetClientID == target.ID && target.CredentialGeneration == t.CredentialGeneration && approved && alive && k.OwnerInstance == o.SourceInstance && k.CredentialGeneration == o.CredentialGeneration && validResourceScopes(t.Audience, strings.Fields(token.Scopes)) && subset(strings.Fields(token.Scopes), strings.Fields(t.Scopes)) && subset(strings.Fields(token.Scopes), p.Scopes) && subset(strings.Fields(token.Scopes), r.Scopes) {
			until := earliest(started.Add(5*time.Second), token.ExpiresAt, o.ExpiresAt, grantUntil)
			if until.After(now) {
				item.Active = true
				item.DelegationActive = true
				item.ClientID = o.SourceClientID
				item.Audience = t.Audience
				item.Scope = token.Scopes
				item.DPoPJKT = token.JKT
				expiry := token.ExpiresAt.UTC()
				item.TokenExpiresAt = &expiry
				item.ValidUntil = until.UTC()
				item.MembershipContext = slices.Contains(strings.Fields(t.IdentityContext), "groups.membership") && slices.Contains(p.IdentityContext, "groups.membership")
			}
		}
		result = append(result, item)
	}
	return result, nil
}
