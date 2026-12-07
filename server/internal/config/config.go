package config

import (
	"encoding/hex"
	"fmt"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
)

type Config struct {
	Server   ServerConfig
	Database DatabaseConfig
	Admin    AdminConfig
	Storage  StorageConfig
	Apps     AppsConfig
	ASRModel ASRModelConfig
	Push     PushConfig
	RTC      RTCConfig
	MagicDoc MagicDocConfig
}

type ServerConfig struct {
	PublicHostname  string
	ClientHTTPSPort uint16
	AdminHTTPSPort  uint16
}

func (c ServerConfig) ClientOrigin() string {
	return httpsOrigin(c.PublicHostname, c.ClientHTTPSPort)
}

func (c ServerConfig) AdminOrigin() string {
	return httpsOrigin(c.PublicHostname, c.AdminHTTPSPort)
}

type DatabaseConfig struct {
	DSN string
}

type AdminConfig struct {
	Password string
}

type AppsConfig struct {
	AIAssistantSecret string
}

type ASRModelConfig struct {
	APIKey string
}

type PushConfig struct {
	Enabled                 bool
	CredentialEncryptionKey []byte
	ServerKey               string
}

type StorageConfig struct {
	Provider         string
	Endpoint         string
	Region           string
	AccessKeyID      string
	SecretAccessKey  string
	BootstrapEnabled bool
	ForcePathStyle   bool
	Buckets          StorageBucketsConfig
	Lifecycle        StorageLifecycleConfig
	AssetHostnames   StorageAssetHostnamesConfig
}

type StorageAssetHostnamesConfig struct {
	Public    string
	Private   string
	Temporary string
}

type StorageBucketsConfig struct {
	Public    string
	Private   string
	Temporary string
}

type StorageLifecycleConfig struct {
	TemporaryExpireDays      int32
	LargeTemporaryExpireDays int32
	AbortMultipartDays       int32
}

type RTCConfig struct {
	Enabled                   bool
	LiveKitURL                string
	InternalURL               string
	APIKey                    string
	APISecret                 string
	PreviousAPIKeys           map[string]string
	CredentialKey             []byte
	CredentialKeyID           string
	CredentialPreviousKeys    map[string][]byte
	ReconcileWorkers          int
	CapacityVerified          bool
	MaxRooms                  int
	MaxSeats                  int
	MaxAdmissions             int
	MaxInvitations            int
	MaxNotificationDeliveries int
	MaxQueueDelayMS           int
	MaxReconcileAgeMS         int
	CreatePerMinute           int
	CreateBurst               int
	InvitePerMinute           int
	InviteBurst               int
	JoinPerMinute             int
	JoinBurst                 int
}

// Burst limits use a ten-second rolling window; all limits are per account.
func (c *RTCConfig) DefaultRequestLimits() error {
	for _, field := range []struct {
		target   *int
		fallback int
	}{
		{&c.CreatePerMinute, 30}, {&c.CreateBurst, 6},
		{&c.InvitePerMinute, 120}, {&c.InviteBurst, 100},
		{&c.JoinPerMinute, 60}, {&c.JoinBurst, 12},
	} {
		if *field.target == 0 {
			*field.target = field.fallback
		}
		if *field.target < 1 {
			return fmt.Errorf("RTC request limits must be positive")
		}
	}
	if c.CreateBurst > c.CreatePerMinute || c.InviteBurst > c.InvitePerMinute || c.JoinBurst > c.JoinPerMinute {
		return fmt.Errorf("RTC burst limits must not exceed their per-minute limits")
	}
	return nil
}

