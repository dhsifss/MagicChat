package rtc

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"app/internal/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

func manualAdmissionGroup(t *testing.T, s *Service, admissions ...Admission) *admissionWatchGroup {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)
	g := &admissionWatchGroup{ctx: ctx, cancel: cancel, watches: make(map[*admissionWatch]struct{})}
	for _, a := range admissions {
		g.watches[&admissionWatch{ctx: ctx, value: a, invalid: make(chan struct{})}] = struct{}{}
	}
	s.admissionGroups = map[string]*admissionWatchGroup{"test": g}
	return g
}

func TestAdmissionWatchBatches100AndRechecksRevocation(t *testing.T) {
	s, _, c, a := monitorAdmission(t, "group")
	var user store.User
	var login store.UserSession
	var session store.RTCSession
	must(t, s.db.First(&user, "id = ?", c.UserID).Error)
	must(t, s.db.First(&login, "id = ?", c.LoginSessionID).Error)
	must(t, s.db.First(&session, "id = ?", c.SessionID).Error)
	admissions := []Admission{a}
	for i := 1; i < 100; i++ {
		u, l, connection := user, login, c
		u.ID = uuid.NewString()
		u.Email = u.ID + "@test.invalid"
		u.Phone = nil
		l.ID, l.UserID = uuid.NewString(), u.ID
		l.TokenHash, l.RefreshTokenHash = hash([]byte(l.ID)), nil
		l.User = store.User{}
		connection.ID, connection.UserID, connection.LoginSessionID = uuid.NewString(), u.ID, l.ID
		connection.Identity, connection.SID = uuid.NewString(), uuid.NewString()
		must(t, s.db.Create(&u).Error)
		must(t, s.db.Create(&l).Error)
		must(t, s.db.Create(&store.ConversationMember{ConversationID: session.ConversationID, MemberType: "user", MemberID: u.ID, Role: "member", JoinedAt: time.Now().UTC()}).Error)
		must(t, s.db.Create(&connection).Error)
		admissions = append(admissions, Admission{ConnectionID: connection.ID, SessionID: c.SessionID, Deadline: a.Deadline})
	}
	g := manualAdmissionGroup(t, s, admissions...)
	queries := 0
	const name = "admission-batch-count"
	must(t, s.db.Callback().Query().Before("gorm:query").Register(name, func(*gorm.DB) { queries++ }))
	t.Cleanup(func() { _ = s.db.Callback().Query().Remove(name) })
	s.checkAdmissionWatchGroup("test", g)
	if queries != 1 || len(g.watches) != 100 {
		t.Fatalf("first batch: %d queries, %d watchers", queries, len(g.watches))
	}
	var revoked *admissionWatch
	for w := range g.watches {
		if w.value.ConnectionID == c.ID {
			revoked = w
		}
	}
	must(t, s.db.Model(&store.User{}).Where("id = ?", c.UserID).Update("status", "disabled").Error)
	queries = 0
	s.checkAdmissionWatchGroup("test", g)
	if queries != 1 || len(g.watches) != 99 {
		t.Fatalf("revocation batch: %d queries, %d watchers", queries, len(g.watches))
	}
	select {
	case <-revoked.invalid:
	default:
		t.Fatal("disabled account kept signaling authority")
	}
}

func TestAdmissionWatchDatabaseFailureClosesAll(t *testing.T) {
	s, _, _, a := monitorAdmission(t, "group")
	g := manualAdmissionGroup(t, s, a, a)
	watches := make([]*admissionWatch, 0, 2)
	for w := range g.watches {
		watches = append(watches, w)
	}
	const name = "admission-db-failure"
	must(t, s.db.Callback().Query().Before("gorm:query").Register(name, func(tx *gorm.DB) { tx.AddError(errors.New("database unavailable")) }))
	t.Cleanup(func() { _ = s.db.Callback().Query().Remove(name) })
	s.checkAdmissionWatchGroup("test", g)
	for _, w := range watches {
		select {
		case <-w.invalid:
		default:
			t.Fatal("failed authority query left signaling open")
		}
	}
	if len(s.admissionGroups) != 0 {
		t.Fatal("empty group retained after failure")
	}
}

func TestAdmissionWatchKeepsPerSocketDeadline(t *testing.T) {
	s, _, c, a := monitorAdmission(t, "group")
	must(t, s.db.Model(&store.RTCConnection{}).Where("id = ?", c.ID).Update("sid", "").Error)
	valid := a
	valid.Deadline = time.Now().Add(time.Minute)
	g := manualAdmissionGroup(t, s, a, valid)
	var expired, current *admissionWatch
	for w := range g.watches {
		if w.value.Deadline.After(time.Now()) {
			current = w
		} else {
			expired = w
		}
	}
	s.checkAdmissionWatchGroup("test", g)
	select {
	case <-expired.invalid:
	default:
		t.Fatal("expired admission remained open")
	}
	select {
	case <-current.invalid:
		t.Fatal("another socket's expired deadline invalidated the current admission")
	default:
	}
}

func TestAdmissionWatchLifecycleAndGroupReplacement(t *testing.T) {
	s, _, c, a := monitorAdmission(t, "group")
	a.SessionID = c.SessionID
	var queries atomic.Int64
	const name = "admission-lifecycle-count"
	must(t, s.db.Callback().Query().Before("gorm:query").Register(name, func(*gorm.DB) { queries.Add(1) }))
	t.Cleanup(func() { _ = s.db.Callback().Query().Remove(name) })
	ctx, cancel := context.WithCancel(t.Context())
	invalid, stop := s.WatchAdmission(ctx, a)
	defer stop()
	deadline := time.Now().Add(3 * time.Second)
	for queries.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if queries.Load() == 0 {
		t.Fatal("monitor never checked authority")
	}
	cancel()
	stop()
	_, replacementStop := s.WatchAdmission(t.Context(), a)
	defer replacementStop()
	stop() // A repeated stop for the old group must not cancel its replacement.
	s.admissionMu.Lock()
	current := s.admissionGroups[c.SessionID]
	active := current != nil && current.ctx.Err() == nil && len(current.watches) == 1
	s.admissionMu.Unlock()
	if !active {
		t.Fatal("old stop removed replacement group")
	}
	select {
	case <-invalid:
		t.Fatal("caller cancellation was reported as revoked authority")
	default:
	}
	replacementStop()
	s.admissionMu.Lock()
	remaining := len(s.admissionGroups)
	s.admissionMu.Unlock()
	if remaining != 0 {
		t.Fatal("watchers remained after proxy exit")
	}
}
