package httpserver

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	lk "github.com/livekit/protocol/livekit"
	"google.golang.org/protobuf/proto"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"

	"app/internal/application/rtc"
	"app/internal/application/rtcaccess"
	"app/internal/realtime"
	"app/internal/store"
	"github.com/labstack/echo/v4"
	"github.com/livekit/protocol/auth"
	"github.com/livekit/protocol/webhook"
	"gorm.io/gorm/clause"
)

func (s *Server) rtcSignal(c echo.Context) error {
	if s.rtc == nil {
		return c.NoContent(503)
	}
	r := c.Request()
	token := r.URL.Query().Get("access_token")
	if token == "" {
		token = strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	}
	validation := strings.HasSuffix(r.URL.Path, "/validate")
	c.Response().Header().Set("Cache-Control", "no-store")
	c.Response().Header().Set("Access-Control-Allow-Origin", "*")
	sid, recovering, parseErr := rtcSignalParameters(r)
	if parseErr != nil {
		return c.NoContent(400)
	}
	admission, e := s.rtc.Admit(r.Context(), token, sid, recovering, validation)
	if e != nil {
		status, code := rtc.ErrorInfo(e)
		if status >= 500 {
			c.Response().Header().Set("Retry-After", "1")
		}
		return c.JSON(status, map[string]any{"error": code})
	}
	target, e := url.Parse(s.cfg.RTC.InternalURL)
	if e != nil {
		return c.NoContent(503)
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	if !validation {
		defer func() {
			cleanup, done := context.WithTimeout(context.Background(), time.Second)
			defer done()
			_ = s.rtc.AdmissionClosed(cleanup, admission)
		}()
		go func() {
			ticker := time.NewTicker(500 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					check, done := context.WithTimeout(ctx, time.Second)
					valid := s.rtc.AdmissionValid(check, admission)
					done()
					if !valid {
						cancel()
						return
					}
				}
			}
		}()
	}
	proxy := httputil.NewSingleHostReverseProxy(target)
	director := proxy.Director
	proxy.Director = func(req *http.Request) {
		director(req)
		req.URL.Path = "/rtc"
		if strings.Contains(r.URL.Path, "/rtc/v1") {
			req.URL.Path = "/rtc/v1"
		}
		if validation {
			req.URL.Path += "/validate"
		}
		req.Host = target.Host
		req.Header.Del("Cookie")
		req.Header.Del("X-Forwarded-For")
	}
	proxy.ErrorHandler = func(w http.ResponseWriter, _ *http.Request, _ error) {
		w.Header().Set("Retry-After", "1")
		w.WriteHeader(503)
	}
	proxy.ServeHTTP(c.Response(), r.WithContext(ctx))
	return nil
}
func (s *Server) rtcWebhook(c echo.Context) error {
	if s.rtc == nil {
		return c.NoContent(503)
	}
	c.Request().Body = http.MaxBytesReader(c.Response(), c.Request().Body, 1<<20)
	// Receive verifies the JWT signature and the signed SHA256 of the exact body.
	event, e := webhook.ReceiveWebhookEvent(c.Request(), auth.NewFileBasedKeyProviderFromMap(s.cfg.RTC.LiveKitKeys()))
	if e != nil {
		return c.NoContent(401)
	}
	if event.Id == "" {
		return c.NoContent(400)
	}
	payload, _ := json.Marshal(event)
	now := time.Now().UTC()
	row := store.RTCWebhookInbox{ID: event.Id, Payload: payload, CreatedAt: now, ProcessedAt: &now}
	if e = s.db.WithContext(c.Request().Context()).Clauses(clause.OnConflict{DoNothing: true}).Create(&row).Error; e != nil {
		return c.NoContent(503)
	}
	// Webhooks only accelerate authoritative RoomService reconciliation. Their
	// potentially reordered contents never grant permissions or release leases.
	if event.Room != nil {
		if e = s.db.WithContext(c.Request().Context()).Model(&store.RTCRoom{}).Where("name = ? AND status <> 'closed'", event.Room.Name).Update("next_attempt_at", now).Error; e != nil {
			return c.NoContent(503)
		}
	}
	return c.NoContent(200)
}

