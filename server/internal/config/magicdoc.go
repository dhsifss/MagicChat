package config

import (
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

type MagicDocConfig struct {
	Enabled          bool
	ProjectIDs       []string
	EditorURL        string
	InternalURL      string
	HostURL          string
	JWTSecret        string
	BridgeSecret     string
	SaveInterval     time.Duration
	MaxDocumentBytes int64
}

func loadMagicDocConfig() (MagicDocConfig, error) {
	cfg := MagicDocConfig{SaveInterval: 30 * time.Second, MaxDocumentBytes: 50 << 20}
	raw := strings.TrimSpace(os.Getenv("MAGICDOC_ENABLED"))
	if raw != "" && raw != "true" && raw != "false" {
		return cfg, fmt.Errorf("MAGICDOC_ENABLED must be true or false")
	}
	cfg.Enabled = raw == "true"
	cfg.JWTSecret = strings.TrimSpace(os.Getenv("MAGICDOC_JWT_SECRET"))
	cfg.BridgeSecret = strings.TrimSpace(os.Getenv("MAGICDOC_BRIDGE_SECRET"))
	if !cfg.Enabled && cfg.JWTSecret == "" && cfg.BridgeSecret == "" {
		return cfg, nil
	}
	if raw := strings.TrimSpace(os.Getenv("MAGICDOC_SAVE_INTERVAL_SECONDS")); raw != "" {
		seconds, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || seconds < 1 || seconds > 3600 {
			return cfg, fmt.Errorf("MAGICDOC_SAVE_INTERVAL_SECONDS must be between 1 and 3600")
		}
		cfg.SaveInterval = time.Duration(seconds) * time.Second
	}
	if raw := strings.TrimSpace(os.Getenv("MAGICDOC_MAX_DOCUMENT_BYTES")); raw != "" {
		size, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || size < 1 || size > 200<<20 {
			return cfg, fmt.Errorf("MAGICDOC_MAX_DOCUMENT_BYTES must be between 1 and 209715200")
		}
		cfg.MaxDocumentBytes = size
	}
	for name, dest := range map[string]*string{"MAGICDOC_EDITOR_URL": &cfg.EditorURL, "MAGICDOC_INTERNAL_URL": &cfg.InternalURL, "MAGICDOC_HOST_URL": &cfg.HostURL} {
		value := strings.TrimRight(strings.TrimSpace(os.Getenv(name)), "/")
		u, err := url.Parse(value)
		if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
			return cfg, fmt.Errorf("%s must be an HTTP(S) origin", name)
		}
		if name == "MAGICDOC_EDITOR_URL" && u.Scheme != "https" && u.Hostname() != "localhost" && u.Hostname() != "127.0.0.1" {
			return cfg, fmt.Errorf("MAGICDOC_EDITOR_URL requires HTTPS")
		}
		*dest = value
	}
	if len(cfg.JWTSecret) < 32 || len(cfg.BridgeSecret) < 32 || cfg.JWTSecret == cfg.BridgeSecret {
		return cfg, fmt.Errorf("MagicDoc requires distinct JWT and bridge secrets of at least 32 characters")
	}
	for _, id := range strings.Split(os.Getenv("MAGICDOC_PROJECT_IDS"), ",") {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if id != "*" {
			if _, err := uuid.Parse(id); err != nil {
				return cfg, fmt.Errorf("MAGICDOC_PROJECT_IDS contains invalid UUID")
			}
		}
		cfg.ProjectIDs = append(cfg.ProjectIDs, id)
	}
	return cfg, nil
}

func (c MagicDocConfig) AllowsProject(id string) bool {
	if !c.Enabled {
		return false
	}
	for _, allowed := range c.ProjectIDs {
		if allowed == "*" || allowed == id {
			return true
		}
	}
	return false
}
