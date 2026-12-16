package settings

import (
	"app/internal/config"
	"context"
	"testing"
)

func TestDocumentModuleConfigurationPersistsAndOverridesEnvironment(t *testing.T) {
	ctx := context.Background()
	db := openSettingsTestDB(t)
	deps := Dependencies{DB: db, DocumentDefaults: config.MagicDocConfig{Enabled: true, ExternalURL: "http://old.internal:8080", EditorURL: "https://old.example", MaxDocumentBytes: 12345}}
	service := NewService(deps)
	initial, err := service.GetModules(ctx)
	if err != nil || initial.DocumentServiceURL != deps.DocumentDefaults.ExternalURL {
		t.Fatalf("fallback: %#v %v", initial, err)
	}
	updated, err := service.UpdateModules(ctx, ModuleSettings{DocumentServiceURL: " http://10.10.4.141:18084/ ", DocumentPublicURL: "https://docs.example/"})
	if err != nil || updated.DocumentServiceURL != "http://10.10.4.141:18084" {
		t.Fatalf("save: %#v %v", updated, err)
	}
	restarted := NewService(deps)
	current, err := restarted.DocumentConfig(ctx)
	if err != nil || current.ExternalURL != updated.DocumentServiceURL || current.EditorURL != "https://docs.example" || !current.Enabled || current.MaxDocumentBytes != 12345 {
		t.Fatalf("persisted config: %#v %v", current, err)
	}
	info, err := restarted.GetPublicInfo(ctx)
	if err != nil || !info.DocumentsEnabled {
		t.Fatalf("enabled public info: %#v %v", info, err)
	}
	_, err = restarted.UpdateModules(ctx, ModuleSettings{})
	if err != nil {
		t.Fatal(err)
	}
	restarted = NewService(deps)
	current, err = restarted.DocumentConfig(ctx)
	if err != nil || current.Enabled || current.ExternalURL != "" || current.EditorURL != "" {
		t.Fatalf("explicit disable must override env: %#v %v", current, err)
	}
	info, err = restarted.GetPublicInfo(ctx)
	if err != nil || info.DocumentsEnabled {
		t.Fatalf("disabled public info: %#v %v", info, err)
	}
	_, err = restarted.UpdateModules(ctx, ModuleSettings{DocumentServiceURL: "https://new.example"})
	if err != nil {
		t.Fatal(err)
	}
	current, err = restarted.DocumentConfig(ctx)
	if err != nil || current.EditorURL != "https://new.example" || !current.Enabled {
		t.Fatalf("reenabled config: %#v %v", current, err)
	}
}

func TestDocumentModuleRejectsInvalidOriginsWithoutChangingConfiguration(t *testing.T) {
	ctx := context.Background()
	service := NewService(Dependencies{DB: openSettingsTestDB(t)})
	for _, value := range []string{"ftp://example.com", "https://user:pass@example.com", "https://example.com/path", "https://example.com?", "https://example.com#fragment", "https://*.example.com"} {
		if _, err := service.UpdateModules(ctx, ModuleSettings{DocumentServiceURL: value}); ErrorCodeOf(err) != CodeInvalidRequest {
			t.Errorf("accepted %q: %v", value, err)
		}
	}
	current, err := service.GetModules(ctx)
	if err != nil || current.DocumentServiceURL != "" {
		t.Fatalf("invalid updates changed config: %#v %v", current, err)
	}
}