func loadRTCConfig() (RTCConfig, error) {
	enabled, err := boolFromEnv("RTC_ENABLED", false)
	if err != nil {
		return RTCConfig{}, err
	}
	if !enabled && strings.TrimSpace(os.Getenv("LIVEKIT_API_SECRET")) == "" && strings.TrimSpace(os.Getenv("RTC_CREDENTIAL_KEY")) == "" {
		return RTCConfig{}, nil
	}
	c := RTCConfig{Enabled: enabled}
	for _, field := range []struct {
		name     string
		target   *int
		fallback int32
	}{
		{"RTC_CREATE_PER_MINUTE", &c.CreatePerMinute, 30}, {"RTC_CREATE_BURST", &c.CreateBurst, 6},
		{"RTC_INVITE_PER_MINUTE", &c.InvitePerMinute, 120}, {"RTC_INVITE_BURST", &c.InviteBurst, 100},
		{"RTC_JOIN_PER_MINUTE", &c.JoinPerMinute, 60}, {"RTC_JOIN_BURST", &c.JoinBurst, 12},
	} {
		value, e := positiveInt32FromEnv(field.name, field.fallback)
		if e != nil {
			return c, e
		}
		*field.target = int(value)
	}
	if err := c.DefaultRequestLimits(); err != nil {
		return c, err
	}
	workers, err := positiveInt32FromEnv("RTC_RECONCILE_WORKERS", 4)
	if err != nil || workers > 64 {
		return c, fmt.Errorf("RTC_RECONCILE_WORKERS must be between 1 and 64")
	}
	c.ReconcileWorkers = int(workers)
	if c.CapacityVerified, err = boolFromEnv("RTC_CAPACITY_VERIFIED", false); err != nil {
		return c, err
	}
	for _, field := range []struct {
		name   string
		target *int
	}{
		{"RTC_MAX_ROOMS", &c.MaxRooms}, {"RTC_MAX_SEATS", &c.MaxSeats},
		{"RTC_MAX_ADMISSIONS", &c.MaxAdmissions}, {"RTC_MAX_INVITATIONS", &c.MaxInvitations},
		{"RTC_MAX_NOTIFICATION_DELIVERIES", &c.MaxNotificationDeliveries},
	} {
		if strings.TrimSpace(os.Getenv(field.name)) == "" && !enabled {
			continue
		}
		value, e := positiveInt32FromEnv(field.name, 0)
		if e != nil || value <= 0 {
			return c, fmt.Errorf("%s must explicitly specify a positive deployment quota", field.name)
		}
		*field.target = int(value)
	}
	if enabled && !c.CapacityVerified {
		return c, fmt.Errorf("RTC_CAPACITY_VERIFIED must be true after deployment capacity acceptance before enabling RTC")
	}
	for _, field := range []struct {
		name     string
		target   *int
		fallback int32
	}{
		{"RTC_ADMISSION_MAX_QUEUE_DELAY_MS", &c.MaxQueueDelayMS, 1000},
		{"RTC_ADMISSION_MAX_RECONCILE_AGE_MS", &c.MaxReconcileAgeMS, 6000},
	} {
		value, e := positiveInt32FromEnv(field.name, field.fallback)
		if e != nil {
			return c, e
		}
		*field.target = int(value)
	}
	if c.InternalURL, err = requiredHTTPURLEnv("LIVEKIT_INTERNAL_URL"); err != nil {
		return c, err
	}
	if c.LiveKitURL, err = requiredEnv("LIVEKIT_URL"); err != nil {
		return c, err
	}
	u, parseErr := url.Parse(c.LiveKitURL)
	if parseErr != nil || (u.Scheme != "wss" && u.Scheme != "ws") || u.Host == "" || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return c, fmt.Errorf("LIVEKIT_URL must be a WS(S) URL for the RTC admission gateway")
	}
	if c.APIKey, err = requiredEnv("LIVEKIT_API_KEY"); err != nil {
		return c, err
	}
	if c.APISecret, err = requiredEnv("LIVEKIT_API_SECRET"); err != nil {
		return c, err
	}
	if err := loadLiveKitSigningKeys(&c); err != nil {
		return c, err
	}
	raw, err := requiredEnv("RTC_CREDENTIAL_KEY")
	if err != nil {
		return c, err
	}
	c.CredentialKey, err = hex.DecodeString(raw)
	if err != nil || len(c.CredentialKey) != 32 {
		return c, fmt.Errorf("RTC_CREDENTIAL_KEY must contain 32 bytes encoded as hexadecimal")
	}
	if err := loadRTCCredentialKeys(&c); err != nil {
		return c, err
	}
	return c, nil
}

