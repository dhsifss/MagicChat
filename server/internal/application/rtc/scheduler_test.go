package rtc

import (
	"app/internal/store"
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestSchedulingPriorityAndDeadlines(t *testing.T) {
	s, _, actors, cid := setup(t, "group")
	now := time.Now().UTC()
	add := func(name, status string, deadline time.Time) store.RTCRoom {
		id := uuid.NewString()
		must(t, s.db.Create(&store.RTCSession{ID: id, ConversationID: cid, Kind: "meeting", MediaMode: "audio", CreatedBy: actors[0].UserID, Status: "active", CreatedAt: now, Deadline: &deadline}).Error)
		r := store.RTCRoom{ID: uuid.NewString(), SessionID: id, Name: name, Status: status, CleanupStatus: "none", NextAttemptAt: now.Add(-time.Second)}
		must(t, s.db.Create(&r).Error)
		return r
	}
	// Each room belongs to its own group on PostgreSQL (one active meeting/group).
	makeGroup := func() {
		cid = uuid.NewString()
		must(t, s.db.Create(&store.Conversation{ID: cid, Kind: "group", Status: "active", CreatedByUserID: actors[0].UserID, PostingPolicy: "open"}).Error)
	}
	stable := add("stable", "ready", now.Add(time.Hour))
	makeGroup()
	joining := add("joining", "ready", now.Add(time.Minute))
	makeGroup()
	recovering := add("recovering", "ready", now.Add(20*time.Second))
	makeGroup()
	revoked := add("revoked", "ready", now.Add(time.Hour))
	makeGroup()
	draining := add("draining", "draining", now.Add(10*time.Second))
	for i, r := range []store.RTCRoom{joining, recovering, revoked} {
		phase := []string{"joining", "reconnecting", "connected"}[i]
		c := store.RTCConnection{ID: uuid.NewString(), SessionID: r.SessionID, RoomID: r.ID, UserID: actors[0].UserID, LoginSessionID: actors[0].LoginSessionID, DeviceID: "d", Identity: uuid.NewString(), Generation: 1, Status: phase, TransportStatus: "pending", MediaAuthorizationStatus: "pending", AllocatedAt: now, JoinDeadline: now.Add(time.Minute), CredentialExpiresAt: now.Add(time.Minute), CleanupStatus: "none", PermissionVersion: 1, AppliedPermissionVersion: 1}
		if phase == "reconnecting" {
			d := now.Add(20 * time.Second)
			c.RecoveryDeadline = &d
		}
		if phase == "connected" {
			c.PermissionVersion = 2
		}
		must(t, s.db.Create(&c).Error)
	}
	rooms, err := s.dueRooms(context.Background(), nil, 10)
	must(t, err)
	want := []string{draining.ID, revoked.ID, recovering.ID, joining.ID, stable.ID}
	if len(rooms) != len(want) {
		t.Fatalf("got %d rooms", len(rooms))
	}
	for i, r := range rooms {
		if r.ID != want[i] {
			t.Fatalf("priority %d: got %s, want %s", i, r.Name, want[i])
		}
	}
	rooms, err = s.dueRooms(context.Background(), []string{draining.ID, stable.ID}, 2)
	must(t, err)
	if len(rooms) != 2 || rooms[0].ID != revoked.ID || rooms[1].ID != recovering.ID {
		t.Fatal("exclusion or batch limit failed")
	}
}

type slowInspections struct {
	RoomProvider
	blocked string
	entered chan string
	release chan struct{}
	active  atomic.Int32
	peak    atomic.Int32
	calls   atomic.Int32
	once    sync.Once
}

func (p *slowInspections) Inspect(ctx context.Context, name string) (RemoteRoom, error) {
	p.calls.Add(1)
	n := p.active.Add(1)
	defer p.active.Add(-1)
	for old := p.peak.Load(); n > old; old = p.peak.Load() {
		if p.peak.CompareAndSwap(old, n) {
			break
		}
	}
	select {
	case p.entered <- name:
	default:
	}
	if name == p.blocked {
		select {
		case <-p.release:
		case <-ctx.Done():
			return RemoteRoom{}, ctx.Err()
		}
	}
	return p.RoomProvider.Inspect(ctx, name)
}

func TestPostgresRoomQueryOwnershipAcrossReplicas(t *testing.T) {
	s, f, actors, cid := setup(t, "group")
	if s.db.Dialector.Name() != "postgres" {
		t.Skip("requires PostgreSQL advisory locks")
	}
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	connectMember(t, s, f, actors[0], v.ID)
	var room store.RTCRoom
	must(t, s.db.First(&room, "session_id = ?", v.ID).Error)
	slow := &slowInspections{RoomProvider: f, blocked: room.Name, entered: make(chan string, 10), release: make(chan struct{})}
	s.rooms = slow
	peer, err := New(s.db, s.cfg, slow, s.direct)
	must(t, err)
	must(t, s.db.Model(&room).Update("next_attempt_at", time.Now().UTC().Add(-time.Second)).Error)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- s.processRoom(ctx, room.ID) }()
	t.Cleanup(func() { cancel(); slow.once.Do(func() { close(slow.release) }) })
	select {
	case <-slow.entered:
	case <-time.After(time.Second):
		t.Fatal("first replica did not inspect")
	}
	check, stop := context.WithTimeout(ctx, 300*time.Millisecond)
	must(t, peer.processRoom(check, room.ID))
	stop()
	if slow.calls.Load() != 1 {
		t.Fatal("two replicas inspected the same room concurrently")
	}
	slow.once.Do(func() { close(slow.release) })
	must(t, <-done)
	must(t, peer.processRoom(ctx, room.ID))
	if slow.calls.Load() != 1 {
		t.Fatal("stale scheduling snapshot repeated a completed inspection")
	}
}

