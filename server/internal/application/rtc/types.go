package rtc

import (
	"app/internal/store"
	"context"
	"errors"
	"time"
)

type Error struct {
	Code       string
	Status     int
	RetryAfter int
}

func (e *Error) Error() string           { return e.Code }
func fail(code string, status int) error { return &Error{Code: code, Status: status} }

var ErrRoomMissing = errors.New("room missing")

type MediaPolicy struct {
	CanPublish        bool     `json:"can_publish"`
	CanPublishData    bool     `json:"can_publish_data"`
	CanSubscribe      bool     `json:"can_subscribe"`
	Sources           []string `json:"sources"`
	PermissionVersion int64    `json:"permission_version"`
}

func Policy(mode string, p store.RTCParticipant) MediaPolicy {
	sources := []string{}
	if !p.MicrophoneBlocked && !p.AudioBlocked {
		sources = append(sources, "microphone")
	}
	if mode == "video" {
		sources = append(sources, "camera", "screen_share")
		if !p.AudioBlocked {
			sources = append(sources, "screen_share_audio")
		}
	}
	if p.Removed {
		sources = []string{}
	}
	return MediaPolicy{CanPublish: len(sources) > 0, CanSubscribe: !p.Removed, Sources: sources, PermissionVersion: p.PermissionVersion}
}

type RemoteParticipant struct {
	Identity, SID    string
	Active           bool
	Policy           MediaPolicy
	PublishedSources []string
}

func AllowedPublishedSources(policy MediaPolicy, sources []string) bool {
	for _, source := range sources {
		allowed := false
		if policy.CanPublish {
			for _, candidate := range policy.Sources {
				if candidate == source {
					allowed = true
					break
				}
			}
		}
		if !allowed {
			return false
		}
	}
	return true
}

type RemoteRoom struct {
	SID          string
	Participants []RemoteParticipant
}
type RoomProvider interface {
	Create(context.Context, string, int) (string, error)
	Inspect(context.Context, string) (RemoteRoom, error)
	Delete(context.Context, string) error
	Remove(context.Context, string, string) error
	Update(context.Context, string, string, MediaPolicy) error
	Token(string, string, time.Time) (string, error)
	Verify(string) (identity, room string, err error)
}
type Actor struct{ UserID, LoginSessionID, DeviceID, RingDeviceID string }
type Command struct {
	Targets             []store.RTCTarget `json:"targets,omitempty"`
	ConversationID      string            `json:"conversation_id,omitempty"`
	MediaMode           string            `json:"media_mode,omitempty"`
	ExpectedVersion     int64             `json:"expected_version,omitempty"`
	RoomID              string            `json:"room_id,omitempty"`
	Generation          int64             `json:"generation,omitempty"`
	Intent              string            `json:"intent,omitempty"`
	UserIDs             []string          `json:"user_ids,omitempty"`
	Locked              *bool             `json:"locked,omitempty"`
	Role                *string           `json:"role,omitempty"`
	Removed             *bool             `json:"removed,omitempty"`
	MicrophoneBlocked   *bool             `json:"microphone_blocked,omitempty"`
	AudioBlocked        *bool             `json:"audio_blocked,omitempty"`
	HandRaised          *bool             `json:"hand_raised,omitempty"`
	ReceiveCalls        *string           `json:"receive_calls,omitempty"`
	DoNotDisturb        *bool             `json:"do_not_disturb,omitempty"`
	DeviceRingEnabled   *bool             `json:"device_ring_enabled,omitempty"`
	MicrophoneRequestID string            `json:"microphone_request_id,omitempty"`
	Accepted            *bool             `json:"accepted,omitempty"`
}
type ConnectionView struct {
	store.RTCConnection
	Phase         string     `json:"connection_phase"`
	PhaseDeadline *time.Time `json:"phase_deadline"`
}

func Phase(c store.RTCConnection) (string, *time.Time) {
	if c.Status == "left" {
		return "left", nil
	}
	if c.RecoveryDeadline != nil {
		d := *c.RecoveryDeadline
		if c.Status == "joining" && c.JoinDeadline.Before(d) {
			d = c.JoinDeadline
		}
		if c.ActivationDeadline != nil && c.ActivationDeadline.Before(d) {
			d = *c.ActivationDeadline
		}
		return "recovering", &d
	}
	if c.Status == "connected" {
		return "connected", nil
	}
	if c.TransportStatus == "ready" {
		return "activating", c.ActivationDeadline
	}
	return "joining", &c.JoinDeadline
}

type Member struct {
	Avatar string `json:"avatar"`
	UserID string `json:"user_id"`
	Name   string `json:"name"`
}

type Snapshot struct {
	// The viewer's navigation destination is separate from RTCSession's
	// canonical conversation, which remains authoritative for permission checks.
	ConversationID    string   `json:"conversation_id"`
	ConversationIDs   []string `json:"conversation_ids"`
	DeviceRingEnabled bool     `json:"device_ring_enabled"`
	Members           []Member `json:"members"`
	store.RTCSession
	RoomID         string                 `json:"room_id"`
	Participants   []store.RTCParticipant `json:"participants"`
	Connections    []ConnectionView       `json:"connections"`
	Invitations    []store.RTCInvitation  `json:"invitations"`
	Connection     *ConnectionView        `json:"connection"`
	Lease          *store.RTCUserLease    `json:"lease"`
	AllowedActions []string               `json:"allowed_actions"`
	ServerTime     time.Time              `json:"server_time"`
}
type JoinResult struct {
	Snapshot         Snapshot    `json:"snapshot"`
	SessionID        string      `json:"session_id"`
	Version          int64       `json:"version"`
	RoomID           string      `json:"room_id"`
	ConnectionID     string      `json:"connection_id"`
	Generation       int64       `json:"generation"`
	CredentialStatus string      `json:"credential_status"`
	LiveKitURL       string      `json:"livekit_url"`
	Token            string      `json:"token,omitempty"`
	ExpiresAt        time.Time   `json:"expires_at"`
	MediaPolicy      MediaPolicy `json:"media_policy"`
}
