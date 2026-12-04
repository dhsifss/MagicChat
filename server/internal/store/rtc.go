package store

import "time"

// RTC records deliberately have no cascading associations: unfinished cleanup must
// survive account and conversation changes.
type RTCSession struct {
	HasTargets     bool       `gorm:"not null;default:false" json:"-"`
	Targeted       bool       `gorm:"not null;default:false" json:"targeted"`
	ID             string     `gorm:"type:uuid;primaryKey" json:"id"`
	ConversationID string     `gorm:"type:uuid;index" json:"conversation_id"`
	Kind           string     `json:"kind"`
	MediaMode      string     `json:"media_mode"`
	CreatedBy      string     `gorm:"type:uuid" json:"created_by"`
	Status         string     `gorm:"index" json:"status"`
	Version        int64      `json:"version"`
	Locked         bool       `json:"locked"`
	CreatedAt      time.Time  `json:"created_at"`
	StartedAt      *time.Time `json:"started_at"`
	EndedAt        *time.Time `json:"ended_at"`
	Deadline       *time.Time `json:"deadline"`
	EndReason      string     `json:"end_reason"`
}

// RTCTarget records an existing notification destination for a shared meeting.
type RTCTarget struct {
	InviterID      string `gorm:"type:uuid;default:null" json:"-"`
	SessionID      string `gorm:"type:uuid;primaryKey" json:"-"`
	Type           string `gorm:"primaryKey" json:"type"`
	ID             string `gorm:"type:uuid;primaryKey" json:"id"`
	ConversationID string `gorm:"type:uuid;index" json:"conversation_id"`
}
type RTCRoom struct {
	LastReconciledAt   *time.Time `json:"-"`
	ID                 string     `gorm:"type:uuid;primaryKey" json:"id"`
	SessionID          string     `gorm:"type:uuid;uniqueIndex" json:"session_id"`
	Name               string     `gorm:"uniqueIndex" json:"-"`
	SID                string     `gorm:"column:sid" json:"-"`
	Status             string     `json:"status"`
	CleanupStatus      string     `json:"cleanup_status"`
	Operation          string     `json:"-"`
	OperationStartedAt *time.Time `json:"-"`
	NextAttemptAt      time.Time  `gorm:"index" json:"-"`
	LastError          string     `json:"-"`
	ReconcileFailures  int        `json:"-"`
}
type RTCParticipant struct {
	SessionID                     string     `gorm:"type:uuid;primaryKey" json:"session_id"`
	UserID                        string     `gorm:"type:uuid;primaryKey" json:"user_id"`
	Role                          string     `json:"role"`
	Removed                       bool       `json:"removed"`
	MicrophoneBlocked             bool       `json:"microphone_blocked"`
	AudioBlocked                  bool       `json:"audio_blocked"`
	PermissionVersion             int64      `json:"permission_version"`
	HandRaised                    bool       `json:"hand_raised"`
	MicrophoneRequestID           string     `json:"microphone_request_id"`
	MicrophoneRequestedBy         string     `json:"microphone_requested_by"`
	MicrophoneRequestExpiresAt    *time.Time `json:"microphone_request_expires_at"`
	MicrophoneRequestConnectionID string     `json:"-"`
}
type RTCConnection struct {
	CleanedAt                 *time.Time `json:"-"`
	ID                        string     `gorm:"type:uuid;primaryKey" json:"id"`
	SessionID                 string     `gorm:"type:uuid;index" json:"session_id"`
	RoomID                    string     `gorm:"type:uuid" json:"room_id"`
	UserID                    string     `gorm:"type:uuid;index" json:"user_id"`
	LoginSessionID            string     `gorm:"type:uuid" json:"-"`
	DeviceID                  string     `json:"-"`
	ReplacementLoginSessionID string     `json:"-"`
	ReplacementDeviceID       string     `json:"-"`
	Identity                  string     `gorm:"uniqueIndex" json:"identity"`
	Generation                int64      `json:"generation"`
	SID                       string     `gorm:"column:sid" json:"-"`
	Status                    string     `json:"status"`
	TransportStatus           string     `json:"transport_status"`
	MediaAuthorizationStatus  string     `json:"media_authorization_status"`
	AllocatedAt               time.Time  `json:"allocated_at"`
	JoinDeadline              time.Time  `json:"join_deadline"`
	FirstReadyAt              *time.Time `json:"first_ready_at"`
	ActivationDeadline        *time.Time `json:"activation_deadline"`
	RecoveryStartedAt         *time.Time `json:"recovery_started_at"`
	RecoveryDeadline          *time.Time `json:"recovery_deadline"`
	Credential                []byte     `json:"-"`
	CredentialKeyID           string     `json:"-"`
	CredentialHash            string     `json:"-"`
	CredentialExpiresAt       time.Time  `json:"-"`
	AdmissionID               string     `json:"-"`
	AdmissionDeadline         *time.Time `json:"-"`
	PermissionVersion         int64      `json:"permission_version"`
	AppliedPermissionVersion  int64      `json:"applied_permission_version"`
	PermissionPendingSince    *time.Time `json:"-"`
	CleanupStatus             string     `json:"cleanup_status"`
	LeftReason                string     `json:"left_reason"`
}
type RTCInvitation struct {
	ResolvedAt     *time.Time `json:"-"`
	ID             string     `gorm:"type:uuid;primaryKey" json:"id"`
	SessionID      string     `gorm:"type:uuid;index" json:"session_id"`
	InviterID      string     `gorm:"type:uuid" json:"inviter_id"`
	UserID         string     `gorm:"type:uuid;index" json:"user_id"`
	Status         string     `json:"status"`
	ExpiresAt      time.Time  `json:"expires_at"`
	LoginSessionID string     `json:"-"`
	DeviceID       string     `json:"-"`
}
type RTCUserLease struct {
	UpdatedAt    time.Time `json:"-"`
	UserID       string    `gorm:"type:uuid;primaryKey" json:"user_id"`
	SessionID    string    `gorm:"type:uuid;index" json:"session_id"`
	ConnectionID string    `json:"connection_id"`
	Status       string    `json:"status"`
}
type RTCIdempotency struct {
	Scope        string `gorm:"primaryKey"`
	Key          string `gorm:"primaryKey"`
	Digest       string
	SessionID    string
	ConnectionID string
	CreatedAt    time.Time
}

