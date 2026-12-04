package rtc

import (
	"app/internal/store"
	"context"
	"errors"
	"gorm.io/gorm"
	"hash/fnv"
	"log/slog"
	"math/rand/v2"
	"sort"
	"strings"
	"sync"
	"time"
)

func (s *Service) Run(ctx context.Context) {
	ctx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	defer func() { cancel(); wg.Wait() }()
	wg.Add(1)
	go func() {
		defer wg.Done()
		s.runExpiry(ctx)
	}()
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	done := make(chan string, s.cfg.ReconcileWorkers)
	inflight := map[string]int{}
	cooldown := map[string]time.Time{}
	for {
		if len(inflight) < s.cfg.ReconcileWorkers {
			ids := make([]string, 0, len(inflight))
			stable := 0
			for id, priority := range inflight {
				ids = append(ids, id)
				if priority == 2 {
					stable++
				}
			}
			for id, until := range cooldown {
				if until.After(time.Now().UTC()) {
					ids = append(ids, id)
				} else {
					delete(cooldown, id)
				}
			}
			rooms, err := s.dueRooms(ctx, ids, 128)
			if err != nil && ctx.Err() == nil {
				slog.Error("RTC scheduling", "error", err)
			}
			for _, room := range rooms {
				if len(inflight) >= s.cfg.ReconcileWorkers || ctx.Err() != nil {
					break
				}
				// Keep one worker available for cleanup/activation while stable
				// inspections are slow. All workers share the same fixed budget.
				if room.Priority == 2 && stable >= max(1, s.cfg.ReconcileWorkers-1) {
					continue
				}
				inflight[room.ID] = room.Priority
				if room.Priority == 2 {
					stable++
				}
				wg.Add(1)
				go func(id string) {
					defer wg.Done()
					if err := s.processRoom(ctx, id); err != nil && ctx.Err() == nil {
						slog.Warn("RTC room retry", "room_id", id, "error", err)
					}
					done <- id
				}(room.ID)
			}
		}
		select {
		case <-ctx.Done():
			return
		case id := <-done:
			delete(inflight, id)
			// A peer holding the room lock leaves the row due. Avoid spinning
			// on it while preserving the 250ms urgent scheduling interval.
			cooldown[id] = time.Now().UTC().Add(250 * time.Millisecond)
		case <-ticker.C:
		}
	}
}

type scheduledRoom struct {
	store.RTCRoom
	Priority int
}

func retryDelay(failures int) time.Duration {
	base := time.Second * time.Duration(1<<min(max(failures-1, 0), 5))
	return min(30*time.Second, time.Duration(float64(base)*(1+rand.Float64()*0.2)))
}

const roomPrioritySQL = `CASE WHEN r.status = 'draining' OR r.cleanup_status = 'pending' OR r.operation LIKE 'grant:%'
 OR EXISTS (SELECT 1 FROM rtc_connections c WHERE c.room_id = r.id AND
 ((c.status = 'left' AND c.cleanup_status <> 'succeeded') OR
 (c.status IN ('connected','reconnecting') AND c.permission_version <> c.applied_permission_version))) THEN 0
 WHEN r.status = 'preparing' OR EXISTS (SELECT 1 FROM rtc_connections c WHERE c.room_id = r.id AND
 (c.status IN ('joining','reconnecting') OR (c.status <> 'left' AND c.recovery_deadline IS NOT NULL))) THEN 1 ELSE 2 END`

