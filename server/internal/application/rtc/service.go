package rtc

import (
	"context"
	"crypto/cipher"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"app/internal/application/conversationaccess"
	"app/internal/application/directmessagepolicy"
	"app/internal/application/rtcaccess"
	"app/internal/config"
	"app/internal/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type Service struct {
	db              *gorm.DB
	cfg             config.RTCConfig
	rooms           RoomProvider
	direct          *directmessagepolicy.Policy
	keys            map[string]cipher.AEAD
	testMu          sync.Mutex
	control         *controlMetrics
	admissionMu     sync.Mutex
	admissionGroups map[string]*admissionWatchGroup
}

func New(db *gorm.DB, cfg config.RTCConfig, rooms RoomProvider, direct *directmessagepolicy.Policy) (*Service, error) {
	if err := cfg.ValidateCredentialKeys(); err != nil {
		return nil, err
	}
	if err := cfg.DefaultRequestLimits(); err != nil {
		return nil, err
	}
	if cfg.Enabled && (!cfg.CapacityVerified || cfg.MaxRooms <= 0 || cfg.MaxSeats <= 0 || cfg.MaxAdmissions <= 0 || cfg.MaxInvitations <= 0 || cfg.MaxNotificationDeliveries <= 0) {
		return nil, errors.New("RTC requires verified deployment capacity and positive room, seat, admission, invitation and notification-delivery quotas")
	}
	if cfg.MaxQueueDelayMS == 0 {
		cfg.MaxQueueDelayMS = 1000
	}
	if cfg.MaxReconcileAgeMS == 0 {
		cfg.MaxReconcileAgeMS = 6000
	}
	if cfg.ReconcileWorkers == 0 {
		cfg.ReconcileWorkers = 4
	}
	if cfg.ReconcileWorkers < 1 || cfg.ReconcileWorkers > 64 {
		return nil, errors.New("RTC_RECONCILE_WORKERS must be between 1 and 64")
	}
	if db.Dialector.Name() == "postgres" {
		sqlDB, err := db.DB()
		if err != nil {
			return nil, err
		}
		// Each worker holds an advisory-lock connection while its transaction
		// uses another. Leave capacity for deadlines and ordinary business APIs.
		if limit := sqlDB.Stats().MaxOpenConnections; limit > 0 && 2*cfg.ReconcileWorkers+4 > limit {
			return nil, fmt.Errorf("RTC_RECONCILE_WORKERS=%d requires at least %d database connections including business reserve; pool limit is %d", cfg.ReconcileWorkers, 2*cfg.ReconcileWorkers+4, limit)
		}
	}
	keys, e := credentialKeyring(db, cfg)
	if e != nil {
		return nil, e
	}
	metrics := newControlMetrics()
	return &Service{db: db, cfg: cfg, rooms: &measuredRooms{RoomProvider: rooms, metrics: metrics}, direct: direct, keys: keys, control: metrics}, nil
}

