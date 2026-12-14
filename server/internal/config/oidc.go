package config

import (
	"crypto/rsa"
	"encoding/hex"
	"fmt"
	"net/url"

	"github.com/go-jose/go-jose/v3"
)

// OIDC registration is operator controlled. No dynamic registration or remote JWKS.
type OIDCConfig struct {
	Issuer      string            `json:"issuer"`
	SigningKeys []jose.JSONWebKey `json:"signing_keys"`
	TokenSecret string            `json:"token_secret"`
	Clients     []OIDCClient      `json:"clients"`
}
type OIDCClient struct {
	Name                   string             `json:"name"`
	Disabled               bool               `json:"disabled"`
	Generation             int64              `json:"generation"`
	ID                     string             `json:"client_id"`
	IntegrationID          string             `json:"integration_id"`
	RedirectURIs           []string           `json:"redirect_uris"`
	PostLogoutRedirectURIs []string           `json:"post_logout_redirect_uris"`
	BackchannelLogoutURI   string             `json:"backchannel_logout_uri"`
	Scopes                 []string           `json:"scopes"`
	ServiceScopes          []string           `json:"service_scopes"`
	JWKS                   jose.JSONWebKeySet `json:"jwks"`
}

func (c *OIDCConfig) Validate() error {
	if !oidcHTTPS(c.Issuer, true) {
		return fmt.Errorf("OIDC 身份服务地址必须是 HTTPS origin")
	}
	secret, err := hex.DecodeString(c.TokenSecret)
	if err != nil || len(secret) < 32 {
		return fmt.Errorf("OIDC 令牌密钥格式无效")
	}
	if len(c.SigningKeys) == 0 {
		return fmt.Errorf("OIDC 签名密钥尚未初始化")
	}
	kids := map[string]bool{}
	signingModuli := map[string]bool{}
	for i, k := range c.SigningKeys {
		if !k.Valid() || k.KeyID == "" || kids[k.KeyID] || k.Algorithm != "RS256" || k.Use != "sig" {
			return fmt.Errorf("OIDC 签名密钥格式无效")
		}
		kids[k.KeyID] = true
		switch v := k.Key.(type) {
		case *rsa.PrivateKey:
			signingModuli[v.N.String()] = true
			if v.N.BitLen() < 2048 || i != 0 {
				return fmt.Errorf("仅当前签名密钥可包含私钥，RSA 密钥至少需要 2048 位")
			}
		case *rsa.PublicKey:
			signingModuli[v.N.String()] = true
			if v.N.BitLen() < 2048 || i == 0 {
				return fmt.Errorf("当前签名密钥需要 RSA 私钥")
			}
		default:
			return fmt.Errorf("OIDC 仅支持 RSA 密钥")
		}
	}
	ids := map[string]bool{}
	integrations := map[string]bool{}
	for _, cl := range c.Clients {
		if cl.ID == "" || cl.IntegrationID == "" || ids[cl.ID] || integrations[cl.IntegrationID] || len(cl.RedirectURIs) == 0 || len(cl.JWKS.Keys) == 0 {
			return fmt.Errorf("客户端 ID、集成 ID、回调地址和公钥不能为空，且客户端及集成 ID 不可重复")
		}
		if !oidcHasScope(cl.Scopes, "openid") {
			return fmt.Errorf("用户访问范围必须包含 openid")
		}
		ids[cl.ID] = true
		integrations[cl.IntegrationID] = true
		for _, u := range append(append([]string{}, cl.RedirectURIs...), cl.PostLogoutRedirectURIs...) {
			if !oidcHTTPS(u, false) {
				return fmt.Errorf("回调地址必须是精确的 HTTPS 地址，不能包含凭据或片段")
			}
		}
		if cl.BackchannelLogoutURI != "" && !oidcHTTPS(cl.BackchannelLogoutURI, false) {
			return fmt.Errorf("退出通知地址必须是有效的 HTTPS 地址")
		}
		seen := map[string]bool{}
		for _, k := range cl.JWKS.Keys {
			pub, ok := k.Key.(*rsa.PublicKey)
			if !ok || pub.N.BitLen() < 2048 || !k.Valid() || k.KeyID == "" || seen[k.KeyID] || k.Algorithm != "RS256" || k.Use != "sig" {
				return fmt.Errorf("客户端 JWKS 仅接受公开 RS256 签名公钥，RSA 至少 2048 位，kid 必须唯一，use 必须为 sig")
			}
			if signingModuli[pub.N.String()] {
				return fmt.Errorf("服务端签名密钥与客户端认证密钥必须分别管理")
			}
			seen[k.KeyID] = true
		}
		for _, scope := range cl.Scopes {
			if !oidcUserScopes[scope] {
				return fmt.Errorf("不支持的用户访问范围：%q", scope)
			}
		}
		for _, scope := range cl.ServiceScopes {
			if !oidcServiceScopes[scope] {
				return fmt.Errorf("不支持的服务访问范围：%q", scope)
			}
		}
	}
	return nil
}

var oidcUserScopes = map[string]bool{"openid": true, "profile": true, "email": true, "directory.users.read": true, "directory.groups.read": true, "messages.documents.send": true}
var oidcServiceScopes = map[string]bool{"identity.sessions.check": true, "directory.memberships.check": true, "directory.projects.check": true}

func oidcHTTPS(raw string, origin bool) bool {
	u, e := url.Parse(raw)
	return e == nil && u.Scheme == "https" && u.Host != "" && u.User == nil && u.Fragment == "" && !u.ForceQuery && (!origin || (u.Path == "" && u.RawQuery == ""))
}

func oidcHasScope(scopes []string, scope string) bool {
	for _, s := range scopes {
		if s == scope {
			return true
		}
	}
	return false
}
