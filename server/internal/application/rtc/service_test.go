package rtc

import (
	"app/internal/config"
	"app/internal/store"
	"context"
	"errors"
	"fmt"
	"github.com/glebarez/sqlite"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeRooms struct {
	mu               sync.Mutex
	rooms            map[string]RemoteRoom
	limits           map[string]int
	tokens           map[string][2]string
	creates, updates int
	removeErr        error
	updateErr        error
}

func (f *fakeRooms) Create(_ context.Context, name string, limit int) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.creates++
	if f.limits == nil {
		f.limits = map[string]int{}
	}
	f.limits[name] = limit
	if r, ok := f.rooms[name]; ok {
		return r.SID, nil
	}
	f.rooms[name] = RemoteRoom{SID: uuid.NewString()}
	return f.rooms[name].SID, nil
}
func (f *fakeRooms) Inspect(_ context.Context, name string) (RemoteRoom, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.rooms[name]
	if !ok {
		return r, ErrRoomMissing
	}
	r.Participants = append([]RemoteParticipant{}, r.Participants...)
	return r, nil
}
func (f *fakeRooms) Delete(_ context.Context, name string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.removeErr != nil {
		return f.removeErr
	}
	delete(f.rooms, name)
	return nil
}
func (f *fakeRooms) Remove(_ context.Context, name, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.removeErr != nil {
		return f.removeErr
	}
	r := f.rooms[name]
	v := []RemoteParticipant{}
	for _, p := range r.Participants {
		if p.Identity != id {
			v = append(v, p)
		}
	}
	r.Participants = v
	f.rooms[name] = r
	return nil
}
func (f *fakeRooms) Update(_ context.Context, name, id string, p MediaPolicy) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.updates++
	if f.updateErr != nil {
		return f.updateErr
	}
	r := f.rooms[name]
	for i := range r.Participants {
		if r.Participants[i].Identity == id {
			r.Participants[i].Policy = p
		}
	}
	f.rooms[name] = r
	return nil
}
func (f *fakeRooms) Token(room, id string, _ time.Time) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	token := uuid.NewString()
	f.tokens[token] = [2]string{id, room}
	return token, nil
}
func (f *fakeRooms) Verify(token string) (string, string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.tokens[token]
	if !ok {
		return "", "", errors.New("invalid")
	}
	return v[0], v[1], nil
}
func setup(t *testing.T, kind string) (*Service, *fakeRooms, []Actor, string) {
	t.Helper()
	var db *gorm.DB
	var e error
	if dsn := os.Getenv("POSTGRES_TEST_DSN"); dsn != "" {
		base, err := store.OpenPostgres(dsn)
		must(t, err)
		schema := "rtc_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
		must(t, base.Exec("CREATE SCHEMA "+schema).Error)
		parsed, err := url.Parse(dsn)
		must(t, err)
		query := parsed.Query()
		query.Set("search_path", schema)
		parsed.RawQuery = query.Encode()
		db, e = store.OpenPostgres(parsed.String())
		must(t, e)
		must(t, store.RunGooseMigrations(db, "postgres", "../../../migrations"))
		t.Cleanup(func() { _ = base.Exec("DROP SCHEMA " + schema + " CASCADE").Error; sql, _ := base.DB(); sql.Close() })
	} else {
		db, e = gorm.Open(sqlite.Open("file:"+uuid.NewString()+"?mode=memory&cache=shared"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	}
	if e != nil {
		t.Fatal(e)
	}
	if db.Dialector.Name() != "postgres" {
		if e = db.AutoMigrate(&store.User{}, &store.UserSession{}, &store.Conversation{}, &store.ConversationMember{}, &store.UserBlock{}, &store.UserFriendship{}, &store.RTCSession{}, &store.RTCTarget{}, &store.RTCRoom{}, &store.RTCParticipant{}, &store.RTCConnection{}, &store.RTCInvitation{}, &store.RTCUserLease{}, &store.RTCIdempotency{}, &store.RTCRequestPermit{}, &store.RTCOutbox{}, &store.RTCNotification{}, &store.RTCNotificationDelivery{}, &store.RTCPreference{}, &store.RTCDevicePreference{}, &store.Message{}); e != nil {
			t.Fatal(e)
		}
	}
	sqlDB, _ := db.DB()
	if db.Dialector.Name() != "postgres" {
		sqlDB.SetMaxOpenConns(1)
	}
	t.Cleanup(func() { sqlDB.Close() })
	f := &fakeRooms{rooms: map[string]RemoteRoom{}, tokens: map[string][2]string{}}
	s, e := New(db, config.RTCConfig{Enabled: true, CredentialKey: make([]byte, 32), CapacityVerified: true, MaxRooms: 1000, MaxSeats: 50000, MaxAdmissions: 1000, MaxInvitations: 1000, MaxNotificationDeliveries: 1000}, f, nil)
	if e != nil {
		t.Fatal(e)
	}
	actors := []Actor{}
	cid := uuid.NewString()
	now := time.Now().UTC()
	for i := 0; i < 4; i++ {
		a := Actor{UserID: uuid.NewString(), LoginSessionID: uuid.NewString(), DeviceID: fmt.Sprint("device", i)}
		actors = append(actors, a)
		must(t, db.Create(&store.User{ID: a.UserID, Email: a.UserID + "@test.invalid", Name: "User", Status: "active"}).Error)
		must(t, db.Create(&store.UserSession{ID: a.LoginSessionID, UserID: a.UserID, TokenHash: a.UserID, ExpiresAt: now.Add(time.Hour)}).Error)
	}
	must(t, db.Create(&store.Conversation{ID: cid, Kind: kind, Name: "test", Status: "active", PostingPolicy: "open", CreatedByUserID: actors[0].UserID}).Error)
	n := 4
	if kind == "direct" {
		n = 2
	}
	for i, a := range actors[:n] {
		role := "member"
		if i == 0 {
			role = "owner"
		}
		must(t, db.Create(&store.ConversationMember{ConversationID: cid, MemberType: "user", MemberID: a.UserID, Role: role}).Error)
	}
	return s, f, actors, cid
}
func must(t *testing.T, e error) {
	t.Helper()
	if e != nil {
		t.Fatal(e)
	}
}
func key() string { return uuid.Must(uuid.NewV7()).String() }
func create(t *testing.T, s *Service, a Actor, cid, mode string) Snapshot {
	t.Helper()
	v, e := s.Mutate(context.Background(), a, "create", "", "", key(), Command{ConversationID: cid, MediaMode: mode})
	must(t, e)
	return v.(Snapshot)
}
func reconcile(t *testing.T, s *Service, id string) {
	t.Helper()
	var room store.RTCRoom
	must(t, s.db.First(&room, "session_id = ?", id).Error)
	must(t, s.reconcile(context.Background(), room.ID))
}
func join(t *testing.T, s *Service, a Actor, id string) RTCJoinResultAlias {
	t.Helper()
	v, e := s.Mutate(context.Background(), a, "join", id, "", key(), Command{})
	must(t, e)
	return v.(JoinResult)
}

type RTCJoinResultAlias = JoinResult

func TestMeetingHostSuccession(t *testing.T) {
	for _, tc := range []struct {
		name                string
		admin, cohostOnline bool
		recovery            bool
		want                int
	}{
		{name: "cohost_before_earlier_admin", admin: true, cohostOnline: true, want: 2},
		{name: "admin_when_cohost_not_connected", admin: true, want: 1},
		{name: "ordinary_members_keep_meeting_without_successor", want: 0},
		{name: "recovery_preserves_host_until_deadline", admin: true, cohostOnline: true, recovery: true, want: 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, f, actors, cid := setup(t, "group")
			ctx := context.Background()
			v := create(t, s, actors[0], cid, "audio")
			reconcile(t, s, v.ID)
			var room store.RTCRoom
			must(t, s.db.First(&room, "session_id = ?", v.ID).Error)
			connect := func(a Actor) store.RTCConnection {
				t.Helper()
				j := join(t, s, a, v.ID)
				_, err := s.Admit(ctx, j.Token, "", false, false)
				must(t, err)
				var c store.RTCConnection
				must(t, s.db.First(&c, "id = ?", j.ConnectionID).Error)
				f.mu.Lock()
				r := f.rooms[room.Name]
				r.Participants = append(r.Participants, RemoteParticipant{Identity: c.Identity, SID: uuid.NewString(), Active: true})
				f.rooms[room.Name] = r
				f.mu.Unlock()
				reconcile(t, s, v.ID)
				reconcile(t, s, v.ID)
				return c
			}
			host := connect(actors[0])
			if tc.admin {
				must(t, s.db.Model(&store.ConversationMember{}).Where("conversation_id = ? AND member_id = ?", cid, actors[1].UserID).Update("role", "admin").Error)
			}
			connect(actors[1])
			if tc.cohostOnline {
				connect(actors[2])
			} else {
				join(t, s, actors[2], v.ID)
			}
			before, err := s.Snapshot(ctx, actors[0], v.ID)
			must(t, err)
			role := "cohost"
			_, err = s.Mutate(ctx, actors[0], "participant", v.ID, actors[2].UserID, key(), Command{ExpectedVersion: before.Version, Role: &role})
			must(t, err)
			if tc.recovery {
				must(t, f.Remove(ctx, room.Name, host.Identity))
				reconcile(t, s, v.ID)
				var p store.RTCParticipant
				must(t, s.db.First(&p, "session_id = ? AND role = 'host'", v.ID).Error)
				if p.UserID != actors[0].UserID {
					t.Fatal("host replaced before recovery deadline")
				}
				past := time.Now().UTC().Add(-time.Second)
				must(t, s.db.Model(&store.RTCConnection{}).Where("id = ?", host.ID).Update("recovery_deadline", past).Error)
			} else {
				_, err = s.Mutate(ctx, actors[0], "leave", v.ID, "", key(), Command{})
				must(t, err)
			}
			reconcile(t, s, v.ID)
			after, err := s.Snapshot(ctx, actors[1], v.ID)
			must(t, err)
			if after.Status != "active" {
				t.Fatalf("meeting stopped after host left: %s", after.Status)
			}
			hosts := 0
			for _, p := range after.Participants {
				if p.Role == "host" {
					hosts++
					if p.UserID != actors[tc.want].UserID {
						t.Fatalf("wrong successor: %s, wanted %s", p.UserID, actors[tc.want].UserID)
					}
				}
			}
			if hosts != 1 || after.Version <= before.Version {
				t.Fatalf("host succession was not published: hosts=%d version=%d", hosts, after.Version)
			}
		})
	}
}

func TestCreateIdempotencyAndOldKeys(t *testing.T) {
	s, f, a, cid := setup(t, "group")
	ctx := context.Background()
	k := key()
	cmd := Command{ConversationID: cid, MediaMode: "audio"}
	v, e := s.Mutate(ctx, a[0], "create", "", "", k, cmd)
	must(t, e)
	v2, e := s.Mutate(ctx, a[0], "create", "", "", k, cmd)
	must(t, e)
	if v.(Snapshot).ID != v2.(Snapshot).ID {
		t.Fatal("duplicate session")
	}
	cmd.MediaMode = "video"
	_, e = s.Mutate(ctx, a[0], "create", "", "", k, cmd)
	if _, code := ErrorInfo(e); code != "idempotency_conflict" {
		t.Fatal(e)
	}
	reconcile(t, s, v.(Snapshot).ID)
	if f.creates != 1 {
		t.Fatal("duplicate room")
	}
	old := uuid.Must(uuid.NewV7())
	b := old[:]
	ms := time.Now().Add(-6 * time.Minute).UnixMilli()
	for i := 5; i >= 0; i-- {
		b[i] = byte(ms)
		ms >>= 8
	}
	_, e = s.Mutate(ctx, a[1], "create", "", "", old.String(), cmd)
	if _, code := ErrorInfo(e); code != "request_expired" {
		t.Fatal(e)
	}
}
func TestDirectVideoCallRequiresAcceptance(t *testing.T) {
	s, _, actors, conversationID := setup(t, "direct")
	ctx := context.Background()
	created := create(t, s, actors[0], conversationID, "video")
	if created.Kind != "call" || created.MediaMode != "video" {
		t.Fatalf("unexpected video call: %+v", created.RTCSession)
	}
	reconcile(t, s, created.ID)
	_, err := s.Mutate(ctx, actors[0], "join", created.ID, "", key(), Command{})
	if _, code := ErrorInfo(err); code != "not_ready" {
		t.Fatalf("join before acceptance: %v", err)
	}
	callee, err := s.Snapshot(ctx, actors[1], created.ID)
	must(t, err)
	if len(callee.Invitations) != 1 || callee.Invitations[0].Status != "pending" {
		t.Fatal("video call must ring the selected user")
	}
	_, err = s.Mutate(ctx, actors[1], "accept", callee.Invitations[0].ID, "", key(), Command{})
	must(t, err)
	var connections int64
	must(t, s.db.Model(&store.RTCConnection{}).Count(&connections).Error)
	if connections != 0 {
		t.Fatal("acceptance must not issue media credentials")
	}
	for _, actor := range actors[:2] {
		result := join(t, s, actor, created.ID)
		if result.Token == "" || !AllowedPublishedSources(result.MediaPolicy, []string{"camera", "microphone"}) {
			t.Fatal("accepted video call must allow both participants to publish camera and audio")
		}
	}
	var message store.Message
	must(t, s.db.Where("conversation_id = ?", conversationID).Order("seq DESC").First(&message).Error)
	if !strings.Contains(message.Summary, "视频通话") {
		t.Fatalf("incorrect call label: %s", message.Summary)
	}
}

func TestMeetingCreateInitialInvitationsAreAtomicAndIdempotent(t *testing.T) {
	s, _, actors, conversationID := setup(t, "group")
	ctx := context.Background()
	command := Command{ConversationID: conversationID, MediaMode: "video", UserIDs: []string{actors[1].UserID, actors[2].UserID, actors[1].UserID}}
	k := key()
	first, err := s.Mutate(ctx, actors[0], "create", "", "", k, command)
	must(t, err)
	second, err := s.Mutate(ctx, actors[0], "create", "", "", k, command)
	must(t, err)
	if first.(Snapshot).ID != second.(Snapshot).ID {
		t.Fatal("retry created another meeting")
	}
	var invitations int64
	must(t, s.db.Model(&store.RTCInvitation{}).Count(&invitations).Error)
	if invitations != 2 {
		t.Fatalf("got %d invitations", invitations)
	}
	var permits []store.RTCRequestPermit
	must(t, s.db.Where("category = ?", "invite").Find(&permits).Error)
	if len(permits) != 1 || permits[0].Cost != 2 {
		t.Fatalf("initial invitations must consume invite quota: %+v", permits)
	}
}

func TestMeetingCreateRejectsUnauthorizedInitialInviteWithoutPartialSession(t *testing.T) {
	s, _, actors, conversationID := setup(t, "direct")
	// Make the two-member conversation a group so the third user is an outsider.
	must(t, s.db.Model(&store.Conversation{}).Where("id = ?", conversationID).Update("kind", "group").Error)
	_, err := s.Mutate(context.Background(), actors[0], "create", "", "", key(), Command{ConversationID: conversationID, MediaMode: "audio", UserIDs: []string{actors[1].UserID, actors[2].UserID}})
	if _, code := ErrorInfo(err); code != "forbidden" {
		t.Fatalf("got %v", err)
	}
	for _, model := range []any{&store.RTCSession{}, &store.RTCTarget{}, &store.RTCRoom{}, &store.RTCInvitation{}, &store.RTCUserLease{}} {
		var count int64
		must(t, s.db.Model(model).Count(&count).Error)
		if count != 0 {
			t.Fatalf("partial state left for %T: %d", model, count)
		}
	}
}

func TestCallAcceptRaceAndNoPreacceptCredentials(t *testing.T) {
	s, _, a, cid := setup(t, "direct")
	v := create(t, s, a[0], cid, "audio")
	reconcile(t, s, v.ID)
	_, e := s.Mutate(context.Background(), a[0], "join", v.ID, "", key(), Command{})
	if _, code := ErrorInfo(e); code != "not_ready" {
		t.Fatal(e)
	}
	snap, e := s.Snapshot(context.Background(), a[1], v.ID)
	must(t, e)
	id := snap.Invitations[0].ID
	other := a[1]
	other.DeviceID = "other"
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for _, actor := range []Actor{a[1], other} {
		wg.Add(1)
		go func(actor Actor) {
			defer wg.Done()
			_, e := s.Mutate(context.Background(), actor, "accept", id, "", key(), Command{})
			errs <- e
		}(actor)
	}
	wg.Wait()
	close(errs)
	success := 0
	for e := range errs {
		if e == nil {
			success++
		}
	}
	if success != 1 {
		t.Fatalf("accepted %d devices", success)
	}
	var conn int64
	must(t, s.db.Model(&store.RTCConnection{}).Count(&conn).Error)
	if conn != 0 {
		t.Fatal("accept minted credentials")
	}
	// Even when neither device calls join, the original accept deadline ends it.
	must(t, s.db.Model(&store.RTCSession{}).Where("id = ?", v.ID).Update("deadline", time.Now().Add(-time.Second)).Error)
	reconcile(t, s, v.ID)
	snap, e = s.Snapshot(context.Background(), a[0], v.ID)
	must(t, e)
	if snap.Status != "ended" {
		t.Fatal(snap.Status)
	}
}
func TestCredentialRecoveryAdmissionAndActivation(t *testing.T) {
	s, f, a, cid := setup(t, "group")
	ctx := context.Background()
	v := create(t, s, a[0], cid, "video")
	reconcile(t, s, v.ID)
	k := key()
	raw, e := s.Mutate(ctx, a[0], "join", v.ID, "", k, Command{})
	must(t, e)
	j := raw.(JoinResult)
	raw, e = s.Mutate(ctx, a[0], "join", v.ID, "", k, Command{})
	must(t, e)
	if raw.(JoinResult).Token != j.Token {
		t.Fatal("token changed")
	}
	admission, e := s.Admit(ctx, j.Token, "", false, false)
	must(t, e)
	_, e = s.Admit(ctx, j.Token, "", false, false)
	if _, code := ErrorInfo(e); code != "admission_in_progress" {
		t.Fatal(e)
	}
	var c store.RTCConnection
	must(t, s.db.First(&c, "id = ?", j.ConnectionID).Error)
	var room store.RTCRoom
	must(t, s.db.First(&room, "id = ?", j.RoomID).Error)
	f.mu.Lock()
	r := f.rooms[room.Name]
	r.Participants = []RemoteParticipant{{Identity: c.Identity, SID: "PA_one", Active: false}}
	f.rooms[room.Name] = r
	f.mu.Unlock()
	reconcile(t, s, v.ID)
	if f.updates != 0 {
		t.Fatal("JOINING transport activated")
	}
	f.mu.Lock()
	r = f.rooms[room.Name]
	r.Participants[0].Active = true
	f.rooms[room.Name] = r
	f.mu.Unlock()
	reconcile(t, s, v.ID)
	reconcile(t, s, v.ID)
	snap, e := s.Snapshot(ctx, a[0], v.ID)
	must(t, e)
	if snap.Connection.Phase != "connected" || snap.Status != "active" {
		t.Fatalf("%+v", snap.Connection)
	}
	raw, e = s.Mutate(ctx, a[0], "join", v.ID, "", k, Command{})
	must(t, e)
	if raw.(JoinResult).CredentialStatus != "reuse_connected" || raw.(JoinResult).Token != "" {
		t.Fatal("reissued initial credential")
	}
	must(t, s.db.First(&c, "id = ?", c.ID).Error)
	if len(c.Credential) != 0 {
		t.Fatal("credential not erased")
	}
	if !s.AdmissionValid(ctx, admission) {
		t.Fatal("healthy admission invalid")
	}
	_, e = s.Admit(ctx, j.Token, "", false, false)
	if _, code := ErrorInfo(e); code != "forbidden" {
		t.Fatal(e)
	}
}
func TestCleanupDoesNotReleaseOnFailedRemove(t *testing.T) {
	s, f, a, cid := setup(t, "group")
	v := create(t, s, a[0], cid, "audio")
	reconcile(t, s, v.ID)
	j := join(t, s, a[0], v.ID)
	_, e := s.Admit(context.Background(), j.Token, "", false, false)
	must(t, e)
	f.removeErr = errors.New("offline")
	_, e = s.Mutate(context.Background(), a[0], "end", v.ID, "", key(), Command{})
	must(t, e)
	var lease store.RTCUserLease
	must(t, s.db.First(&lease, "user_id = ?", a[0].UserID).Error)
	if lease.Status != "quarantined" {
		t.Fatal(lease)
	}
	var room store.RTCRoom
	must(t, s.db.First(&room, "session_id = ?", v.ID).Error)
	if e = s.reconcile(context.Background(), room.ID); e == nil {
		t.Fatal("expected failed media cleanup")
	}
	var n int64
	must(t, s.db.Model(&store.RTCUserLease{}).Count(&n).Error)
	if n != 1 {
		t.Fatal("released uncertain lease")
	}
	// Ended business frees the group slot independently from this user's lease.
	v2 := create(t, s, a[1], cid, "audio")
	if v2.ID == v.ID {
		t.Fatal("reused room")
	}
}
func TestPoliciesCombineSources(t *testing.T) {
	p := store.RTCParticipant{PermissionVersion: 2, MicrophoneBlocked: true}
	v := Policy("video", p)
	if len(v.Sources) != 3 {
		t.Fatal(v)
	}
	p.AudioBlocked = true
	v = Policy("video", p)
	if len(v.Sources) != 2 {
		t.Fatal(v)
	}
	p.MicrophoneBlocked = false
	v = Policy("video", p)
	if len(v.Sources) != 2 {
		t.Fatal(v)
	}
	v = Policy("audio", p)
	if len(v.Sources) != 0 {
		t.Fatal(v)
	}
	p.Removed = true
	v = Policy("video", p)
	if v.CanSubscribe || len(v.Sources) > 0 {
		t.Fatal(v)
	}
}
func TestSnapshotMembershipAndFixedMode(t *testing.T) {
	s, _, a, cid := setup(t, "group")
	v := create(t, s, a[0], cid, "audio")
	reconcile(t, s, v.ID)
	_, e := s.Mutate(context.Background(), a[1], "settings", v.ID, "", key(), Command{MediaMode: "video", ExpectedVersion: 2})
	if _, code := ErrorInfo(e); code != "forbidden" {
		t.Fatal(e)
	}
	_, e = s.Mutate(context.Background(), a[0], "settings", v.ID, "", key(), Command{MediaMode: "video", ExpectedVersion: 2})
	if _, code := ErrorInfo(e); code != "immutable_media_mode" {
		t.Fatal(e)
	}
	must(t, s.db.Model(&store.ConversationMember{}).Where("conversation_id = ? AND member_id = ?", cid, a[1].UserID).Update("left_at", time.Now()).Error)
	_, e = s.Snapshot(context.Background(), a[1], v.ID)
	if _, code := ErrorInfo(e); code != "forbidden" {
		t.Fatal(e)
	}
}

func TestRejoinPreservesRecoveryBudgetAndOldGeneration(t *testing.T) {
	s, _, a, cid := setup(t, "group")
	ctx := context.Background()
	v := create(t, s, a[0], cid, "audio")
	reconcile(t, s, v.ID)
	j := join(t, s, a[0], v.ID)
	var c store.RTCConnection
	must(t, s.db.First(&c, "id = ?", j.ConnectionID).Error)
	now := time.Now().UTC()
	c.Status = "connected"
	c.FirstReadyAt = &now
	c.SID = "PA_previous"
	c.TransportStatus = "ready"
	c.MediaAuthorizationStatus = "active"
	must(t, s.db.Save(&c).Error)
	k := key()
	cmd := Command{Intent: "rejoin", RoomID: j.RoomID, Generation: j.Generation}
	raw, e := s.Mutate(ctx, a[0], "join", v.ID, "", k, cmd)
	must(t, e)
	if raw.(JoinResult).CredentialStatus != "unavailable" {
		t.Fatal("activated before cleanup")
	}
	must(t, s.db.First(&c, "id = ?", c.ID).Error)
	if c.RecoveryDeadline == nil {
		t.Fatal("rejoin did not start recovery")
	}
	deadline := *c.RecoveryDeadline
	// Cleanup is confirmed by an authoritative absent-participant query.
	reconcile(t, s, v.ID)
	raw, e = s.Mutate(ctx, a[0], "join", v.ID, "", k, cmd)
	must(t, e)
	replacement := raw.(JoinResult)
	if replacement.ConnectionID == c.ID || replacement.Generation != c.Generation+1 {
		t.Fatal("no replacement")
	}
	var current store.RTCConnection
	must(t, s.db.First(&current, "id = ?", replacement.ConnectionID).Error)
	if current.RecoveryDeadline == nil || !current.RecoveryDeadline.Equal(deadline) {
		t.Fatal("extended recovery budget")
	}
	_, e = s.Mutate(ctx, a[0], "join", v.ID, "", key(), cmd)
	if _, code := ErrorInfo(e); code != "connection_superseded" {
		t.Fatal(e)
	}
}
func TestConcurrentLastMeetingSeat(t *testing.T) {
	for _, mode := range []string{"audio", "video"} {
		t.Run(mode, func(t *testing.T) {
			testConcurrentLastMeetingSeat(t, mode)
		})
	}
}

func testConcurrentLastMeetingSeat(t *testing.T, mode string) {
	s, f, actors, cid := setup(t, "group")
	ctx := context.Background()
	v := create(t, s, actors[0], cid, mode)
	reconcile(t, s, v.ID)
	var room store.RTCRoom
	must(t, s.db.First(&room, "session_id = ?", v.ID).Error)
	f.mu.Lock()
	roomLimit := f.limits[room.Name]
	f.mu.Unlock()
	if roomLimit != 100 {
		t.Fatalf("SFU room limit=%d, want 100", roomLimit)
	}
	// The host and 98 reservations leave one seat for two competing users.
	for i := 0; i < 98; i++ {
		must(t, s.db.Create(&store.RTCUserLease{UserID: uuid.NewString(), SessionID: v.ID, Status: "reserved"}).Error)
	}
	join(t, s, actors[0], v.ID)
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, a := range actors[1:3] {
		wg.Add(1)
		go func(a Actor) {
			defer wg.Done()
			_, e := s.Mutate(ctx, a, "join", v.ID, "", key(), Command{})
			results <- e
		}(a)
	}
	wg.Wait()
	close(results)
	success, rejected := 0, 0
	for e := range results {
		if e == nil {
			success++
		} else if _, code := ErrorInfo(e); code == "capacity_reached" {
			rejected++
		} else {
			t.Fatal(e)
		}
	}
	if success != 1 || rejected != 1 {
		t.Fatalf("success=%d rejected=%d", success, rejected)
	}
	var seats int64
	must(t, s.db.Model(&store.RTCUserLease{}).Where("session_id = ?", v.ID).Count(&seats).Error)
	if seats != 100 {
		t.Fatalf("reserved seats=%d, want 100", seats)
	}
	// Retrieving the host's existing connection must still work at capacity.
	join(t, s, actors[0], v.ID)
}
func TestCallResultMessagesAreExactlyOnce(t *testing.T) {
	s, _, a, cid := setup(t, "direct")
	v := create(t, s, a[0], cid, "audio")
	reconcile(t, s, v.ID)
	reconcile(t, s, v.ID)
	_, e := s.Mutate(context.Background(), a[0], "end", v.ID, "", key(), Command{})
	must(t, e)
	reconcile(t, s, v.ID)
	var n int64
	must(t, s.db.Model(&store.Message{}).Where("conversation_id = ?", cid).Count(&n).Error)
	if n != 2 {
		t.Fatalf("record count=%d", n)
	}
}

func TestUndecryptableCredentialRevokesAdmission(t *testing.T) {
	s, _, a, cid := setup(t, "group")
	ctx := context.Background()
	v := create(t, s, a[0], cid, "audio")
	reconcile(t, s, v.ID)
	k := key()
	raw, e := s.Mutate(ctx, a[0], "join", v.ID, "", k, Command{})
	must(t, e)
	j := raw.(JoinResult)
	must(t, s.db.Model(&store.RTCConnection{}).Where("id = ?", j.ConnectionID).Update("credential", []byte("corrupt")).Error)
	_, e = s.Mutate(ctx, a[0], "join", v.ID, "", k, Command{})
	if _, code := ErrorInfo(e); code != "credential_unavailable" {
		t.Fatal(e)
	}
	var c store.RTCConnection
	must(t, s.db.First(&c, "id = ?", j.ConnectionID).Error)
	if c.Status != "left" {
		t.Fatal("corrupt credential still admitted")
	}
	if _, e = s.Admit(ctx, j.Token, "", false, false); e == nil {
		t.Fatal("revoked credential entered")
	}
}

func TestDifferentDeviceTakeoverWaitsForCleanup(t *testing.T) {
	s, _, a, cid := setup(t, "group")
	ctx := context.Background()
	v := create(t, s, a[0], cid, "audio")
	reconcile(t, s, v.ID)
	j := join(t, s, a[0], v.ID)
	var c store.RTCConnection
	must(t, s.db.First(&c, "id = ?", j.ConnectionID).Error)
	now := time.Now().UTC()
	c.FirstReadyAt = &now
	c.Status = "connected"
	c.SID = "PA_old_device"
	c.TransportStatus = "ready"
	must(t, s.db.Save(&c).Error)
	device := a[0]
	device.DeviceID = "replacement-device"
	k := key()
	cmd := Command{RoomID: j.RoomID, Generation: j.Generation}
	raw, e := s.Mutate(ctx, device, "takeover", v.ID, "", k, cmd)
	must(t, e)
	if raw.(JoinResult).CredentialStatus != "unavailable" {
		t.Fatal("takeover issued before cleanup")
	}
	reconcile(t, s, v.ID)
	raw, e = s.Mutate(ctx, device, "takeover", v.ID, "", k, cmd)
	must(t, e)
	newJoin := raw.(JoinResult)
	if newJoin.CredentialStatus != "issued" || newJoin.Generation != j.Generation+1 {
		t.Fatal("takeover did not activate replacement")
	}
	if _, e = s.Admit(ctx, j.Token, "", false, false); e == nil {
		t.Fatal("old device still admitted")
	}
}

func TestTakeoverCannotReviveDepartedSeatInLockedMeeting(t *testing.T) {
	s, _, a, cid := setup(t, "group")
	ctx := context.Background()
	v := create(t, s, a[0], cid, "audio")
	reconcile(t, s, v.ID)
	j := join(t, s, a[1], v.ID)
	_, e := s.Mutate(ctx, a[1], "leave", v.ID, "", key(), Command{})
	must(t, e)
	must(t, s.db.Model(&store.RTCSession{}).Where("id = ?", v.ID).Update("locked", true).Error)
	_, e = s.Mutate(ctx, a[1], "takeover", v.ID, "", key(), Command{RoomID: j.RoomID, Generation: j.Generation})
	if _, code := ErrorInfo(e); code != "connection_superseded" {
		t.Fatal(e)
	}
	_, e = s.Mutate(ctx, a[1], "join", v.ID, "", key(), Command{})
	if _, code := ErrorInfo(e); code != "meeting_locked" {
		t.Fatal(e)
	}
}

func TestRTCNotificationsCommitWithInvitations(t *testing.T) {
	s, _, a, cid := setup(t, "direct")
	v := create(t, s, a[0], cid, "audio")
	var count int64
	must(t, s.db.Model(&store.RTCNotification{}).Count(&count).Error)
	if count != 0 {
		t.Fatal("rang before room ready")
	}
	reconcile(t, s, v.ID)
	reconcile(t, s, v.ID)
	must(t, s.db.Model(&store.RTCNotification{}).Count(&count).Error)
	if count != 1 {
		t.Fatal("duplicate invitation notification")
	}
	_, err := s.Mutate(t.Context(), a[0], "end", v.ID, "", key(), Command{})
	must(t, err)
	must(t, s.db.Model(&store.RTCNotification{}).Count(&count).Error)
	if count != 2 {
		t.Fatal("cancellation not durable")
	}
}
func TestRTCMaintenanceProtectsUnknownCleanupAndHistory(t *testing.T) {
	s, _, a, cid := setup(t, "direct")
	must(t, s.db.AutoMigrate(&store.RTCWebhookInbox{}))
	v := create(t, s, a[0], cid, "audio")
	reconcile(t, s, v.ID)
	_, err := s.Mutate(t.Context(), a[0], "end", v.ID, "", key(), Command{})
	must(t, err)
	future := time.Now().UTC().Add(100 * 24 * time.Hour)
	must(t, s.Maintain(t.Context(), future))
	var count int64
	must(t, s.db.Model(&store.RTCSession{}).Count(&count).Error)
	if count != 1 {
		t.Fatal("unconfirmed room deleted")
	}
	reconcile(t, s, v.ID)
	must(t, s.Maintain(t.Context(), future))
	must(t, s.db.Model(&store.RTCSession{}).Count(&count).Error)
	if count != 0 {
		t.Fatal("confirmed terminal session not deleted")
	}
	must(t, s.db.Model(&store.Message{}).Where("conversation_id = ?", cid).Count(&count).Error)
	if count != 2 {
		t.Fatal("chat history deleted with RTC diagnostics")
	}
}

func TestRTCOperationalMetricsDoNotRequireUserLabels(t *testing.T) {
	s, _, a, cid := setup(t, "direct")
	v := create(t, s, a[0], cid, "audio")
	reconcile(t, s, v.ID)
	metrics, err := s.Metrics(t.Context())
	must(t, err)
	if metrics.Sessions["ringing"] != 1 || metrics.Leases["reserved"] != 2 {
		t.Fatal(metrics)
	}
	must(t, s.db.Model(&store.RTCUserLease{}).Where("user_id = ?", a[0].UserID).Updates(map[string]any{"status": "quarantined", "updated_at": time.Now().Add(-70 * time.Second)}).Error)
	metrics, err = s.Metrics(t.Context())
	must(t, err)
	if metrics.OldestQuarantineSeconds < 60 {
		t.Fatal("missing quarantine age")
	}
}

func TestRTCRetentionTiersPreserveSessionSummaryAndPendingTasks(t *testing.T) {
	s, _, a, cid := setup(t, "direct")
	must(t, s.db.AutoMigrate(&store.RTCWebhookInbox{}))
	v := create(t, s, a[0], cid, "audio")
	reconcile(t, s, v.ID)
	_, err := s.Mutate(t.Context(), a[0], "end", v.ID, "", key(), Command{})
	must(t, err)
	reconcile(t, s, v.ID)
	var room store.RTCRoom
	must(t, s.db.First(&room, "session_id = ?", v.ID).Error)
	now := time.Now().UTC()
	connection := store.RTCConnection{ID: uuid.NewString(), SessionID: v.ID, RoomID: room.ID, UserID: a[0].UserID, LoginSessionID: a[0].LoginSessionID, DeviceID: a[0].DeviceID, Identity: uuid.NewString(), Generation: 1, Status: "left", CleanupStatus: "succeeded", TransportStatus: "closed", MediaAuthorizationStatus: "revoked", AllocatedAt: now, JoinDeadline: now, CredentialExpiresAt: now, CleanedAt: &now}
	must(t, s.db.Create(&connection).Error)
	must(t, s.Maintain(t.Context(), now.Add(8*24*time.Hour)))
	var count int64
	must(t, s.db.Model(&store.RTCOutbox{}).Where("session_id = ?", v.ID).Count(&count).Error)
	if count != 0 {
		t.Fatal("completed events not pruned at 7d")
	}
	must(t, s.db.Model(&store.RTCConnection{}).Where("session_id = ?", v.ID).Count(&count).Error)
	if count != 1 {
		t.Fatal("connection removed before 30d")
	}
	pending := store.RTCOutbox{ID: uuid.NewString(), SessionID: v.ID, Event: "pending", CreatedAt: now, Version: v.Version}
	must(t, s.db.Create(&pending).Error)
	must(t, s.Maintain(t.Context(), now.Add(31*24*time.Hour)))
	must(t, s.db.Model(&store.RTCConnection{}).Where("session_id = ?", v.ID).Count(&count).Error)
	if count != 1 {
		t.Fatal("pending task diagnostics deleted")
	}
	must(t, s.db.Model(&store.RTCOutbox{}).Where("id = ?", pending.ID).Update("completed_at", now.Add(31*24*time.Hour)).Error)
	must(t, s.Maintain(t.Context(), now.Add(32*24*time.Hour)))
	must(t, s.db.Model(&store.RTCConnection{}).Where("session_id = ?", v.ID).Count(&count).Error)
	if count != 0 {
		t.Fatal("confirmed connection not pruned after 30d")
	}
	must(t, s.db.Model(&store.RTCInvitation{}).Where("session_id = ?", v.ID).Count(&count).Error)
	if count != 0 {
		t.Fatal("terminal invitation not pruned after 30d")
	}
	must(t, s.db.Model(&store.RTCSession{}).Where("id = ?", v.ID).Count(&count).Error)
	if count != 1 {
		t.Fatal("90d session summary removed early")
	}
	must(t, s.db.Model(&store.Message{}).Where("conversation_id = ?", cid).Count(&count).Error)
	if count != 2 {
		t.Fatal("chat history changed")
	}
}

func TestForbiddenPublishedTracksCannotCompleteMediaActivation(t *testing.T) {
	s, f, actors, cid := setup(t, "group")
	v := create(t, s, actors[0], cid, "video")
	reconcile(t, s, v.ID)
	j := join(t, s, actors[0], v.ID)
	_, err := s.Admit(t.Context(), j.Token, "", false, false)
	must(t, err)
	var room store.RTCRoom
	must(t, s.db.First(&room, "id = ?", j.RoomID).Error)
	var c store.RTCConnection
	must(t, s.db.First(&c, "id = ?", j.ConnectionID).Error)
	p := store.RTCParticipant{}
	must(t, s.db.First(&p, "session_id = ? AND user_id = ?", v.ID, actors[0].UserID).Error)
	p.AudioBlocked = true
	must(t, s.db.Save(&p).Error)
	must(t, s.db.Model(&store.RTCConnection{}).Where("id = ?", c.ID).Update("applied_permission_version", p.PermissionVersion).Error)
	f.mu.Lock()
	remote := f.rooms[room.Name]
	remote.Participants = []RemoteParticipant{{Identity: c.Identity, SID: "PA_one", Active: true, Policy: Policy("video", p), PublishedSources: []string{"screen_share_audio"}}}
	f.rooms[room.Name] = remote
	f.updateErr = errors.New("revoked source remains published")
	f.mu.Unlock()
	if err = s.reconcile(t.Context(), room.ID); err == nil {
		t.Fatal("grant with forbidden audio considered confirmed")
	}
	must(t, s.db.First(&c, "id = ?", c.ID).Error)
	if c.Status == "connected" {
		t.Fatal("forbidden source completed activation")
	}
	f.mu.Lock()
	f.updateErr = nil
	f.mu.Unlock()
	reconcile(t, s, v.ID)
	must(t, s.db.First(&c, "id = ?", c.ID).Error)
	if c.Status != "left" {
		t.Fatal("uncertain media update was replayed instead of retired")
	}
}

func TestDirectCallRecoveryPreservesStartTimeAndDuration(t *testing.T) {
	for _, scenario := range []string{"reconnect", "takeover"} {
		t.Run(scenario, func(t *testing.T) {
			s, f, actors, cid := setup(t, "direct")
			ctx := t.Context()
			v := create(t, s, actors[0], cid, "audio")
			reconcile(t, s, v.ID)
			snap, err := s.Snapshot(ctx, actors[1], v.ID)
			must(t, err)
			_, err = s.Mutate(ctx, actors[1], "accept", snap.Invitations[0].ID, "", key(), Command{})
			must(t, err)
			var room store.RTCRoom
			must(t, s.db.First(&room, "session_id = ?", v.ID).Error)
			connect := func(j JoinResult) store.RTCConnection {
				t.Helper()
				_, err := s.Admit(ctx, j.Token, "", false, false)
				must(t, err)
				var c store.RTCConnection
				must(t, s.db.First(&c, "id = ?", j.ConnectionID).Error)
				f.mu.Lock()
				r := f.rooms[room.Name]
				r.Participants = append(r.Participants, RemoteParticipant{Identity: c.Identity, SID: uuid.NewString(), Active: true})
				f.rooms[room.Name] = r
				f.mu.Unlock()
				reconcile(t, s, v.ID)
				reconcile(t, s, v.ID)
				must(t, s.db.First(&c, "id = ?", c.ID).Error)
				if c.Status != "connected" {
					t.Fatalf("not connected: %+v", c)
				}
				return c
			}
			first := join(t, s, actors[0], v.ID)
			connect(first)
			second := join(t, s, actors[1], v.ID)
			callee := connect(second)
			var session store.RTCSession
			must(t, s.db.First(&session, "id = ?", v.ID).Error)
			if session.StartedAt == nil {
				t.Fatal("initial call did not start")
			}
			original := time.Now().UTC().Add(-2 * time.Minute).Truncate(time.Microsecond)
			must(t, s.db.Model(&store.RTCSession{}).Where("id = ?", v.ID).Update("started_at", original).Error)
			if scenario == "reconnect" {
				deadline := time.Now().Add(20 * time.Second)
				must(t, s.db.Model(&store.RTCConnection{}).Where("id = ?", callee.ID).Updates(map[string]any{"status": "reconnecting", "recovery_deadline": deadline}).Error)
				reconcile(t, s, v.ID)
			} else {
				other := actors[1]
				other.DeviceID = "replacement-device"
				k := key()
				cmd := Command{RoomID: second.RoomID, Generation: second.Generation}
				_, err := s.Mutate(ctx, other, "takeover", v.ID, "", k, cmd)
				must(t, err)
				reconcile(t, s, v.ID)
				reconcile(t, s, v.ID)
				raw, err := s.Mutate(ctx, other, "takeover", v.ID, "", k, cmd)
				must(t, err)
				connect(raw.(JoinResult))
			}
			must(t, s.db.First(&session, "id = ?", v.ID).Error)
			if session.StartedAt == nil || !session.StartedAt.Equal(original) {
				t.Fatalf("start changed: got %v want %v", session.StartedAt, original)
			}
			_, err = s.Mutate(ctx, actors[0], "end", v.ID, "", key(), Command{})
			must(t, err)
			var message store.Message
			id := uuid.NewSHA1(uuid.NameSpaceOID, []byte("magicchat:rtc:"+v.ID+":session_ended")).String()
			must(t, s.db.First(&message, "id = ?", id).Error)
			if !strings.Contains(message.Summary, "通话时长 02:") {
				t.Fatalf("lost duration: %s", message.Summary)
			}
		})
	}
}