// Request receipts retain definitive business rejections for bounded retries.
type RTCRequestPermit struct {
	Scope          string `gorm:"primaryKey"`
	Key            string `gorm:"primaryKey"`
	Digest         string
	UserID         string `gorm:"type:uuid;index:rtc_request_permits_user_window,priority:1"`
	Category       string `gorm:"index:rtc_request_permits_user_window,priority:2"`
	Cost           int
	CreatedAt      time.Time `gorm:"index:rtc_request_permits_user_window,priority:3;index"`
	RejectedCode   string
	RejectedStatus int
}
type RTCOutbox struct {
	CompletedAt *time.Time
	MessageID   string
	ID          string `gorm:"type:uuid;primaryKey"`
	SessionID   string `gorm:"type:uuid;index"`
	Event       string
	Version     int64
	CreatedAt   time.Time `gorm:"index"`
}
type RTCWebhookInbox struct {
	ID          string `gorm:"primaryKey"`
	Payload     []byte
	CreatedAt   time.Time
	ProcessedAt *time.Time
}
type RTCPreference struct {
	UserID       string    `gorm:"type:uuid;primaryKey" json:"-"`
	ReceiveCalls string    `json:"receive_calls"`
	DoNotDisturb bool      `json:"do_not_disturb"`
	UpdatedAt    time.Time `json:"updated_at"`
}

type RTCDevicePreference struct {
	UserID      string    `gorm:"type:uuid;primaryKey" json:"-"`
	DeviceID    string    `gorm:"primaryKey" json:"-"`
	RingEnabled bool      `json:"ring_enabled"`
	UpdatedAt   time.Time `json:"updated_at"`
}

// RTCNotification is a durable business event. Delivery records bind each
// authorized installation separately and survive worker restarts.
type RTCNotification struct {
	ID           string `gorm:"type:uuid;primaryKey"`
	SessionID    string `gorm:"type:uuid;index"`
	InvitationID string `gorm:"type:uuid;index"`
	UserID       string `gorm:"type:uuid;index"`
	Event        string
	CreatedAt    time.Time
	ExpiresAt    time.Time
}
type RTCNotificationDelivery struct {
	ID              string `gorm:"type:uuid;primaryKey"`
	NotificationID  string `gorm:"type:uuid;uniqueIndex:rtc_notification_grant,priority:1"`
	GrantID         string `gorm:"type:uuid;uniqueIndex:rtc_notification_grant,priority:2"`
	UserID          string `gorm:"type:uuid;index"`
	RouteHash       []byte `gorm:"uniqueIndex"`
	RouteCiphertext []byte
	Status          string `gorm:"index"`
	Attempts        int
	NextAttemptAt   time.Time `gorm:"index"`
	LockedAt        *time.Time
	LockToken       string
	LastErrorCode   string
	CreatedAt       time.Time
	UpdatedAt       time.Time
}