func TestPostgresRejectsWorkersExhaustingDatabasePool(t *testing.T) {
	s, f, _, _ := setup(t, "group")
	if s.db.Dialector.Name() != "postgres" {
		t.Skip("requires PostgreSQL lock connections")
	}
	db, err := s.db.DB()
	must(t, err)
	cfg := s.cfg
	cfg.ReconcileWorkers = db.Stats().MaxOpenConnections
	if _, err := New(s.db, cfg, f, s.direct); err == nil {
		t.Fatal("workers can consume every database connection while holding room locks")
	}
}

func TestExpiryClearsMicrophonePromptWithoutMediaRPC(t *testing.T) {
	s, _, actors, v := microphoneFixture(t)
	p := requestMic(t, s, actors, v.ID)
	past := time.Now().UTC().Add(-time.Second)
	must(t, s.db.Model(&p).Update("microphone_request_expires_at", past).Error)
	must(t, s.db.Model(&store.RTCRoom{}).Where("session_id = ?", v.ID).Update("next_attempt_at", time.Now().UTC().Add(30*time.Second)).Error)
	s.rooms = failingInspection{RoomProvider: s.rooms, err: errors.New("offline")}
	must(t, s.expireDue(context.Background(), time.Now().UTC()))
	var current store.RTCParticipant
	must(t, s.db.First(&current, "session_id = ? AND user_id = ?", p.SessionID, p.UserID).Error)
	if current.MicrophoneRequestID != "" || current.MicrophoneRequestExpiresAt != nil || current.PermissionVersion != p.PermissionVersion {
		t.Fatal("deadline did not expire prompt independently")
	}
}

func TestSchedulerDoesNotBlockUrgentWorkOrDeadlines(t *testing.T) {
	s, f, actors, cid := setup(t, "group")
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	connectMember(t, s, f, actors[0], v.ID)
	var room store.RTCRoom
	must(t, s.db.First(&room, "session_id = ?", v.ID).Error)
	slow := &slowInspections{RoomProvider: f, blocked: room.Name, entered: make(chan string, 20), release: make(chan struct{})}
	s.rooms = slow
	s.cfg.ReconcileWorkers = 2
	must(t, s.db.Model(&room).Update("next_attempt_at", time.Now().UTC().Add(-time.Second)).Error)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); s.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		slow.once.Do(func() { close(slow.release) })
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Error("scheduler did not stop")
		}
	})
	select {
	case <-slow.entered:
	case <-time.After(time.Second):
		t.Fatal("stable inspection did not start")
	}
	// A new group and reserved account create work after the slow poll starts.
	otherCID := uuid.NewString()
	must(t, s.db.Create(&store.Conversation{ID: otherCID, Kind: "group", Status: "active", PostingPolicy: "open", CreatedByUserID: actors[1].UserID}).Error)
	must(t, s.db.Create(&store.ConversationMember{ConversationID: otherCID, MemberType: "user", MemberID: actors[1].UserID, Role: "owner"}).Error)
	other := create(t, s, actors[1], otherCID, "audio")
	select {
	case <-slow.entered:
	case <-time.After(700 * time.Millisecond):
		t.Fatal("urgent room waited for stable RPC")
	}
	// Deadline conversion is independent even if media queries cannot complete.
	past := time.Now().UTC().Add(-time.Second)
	must(t, s.db.Model(&store.RTCSession{}).Where("id = ?", v.ID).Update("deadline", past).Error)
	limit := time.Now().UTC().Add(700 * time.Millisecond)
	for {
		var ended store.RTCSession
		must(t, s.db.First(&ended, "id = ?", v.ID).Error)
		if ended.Status == "ended" {
			break
		}
		if time.Now().After(limit) {
			t.Fatal("business deadline waited for media query")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if slow.peak.Load() > 2 {
		t.Fatalf("worker budget exceeded: %d", slow.peak.Load())
	}
	_ = other
}

type failingInspection struct {
	RoomProvider
	err error
}

func (p failingInspection) Inspect(context.Context, string) (RemoteRoom, error) {
	return RemoteRoom{}, p.err
}

func TestReconcileBackoffAndImmediateMutation(t *testing.T) {
	s, f, actors, cid := setup(t, "group")
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	s.rooms = failingInspection{RoomProvider: f, err: errors.New("offline")}
	var r store.RTCRoom
	must(t, s.db.First(&r, "session_id = ?", v.ID).Error)
	for i := 1; i <= 6; i++ {
		before := time.Now()
		if err := s.reconcile(context.Background(), r.ID); err == nil {
			t.Fatal("query succeeded unexpectedly")
		}
		must(t, s.db.First(&r, "id = ?", r.ID).Error)
		if r.ReconcileFailures != i || r.NextAttemptAt.Before(before.Add(retryDelayMinimum(i))) || r.NextAttemptAt.After(time.Now().UTC().Add(30*time.Second)) {
			t.Fatalf("invalid backoff: %+v", r)
		}
	}
	_, err := s.Mutate(context.Background(), actors[0], "end", v.ID, "", key(), Command{})
	must(t, err)
	must(t, s.db.First(&r, "id = ?", r.ID).Error)
	if r.NextAttemptAt.After(time.Now()) || r.ReconcileFailures != 0 {
		t.Fatal("termination did not override backoff")
	}
}
func retryDelayMinimum(failures int) time.Duration {
	return min(30*time.Second, time.Second*time.Duration(1<<min(failures-1, 5)))
}
