package client

import (
	"app/internal/config"
	"context"
	"github.com/labstack/echo/v4"
	"net/http/httptest"
	"strings"
	"testing"
)

type standaloneConfig struct{ value config.MagicDocConfig }

func (s *standaloneConfig) DocumentConfig(context.Context) (config.MagicDocConfig, error) {
	return s.value, nil
}

func TestStandaloneWorkspaceUsesCurrentConfigurationWithoutProviderRequests(t *testing.T) {
	settings := &standaloneConfig{config.MagicDocConfig{Enabled: true, ExternalURL: "http://docs.internal:8080", EditorURL: "https://docs.example"}}
	e := echo.New()
	RegisterStandaloneDocuments(e.Group("/api/client"), settings, "https://chat.example")
	get := func() *httptest.ResponseRecorder {
		r := httptest.NewRecorder()
		e.ServeHTTP(r, httptest.NewRequest("GET", "/api/client/documents/workspace", nil))
		return r
	}
	first := get()
	if first.Code != 200 || !strings.Contains(first.Body.String(), "https://docs.example/studio/") || !strings.Contains(first.Body.String(), "http://docs.internal:8080") || !strings.Contains(first.Body.String(), "https://chat.example") {
		t.Fatalf("workspace: %d %s", first.Code, first.Body.String())
	}
	settings.value.EditorURL = "https://new.example"
	next := get()
	if next.Code != 200 || !strings.Contains(next.Body.String(), "https://new.example/studio/") {
		t.Fatalf("updated workspace: %s", next.Body.String())
	}
	settings.value.Enabled = false
	if disabled := get(); disabled.Code != 503 {
		t.Fatalf("disabled workspace: %d", disabled.Code)
	}
}
