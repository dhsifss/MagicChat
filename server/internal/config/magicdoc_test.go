package config

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestMagicDocConfigRequiresCompleteTrustedEndpoints(t *testing.T) {
	for _, key := range []string{"MAGICDOC_ENABLED", "MAGICDOC_JWT_SECRET", "MAGICDOC_BRIDGE_SECRET", "MAGICDOC_PROJECT_IDS", "MAGICDOC_EDITOR_URL", "MAGICDOC_INTERNAL_URL", "MAGICDOC_HOST_URL", "MAGICDOC_SAVE_INTERVAL_SECONDS", "MAGICDOC_MAX_DOCUMENT_BYTES"} {
		t.Setenv(key, "")
	}
	cfg, err := loadMagicDocConfig()
	if err != nil || cfg.Enabled {
		t.Fatal(cfg, err)
	}
	t.Setenv("MAGICDOC_ENABLED", "true")
	if _, err = loadMagicDocConfig(); err == nil {
		t.Fatal("incomplete configuration accepted")
	}
	t.Setenv("MAGICDOC_EDITOR_URL", "https://docs.example.test")
	t.Setenv("MAGICDOC_INTERNAL_URL", "http://magicdoc-editor")
	t.Setenv("MAGICDOC_HOST_URL", "http://server:20080")
	t.Setenv("MAGICDOC_JWT_SECRET", strings.Repeat("j", 32))
	t.Setenv("MAGICDOC_BRIDGE_SECRET", strings.Repeat("b", 32))
	id := uuid.NewString()
	t.Setenv("MAGICDOC_PROJECT_IDS", id)
	cfg, err = loadMagicDocConfig()
	if err != nil || !cfg.AllowsProject(id) || cfg.AllowsProject(uuid.NewString()) {
		t.Fatal(cfg, err)
	}
	t.Setenv("MAGICDOC_SAVE_INTERVAL_SECONDS", "60")
	t.Setenv("MAGICDOC_MAX_DOCUMENT_BYTES", "1048576")
	cfg, err = loadMagicDocConfig()
	if err != nil || cfg.SaveInterval != time.Minute || cfg.MaxDocumentBytes != 1<<20 {
		t.Fatal(cfg, err)
	}
	t.Setenv("MAGICDOC_SAVE_INTERVAL_SECONDS", "0")
	if _, err = loadMagicDocConfig(); err == nil {
		t.Fatal("zero save interval accepted")
	}
	t.Setenv("MAGICDOC_SAVE_INTERVAL_SECONDS", "60")
	t.Setenv("MAGICDOC_EDITOR_URL", "http://docs.example.test")
	if _, err = loadMagicDocConfig(); err == nil {
		t.Fatal("insecure public editor accepted")
	}
	t.Setenv("MAGICDOC_EDITOR_URL", "https://user:password@docs.example.test")
	if _, err = loadMagicDocConfig(); err == nil {
		t.Fatal("URL credentials accepted")
	}
}
