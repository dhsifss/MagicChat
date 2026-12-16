package settings

import (
	"context"
	"net/url"
	"strings"

	"app/internal/config"
	"app/internal/store"
)

type ModuleSettings struct {
	DocumentServiceURL string `json:"document_service_url"`
	DocumentPublicURL  string `json:"document_public_url"`
	MeetingPublicURL   string `json:"meeting_public_url"`
}

func (s *Service) moduleSettings(value store.AppSettings) ModuleSettings {
	result := ModuleSettings{}
	if value.DocumentServiceURL == nil {
		if s.documentDefaults.Enabled {
			result.DocumentServiceURL, result.DocumentPublicURL = s.documentDefaults.ExternalURL, s.documentDefaults.EditorURL
		}
	} else {
		result.DocumentServiceURL = *value.DocumentServiceURL
		if value.DocumentPublicURL != nil {
			result.DocumentPublicURL = *value.DocumentPublicURL
		}
	}
	if value.MeetingPublicURL != nil {
		result.MeetingPublicURL = *value.MeetingPublicURL
	} else if s.meetingDefaults.Enabled {
		result.MeetingPublicURL = s.meetingDefaults.PublicURL
	}
	return result
}

func (s *Service) GetModules(ctx context.Context) (ModuleSettings, error) {
	value, err := s.getOrCreate(ctx)
	if err != nil {
		return ModuleSettings{}, internalError(err)
	}
	return s.moduleSettings(value), nil
}

func normalizeDocumentURL(raw string) (string, error) {
	raw = strings.TrimRight(strings.TrimSpace(raw), "/")
	if raw == "" {
		return "", nil
	}
	u, err := url.Parse(raw)
	if err != nil || len(raw) > 2048 || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.ForceQuery || strings.ContainsAny(raw, "*#") {
		return "", newError(CodeInvalidRequest, "文档服务地址必须是 HTTP 或 HTTPS 地址，不能包含路径、查询参数、凭据或片段", nil)
	}
	return raw, nil
}

func (s *Service) UpdateModules(ctx context.Context, input ModuleSettings) (ModuleSettings, error) {
	serviceURL, err := normalizeDocumentURL(input.DocumentServiceURL)
	if err != nil {
		return ModuleSettings{}, err
	}
	publicURL, err := normalizeDocumentURL(input.DocumentPublicURL)
	if err != nil {
		return ModuleSettings{}, err
	}
	if serviceURL == "" {
		publicURL = ""
	}
	meetingURL, err := config.NormalizeMagicMeetURL(input.MeetingPublicURL)
	if err != nil {
		return ModuleSettings{}, newError(CodeInvalidRequest, "会议服务地址必须是 HTTPS 地址（本机允许 HTTP），不能包含路径、查询参数、凭据或片段", err)
	}
	if _, err := s.getOrCreate(ctx); err != nil {
		return ModuleSettings{}, internalError(err)
	}
	if err := s.db.WithContext(ctx).Model(&store.AppSettings{}).Where("id = ?", store.AppSettingsID).Updates(map[string]any{
		"document_service_url": serviceURL, "document_public_url": publicURL, "updated_at": s.now(),
		"meeting_public_url": meetingURL,
	}).Error; err != nil {
		return ModuleSettings{}, internalError(err)
	}
	return ModuleSettings{DocumentServiceURL: serviceURL, DocumentPublicURL: publicURL, MeetingPublicURL: meetingURL}, nil
}

func (s *Service) MeetingConfig(ctx context.Context) (config.MagicMeetConfig, error) {
	value, err := s.GetModules(ctx)
	if err != nil {
		return config.MagicMeetConfig{}, err
	}
	return config.MagicMeetConfig{PublicURL: value.MeetingPublicURL, Enabled: value.MeetingPublicURL != ""}, nil
}

func (s *Service) DocumentConfig(ctx context.Context) (config.MagicDocConfig, error) {
	value, err := s.GetModules(ctx)
	if err != nil {
		return config.MagicDocConfig{}, err
	}
	result := s.documentDefaults
	result.ExternalURL, result.EditorURL = value.DocumentServiceURL, value.DocumentPublicURL
	if result.EditorURL == "" {
		result.EditorURL = result.ExternalURL
	}
	result.Enabled = result.ExternalURL != ""
	return result, nil
}