func Load() (Config, error) {
	cfg := Config{}

	database, err := loadDatabaseConfig()
	if err != nil {
		return Config{}, err
	}
	cfg.Database = database
	if cfg.Admin.Password, err = requiredEnv("ADMIN_PASSWORD"); err != nil {
		return Config{}, err
	}
	if cfg.Apps.AIAssistantSecret, err = requiredEnv("AI_ASSISTANT_SECRET"); err != nil {
		return Config{}, err
	}
	if cfg.ASRModel.APIKey, err = requiredEnv("ASRMODEL_API_KEY"); err != nil {
		return Config{}, err
	}
	push, err := loadPushConfig()
	if err != nil {
		return Config{}, err
	}
	cfg.Push = push
	rtc, err := loadRTCConfig()
	if err != nil {
		return Config{}, err
	}
	cfg.RTC = rtc
	magicdoc, err := loadMagicDocConfig()
	if err != nil {
		return Config{}, err
	}
	cfg.MagicDoc = magicdoc
	storage, err := loadStorageConfig()
	if err != nil {
		return Config{}, err
	}
	cfg.Storage = storage
	if err := loadPublicEndpoints(&cfg); err != nil {
		return Config{}, err
	}

	return cfg, nil
}

func loadPublicEndpoints(cfg *Config) error {
	var err error
	if cfg.Server.PublicHostname, err = requiredHostnameEnv("PUBLIC_HOSTNAME"); err != nil {
		return err
	}
	if cfg.Storage.AssetHostnames.Public, err = requiredHostnameEnv("PUBLIC_ASSETS_HOSTNAME"); err != nil {
		return err
	}
	if cfg.Storage.AssetHostnames.Private, err = requiredHostnameEnv("PRIVATE_ASSETS_HOSTNAME"); err != nil {
		return err
	}
	if cfg.Storage.AssetHostnames.Temporary, err = requiredHostnameEnv("TEMPORARY_ASSETS_HOSTNAME"); err != nil {
		return err
	}

	clientPort, err := httpsPortFromEnv("CLIENT_HTTPS_PORT", 443)
	if err != nil {
		return err
	}
	adminPort, err := httpsPortFromEnv("ADMIN_HTTPS_PORT", 1443)
	if err != nil {
		return err
	}
	if clientPort == adminPort {
		return fmt.Errorf("CLIENT_HTTPS_PORT and ADMIN_HTTPS_PORT must be different")
	}
	cfg.Server.ClientHTTPSPort = clientPort
	cfg.Server.AdminHTTPSPort = adminPort

	return nil
}

func loadDatabaseConfig() (DatabaseConfig, error) {
	database, err := requiredEnv("POSTGRES_DB")
	if err != nil {
		return DatabaseConfig{}, err
	}
	user, err := requiredEnv("POSTGRES_USER")
	if err != nil {
		return DatabaseConfig{}, err
	}
	password, err := requiredEnv("POSTGRES_PASSWORD")
	if err != nil {
		return DatabaseConfig{}, err
	}
	host := strings.TrimSpace(os.Getenv("POSTGRES_HOST"))
	if host == "" {
		host = "localhost"
	}
	if err := validateHostname("POSTGRES_HOST", host); err != nil {
		return DatabaseConfig{}, err
	}

	port, err := httpsPortFromEnv("POSTGRES_PORT", 5432)
	if err != nil {
		return DatabaseConfig{}, err
	}
	dsn := (&url.URL{
		Scheme:   "postgres",
		User:     url.UserPassword(user, password),
		Host:     net.JoinHostPort(host, strconv.Itoa(int(port))),
		Path:     "/" + database,
		RawQuery: "sslmode=disable",
	}).String()
	return DatabaseConfig{DSN: dsn}, nil
}

func loadPushConfig() (PushConfig, error) {
	serverKey := strings.TrimSpace(os.Getenv("PUSH_GATEWAY_SERVER_KEY"))
	if serverKey == "" {
		return PushConfig{}, nil
	}
	if !validPushGatewayServerKey(serverKey) {
		return PushConfig{}, fmt.Errorf("PUSH_GATEWAY_SERVER_KEY has an invalid format")
	}
	credentialKey, err := loadOrCreatePushCredentialKey(defaultPushCredentialKeyFile)
	if err != nil {
		return PushConfig{}, fmt.Errorf("load push credential key: %w", err)
	}
	return PushConfig{
		Enabled:                 true,
		CredentialEncryptionKey: credentialKey,
		ServerKey:               serverKey,
	}, nil
}

func validPushGatewayServerKey(value string) bool {
	value = strings.TrimSpace(value)
	if len(value) != 32 || value != strings.ToLower(value) {
		return false
	}
	decoded, err := hex.DecodeString(value)
	return err == nil && len(decoded) == 16
}

