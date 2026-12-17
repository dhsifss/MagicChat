// Package servicedelegation implements provider-side, single-hop user delegation.
// Business scopes and authorization snapshots never enter ordinary OIDC sessions.
package servicedelegation

import (
	"context"
	"errors"
	"net/http"
	"time"

	"app/internal/config"
	"app/internal/store"
	"github.com/go-jose/go-jose/v3"
	"gorm.io/gorm"
)

const ExchangeGrant = "urn:ietf:params:oauth:grant-type:token-exchange"
const AccessTokenType = "urn:ietf:params:oauth:token-type:access_token"

type Config struct {
	Enabled   bool       `json:"enabled"`
	Senders   []Sender   `json:"senders"`
	Resources []Resource `json:"resources"`
	Policies  []Policy   `json:"policies"`
}
type Sender struct {
	ClientID string   `json:"client_id"`
	DPoPJKTs []string `json:"dpop_jkts"`
}
type Resource struct {
	ClientID string   `json:"client_id"`
	Audience string   `json:"audience"`
	Enabled  bool     `json:"enabled"`
	Scopes   []string `json:"scopes"`
}
type Policy struct {
	SourceClientID  string   `json:"source_client_id"`
	TargetClientID  string   `json:"target_client_id"`
	Enabled         bool     `json:"enabled"`
	ApprovalSource  string   `json:"approval_source"`
	SubjectPolicy   string   `json:"subject_policy"`
	SubjectIDs      []string `json:"subject_ids"`
	Scopes          []string `json:"scopes"`
	IdentityContext []string `json:"identity_context"`
}

// Bindings are separate read-only metadata; client input cannot inject generations.
type Binding struct {
	ClientID string `json:"client_id"`
	Instance string `json:"client_instance_id"`
	Mismatch bool   `json:"mismatch"`
}
type State struct {
	ScopeCatalog []ScopeDefinition `json:"scope_catalog"`
	Config
	Bindings             []Binding `json:"bindings"`
	ActivationGeneration string    `json:"activation_generation"`
}
type Settings struct {
	Config              Config            `json:"config"`
	Instances           map[string]string `json:"instances"`
	Activation          string            `json:"activation"`
	ResourceGenerations map[string]string `json:"resource_generations"`
	PolicyGenerations   map[string]string `json:"policy_generations"`
	SigningKeys         []jose.JSONWebKey `json:"signing_keys"`
	NonceKey            string            `json:"nonce_key"`
}
type Grant struct {
	ClientID, Instance, CredentialGeneration, GrantID, Subject, ParentID string
	Generation                                                           int64
	ExpiresAt                                                            time.Time
}

// Identity is implemented by the OIDC adapter, using the original authority.
type Identity interface {
	Clients() []config.OIDCClient
	AuthenticateClient(context.Context, *http.Request) (config.OIDCClient, error)
	AuthenticateSource(context.Context, string, string) (Grant, error)
	CheckSourceGrant(context.Context, []Grant) (map[string]time.Time, error)
}
type Service struct {
	Replay   *ReplayGuard
	DB       *gorm.DB // caller's authorization transaction
	Identity Identity
	Issuer   string
}
type ProtocolError struct {
	Code   string
	Status int
}

func (e *ProtocolError) Error() string { return e.Code }
func reject(code string) error         { return &ProtocolError{code, 400} }

var ErrConflict = errors.New("delegation configuration conflict")

type ValidationError struct{ Message string }

func (e *ValidationError) Error() string { return e.Message }
func invalid(message string) error       { return &ValidationError{message} }
func edge(source, target string) string  { return source + "\x00" + target }
func clientByID(clients []config.OIDCClient, id string) (config.OIDCClient, bool) {
	for _, c := range clients {
		if c.ID == id {
			return c, !c.Disabled && c.ClientSecretHash != "" && c.InstanceID != "" && c.CredentialGeneration != ""
		}
	}
	return config.OIDCClient{}, false
}
func grantKey(g Grant) string { return g.Instance + "\x00" + g.GrantID }
func originGrant(o store.ServiceDelegationOrigin) Grant {
	return Grant{ClientID: o.SourceClientID, Instance: o.SourceInstance, CredentialGeneration: o.CredentialGeneration, GrantID: o.GrantID, Subject: o.Subject, ParentID: o.ParentID, Generation: o.SourceGeneration, ExpiresAt: o.ExpiresAt}
}
func earliest(values ...time.Time) time.Time {
	t := values[0]
	for _, v := range values[1:] {
		if v.Before(t) {
			t = v
		}
	}
	return t
}
