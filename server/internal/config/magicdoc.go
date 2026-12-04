package config

import (
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
)

type MagicDocConfig struct {
	ExternalURL      string
	Enabled          bool
	EditorURL        string
	MaxDocumentBytes int64
}

func loadMagicDocConfig() (MagicDocConfig, error) {
	cfg := MagicDocConfig{MaxDocumentBytes: 50 << 20}
	raw := strings.TrimSpace(os.Getenv("MAGICDOC_ENABLED"))
	if raw != "" && raw != "true" && raw != "false" {
		return cfg, fmt.Errorf("MAGICDOC_ENABLED must be true or false")
	}
	cfg.Enabled = raw == "true"
	if raw := strings.TrimSpace(os.Getenv("MAGICDOC_MAX_DOCUMENT_BYTES")); raw != "" {
		size, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || size < 1 || size > 200<<20 {
			return cfg, fmt.Errorf("MAGICDOC_MAX_DOCUMENT_BYTES must be between 1 and 209715200")
		}
		cfg.MaxDocumentBytes = size
	}
	if value := strings.TrimRight(strings.TrimSpace(os.Getenv("MAGICDOC_URL")), "/"); value != "" {
		u, err := url.Parse(value)
		if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "" {
			return cfg, fmt.Errorf("MAGICDOC_URL must be an HTTP(S) origin")
		}
		cfg.ExternalURL = value
		cfg.EditorURL = strings.TrimRight(strings.TrimSpace(os.Getenv("MAGICDOC_PUBLIC_URL")), "/")
		if cfg.EditorURL == "" {
			return cfg, fmt.Errorf("MAGICDOC_PUBLIC_URL must specify a fixed-source gateway reachable by both server and clients")
		}
		pub, err := url.Parse(cfg.EditorURL)
		if err != nil || pub.Host == "" || (pub.Scheme != "http" && pub.Scheme != "https") || pub.User != nil || pub.RawQuery != "" || pub.Fragment != "" || pub.Path != "" {
			return cfg, fmt.Errorf("MAGICDOC_PUBLIC_URL must be an HTTP(S) origin")
		}
		return cfg, nil
	}
	if cfg.Enabled {
		return cfg, fmt.Errorf("MAGICDOC_URL is required when MAGICDOC_ENABLED=true")
	}
	return cfg, nil
}