func loadStorageConfig() (StorageConfig, error) {
	cfg := StorageConfig{Provider: "s3"}
	var err error
	if cfg.Endpoint, err = requiredHTTPURLEnv("AWS_ENDPOINT_URL_S3"); err != nil {
		return StorageConfig{}, err
	}
	if cfg.Region, err = requiredEnv("AWS_REGION"); err != nil {
		return StorageConfig{}, err
	}
	if cfg.AccessKeyID, err = requiredEnv("AWS_ACCESS_KEY_ID"); err != nil {
		return StorageConfig{}, err
	}
	if cfg.SecretAccessKey, err = requiredEnv("AWS_SECRET_ACCESS_KEY"); err != nil {
		return StorageConfig{}, err
	}
	if cfg.BootstrapEnabled, err = boolFromEnv("S3_BOOTSTRAP_ENABLED", false); err != nil {
		return StorageConfig{}, err
	}
	if cfg.ForcePathStyle, err = boolFromEnv("S3_FORCE_PATH_STYLE", false); err != nil {
		return StorageConfig{}, err
	}
	if cfg.Buckets.Public, err = requiredEnv("PUBLIC_ASSETS_BUCKET"); err != nil {
		return StorageConfig{}, err
	}
	if cfg.Buckets.Private, err = requiredEnv("PRIVATE_ASSETS_BUCKET"); err != nil {
		return StorageConfig{}, err
	}
	if cfg.Buckets.Temporary, err = requiredEnv("TEMPORARY_ASSETS_BUCKET"); err != nil {
		return StorageConfig{}, err
	}
	if cfg.Lifecycle.TemporaryExpireDays, err = positiveInt32FromEnv("TEMPORARY_ASSETS_EXPIRE_DAYS", 180); err != nil {
		return StorageConfig{}, err
	}
	if cfg.Lifecycle.LargeTemporaryExpireDays, err = positiveInt32FromEnv("LARGE_TEMPORARY_ASSETS_EXPIRE_DAYS", 180); err != nil {
		return StorageConfig{}, err
	}
	if cfg.Lifecycle.AbortMultipartDays, err = positiveInt32FromEnv("S3_ABORT_MULTIPART_DAYS", 7); err != nil {
		return StorageConfig{}, err
	}

	return cfg, nil
}

func requiredEnv(name string) (string, error) {
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		return "", fmt.Errorf("%s is required", name)
	}
	return value, nil
}

func requiredHostnameEnv(name string) (string, error) {
	value, err := requiredEnv(name)
	if err != nil {
		return "", err
	}
	if err := validateHostname(name, value); err != nil {
		return "", err
	}
	return value, nil
}

func validateHostname(name string, value string) error {
	if strings.Contains(value, "://") || strings.ContainsAny(value, "/?#:\t\r\n ") {
		return fmt.Errorf("%s must be a hostname without scheme, port, or path", name)
	}
	return nil
}

func requiredHTTPURLEnv(name string) (string, error) {
	value, err := requiredEnv(name)
	if err != nil {
		return "", err
	}
	parsed, err := url.Parse(value)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("%s must be an HTTP(S) URL without query or fragment", name)
	}
	return strings.TrimRight(value, "/"), nil
}

func httpsPortFromEnv(name string, defaultPort uint16) (uint16, error) {
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		return defaultPort, nil
	}
	port, err := strconv.ParseUint(value, 10, 16)
	if err != nil || port == 0 {
		return 0, fmt.Errorf("%s must be an integer between 1 and 65535", name)
	}
	return uint16(port), nil
}

func boolFromEnv(name string, defaultValue bool) (bool, error) {
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		return defaultValue, nil
	}
	parsed, err := strconv.ParseBool(value)
	if err != nil {
		return false, fmt.Errorf("%s must be true or false", name)
	}
	return parsed, nil
}

func positiveInt32FromEnv(name string, defaultValue int32) (int32, error) {
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		return defaultValue, nil
	}
	parsed, err := strconv.ParseInt(value, 10, 32)
	if err != nil || parsed <= 0 {
		return 0, fmt.Errorf("%s must be a positive integer", name)
	}
	return int32(parsed), nil
}

func httpsOrigin(hostname string, port uint16) string {
	host := hostname
	if port != 443 {
		host = net.JoinHostPort(hostname, strconv.FormatUint(uint64(port), 10))
	}
	return "https://" + host
}