func (s *Service) dueRooms(ctx context.Context, excluded []string, limit int) ([]scheduledRoom, error) {
	var rooms []scheduledRoom
	q := s.db.WithContext(ctx).Table("rtc_rooms r").Select("r.*, "+roomPrioritySQL+" AS priority").
		Where("r.next_attempt_at <= ? AND (r.status <> 'closed' OR r.cleanup_status <> 'succeeded')", time.Now().UTC())
	if len(excluded) > 0 {
		q = q.Where("r.id NOT IN ?", excluded)
	}
	// Deadlines are persisted business deadlines, never recomputed on retries.
	deadline := `(SELECT MIN(due) FROM (SELECT deadline AS due FROM rtc_sessions WHERE id = r.session_id
 UNION ALL SELECT join_deadline AS due FROM rtc_connections WHERE room_id = r.id AND status = 'joining'
 UNION ALL SELECT activation_deadline AS due FROM rtc_connections WHERE room_id = r.id AND status <> 'left'
 UNION ALL SELECT recovery_deadline AS due FROM rtc_connections WHERE room_id = r.id AND status <> 'left') deadlines)`
	err := q.Order("priority ASC").Order("COALESCE(" + deadline + ", r.next_attempt_at) ASC").Order("r.next_attempt_at ASC, r.id ASC").Limit(limit).Scan(&rooms).Error
	return rooms, err
}

func (s *Service) processRoom(ctx context.Context, id string) error {
	return s.lockRoom(ctx, id, func() error {
		// Another replica may have finished after this dispatcher read the row.
		var room scheduledRoom
		if err := s.db.WithContext(ctx).Table("rtc_rooms r").Select("r.*, "+roomPrioritySQL+" AS priority").Where("r.id = ?", id).Take(&room).Error; err != nil {
			return err
		}
		if room.NextAttemptAt.After(time.Now().UTC()) || (room.Status == "closed" && room.CleanupStatus == "succeeded") {
			return nil
		}
		s.control.queued(room.Priority, time.Since(room.NextAttemptAt))
		done := s.control.begin("reconcile")
		err := s.reconcile(ctx, id)
		done(ctx, err)
		return err
	})
}

