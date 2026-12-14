package config

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"strings"
	"testing"

	"github.com/go-jose/go-jose/v3"
)

func validOIDC(t *testing.T) OIDCConfig {
	t.Helper()
	key, e := rsa.GenerateKey(rand.Reader, 2048)
	if e != nil {
		t.Fatal(e)
	}
	client, e := rsa.GenerateKey(rand.Reader, 2048)
	if e != nil {
		t.Fatal(e)
	}
	return OIDCConfig{Issuer: "https://chat.example", SigningKeys: []jose.JSONWebKey{{Key: key, KeyID: "op", Algorithm: "RS256", Use: "sig"}}, TokenSecret: strings.Repeat("ab", 32), Clients: []OIDCClient{{ID: "docs", IntegrationID: "docs", RedirectURIs: []string{"https://docs.example/callback"}, Scopes: []string{"openid", "profile"}, ServiceScopes: []string{"identity.sessions.check"}, JWKS: jose.JSONWebKeySet{Keys: []jose.JSONWebKey{{Key: &client.PublicKey, KeyID: "rp", Algorithm: "RS256", Use: "sig"}}}}}}
}
func TestOIDCRegistrationValidation(t *testing.T) {
	cfg := validOIDC(t)
	if e := cfg.Validate(); e != nil {
		t.Fatal(e)
	}
	for name, change := range map[string]func(*OIDCConfig){
		"http issuer":          func(c *OIDCConfig) { c.Issuer = "http://chat.example" },
		"issuer path":          func(c *OIDCConfig) { c.Issuer += "/path" },
		"short secret":         func(c *OIDCConfig) { c.TokenSecret = "ab" },
		"no private signer":    func(c *OIDCConfig) { c.SigningKeys[0] = c.SigningKeys[0].Public() },
		"duplicate signer kid": func(c *OIDCConfig) { c.SigningKeys = append(c.SigningKeys, c.SigningKeys[0].Public()) },
		"shared OP/client key": func(c *OIDCConfig) { c.Clients[0].JWKS.Keys[0] = c.SigningKeys[0].Public() },
		"client private key":   func(c *OIDCConfig) { c.Clients[0].JWKS.Keys[0] = c.SigningKeys[0] },
		"duplicate client":     func(c *OIDCConfig) { c.Clients = append(c.Clients, c.Clients[0]) },
		"callback fragment":    func(c *OIDCConfig) { c.Clients[0].RedirectURIs[0] += "#fragment" },
		"callback credentials": func(c *OIDCConfig) { c.Clients[0].RedirectURIs[0] = "https://user:password@docs.example/callback" },
		"http backchannel":     func(c *OIDCConfig) { c.Clients[0].BackchannelLogoutURI = "http://docs.example/logout" },
		"offline delegation":   func(c *OIDCConfig) { c.Clients[0].Scopes = append(c.Clients[0].Scopes, "offline_access") },
		"user machine scope":   func(c *OIDCConfig) { c.Clients[0].ServiceScopes = append(c.Clients[0].ServiceScopes, "profile") },
	} {
		t.Run(name, func(t *testing.T) {
			data, _ := json.Marshal(cfg)
			var test OIDCConfig
			if e := json.Unmarshal(data, &test); e != nil {
				t.Fatal(e)
			}
			change(&test)
			if e := test.Validate(); e == nil {
				t.Fatal("unsafe registration accepted")
			}
		})
	}
}
func TestOIDCSigningKeySerialization(t *testing.T) {
	cfg := validOIDC(t)
	data, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	var loaded OIDCConfig
	if err := json.Unmarshal(data, &loaded); err != nil {
		t.Fatal(err)
	}
	if err := loaded.Validate(); err != nil {
		t.Fatal(err)
	}
	if loaded.SigningKeys[0].IsPublic() {
		t.Fatal("private signer lost")
	}
}
