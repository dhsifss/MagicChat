package client

import (
	"context"
	"net/url"

	"app/internal/config"

	"github.com/labstack/echo/v4"
)

type DocumentModuleConfig interface {
	DocumentConfig(context.Context) (config.MagicDocConfig, error)
}
type DocumentIntegrationRegistry interface {
	DocumentIntegrations(context.Context, []string) ([]string, error)
}

// The document module opens the provider's own workspace. It never creates a
// project, uploads content, or calls provider APIs on behalf of an anonymous user.
func RegisterStandaloneDocuments(group *echo.Group, settings DocumentModuleConfig, identityOrigin string, registries ...DocumentIntegrationRegistry) {
	group.GET("/documents/workspace", func(c echo.Context) error {
		noCache(c)
		current, err := settings.DocumentConfig(c.Request().Context())
		if err != nil {
			return writeFailure(c, 503, "service_unavailable", "无法读取文档服务配置")
		}
		if !current.Enabled || current.ExternalURL == "" {
			return writeFailure(c, 503, "service_unavailable", "文档服务未配置")
		}
		editor := current.EditorURL
		if editor == "" {
			editor = current.ExternalURL
		}
		origins := []string{editor}
		if editor != current.ExternalURL {
			origins = append(origins, current.ExternalURL)
		}
		// Config is origin-only; normalize the response used by native navigation.
		for i, raw := range origins {
			parsed, err := url.Parse(raw)
			if err != nil || parsed.Host == "" {
				return writeFailure(c, 503, "service_unavailable", "文档服务地址无效")
			}
			origins[i] = parsed.Scheme + "://" + parsed.Host
		}
		integrations := []string{}
		loginProviders := []map[string]string{}
		if len(registries) > 0 {
			integrations, err = registries[0].DocumentIntegrations(c.Request().Context(), origins)
			if err != nil {
				return writeFailure(c, 503, "service_unavailable", "无法读取文档集成配置")
			}
			if registry, ok := registries[0].(interface {
				DocumentLoginProviders(context.Context) ([]map[string]string, error)
			}); ok {
				loginProviders, err = registry.DocumentLoginProviders(c.Request().Context())
				if err != nil {
					return writeFailure(c, 503, "service_unavailable", "无法读取登录配置")
				}
			}
		}
		return writeSuccess(c, 200, map[string]any{"url": editor + "/studio/", "origins": origins, "identity_origin": identityOrigin, "integrations": integrations, "login_providers": loginProviders})
	})
}