// Session-scoped advisory locks are held on a dedicated connection while RPCs
// execute outside business transactions. A crashed worker's persisted operation
// marker prevents a replacement worker from replaying an uncertain grant.
func (s *Service) lockRoom(ctx context.Context, id string, fn func() error) error {
	if s.db.Dialector.Name() != "postgres" {
		return fn()
	}
	h := fnv.New64a()
	_, _ = h.Write([]byte(id))
	key := int64(h.Sum64())
	return s.db.WithContext(ctx).Connection(func(conn *gorm.DB) error {
		var ok bool
		if e := conn.Raw("SELECT pg_try_advisory_lock(?)", key).Scan(&ok).Error; e != nil || !ok {
			return e
		}
		defer func() {
			cleanup, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			_ = conn.WithContext(cleanup).Exec("SELECT pg_advisory_unlock(?)", key).Error
		}()
		return fn()
	})
}
func (s *Service) expire(tx *gorm.DB, v *store.RTCSession) error {
	if v.Status == "ended" {
		return nil
	}
	now := time.Now().UTC()
	if v.Kind == "call" {
		if e := s.eligible(tx, *v, v.CreatedBy); e != nil {
			status, _ := ErrorInfo(e)
			if status >= 500 {
				return e
			}
			return finish(tx, v, "permission_revoked")
		}
	}
	if !v.Targeted && !v.HasTargets {
		var conversation store.Conversation
		if e := tx.First(&conversation, "id = ?", v.ConversationID).Error; e != nil {
			return e
		}
		if conversation.Status != store.ConversationStatusActive {
			return finish(tx, v, "permission_revoked")
		}
	}
	if v.Deadline != nil && !v.Deadline.After(now) {
		reason := "connection_failed"
		if v.Status == "ringing" {
			reason = "missed"
		}
		if v.Status == "preparing" {
			reason = "service_unavailable"
		}
		if v.Kind == "meeting" {
			reason = "completed"
		}
		return finish(tx, v, reason)
	}
	changed := false
	expiredReservations := tx.Where("session_id = ? AND status = 'reserved' AND connection_id = '' AND updated_at <= ?", v.ID, now.Add(-reservationLifetime)).
		Delete(&store.RTCUserLease{})
	if expiredReservations.Error != nil {
		return expiredReservations.Error
	}
	changed = expiredReservations.RowsAffected > 0
	var requests []store.RTCParticipant
	if e := tx.Where("session_id = ? AND microphone_request_expires_at <= ?", v.ID, now).Find(&requests).Error; e != nil {
		return e
	}
	for _, p := range requests {
		clearMicrophoneRequest(&p)
		if e := tx.Save(&p).Error; e != nil {
			return e
		}
		changed = true
	}
	var invitations []store.RTCInvitation
	if e := tx.Where("session_id = ? AND status = 'pending' AND expires_at <= ?", v.ID, now).Find(&invitations).Error; e != nil {
		return e
	}
	for _, i := range invitations {
		i.Status = "expired"
		if e := tx.Save(&i).Error; e != nil {
			return e
		}
		changed = true
	}
	var cs []store.RTCConnection
	if e := tx.Where("session_id = ? AND status <> 'left'", v.ID).Find(&cs).Error; e != nil {
		return e
	}
	eligible := map[string]bool{}
	if v.Kind == "meeting" && len(cs) > 0 {
		var ids []string
		if e := eligibleConnectionQuery(tx, now).Where("c.session_id = ?", v.ID).Pluck("c.id", &ids).Error; e != nil {
			return e
		}
		for _, id := range ids {
			eligible[id] = true
		}
		if v.Targeted || v.HasTargets {
			if err := s.filterTargetConnectionEligibility(tx, *v, cs, eligible); err != nil {
				return err
			}
		}
	}
	for _, c := range cs {
		reason := ""
		if v.Kind == "meeting" {
			if !eligible[c.ID] {
				reason = "permission_revoked"
			}
		} else {
			if e := s.eligible(tx, *v, c.UserID); e != nil {
				if status, _ := ErrorInfo(e); status >= 500 {
					return e
				}
				reason = "permission_revoked"
			}
			if e := s.loginValid(tx, c); e != nil {
				if status, _ := ErrorInfo(e); status >= 500 {
					return e
				}
				reason = "permission_revoked"
			}
		}
		_, d := Phase(c)
		if d != nil && !d.After(now) {
			reason = "join_expired"
			if c.RecoveryDeadline != nil {
				reason = "recovery_expired"
			}
		}
		if reason != "" {
			if v.Kind == "call" {
				return finish(tx, v, reason)
			}
			if e := retire(tx, &c, reason); e != nil {
				return e
			}
			changed = true
		}
	}
	if changed {
		return emit(tx, v, "rtc.session.updated")
	}
	return nil
}
func (s *Service) reconcile(ctx context.Context, id string) (resultErr error) {
	var previous store.RTCRoom
	if e := s.db.WithContext(ctx).First(&previous, "id = ?", id).Error; e != nil {
		return e
	}
	// Always schedule the next pass before the RPC, including failure paths.
	h := fnv.New32a()
	_, _ = h.Write([]byte(id))
	next := time.Now().UTC().Add(2700*time.Millisecond + time.Duration(h.Sum32()%300)*time.Millisecond)
	if e := s.db.WithContext(ctx).Model(&store.RTCRoom{}).Where("id = ?", id).Update("next_attempt_at", next).Error; e != nil {
		return e
	}
	defer func() {
		if ctx.Err() != nil {
			return
		}
		updates := map[string]any{"reconcile_failures": 0, "last_error": ""}
		if resultErr != nil {
			failures := min(previous.ReconcileFailures+1, 6)
			delay := retryDelay(failures)
			updates = map[string]any{"reconcile_failures": failures, "last_error": "reconcile_failed", "next_attempt_at": time.Now().UTC().Add(delay)}
		}
		// A business mutation/Webhook during the RPC takes precedence over backoff.
		if err := s.db.WithContext(ctx).Model(&store.RTCRoom{}).Where("id = ? AND next_attempt_at = ?", id, next).Updates(updates).Error; err != nil && resultErr == nil {
			resultErr = err
		}
	}()
	var room store.RTCRoom
	var session store.RTCSession
	if e := s.transaction(ctx, func(tx *gorm.DB) error {
		if e := tx.First(&room, "id = ?", id).Error; e != nil {
			return e
		}
		if e := tx.First(&session, "id = ?", room.SessionID).Error; e != nil {
			return e
		}
		if strings.HasPrefix(room.Operation, "grant:") {
			cid := strings.TrimPrefix(room.Operation, "grant:")
			var c store.RTCConnection
			if e := tx.First(&c, "id = ?", cid).Error; e != nil {
				return e
			}
			if c.Status != "left" {
				if e := retire(tx, &c, "outcome_unknown"); e != nil {
					return e
				}
				if e := emit(tx, &session, "rtc.connection.updated"); e != nil {
					return e
				}
			}
			if e := tx.Model(&room).Updates(map[string]any{"operation": "", "operation_started_at": nil}).Error; e != nil {
				return e
			}
		}
		return s.expire(tx, &session)
	}); e != nil {
		return e
	}
	readDeadline := time.Now().UTC().Add(time.Second)
	if session.Status != "ended" {
		var phases []store.RTCConnection
		if e := s.db.WithContext(ctx).Select("status,transport_status,join_deadline,activation_deadline,recovery_deadline").Where("session_id = ? AND status <> 'left'", session.ID).Find(&phases).Error; e != nil {
			return e
		}
		if session.Deadline != nil && session.Deadline.Before(readDeadline) {
			readDeadline = *session.Deadline
		}
		for _, c := range phases {
			if _, d := Phase(c); d != nil && d.Before(readDeadline) {
				readDeadline = *d
			}
		}
	}
	rpcCtx, cancel := context.WithDeadline(ctx, readDeadline)
	remote, e := s.rooms.Inspect(rpcCtx, room.Name)
	cancel()
	if e == nil || errors.Is(e, ErrRoomMissing) {
		if err := s.db.WithContext(ctx).Model(&store.RTCRoom{}).Where("id = ?", room.ID).Update("last_reconciled_at", time.Now().UTC()).Error; err != nil {
			return err
		}
	}

	if e != nil && !errors.Is(e, ErrRoomMissing) {
		return e
	}
	if session.Status == "ended" {
		if room.Operation == "create" && !errors.Is(e, ErrRoomMissing) {
			if err := s.db.WithContext(ctx).Model(&store.RTCRoom{}).Where("id = ?", id).Updates(map[string]any{"operation": "", "operation_started_at": nil}).Error; err != nil {
				return err
			}
			room.Operation = ""
		}
		// Delete even after a missing-room query: a timed-out create may complete late.
		rpcCtx, cancel = context.WithTimeout(ctx, 2*time.Second)
		e = s.rooms.Delete(rpcCtx, room.Name)
		cancel()
		if e != nil {
			return e
		}
		rpcCtx, cancel = context.WithTimeout(ctx, time.Second)
		_, e = s.rooms.Inspect(rpcCtx, room.Name)
		cancel()
		if !errors.Is(e, ErrRoomMissing) {
			if e != nil {
				return e
			}
			return nil
		}
		return s.transaction(ctx, func(tx *gorm.DB) error {
			// An unresolved create can still materialize after a successful delete.
			if room.Operation == "create" {
				return nil
			}
			// Do not release until all original in-flight admission attempts have expired.
			var n int64
			if e := tx.Model(&store.RTCConnection{}).Where("session_id = ? AND admission_deadline > ?", session.ID, time.Now().UTC()).Count(&n).Error; e != nil {
				return e
			}
			if n > 0 {
				return nil
			}
			if e := tx.Model(&store.RTCRoom{}).Where("id = ?", room.ID).Updates(map[string]any{"status": "closed", "cleanup_status": "succeeded", "operation": "", "operation_started_at": nil}).Error; e != nil {
				return e
			}
			if e := tx.Model(&store.RTCConnection{}).Where("session_id = ?", session.ID).Updates(map[string]any{"cleanup_status": "succeeded", "transport_status": "closed", "credential": nil, "cleaned_at": time.Now().UTC(), "permission_pending_since": nil}).Error; e != nil {
				return e
			}
			return tx.Where("session_id = ?", session.ID).Delete(&store.RTCUserLease{}).Error
		})
	}
	if room.Status == "preparing" {
		if errors.Is(e, ErrRoomMissing) {
			if e = s.db.WithContext(ctx).Model(&store.RTCRoom{}).Where("id = ?", id).Updates(map[string]any{"operation": "create", "operation_started_at": time.Now().UTC()}).Error; e != nil {
				return e
			}
			limit := 50
			if session.MediaMode == "video" {
				limit = 16
			}
			if session.Kind == "call" {
				limit = 2
			}
			rpcCtx, cancel = context.WithTimeout(ctx, 2*time.Second)
			remote.SID, e = s.rooms.Create(rpcCtx, room.Name, limit)
			cancel()
			if e != nil {
				return e
			}
		}
		return s.transaction(ctx, func(tx *gorm.DB) error {
			if e := tx.First(&session, "id = ?", session.ID).Error; e != nil {
				return e
			}
			if session.Status != "preparing" {
				return nil
			}
			if e := s.expire(tx, &session); e != nil {
				return e
			}
			if session.Status == "ended" {
				return nil
			}
			if e := tx.Model(&store.RTCRoom{}).Where("id = ?", room.ID).Updates(map[string]any{"sid": remote.SID, "status": "ready", "operation": "", "operation_started_at": nil}).Error; e != nil {
				return e
			}
			readyAt := time.Now().UTC()
			invitationDeadline := readyAt.Add(30 * time.Second)
			deadline := readyAt.Add(5 * time.Minute)
			session.Status = "open"
			if session.Kind == "call" {
				session.Status = "ringing"
				deadline = invitationDeadline
			}
			// Initial invitations become deliverable only now. Give both calls
			// and meetings a full ringing window, once per room preparation.
			if e := tx.Model(&store.RTCInvitation{}).Where("session_id = ? AND status = 'pending'", session.ID).Update("expires_at", invitationDeadline).Error; e != nil {
				return e
			}
			session.Deadline = &deadline
			return emit(tx, &session, "rtc.invitation.created")
		})
	}
	if errors.Is(e, ErrRoomMissing) || remote.SID != room.SID {
		return s.transaction(ctx, func(tx *gorm.DB) error {
			if e := tx.First(&session, "id = ?", session.ID).Error; e != nil {
				return e
			}
			return finish(tx, &session, "service_unavailable")
		})
	}
	var cs []store.RTCConnection
	if e := s.db.WithContext(ctx).Where("session_id = ?", session.ID).Find(&cs).Error; e != nil {
		return e
	}
	known := map[string]store.RTCConnection{}
	for _, c := range cs {
		known[c.Identity] = c
	}
	var participants []store.RTCParticipant
	if e := s.db.WithContext(ctx).Where("session_id = ?", session.ID).Find(&participants).Error; e != nil {
		return e
	}
	byUser := make(map[string]store.RTCParticipant, len(participants))
	for _, p := range participants {
		byUser[p.UserID] = p
	}
	for _, p := range remote.Participants {
		c, ok := known[p.Identity]
		if !ok || c.Status == "left" {
			rpcCtx, cancel = context.WithTimeout(ctx, 2*time.Second)
			e = s.rooms.Remove(rpcCtx, room.Name, p.Identity)
			cancel()
			if e != nil {
				return e
			}
			continue
		}
		if c.SID != "" && c.SID != p.SID {
			if e = s.transaction(ctx, func(tx *gorm.DB) error { return retire(tx, &c, "identity_reused") }); e != nil {
				return e
			}
			continue
		}
		if !p.Active {
			continue
		}
		if member, found := byUser[c.UserID]; found && connectionSettled(session, c, member, p) {
			// This is an observation only: do not clear pending permissions, save
			// connection state, or grant authority from this potentially stale read.
			// Concurrent mutations retain their versions and wake the next pass.
			continue
		}
		if e = s.activate(ctx, room, c, p); e != nil {
			return e
		}
	}
	present := map[string]bool{}
	for _, p := range remote.Participants {
		present[p.Identity] = true
	}
	return s.transaction(ctx, func(tx *gorm.DB) error {
		if e := tx.First(&session, "id = ?", session.ID).Error; e != nil {
			return e
		}
		if session.Status == "ended" {
			return nil
		}
		changed := false
		var current []store.RTCConnection
		if e := tx.Where("session_id = ?", session.ID).Order("allocated_at ASC, id ASC").Find(&current).Error; e != nil {
			return e
		}
		for _, c := range current {
			if c.Status == "left" && !present[c.Identity] && c.CleanupStatus != "succeeded" && (c.AdmissionDeadline == nil || !c.AdmissionDeadline.After(time.Now().UTC())) {
				c.CleanupStatus = "succeeded"
				c.PermissionPendingSince = nil
				now := time.Now().UTC()
				c.CleanedAt = &now
				c.TransportStatus = "closed"
				if e := tx.Save(&c).Error; e != nil {
					return e
				}
				if e := tx.Where("user_id = ? AND connection_id = ?", c.UserID, c.ID).Delete(&store.RTCUserLease{}).Error; e != nil {
					return e
				}
				changed = true
			} else if c.Status == "connected" && !present[c.Identity] {
				now := time.Now().UTC()
				d := now.Add(30 * time.Second)
				c.Status = "reconnecting"
				c.TransportStatus = "disconnected"
				if c.RecoveryDeadline == nil {
					c.RecoveryStartedAt = &now
					c.RecoveryDeadline = &d
				}
				if e := tx.Save(&c).Error; e != nil {
					return e
				}
				changed = true
			}
		}
		if session.Kind == "meeting" {
			online := 0
			var recovery *time.Time
			for _, c := range current {
				if c.Status == "connected" {
					online++
				}
				if c.Status != "left" && c.RecoveryDeadline != nil && (recovery == nil || c.RecoveryDeadline.After(*recovery)) {
					recovery = c.RecoveryDeadline
				}
			}
			if session.StartedAt != nil && online == 0 && session.Deadline == nil {
				d := time.Now().UTC().Add(60 * time.Second)
				if recovery != nil && recovery.After(d) {
					d = *recovery
				}
				session.Deadline = &d
				changed = true
			}
			// A departed host is replaced by a connected cohost, then a group admin.
			var host store.RTCParticipant
			if e := tx.First(&host, "session_id = ? AND role = 'host'", session.ID).Error; e == nil {
				activeHost := false
				for _, c := range current {
					if c.UserID == host.UserID && c.Status != "left" {
						activeHost = true
					}
				}
				if !activeHost {
					var successor *store.RTCParticipant
					for _, c := range current {
						if c.Status != "connected" {
							continue
						}
						var candidate store.RTCParticipant
						if e := tx.First(&candidate, "session_id = ? AND user_id = ?", session.ID, c.UserID).Error; e != nil {
							return e
						}
						if e := s.eligible(tx, session, c.UserID); e != nil {
							if status, _ := ErrorInfo(e); status >= 500 {
								return e
							}
							continue
						}
						if candidate.Role == "cohost" {
							successor = &candidate
							break
						}
						if successor == nil && s.manager(tx, session, c.UserID) {
							successor = &candidate
						}
					}
					if successor != nil {
						host.Role = "member"
						successor.Role = "host"
						if e := tx.Save(&host).Error; e != nil {
							return e
						}
						if e := tx.Save(successor).Error; e != nil {
							return e
						}
						changed = true
					}
				}
			} else if !errors.Is(e, gorm.ErrRecordNotFound) {
				return e
			}
		}
		if changed {
			return emit(tx, &session, "rtc.session.updated")
		}
		return nil
	})
}
func samePolicy(a, b MediaPolicy) bool {
	if a.CanPublish != b.CanPublish || a.CanPublishData != b.CanPublishData || a.CanSubscribe != b.CanSubscribe || len(a.Sources) != len(b.Sources) {
		return false
	}
	aa := append([]string{}, a.Sources...)
	bb := append([]string{}, b.Sources...)
	sort.Strings(aa)
	sort.Strings(bb)
	return strings.Join(aa, ",") == strings.Join(bb, ",")
}

