package rtc

import (
	"app/internal/store"
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"gorm.io/gorm"
)

func TestControlMetricsTrackConcurrencyAndResults(t *testing.T) {
	s, f, _, _ := setup(t, "group")
	ctx := context.Background()
	_, err := s.rooms.Create(ctx, "sensitive-room-id", 2)
	must(t, err)
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := s.rooms.Inspect(ctx, "missing")
			if err != ErrRoomMissing {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	metrics := s.control.snapshot()
	if metrics.Operations["inspect"].Inflight != 0 || metrics.Operations["inspect"].Results["missing"] != 20 || metrics.Operations["create"].Results["success"] != 1 {
		t.Fatal(metrics)
	}
	measured := &measuredRooms{RoomProvider: failingInspection{RoomProvider: f, err: context.DeadlineExceeded}, metrics: s.control}
	_, _ = measured.Inspect(ctx, "unavailable")
	if s.control.snapshot().Operations["inspect"].Results["timeout"] != 1 {
		t.Fatal("missing RPC timeout")
	}
	metrics.Operations["inspect"].Results["missing"] = 999
	if s.control.snapshot().Operations["inspect"].Results["missing"] != 20 {
		t.Fatal("snapshot is mutable")
	}
	s.control.queued(0, 200*time.Millisecond)
	queue := s.control.snapshot().Queue["cleanup"]
	if queue.Count != 1 || queue.Buckets[1] != 0 || queue.Buckets[2] != 1 || queue.Sum != 0.2 {
		t.Fatal(queue)
	}
}

func TestMetricsExposeBacklogAndDontResetUnsuccessfulAge(t *testing.T) {
	s, _, actors, cid := setup(t, "group")
	v := create(t, s, actors[0], cid, "audio")
	past := time.Now().UTC().Add(-20 * time.Second)
	must(t, s.db.Model(&store.RTCSession{}).Where("id = ?", v.ID).Update("created_at", past).Error)
	must(t, s.db.Model(&store.RTCRoom{}).Where("session_id = ?", v.ID).Update("next_attempt_at", time.Now().UTC().Add(20*time.Second)).Error)
	m, err := s.Metrics(context.Background())
	must(t, err)
	if m.OldestReconcileSeconds < 19 || m.Usage["rooms"] != 1 || m.Usage["seats"] != 1 {
		t.Fatal(m)
	}
	must(t, s.db.Model(&store.RTCRoom{}).Where("session_id = ?", v.ID).Update("next_attempt_at", past).Error)
	m, err = s.Metrics(context.Background())
	must(t, err)
	if m.Backlog["activation"] != 1 || m.OldestQueuedSeconds["activation"] < 19 {
		t.Fatal(m)
	}
}

func TestPermissionDelayFreezesNewActivationButAllowsRevocation(t *testing.T) {
	s, f, actors, v := microphoneFixture(t)
	ctx := context.Background()
	var host, recipient store.RTCConnection
	must(t, s.db.First(&host, "session_id = ? AND user_id = ?", v.ID, actors[0].UserID).Error)
	must(t, s.db.First(&recipient, "session_id = ? AND user_id = ?", v.ID, actors[1].UserID).Error)
	var room store.RTCRoom
	must(t, s.db.First(&room, "session_id = ?", v.ID).Error)
	blocked := true
	_, err := s.Mutate(ctx, actors[0], "participant", v.ID, actors[1].UserID, key(), Command{ExpectedVersion: v.Version, AudioBlocked: &blocked})
	must(t, err)
	before := time.Now().UTC().Add(-6 * time.Second)
	must(t, s.db.Model(&recipient).Update("permission_pending_since", before).Error)
	m, err := s.Metrics(ctx)
	must(t, err)
	if m.PendingPermissions != 1 || m.OldestPermissionSeconds < 5 {
		t.Fatal("missing permission convergence age")
	}
	// Repeated changes must preserve the first unconfirmed change's time.
	current, err := s.Snapshot(ctx, actors[0], v.ID)
	must(t, err)
	_, err = s.Mutate(ctx, actors[0], "participant", v.ID, actors[1].UserID, key(), Command{ExpectedVersion: current.Version, MicrophoneBlocked: &blocked})
	must(t, err)
	var pending store.RTCConnection
	must(t, s.db.First(&pending, "id = ?", recipient.ID).Error)
	if pending.PermissionPendingSince == nil || pending.PermissionPendingSince.Sub(before) > time.Microsecond {
		t.Fatal("ordinary update extended convergence deadline")
	}
	j := join(t, s, actors[2], v.ID)
	_, err = s.Admit(ctx, j.Token, "", false, false)
	must(t, err)
	var newcomer store.RTCConnection
	must(t, s.db.First(&newcomer, "id = ?", j.ConnectionID).Error)
	remote := RemoteParticipant{Identity: newcomer.Identity, SID: "PA_new", Active: true}
	updates := f.updates
	must(t, s.activate(ctx, room, newcomer, remote))
	if f.updates != updates {
		t.Fatal("authorized new media while permission convergence was overdue")
	}
	must(t, s.db.First(&newcomer, "id = ?", newcomer.ID).Error)
	if newcomer.TransportStatus != "ready" || newcomer.SID != "PA_new" || newcomer.ActivationDeadline == nil {
		t.Fatal("transport did not keep its original bounded activation")
	}
	// Media update acknowledgement alone does not clear convergence until the
	// next authoritative snapshot confirms sources and permission policy.
	remoteRoom, err := f.Inspect(ctx, room.Name)
	must(t, err)
	var recipientRemote RemoteParticipant
	for _, p := range remoteRoom.Participants {
		if p.Identity == recipient.Identity {
			recipientRemote = p
		}
	}
	must(t, s.activate(ctx, room, recipient, recipientRemote))
	if f.updates <= updates {
		t.Fatal("freeze blocked revocation too")
	}
	m, err = s.Metrics(ctx)
	must(t, err)
	if m.OldestPermissionSeconds < 5 {
		t.Fatal("RPC acknowledgement hid pending media state")
	}
	remoteRoom, err = f.Inspect(ctx, room.Name)
	must(t, err)
	for _, p := range remoteRoom.Participants {
		if p.Identity == recipient.Identity {
			recipientRemote = p
		}
	}
	must(t, s.activate(ctx, room, recipient, recipientRemote))
	m, err = s.Metrics(ctx)
	must(t, err)
	if m.PendingPermissions != 0 {
		t.Fatal("confirmed update was not cleared")
	}
	must(t, s.activate(ctx, room, newcomer, remote))
	if f.updates <= updates+1 {
		t.Fatal("new activation did not resume")
	}
}

func TestQuarantinedRevocationKeepsPermissionFreezeUntilConfirmedCleanup(t *testing.T) {
	s, f, actors, v := microphoneFixture(t)
	ctx := context.Background()
	var c store.RTCConnection
	must(t, s.db.First(&c, "session_id = ? AND user_id = ?", v.ID, actors[1].UserID).Error)
	_, err := s.Mutate(ctx, actors[1], "leave", v.ID, "", key(), Command{})
	must(t, err)
	stamp := time.Now().UTC().Add(-6 * time.Second)
	must(t, s.db.Model(&c).Update("permission_pending_since", stamp).Error)
	m, err := s.Metrics(ctx)
	must(t, err)
	if m.PendingPermissions != 1 || m.OldestPermissionSeconds < 5 {
		t.Fatal("business leave hid unconfirmed revocation")
	}
	var frozen bool
	must(t, s.transaction(ctx, func(tx *gorm.DB) error { var err error; frozen, err = s.activationFrozen(tx, c.RoomID); return err }))
	if !frozen {
		t.Fatal("quarantined media did not freeze new grants")
	}
	f.removeErr = errors.New("offline")
	var room store.RTCRoom
	must(t, s.db.First(&room, "id = ?", c.RoomID).Error)
	if err = s.reconcile(ctx, room.ID); err == nil {
		t.Fatal("cleanup unexpectedly succeeded")
	}
	m, err = s.Metrics(ctx)
	must(t, err)
	if m.PendingPermissions != 1 {
		t.Fatal("failed remove cleared permission wait")
	}
	f.removeErr = nil
	reconcile(t, s, v.ID)
	reconcile(t, s, v.ID)
	m, err = s.Metrics(ctx)
	must(t, err)
	if m.PendingPermissions != 0 {
		t.Fatal("confirmed cleanup retained permission wait")
	}
}