// PostgreSQL serializes short business mutations across replicas. No media RPC is
// made under this lock. Room workers have a separate per-room operation lock.
func (s *Service) transaction(ctx context.Context, fn func(*gorm.DB) error) error {
	if s.db.Dialector.Name() != "postgres" {
		s.testMu.Lock()
		defer s.testMu.Unlock()
	}
	return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if tx.Dialector.Name() == "postgres" {
			if e := tx.Exec("SELECT pg_advisory_xact_lock(?)", int64(0x4d43525443)).Error; e != nil {
				return e
			}
		}
		return fn(tx)
	})
}
func hash(value []byte) string { h := sha256.Sum256(value); return hex.EncodeToString(h[:]) }
func (s *Service) member(tx *gorm.DB, conversation, user string) (store.Conversation, store.ConversationMember, error) {
	access, e := conversationaccess.Load(tx, conversation, false)
	if e != nil {
		return store.Conversation{}, store.ConversationMember{}, e
	}
	if access.Conversation.Status != store.ConversationStatusActive || (access.Conversation.Kind != "direct" && access.Conversation.Kind != "group") {
		return access.Conversation, store.ConversationMember{}, fail("forbidden", 403)
	}
	member, e := conversationaccess.RequireUserMember(tx, access, user)
	if e != nil {
		return access.Conversation, member, fail("forbidden", 403)
	}
	var u store.User
	if e = tx.First(&u, "id = ? AND status = ?", user, store.UserStatusActive).Error; e != nil {
		return access.Conversation, member, fail("forbidden", 403)
	}
	return access.Conversation, member, nil
}
func (s *Service) eligible(tx *gorm.DB, session store.RTCSession, user string) error {
	if session.Targeted || session.HasTargets {
		allowed, err := rtcaccess.CanAccess(tx, session.ID, user)
		if err != nil {
			return err
		}
		if !allowed {
			return fail("forbidden", 403)
		}
		if user != session.CreatedBy {
			var groups int64
			if err := tx.Table("rtc_targets t").Joins("JOIN conversations c ON c.id=t.conversation_id AND c.status='active' AND c.kind='group'").
				Joins("JOIN conversation_members m ON m.conversation_id=c.id AND m.member_type='user' AND m.member_id=? AND m.left_at IS NULL", user).
				Joins("JOIN conversation_members h ON h.conversation_id=c.id AND h.member_type='user' AND h.member_id=COALESCE(t.inviter_id,?) AND h.left_at IS NULL", session.CreatedBy).
				Joins("JOIN users granting_user ON granting_user.id=h.member_id AND granting_user.status='active'").
				Where("t.session_id=? AND t.type='group'", session.ID).Count(&groups).Error; err != nil {
				return err
			}
			if !session.Targeted {
				if _, _, err := s.member(tx, session.ConversationID, user); err == nil {
					groups++
				}
			}
			if groups == 0 {
				var grant store.RTCTarget
				if err := tx.Where("session_id=? AND type='user' AND id=?", session.ID, user).First(&grant).Error; err != nil {
					return err
				}
				inviter := grant.InviterID
				if inviter == "" {
					inviter = session.CreatedBy
				}
				if err := s.direct.Require(tx, inviter, user); err != nil {
					return fail("forbidden", 403)
				}
			}
		}
	} else if _, _, e := s.member(tx, session.ConversationID, user); e != nil {
		return e
	}
	var p store.RTCParticipant
	if e := tx.First(&p, "session_id = ? AND user_id = ?", session.ID, user).Error; e == nil && p.Removed {
		return fail("forbidden", 403)
	} else if e != nil && !errors.Is(e, gorm.ErrRecordNotFound) {
		return e
	}
	if session.Kind == "call" {
		var ids []string
		if e := tx.Model(&store.RTCParticipant{}).Where("session_id = ?", session.ID).Pluck("user_id", &ids).Error; e != nil {
			return e
		}
		if len(ids) != 2 {
			return fail("forbidden", 403)
		}
		found := false
		for _, id := range ids {
			if id == user {
				found = true
			} else {
				if _, _, e := s.member(tx, session.ConversationID, id); e != nil {
					return e
				}
				if e := s.direct.Require(tx, session.CreatedBy, other(ids, session.CreatedBy)); e != nil {
					return fail("forbidden", 403)
				}
			}
		}
		if !found {
			return fail("forbidden", 403)
		}
	}
	return nil
}
func other(ids []string, id string) string {
	for _, v := range ids {
		if v != id {
			return v
		}
	}
	return ""
}
func (s *Service) loginValid(tx *gorm.DB, c store.RTCConnection) error {
	var n int64
	if e := tx.Model(&store.UserSession{}).Where("id = ? AND user_id = ? AND expires_at > ?", c.LoginSessionID, c.UserID, time.Now().UTC()).Count(&n).Error; e != nil {
		return e
	}
	if n != 1 {
		return fail("forbidden", 403)
	}
	return nil
}
func (s *Service) manager(tx *gorm.DB, session store.RTCSession, user string) bool {
	if session.Targeted || session.HasTargets {
		if s.eligible(tx, session, user) != nil {
			return false
		}
		if !session.Targeted {
			if _, m, e := s.member(tx, session.ConversationID, user); e == nil && (m.Role == "owner" || m.Role == "admin") {
				return true
			}
		}
	} else {
		_, m, e := s.member(tx, session.ConversationID, user)
		if e != nil {
			return false
		}
		if m.Role == "owner" || m.Role == "admin" {
			return true
		}
	}
	var p store.RTCParticipant
	return tx.First(&p, "session_id = ? AND user_id = ? AND removed = ?", session.ID, user, false).Error == nil && (p.Role == "host" || p.Role == "cohost")
}
func emit(tx *gorm.DB, session *store.RTCSession, event string) error {
	session.Version++
	now := time.Now().UTC()
	if err := tx.Model(&store.RTCRoom{}).Where("session_id = ? AND status <> 'closed'", session.ID).Updates(map[string]any{"next_attempt_at": now, "reconcile_failures": 0}).Error; err != nil {
		return err
	}
	if err := tx.Model(&store.RTCInvitation{}).Where("session_id = ? AND status <> 'pending' AND resolved_at IS NULL", session.ID).Update("resolved_at", now).Error; err != nil {
		return err
	}
	if err := invitationNotifications(tx, *session); err != nil {
		return err
	}
	if e := recordMessage(tx, *session); e != nil {
		return e
	}
	save := tx
	if session.Targeted {
		save = save.Omit("ConversationID")
	}
	if e := save.Save(session).Error; e != nil {
		return e
	}
	return tx.Create(&store.RTCOutbox{ID: uuid.NewString(), SessionID: session.ID, Event: event, Version: session.Version, CreatedAt: now, CompletedAt: &now}).Error
}
func (s *Service) snapshot(tx *gorm.DB, a Actor, id string) (Snapshot, error) {
	var session store.RTCSession
	if err := tx.First(&session, "id = ?", id).Error; err != nil {
		return Snapshot{}, err
	}
	views, err := s.snapshotViews(tx, a, []store.RTCSession{session})
	if err != nil {
		return Snapshot{}, err
	}
	if len(views) == 0 {
		// Disambiguate missing media state from access loss only on failure;
		// successful snapshots already checked access in the batch query.
		if err := s.eligible(tx, session, a.UserID); err != nil {
			return Snapshot{}, err
		}
		return Snapshot{}, gorm.ErrRecordNotFound
	}
	return views[0], nil
}
func hasConnection(cs []store.RTCConnection, id string) bool {
	for _, c := range cs {
		if c.UserID == id && c.Status != "left" {
			return true
		}
	}
	return false
}
func (s *Service) Snapshot(ctx context.Context, a Actor, id string) (Snapshot, error) {
	var v Snapshot
	e := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error { var e error; v, e = s.snapshot(tx, a, id); return e }, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	return v, e
}
func (s *Service) Active(ctx context.Context, a Actor, conversation string, offset int) ([]Snapshot, error) {
	result := []Snapshot{}
	var sessions []store.RTCSession
	q := s.db.WithContext(ctx).Model(&store.RTCSession{}).
		Joins("JOIN users viewer ON viewer.id = ?", a.UserID).
		Where(rtcaccess.Predicate("rtc_sessions", "viewer.id")).
		Where("rtc_sessions.status <> 'ended' OR rtc_sessions.id IN (SELECT session_id FROM rtc_user_leases WHERE user_id = ?)", a.UserID)
	if conversation != "" {
		q = q.Where("rtc_sessions.conversation_id = ? OR EXISTS (SELECT 1 FROM rtc_targets t WHERE t.session_id=rtc_sessions.id AND t.conversation_id=?)", conversation, conversation)
	}
	if e := q.Order("rtc_sessions.created_at DESC").Offset(offset).Limit(100).Find(&sessions).Error; e != nil {
		return nil, e
	}
	if len(sessions) == 0 {
		return result, nil
	}
	ids := make([]string, 0, len(sessions))
	for _, session := range sessions {
		ids = append(ids, session.ID)
	}
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// Reload once inside a consistent read, so session state and all related
		// rows share a snapshot. Preserve the original page order explicitly.
		var current []store.RTCSession
		if err := tx.Where("id IN ?", ids).Find(&current).Error; err != nil {
			return err
		}
		byID := make(map[string]store.RTCSession, len(current))
		for _, session := range current {
			byID[session.ID] = session
		}
		ordered := make([]store.RTCSession, 0, len(current))
		for _, id := range ids {
			if session, ok := byID[id]; ok {
				ordered = append(ordered, session)
			}
		}
		var err error
		result, err = s.snapshotViews(tx, a, ordered)
		return err
	}, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	return result, err
}