func connectionSettled(session store.RTCSession, c store.RTCConnection, member store.RTCParticipant, remote RemoteParticipant) bool {
	if session.Status != "active" || session.Deadline != nil || member.Removed ||
		c.Status != "connected" || c.TransportStatus != "ready" || c.MediaAuthorizationStatus != "active" ||
		c.FirstReadyAt == nil || c.SID == "" || c.SID != remote.SID || !remote.Active ||
		c.AdmissionDeadline != nil || c.ActivationDeadline != nil || c.RecoveryDeadline != nil || c.RecoveryStartedAt != nil ||
		c.PermissionPendingSince != nil || len(c.Credential) > 0 ||
		c.PermissionVersion != member.PermissionVersion || c.AppliedPermissionVersion != member.PermissionVersion {
		return false
	}
	desired := Policy(session.MediaMode, member)
	return samePolicy(desired, remote.Policy) && AllowedPublishedSources(desired, remote.PublishedSources)
}
func (s *Service) activate(ctx context.Context, room store.RTCRoom, c store.RTCConnection, remote RemoteParticipant) error {
	var session store.RTCSession
	var desired MediaPolicy
	apply := false
	if e := s.transaction(ctx, func(tx *gorm.DB) error {
		if e := tx.First(&session, "id = ?", room.SessionID).Error; e != nil {
			return e
		}
		if e := tx.First(&c, "id = ?", c.ID).Error; e != nil {
			return e
		}
		if session.Status == "ended" || session.Status == "ringing" || c.Status == "left" {
			return nil
		}
		if e := s.expire(tx, &session); e != nil {
			return e
		}
		if e := tx.First(&c, "id = ?", c.ID).Error; e != nil {
			return e
		}
		if c.Status == "left" || session.Status == "ended" {
			return nil
		}
		if c.SID == "" {
			if c.AdmissionID == "" {
				return retire(tx, &c, "unadmitted")
			}
			if c.AdmissionDeadline == nil || !c.AdmissionDeadline.After(time.Now().UTC()) {
				return retire(tx, &c, "join_expired")
			}
			c.SID = remote.SID
			c.Credential = nil
		}
		if c.SID != remote.SID {
			return retire(tx, &c, "identity_reused")
		}
		transportChanged := c.TransportStatus != "ready"
		c.TransportStatus = "ready"
		if c.ActivationDeadline == nil && c.MediaAuthorizationStatus != "active" {
			d := time.Now().UTC().Add(10 * time.Second)
			if c.JoinDeadline.Before(d) {
				d = c.JoinDeadline
			}
			if c.RecoveryDeadline != nil && c.RecoveryDeadline.Before(d) {
				d = *c.RecoveryDeadline
			}
			c.ActivationDeadline = &d
		}
		var p store.RTCParticipant
		if e := tx.First(&p, "session_id = ? AND user_id = ?", session.ID, c.UserID).Error; e != nil {
			return e
		}
		desired = Policy(session.MediaMode, p)
		if c.AppliedPermissionVersion == p.PermissionVersion && samePolicy(desired, remote.Policy) && AllowedPublishedSources(desired, remote.PublishedSources) {
			wasConnected := c.Status == "connected"
			c.Status = "connected"
			if c.FirstReadyAt == nil {
				now := time.Now().UTC()
				c.FirstReadyAt = &now
			}
			c.AdmissionDeadline = nil
			c.MediaAuthorizationStatus = "active"
			c.PermissionPendingSince = nil
			c.ActivationDeadline = nil
			c.RecoveryStartedAt = nil
			c.RecoveryDeadline = nil
			if e := tx.Save(&c).Error; e != nil {
				return e
			}
			if e := tx.Model(&store.RTCUserLease{}).Where("user_id = ? AND connection_id = ?", c.UserID, c.ID).Update("status", "active").Error; e != nil {
				return e
			}
			if !wasConnected {
				if session.Kind == "meeting" {
					if session.StartedAt == nil {
						now := time.Now().UTC()
						session.StartedAt = &now
					}
					session.Status = "active"
					session.Deadline = nil
				} else {
					var n int64
					if e := tx.Model(&store.RTCConnection{}).Where("session_id = ? AND status = 'connected' AND media_authorization_status = 'active'", session.ID).Count(&n).Error; e != nil {
						return e
					}
					if n == 2 {
						if session.StartedAt == nil {
							now := time.Now().UTC()
							session.StartedAt = &now
						}
						session.Status = "active"
						session.Deadline = nil
					}
				}
				return emit(tx, &session, "rtc.connection.updated")
			}
			return nil
		}
		// Permission changes on existing members must converge before any new
		// media activation in this room. Cleanup and the pending update continue.
		if c.Status != "connected" {
			frozen, err := s.activationFrozen(tx, room.ID)
			if err != nil {
				return err
			}
			if frozen {
				if err := tx.Save(&c).Error; err != nil {
					return err
				}
				if transportChanged {
					return emit(tx, &session, "rtc.connection.updated")
				}
				return nil
			}
		}
		// Recheck every authority immediately before recording a grant operation.
		if e := s.eligible(tx, session, c.UserID); e != nil {
			return retire(tx, &c, "permission_revoked")
		}
		if e := s.loginValid(tx, c); e != nil {
			return retire(tx, &c, "permission_revoked")
		}
		if e := tx.Save(&c).Error; e != nil {
			return e
		}
		if e := tx.Model(&store.RTCRoom{}).Where("id = ?", room.ID).Updates(map[string]any{"operation": "grant:" + c.ID, "operation_started_at": time.Now().UTC()}).Error; e != nil {
			return e
		}
		apply = true
		return emit(tx, &session, "rtc.connection.updated")
	}); e != nil {
		return e
	}
	if !apply {
		return nil
	}
	rpcCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	e := s.rooms.Update(rpcCtx, room.Name, c.Identity, desired)
	cancel()
	// Leave the grant marker after any uncertain result. The next pass revokes
	// this identity instead of issuing a second grant across a worker handoff.
	if e != nil {
		return e
	}
	return s.transaction(ctx, func(tx *gorm.DB) error {
		var latest store.RTCConnection
		if e := tx.First(&latest, "id = ?", c.ID).Error; e != nil {
			return e
		}
		if latest.Status != "left" && latest.PermissionVersion == desired.PermissionVersion {
			latest.AppliedPermissionVersion = desired.PermissionVersion
			if e := tx.Save(&latest).Error; e != nil {
				return e
			}
		}
		return tx.Model(&store.RTCRoom{}).Where("id = ? AND operation = ?", room.ID, "grant:"+c.ID).Updates(map[string]any{"operation": "", "operation_started_at": nil, "next_attempt_at": time.Now().UTC()}).Error
	})
}