// Each business instance tails the durable event table independently, delivering
// to its local sockets. Snapshot polling covers lost notifications and restarts.
func (s *Server) runRTCEvents(ctx context.Context) {
	since := time.Now().UTC()
	ids := map[string]bool{}
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			var events []store.RTCOutbox
			if e := s.db.WithContext(ctx).Where("created_at >= ?", since).Order("created_at,id").Limit(256).Find(&events).Error; e != nil {
				continue
			}
			for _, event := range events {
				if ids[event.ID] {
					continue
				}
				if event.CreatedAt.After(since) {
					since = event.CreatedAt
					ids = map[string]bool{}
				}
				ids[event.ID] = true
				var session store.RTCSession
				if s.db.WithContext(ctx).First(&session, "id = ?", event.SessionID).Error != nil {
					continue
				}
				var users []string
				if event.Event == "rtc.message.created" {
					var message store.Message
					if s.db.WithContext(ctx).First(&message, "id = ?", event.MessageID).Error == nil {
						if s.db.WithContext(ctx).Model(&store.ConversationMember{}).Where("conversation_id=? AND member_type='user' AND left_at IS NULL", message.ConversationID).Pluck("member_id", &users).Error != nil {
							continue
						}
						envelope := realtimeMessageCreatedEvent(messageResponse{ID: message.ID, ConversationID: message.ConversationID, Seq: message.Seq, Body: message.Body, Sender: messageSenderResponse{Type: "system"}, CreatedAt: message.CreatedAt, Reactions: []messageReactionResponse{}}, true)
						envelope.ID = event.ID
						s.realtime.SendToUsers(users, envelope)
					}
					continue
				}
				if s.db.WithContext(ctx).Table("users viewer").Joins("JOIN rtc_sessions s ON s.id=?", session.ID).Where(rtcaccess.Predicate("s", "viewer.id")).Pluck("viewer.id", &users).Error != nil {
					continue
				}
				envelope := realtime.NewEvent(event.Event, map[string]any{"session_id": event.SessionID, "version": event.Version, "occurred_at": event.CreatedAt})
				envelope.ID = event.ID
				s.realtime.SendToUsers(users, envelope)
			}
		}
	}
}

// JS/RN SDK 2.25 uses a bounded protobuf JoinRequest, optionally gzip wrapped.
// The decoded SID/reconnect fields must be exactly the fields forwarded to SFU.
func rtcSignalParameters(r *http.Request) (string, bool, error) {
	if !strings.Contains(r.URL.Path, "/rtc/v1") {
		return r.URL.Query().Get("sid"), r.URL.Query().Get("reconnect") == "1", nil
	}
	value := r.URL.Query().Get("join_request")
	if len(value) > 128<<10 {
		return "", false, errors.New("join request too large")
	}
	data, e := base64.URLEncoding.DecodeString(value)
	if e != nil {
		data, e = base64.RawURLEncoding.DecodeString(value)
	}
	if e != nil {
		return "", false, e
	}
	var wrapped lk.WrappedJoinRequest
	if e = proto.Unmarshal(data, &wrapped); e != nil {
		return "", false, e
	}
	data = wrapped.JoinRequest
	switch wrapped.Compression {
	case lk.WrappedJoinRequest_NONE:
	case lk.WrappedJoinRequest_GZIP:
		reader, e := gzip.NewReader(bytes.NewReader(data))
		if e != nil {
			return "", false, e
		}
		defer reader.Close()
		data, e = io.ReadAll(io.LimitReader(reader, (1<<20)+1))
		if e != nil {
			return "", false, e
		}
	default:
		return "", false, errors.New("unsupported join compression")
	}
	if len(data) == 0 || len(data) > 1<<20 {
		return "", false, errors.New("invalid join request size")
	}
	var join lk.JoinRequest
	if e = proto.Unmarshal(data, &join); e != nil {
		return "", false, e
	}
	return join.ParticipantSid, join.Reconnect, nil
}