func (s *Service) Mutate(ctx context.Context, a Actor, op, id, target, key string, cmd Command) (any, error) {
	if len(a.DeviceID) < 1 || len(a.DeviceID) > 160 || strings.IndexFunc(a.DeviceID, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.')
	}) >= 0 {
		return nil, fail("invalid_device", 400)
	}
	if len(key) < 1 || len(key) > 160 {
		return nil, fail("idempotency_key_required", 400)
	}
	if a.RingDeviceID != "" {
		if _, err := uuid.Parse(a.RingDeviceID); err != nil {
			return nil, fail("invalid_device", 400)
		}
	}
	scope := strings.Join([]string{a.UserID, a.LoginSessionID, a.DeviceID, op, id, target}, ":")
	if op == "preferences" {
		scope += ":" + ringDevice(a)
	}
	raw, _ := json.Marshal(cmd)
	digest := hash(raw)
	var result any
	var committedError error
	e := s.transaction(ctx, func(tx *gorm.DB) error {
		var saved store.RTCIdempotency
		e := tx.First(&saved, "scope = ? AND key = ?", scope, key).Error
		if e == nil {
			if saved.Digest != digest {
				return fail("idempotency_conflict", 409)
			}
			if saved.ConnectionID != "" {
				var c store.RTCConnection
				if e := tx.First(&c, "id = ?", saved.ConnectionID).Error; e != nil {
					return e
				}
				if c.Status == "left" && c.LeftReason == "superseded" && c.CleanupStatus == "succeeded" {
					var session store.RTCSession
					if e = tx.First(&session, "id = ?", c.SessionID).Error; e != nil {
						return e
					}
					if session.Status == "ended" {
						return fail("session_ended", 409)
					}
					if e = s.eligible(tx, session, a.UserID); e != nil {
						return e
					}
					cmd.RoomID = c.RoomID
					cmd.Generation = c.Generation
					cmd.Intent = "rejoin"
					c, e = s.join(tx, a, &session, cmd, op == "takeover")
					if e != nil {
						return e
					}
					saved.ConnectionID = c.ID
					if e = tx.Save(&saved).Error; e != nil {
						return e
					}
				}
				var j JoinResult
				j, e = s.joinResult(tx, a, c)
				if _, code := ErrorInfo(e); code == "credential_unavailable" {
					if revokeErr := retire(tx, &c, "credential_unavailable"); revokeErr != nil {
						return revokeErr
					}
					var session store.RTCSession
					if loadErr := tx.First(&session, "id = ?", c.SessionID).Error; loadErr != nil {
						return loadErr
					}
					if eventErr := emit(tx, &session, "rtc.connection.updated"); eventErr != nil {
						return eventErr
					}
					committedError = e
					e = nil
				}
				result = j
				return e
			}
			if op == "preferences" {
				v, e := s.preferenceView(tx, a)
				result = v
				return e
			}
			v, e := s.snapshot(tx, a, saved.SessionID)
			result = v
			return e
		}
		if !errors.Is(e, gorm.ErrRecordNotFound) {
			return e
		}
		if op == "create" {
			k, e := uuid.Parse(key)
			if e != nil || k.Version() != 7 {
				return fail("uuidv7_required", 400)
			}
			sec, nsec := k.Time().UnixTime()
			age := time.Since(time.Unix(sec, nsec))
			if age > 5*time.Minute {
				return fail("request_expired", 409)
			}
			if age < -30*time.Second {
				return fail("invalid_request_time", 400)
			}
		}
		permit, limitErr := s.limitRequest(tx, a, op, id, scope, key, digest, cmd)
		if limitErr != nil {
			return limitErr
		}
		if permit != nil {
			if err := tx.SavePoint("rtc_business").Error; err != nil {
				return err
			}
		}
		businessErr := func() error {
			saved = store.RTCIdempotency{Scope: scope, Key: key, Digest: digest, CreatedAt: time.Now().UTC()}
			if op == "preferences" {
				p, e := s.preference(tx, a.UserID)
				if e != nil {
					return e
				}
				if cmd.ReceiveCalls != nil {
					if *cmd.ReceiveCalls != "members" && *cmd.ReceiveCalls != "friends" && *cmd.ReceiveCalls != "nobody" {
						return fail("invalid_request", 400)
					}
					p.ReceiveCalls = *cmd.ReceiveCalls
				}
				if cmd.DoNotDisturb != nil {
					p.DoNotDisturb = *cmd.DoNotDisturb
				}
				p.UpdatedAt = time.Now().UTC()
				if e = tx.Save(&p).Error; e != nil {
					return e
				}
				if cmd.DeviceRingEnabled != nil {
					if err := s.saveDevicePreference(tx, a, *cmd.DeviceRingEnabled); err != nil {
						return err
					}
				}
				view, err := s.preferenceView(tx, a)
				if err != nil {
					return err
				}
				result = view
				return tx.Create(&saved).Error
			}
			var session store.RTCSession
			if op == "create" {
				session, e = s.create(tx, a, cmd)
			} else {
				if op == "accept" || op == "reject" {
					var i store.RTCInvitation
					if e = tx.First(&i, "id = ? AND user_id = ?", id, a.UserID).Error; e != nil {
						return e
					}
					saved.SessionID = i.SessionID
					id = i.SessionID
					target = i.ID
				}
				if e = tx.First(&session, "id = ?", id).Error; e != nil {
					return e
				}
				if e = s.eligible(tx, session, a.UserID); e != nil {
					return e
				}
				if session.Status == "ended" {
					return fail("session_ended", 409)
				}
				if session.Deadline != nil && !session.Deadline.After(time.Now().UTC()) {
					return fail("phase_expired", 409)
				}
				if cmd.ExpectedVersion != 0 && cmd.ExpectedVersion != session.Version {
					return fail("version_conflict", 409)
				}
				if op == "join" || op == "takeover" {
					var c store.RTCConnection
					c, e = s.join(tx, a, &session, cmd, op == "takeover")
					if e != nil {
						return e
					}
					saved.ConnectionID = c.ID
				} else {
					e = s.change(tx, a, &session, op, target, cmd)
				}
			}
			if e != nil {
				return e
			}
			saved.SessionID = session.ID
			if e = tx.Create(&saved).Error; e != nil {
				return e
			}
			if saved.ConnectionID != "" {
				var c store.RTCConnection
				if e = tx.First(&c, "id = ?", saved.ConnectionID).Error; e != nil {
					return e
				}
				j, e := s.joinResult(tx, a, c)
				result = j
				return e
			}
			v, e := s.snapshot(tx, a, session.ID)
			result = v
			return e
		}()
		if businessErr == nil || permit == nil {
			return businessErr
		}
		// Keep admission accounting when a valid request is rejected. Roll back
		// all business resources before committing just its request receipt.
		if err := tx.RollbackTo("rtc_business").Error; err != nil {
			return err
		}
		var rejected *Error
		if errors.As(businessErr, &rejected) && rejected.Status >= 400 && rejected.Status < 500 && rejected.Code != "cleanup_pending" && rejected.Code != "not_ready" {
			permit.RejectedCode = rejected.Code
			permit.RejectedStatus = rejected.Status
			if err := tx.Save(permit).Error; err != nil {
				return err
			}
		}
		committedError = businessErr
		return nil
	})
	if e == nil && committedError != nil {
		return nil, committedError
	}
	return result, e
}
func (s *Service) preference(tx *gorm.DB, user string) (store.RTCPreference, error) {
	p := store.RTCPreference{UserID: user, ReceiveCalls: "members"}
	e := tx.First(&p, "user_id = ?", user).Error
	if errors.Is(e, gorm.ErrRecordNotFound) {
		e = nil
	}
	return p, e
}
func (s *Service) reserve(tx *gorm.DB, user, session string) error {
	var lease store.RTCUserLease
	e := tx.First(&lease, "user_id = ?", user).Error
	if e == nil {
		if lease.Status == "quarantined" {
			return fail("cleanup_pending", 409)
		}
		if lease.SessionID != session {
			return fail("busy", 409)
		}
		return nil
	}
	if !errors.Is(e, gorm.ErrRecordNotFound) {
		return e
	}
	if e := s.resourceAvailable(tx, "seats", s.cfg.MaxSeats, &store.RTCUserLease{}, "1=1"); e != nil {
		return e
	}
	return tx.Create(&store.RTCUserLease{UserID: user, SessionID: session, Status: "reserved"}).Error
}
func (s *Service) create(tx *gorm.DB, a Actor, cmd Command) (store.RTCSession, error) {
	var v store.RTCSession
	if len(cmd.Targets) > 0 {
		return s.createTargeted(tx, a, cmd)
	}
	conversation, _, e := s.member(tx, cmd.ConversationID, a.UserID)
	if e != nil {
		return v, e
	}
	if cmd.MediaMode != "audio" && cmd.MediaMode != "video" {
		return v, fail("invalid_media_mode", 400)
	}
	kind := "meeting"
	if conversation.Kind == "direct" {
		kind = "call"
	}
	var count int64
	if kind == "meeting" {
		if e = tx.Model(&store.RTCSession{}).Where("conversation_id = ? AND status <> 'ended'", conversation.ID).Count(&count).Error; e != nil {
			return v, e
		}
		if count > 0 {
			return v, fail("meeting_exists", 409)
		}
	}
	if e = s.controlAvailable(tx); e != nil {
		return v, e
	}
	if e = s.resourceAvailable(tx, "rooms", s.cfg.MaxRooms, &store.RTCRoom{}, "status <> 'closed' OR cleanup_status <> 'succeeded'"); e != nil {
		return v, e
	}
	now := time.Now().UTC()
	deadline := now.Add(10 * time.Second)
	v = store.RTCSession{ID: uuid.NewString(), ConversationID: conversation.ID, Kind: kind, MediaMode: cmd.MediaMode, CreatedBy: a.UserID, Status: "preparing", Version: 0, CreatedAt: now, Deadline: &deadline}
	if e = tx.Create(&v).Error; e != nil {
		return v, e
	}
	room := store.RTCRoom{ID: uuid.NewString(), SessionID: v.ID, Name: "mc_" + uuid.NewString(), Status: "preparing", CleanupStatus: "none", NextAttemptAt: now}
	if e = tx.Create(&room).Error; e != nil {
		return v, e
	}
	if e = tx.Create(&store.RTCParticipant{SessionID: v.ID, UserID: a.UserID, Role: "host", PermissionVersion: 1}).Error; e != nil {
		return v, e
	}
	if e = s.reserve(tx, a.UserID, v.ID); e != nil {
		return v, e
	}
	if kind == "call" {
		var members []store.ConversationMember
		if e = tx.Where("conversation_id = ? AND member_type = 'user' AND left_at IS NULL", conversation.ID).Find(&members).Error; e != nil {
			return v, e
		}
		if len(members) != 2 {
			return v, fail("forbidden", 403)
		}
		ids := []string{members[0].MemberID, members[1].MemberID}
		sort.Strings(ids)
		recipient := other(ids, a.UserID)
		if recipient == "" {
			return v, fail("forbidden", 403)
		}
		if e = s.direct.Require(tx, a.UserID, recipient); e != nil {
			return v, fail("forbidden", 403)
		}
		if e = s.canRing(tx, a.UserID, recipient); e != nil {
			return v, e
		}
		if e = s.invitationAvailable(tx, 1); e != nil {
			return v, e
		}
		if e = s.reserve(tx, recipient, v.ID); e != nil {
			return v, e
		}
		if e = tx.Create(&store.RTCParticipant{SessionID: v.ID, UserID: recipient, Role: "member", PermissionVersion: 1}).Error; e != nil {
			return v, e
		}
		if e = tx.Create(&store.RTCInvitation{ID: uuid.NewString(), SessionID: v.ID, InviterID: a.UserID, UserID: recipient, Status: "pending", ExpiresAt: now.Add(40 * time.Second)}).Error; e != nil {
			return v, e
		}
	}
	if len(cmd.UserIDs) > 0 {
		if kind != "meeting" || len(cmd.UserIDs) > MaxMeetingParticipants-1 {
			return v, fail("invalid_request", 400)
		}
		if _, e := s.limitRequest(tx, a, "invite", v.ID, "initial-invites:"+v.ID, v.ID, v.ID, Command{UserIDs: cmd.UserIDs}); e != nil {
			return v, e
		}
		if e := s.inviteUsers(tx, a, &v, cmd.UserIDs, true); e != nil {
			return v, e
		}
	}
	return v, emit(tx, &v, "rtc.session.updated")
}
func (s *Service) inviteUsers(tx *gorm.DB, a Actor, v *store.RTCSession, ids []string, initial bool) error {
	now := time.Now().UTC()
	targets, err := s.invitationTargets(tx, a, v.ID, ids)
	if err != nil {
		return err
	}
	if len(targets) == 0 {
		return nil
	}
	// Creation already checked control-plane admission in this transaction.
	// Its newly staged room cannot be reconciled until commit, so a large
	// initial batch must not count that room as overdue while it is built.
	if !initial {
		if e := s.controlAvailable(tx); e != nil {
			return e
		}
	}
	if e := s.invitationAvailable(tx, len(targets)); e != nil {
		return e
	}
	for _, id := range targets {
		if id == a.UserID {
			continue
		}
		if e := s.eligible(tx, *v, id); e != nil {
			return e
		}
		if e := s.canRing(tx, a.UserID, id); e != nil {
			return e
		}
		var lease store.RTCUserLease
		if e := tx.First(&lease, "user_id = ?", id).Error; e == nil && lease.SessionID != v.ID {
			return fail("busy", 409)
		}
		if e := tx.Model(&store.RTCInvitation{}).Where("session_id = ? AND user_id = ? AND status = 'pending' AND expires_at <= ?", v.ID, id, now).Updates(map[string]any{"status": "expired", "resolved_at": now}).Error; e != nil {
			return e
		}
		if e := tx.Create(&store.RTCInvitation{ID: uuid.NewString(), SessionID: v.ID, InviterID: a.UserID, UserID: id, Status: "pending", ExpiresAt: now.Add(30 * time.Second)}).Error; e != nil {
			return e
		}
	}
	return nil
}
func (s *Service) canRing(tx *gorm.DB, caller, recipient string) error {
	p, e := s.preference(tx, recipient)
	if e != nil {
		return e
	}
	if p.DoNotDisturb || p.ReceiveCalls == "nobody" {
		return fail("recipient_unavailable", 403)
	}
	if e = s.direct.Require(tx, caller, recipient); e != nil {
		return fail("forbidden", 403)
	}
	var n int64
	if p.ReceiveCalls == "friends" {
		low, high := caller, recipient
		if low > high {
			low, high = high, low
		}
		if e = tx.Model(&store.UserFriendship{}).Where("user_id_low = ? AND user_id_high = ?", low, high).Count(&n).Error; e != nil {
			return e
		}
		if n == 0 {
			return fail("forbidden", 403)
		}
	}
	return nil
}
func finish(tx *gorm.DB, v *store.RTCSession, reason string) error {
	if v.Status == "ended" {
		return nil
	}
	now := time.Now().UTC()
	v.Status = "ended"
	v.EndedAt = &now
	v.Deadline = nil
	v.EndReason = reason
	if e := tx.Model(&store.RTCInvitation{}).Where("session_id = ? AND status = 'pending'", v.ID).Update("status", "cancelled").Error; e != nil {
		return e
	}
	var cs []store.RTCConnection
	if e := tx.Where("session_id = ? AND status <> 'left'", v.ID).Find(&cs).Error; e != nil {
		return e
	}
	for _, c := range cs {
		if e := retire(tx, &c, reason); e != nil {
			return e
		}
	}
	if e := tx.Model(&store.RTCRoom{}).Where("session_id = ?", v.ID).Updates(map[string]any{"status": "draining", "cleanup_status": "pending", "next_attempt_at": now}).Error; e != nil {
		return e
	}
	// Reservations without any allocated transport can be released immediately.
	if e := tx.Where("session_id = ? AND connection_id = ''", v.ID).Delete(&store.RTCUserLease{}).Error; e != nil {
		return e
	}
	return emit(tx, v, "rtc.session.ended")
}
func retire(tx *gorm.DB, c *store.RTCConnection, reason string) error {
	if err := tx.Model(&store.RTCParticipant{}).Where("session_id = ? AND user_id = ? AND microphone_request_connection_id = ?", c.SessionID, c.UserID, c.ID).Updates(map[string]any{"microphone_request_id": "", "microphone_requested_by": "", "microphone_request_connection_id": "", "microphone_request_expires_at": nil}).Error; err != nil {
		return err
	}
	c.Status = "left"
	c.MediaAuthorizationStatus = "revoked"
	c.Credential = nil
	c.LeftReason = reason
	c.CleanupStatus = "pending"
	if c.PermissionPendingSince == nil {
		now := time.Now().UTC()
		c.PermissionPendingSince = &now
	}
	c.PermissionVersion++
	if e := tx.Save(c).Error; e != nil {
		return e
	}
	if c.AdmissionID == "" && c.SID == "" && c.TransportStatus == "pending" {
		c.CleanupStatus = "succeeded"
		c.PermissionPendingSince = nil
		now := time.Now().UTC()
		c.CleanedAt = &now
		if e := tx.Save(c).Error; e != nil {
			return e
		}
		return tx.Where("user_id = ? AND connection_id = ?", c.UserID, c.ID).Delete(&store.RTCUserLease{}).Error
	}
	return tx.Model(&store.RTCUserLease{}).Where("user_id = ? AND connection_id = ?", c.UserID, c.ID).Update("status", "quarantined").Error
}
func (s *Service) change(tx *gorm.DB, a Actor, v *store.RTCSession, op, target string, cmd Command) error {
	now := time.Now().UTC()
	switch op {
	case "request_microphone", "respond_microphone":
		if err := s.microphoneRequest(tx, a, *v, target, cmd, op == "respond_microphone"); err != nil {
			return err
		}
	case "end":
		if v.Kind != "call" && !s.manager(tx, *v, a.UserID) {
			return fail("forbidden", 403)
		}
		reason := "completed"
		if v.Status == "ringing" || v.Status == "preparing" {
			if a.UserID == v.CreatedBy {
				reason = "cancelled"
			} else {
				reason = "rejected"
			}
		}
		return finish(tx, v, reason)
	case "leave":
		if v.Kind == "call" {
			return finish(tx, v, "completed")
		}
		var cs []store.RTCConnection
		if e := tx.Where("session_id = ? AND user_id = ? AND login_session_id = ? AND device_id = ? AND status <> 'left'", v.ID, a.UserID, a.LoginSessionID, a.DeviceID).Find(&cs).Error; e != nil {
			return e
		}
		for _, c := range cs {
			if e := retire(tx, &c, "left"); e != nil {
				return e
			}
		}
		if e := tx.Where("user_id = ? AND session_id = ? AND connection_id = ''", a.UserID, v.ID).Delete(&store.RTCUserLease{}).Error; e != nil {
			return e
		}
	case "accept", "reject":
		var i store.RTCInvitation
		if e := tx.First(&i, "id = ? AND user_id = ?", target, a.UserID).Error; e != nil {
			return e
		}
		if i.Status != "pending" || !i.ExpiresAt.After(now) {
			return fail("invitation_expired", 409)
		}
		if op == "reject" {
			i.Status = "rejected"
		} else {
			i.Status = "accepted"
			i.LoginSessionID = a.LoginSessionID
			i.DeviceID = a.DeviceID
			if v.Kind == "call" {
				if v.Status != "ringing" {
					return fail("version_conflict", 409)
				}
				v.Status = "connecting"
				d := now.Add(20 * time.Second)
				v.Deadline = &d
			}
		}
		if e := tx.Save(&i).Error; e != nil {
			return e
		}
		if op == "reject" && v.Kind == "call" {
			return finish(tx, v, "rejected")
		}
	case "invite":
		if v.Kind != "meeting" || !s.manager(tx, *v, a.UserID) {
			return fail("forbidden", 403)
		}
		if len(cmd.Targets) > 0 {
			if err := s.inviteTargets(tx, a, v, cmd); err != nil {
				return err
			}
		} else if err := s.inviteUsers(tx, a, v, cmd.UserIDs, false); err != nil {
			return err
		}
	case "settings":
		if cmd.ExpectedVersion == 0 {
			return fail("expected_version_required", 400)
		}
		if v.Kind != "meeting" || !s.manager(tx, *v, a.UserID) {
			return fail("forbidden", 403)
		}
		if cmd.MediaMode != "" {
			return fail("immutable_media_mode", 400)
		}
		if cmd.Locked != nil {
			v.Locked = *cmd.Locked
		}
	case "participant":
		if cmd.ExpectedVersion == 0 {
			return fail("expected_version_required", 400)
		}
		if v.Kind != "meeting" {
			return fail("forbidden", 403)
		}
		var p store.RTCParticipant
		if e := tx.First(&p, "session_id = ? AND user_id = ?", v.ID, target).Error; e != nil {
			return e
		}
		management := cmd.Role != nil || cmd.Removed != nil || cmd.AudioBlocked != nil || cmd.MicrophoneBlocked != nil
		if management && !s.manager(tx, *v, a.UserID) {
			return fail("forbidden", 403)
		}
		if cmd.HandRaised != nil {
			if target != a.UserID {
				return fail("forbidden", 403)
			}
			p.HandRaised = *cmd.HandRaised
		}
		if cmd.Role != nil {
			if *cmd.Role != "member" && *cmd.Role != "cohost" {
				return fail("invalid_role", 400)
			}
			if p.Role == "host" {
				return fail("forbidden", 403)
			}
			p.Role = *cmd.Role
		}
		if cmd.Removed != nil {
			p.Removed = *cmd.Removed
		}
		if cmd.AudioBlocked != nil {
			p.AudioBlocked = *cmd.AudioBlocked
		}
		if cmd.MicrophoneBlocked != nil {
			p.MicrophoneBlocked = *cmd.MicrophoneBlocked
		}
		if p.Removed || p.AudioBlocked || p.MicrophoneBlocked {
			clearMicrophoneRequest(&p)
		}
		p.PermissionVersion++
		if e := tx.Save(&p).Error; e != nil {
			return e
		}
		if e := tx.Model(&store.RTCConnection{}).Where("session_id = ? AND user_id = ? AND status <> 'left'", v.ID, target).Updates(map[string]any{"permission_version": p.PermissionVersion, "permission_pending_since": gorm.Expr("COALESCE(permission_pending_since, ?)", now)}).Error; e != nil {
			return e
		}
		if p.Removed {
			var cs []store.RTCConnection
			if e := tx.Where("session_id = ? AND user_id = ? AND status <> 'left'", v.ID, target).Find(&cs).Error; e != nil {
				return e
			}
			for _, c := range cs {
				if e := retire(tx, &c, "permission_revoked"); e != nil {
					return e
				}
			}
		}
	default:
		return fail("invalid_operation", 400)
	}
	return emit(tx, v, "rtc.session.updated")
}
func (s *Service) join(tx *gorm.DB, a Actor, v *store.RTCSession, cmd Command, takeover bool) (store.RTCConnection, error) {
	var c store.RTCConnection
	now := time.Now().UTC()
	if v.Status == "ringing" || v.Status == "preparing" {
		return c, fail("not_ready", 409)
	}
	if v.Kind == "call" && a.UserID != v.CreatedBy {
		var i store.RTCInvitation
		if e := tx.First(&i, "session_id = ? AND user_id = ? AND status = 'accepted'", v.ID, a.UserID).Error; e != nil {
			return c, fail("forbidden", 403)
		}
		if !takeover && (i.LoginSessionID != a.LoginSessionID || i.DeviceID != a.DeviceID) {
			return c, fail("answered_elsewhere", 409)
		}
		if takeover {
			i.LoginSessionID = a.LoginSessionID
			i.DeviceID = a.DeviceID
			if e := tx.Save(&i).Error; e != nil {
				return c, e
			}
		}

	}
	if cmd.Intent != "" && cmd.Intent != "initial" && cmd.Intent != "rejoin" {
		return c, fail("invalid_intent", 400)
	}
	var room store.RTCRoom
	if e := tx.First(&room, "session_id = ? AND status = 'ready'", v.ID).Error; e != nil {
		return c, e
	}
	var previous store.RTCConnection
	e := tx.Where("session_id = ? AND user_id = ?", v.ID, a.UserID).Order("generation DESC").First(&previous).Error
	if e != nil && !errors.Is(e, gorm.ErrRecordNotFound) {
		return c, e
	}
	replacing := takeover || cmd.Intent == "rejoin"
	if previous.ID != "" && previous.LeftReason == "superseded" && !replacing {
		replacing = true
		cmd.RoomID = room.ID
		cmd.Generation = previous.Generation
	}

	if e == nil && previous.Status != "left" {
		if !replacing {
			if previous.LoginSessionID != a.LoginSessionID || previous.DeviceID != a.DeviceID {
				return c, fail("takeover_required", 409)
			}
			return previous, nil
		}
		if cmd.RoomID != room.ID || cmd.Generation != previous.Generation {
			return c, fail("connection_superseded", 409)
		}
		if !takeover && (previous.LoginSessionID != a.LoginSessionID || previous.DeviceID != a.DeviceID) {
			return c, fail("takeover_required", 409)
		}
		if previous.Status == "connected" && previous.RecoveryDeadline == nil {
			start := now
			d := now.Add(30 * time.Second)
			previous.RecoveryStartedAt = &start
			previous.RecoveryDeadline = &d
		}
		if _, d := Phase(previous); d != nil && !d.After(now) {
			return c, fail("recovery_expired", 409)
		}
		previous.ReplacementLoginSessionID = a.LoginSessionID
		previous.ReplacementDeviceID = a.DeviceID
		if e = retire(tx, &previous, "superseded"); e != nil {
			return c, e
		}
		// The stable operation returns a pending result. A later retry with the same
		// key cannot allocate another generation; clients refresh then explicitly rejoin.
		return previous, nil
	}
	if e == nil && previous.CleanupStatus != "succeeded" {
		return c, fail("cleanup_pending", 409)
	}
	if replacing && previous.Status == "left" && previous.LeftReason != "superseded" {
		return c, fail("connection_superseded", 409)
	}
	if replacing {
		if previous.ID == "" || cmd.RoomID != room.ID || cmd.Generation != previous.Generation {
			return c, fail("connection_superseded", 409)
		}
		login, device := previous.ReplacementLoginSessionID, previous.ReplacementDeviceID
		// Connections retired before this field existed retain their original owner.
		if login == "" && device == "" {
			login, device = previous.LoginSessionID, previous.DeviceID
		}
		if login != a.LoginSessionID || device != a.DeviceID {
			return c, fail("takeover_required", 409)
		}
		if previous.RecoveryDeadline != nil && !previous.RecoveryDeadline.After(now) {
			return c, fail("recovery_expired", 409)
		}
	}
	if v.Locked && !s.manager(tx, *v, a.UserID) && !replacing {
		return c, fail("meeting_locked", 403)
	}
	if !replacing {
		if e := s.controlAvailable(tx); e != nil {
			return c, e
		}
	}
	limit := participantLimit(v.Kind)
	var n int64
	if e = tx.Model(&store.RTCUserLease{}).Where("session_id = ? AND user_id <> ?", v.ID, a.UserID).Count(&n).Error; e != nil {
		return c, e
	}
	if n >= int64(limit) {
		return c, fail("capacity_reached", 409)
	}
	if e = s.reserve(tx, a.UserID, v.ID); e != nil {
		return c, e
	}
	p := store.RTCParticipant{SessionID: v.ID, UserID: a.UserID, Role: "member", PermissionVersion: 1}
	if e = tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&p).Error; e != nil {
		return c, e
	}
	if e = tx.First(&p, "session_id = ? AND user_id = ?", v.ID, a.UserID).Error; e != nil {
		return c, e
	}
	if p.Removed {
		return c, fail("forbidden", 403)
	}
	deadline := now.Add(20 * time.Second)
	if v.Deadline != nil && v.Deadline.Before(deadline) {
		deadline = *v.Deadline
	}
	if replacing && previous.Status == "left" {
		if previous.RecoveryDeadline != nil && previous.RecoveryDeadline.Before(deadline) {
			deadline = *previous.RecoveryDeadline
		}
		if previous.FirstReadyAt == nil && previous.JoinDeadline.Before(deadline) {
			deadline = previous.JoinDeadline
		}
	}
	if !deadline.After(now) {
		return c, fail("join_expired", 409)
	}
	c = store.RTCConnection{ID: uuid.NewString(), SessionID: v.ID, RoomID: room.ID, UserID: a.UserID, LoginSessionID: a.LoginSessionID, DeviceID: a.DeviceID, Identity: uuid.NewString(), Generation: previous.Generation + 1, Status: "joining", TransportStatus: "pending", MediaAuthorizationStatus: "pending", AllocatedAt: now, JoinDeadline: deadline, CredentialExpiresAt: deadline, PermissionVersion: p.PermissionVersion, CleanupStatus: "none"}
	if replacing {
		c.FirstReadyAt = previous.FirstReadyAt
		c.RecoveryStartedAt = previous.RecoveryStartedAt
		c.RecoveryDeadline = previous.RecoveryDeadline
	}
	token, e := s.rooms.Token(room.Name, c.Identity, deadline)
	if e != nil {
		return c, e
	}
	c.CredentialHash = hash([]byte(token))
	c.CredentialKeyID = s.writerKeyID()
	c.Credential, e = s.encrypt(token, c.ID)
	if e != nil {
		return c, e
	}
	if e = tx.Create(&c).Error; e != nil {
		return c, e
	}
	if e = tx.Model(&store.RTCUserLease{}).Where("user_id = ? AND session_id = ?", a.UserID, v.ID).Updates(map[string]any{"connection_id": c.ID, "status": "reserved"}).Error; e != nil {
		return c, e
	}
	return c, emit(tx, v, "rtc.connection.updated")
}
func (s *Service) joinResult(tx *gorm.DB, a Actor, c store.RTCConnection) (JoinResult, error) {
	snap, e := s.snapshot(tx, a, c.SessionID)
	if e != nil {
		return JoinResult{}, e
	}
	result := JoinResult{Snapshot: snap, SessionID: snap.ID, Version: snap.Version, RoomID: c.RoomID, ConnectionID: c.ID, Generation: c.Generation, CredentialStatus: "unavailable", LiveKitURL: s.cfg.LiveKitURL, ExpiresAt: c.CredentialExpiresAt}
	if c.Status == "left" && c.LeftReason == "superseded" && c.UserID == a.UserID {
		return result, nil
	}
	if c.LoginSessionID != a.LoginSessionID || c.DeviceID != a.DeviceID {
		return result, fail("connection_superseded", 409)
	}
	if snap.Status == "ended" || c.Status == "left" {
		return result, nil
	}
	if e = s.eligible(tx, snap.RTCSession, a.UserID); e != nil {
		return result, e
	}
	var p store.RTCParticipant
	if e = tx.First(&p, "session_id = ? AND user_id = ?", snap.ID, a.UserID).Error; e != nil {
		return result, e
	}
	result.MediaPolicy = Policy(snap.MediaMode, p)
	if c.SID != "" {
		result.CredentialStatus = "reuse_connected"
		return result, nil
	}
	if !c.CredentialExpiresAt.After(time.Now().UTC()) {
		return result, fail("join_expired", 409)
	}
	result.Token, e = s.decrypt(c)
	if e != nil {
		return result, fail("credential_unavailable", 503)
	}
	result.CredentialStatus = "issued"
	return result, nil
}
func ErrorInfo(err error) (int, string) {
	var e *Error
	if errors.As(err, &e) {
		return e.Status, e.Code
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return 404, "not_found"
	}
	return 500, "internal_error"
}
