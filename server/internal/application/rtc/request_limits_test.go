package rtc

import (
	"app/internal/store"
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

func permitCount(t *testing.T, s *Service, user, category string) int64 {
	t.Helper()
	var count int64
	must(t, s.db.Model(&store.RTCRequestPermit{}).Where("user_id = ? AND category = ?", user, category).Count(&count).Error)
	return count
}

func TestRequestBurstCountsRejectedAttemptsAndRetriesOnce(t *testing.T) {
	s, _, actors, cid := setup(t, "group")
	ctx := context.Background()
	s.cfg.CreatePerMinute = 4
	s.cfg.CreateBurst = 2
	v := create(t, s, actors[0], cid, "audio")
	other := additionalGroup(t, s, actors[0])
	k := key()
	cmd := Command{ConversationID: other, MediaMode: "audio"}
	_, err := s.Mutate(ctx, actors[0], "create", "", "", k, cmd)
	if _, code := ErrorInfo(err); code != "busy" {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		_, err = s.Mutate(ctx, actors[0], "create", "", "", k, cmd)
		if _, code := ErrorInfo(err); code != "busy" {
			t.Fatal(err)
		}
	}
	if permitCount(t, s, actors[0].UserID, "create") != 2 {
		t.Fatal("response retries changed rate accounting")
	}
	cmd.MediaMode = "video"
	_, err = s.Mutate(ctx, actors[0], "create", "", "", k, cmd)
	if _, code := ErrorInfo(err); code != "idempotency_conflict" {
		t.Fatal(err)
	}
	_, err = s.Mutate(ctx, actors[0], "create", "", "", key(), cmd)
	var limited *Error
	if !errors.As(err, &limited) || limited.Status != 429 || limited.RetryAfter < 1 || limited.RetryAfter > 10 {
		t.Fatalf("incorrect retry deadline: %v", err)
	}
	for _, model := range []any{&store.RTCSession{}, &store.RTCRoom{}, &store.RTCUserLease{}} {
		var count int64
		must(t, s.db.Model(model).Count(&count).Error)
		if count != 1 {
			t.Fatalf("rejected operation leaked %T", model)
		}
	}
	_, err = s.Mutate(ctx, actors[0], "end", v.ID, "", key(), Command{})
	must(t, err)
	if permitCount(t, s, actors[0].UserID, "create") != 2 {
		t.Fatal("hangup counted as creation")
	}
}

func TestRollingRequestWindowAndPerAccountIsolation(t *testing.T) {
	s, _, actors, cid := setup(t, "group")
	ctx := context.Background()
	s.cfg.CreatePerMinute = 3
	s.cfg.CreateBurst = 2
	now := time.Now().UTC()
	for _, age := range []time.Duration{58 * time.Second, 30 * time.Second, 20 * time.Second} {
		must(t, s.db.Create(&store.RTCRequestPermit{Scope: uuid.NewString(), Key: key(), Digest: "test", UserID: actors[0].UserID, Category: "create", Cost: 1, CreatedAt: now.Add(-age)}).Error)
	}
	_, err := s.Mutate(ctx, actors[0], "create", "", "", key(), Command{ConversationID: cid, MediaMode: "audio"})
	var limited *Error
	if !errors.As(err, &limited) || limited.RetryAfter < 1 || limited.RetryAfter > 2 {
		t.Fatalf("minute window retry: %+v", err)
	}
	// A different account has its own budget.
	other := additionalGroup(t, s, actors[1])
	create(t, s, actors[1], other, "audio")
	must(t, s.db.Model(&store.RTCRequestPermit{}).Where("user_id = ? AND created_at < ?", actors[0].UserID, now.Add(-time.Minute+3*time.Second)).Update("created_at", now.Add(-time.Minute-time.Second)).Error)
	create(t, s, actors[0], cid, "audio")
}

func TestRateBudgetSharedByDevicesAndReplicas(t *testing.T) {
	s, f, actors, cid := setup(t, "group")
	s.cfg.CreatePerMinute = 1
	s.cfg.CreateBurst = 1
	peer, err := New(s.db, s.cfg, f, s.direct)
	must(t, err)
	otherCID := additionalGroup(t, s, actors[0])
	device := actors[0]
	device.DeviceID = "other-device"
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for i, group := range []string{cid, otherCID} {
		wg.Add(1)
		go func(i int, group string) {
			defer wg.Done()
			service, a := s, actors[0]
			if i == 1 {
				service, a = peer, device
			}
			_, err := service.Mutate(context.Background(), a, "create", "", "", key(), Command{ConversationID: group, MediaMode: "audio"})
			results <- err
		}(i, group)
	}
	wg.Wait()
	close(results)
	success, limited := 0, 0
	for err := range results {
		if err == nil {
			success++
		} else if _, code := ErrorInfo(err); code == "rate_limited" {
			limited++
		} else {
			t.Fatal(err)
		}
	}
	if success != 1 || limited != 1 || permitCount(t, s, actors[0].UserID, "create") != 1 {
		t.Fatal("devices received separate rate allowances")
	}
}

func TestDirectCallsCanBeRedialedAfterRejection(t *testing.T) {
	s, _, actors, cid := setup(t, "direct")
	ctx := context.Background()
	for i := 0; i < 5; i++ {
		v := create(t, s, actors[0], cid, "audio")
		reconcile(t, s, v.ID)
		var invitation store.RTCInvitation
		must(t, s.db.First(&invitation, "session_id = ?", v.ID).Error)
		_, err := s.Mutate(ctx, actors[1], "reject", invitation.ID, "", key(), Command{})
		must(t, err)
		reconcile(t, s, v.ID)
	}
	if permitCount(t, s, actors[0].UserID, "create") != 5 {
		t.Fatal("redials not counted once per explicit call")
	}
}

func TestMeetingInvitationsReusePendingAndAllowExplicitReinvite(t *testing.T) {
	s, _, actors, cid := setup(t, "group")
	ctx := context.Background()
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	cmd := Command{UserIDs: []string{actors[0].UserID, actors[1].UserID, actors[1].UserID}}
	_, err := s.Mutate(ctx, actors[0], "invite", v.ID, "", key(), cmd)
	must(t, err)
	var first store.RTCInvitation
	must(t, s.db.First(&first, "session_id = ? AND status = 'pending'", v.ID).Error)
	for i := 0; i < 3; i++ {
		_, err = s.Mutate(ctx, actors[0], "invite", v.ID, "", key(), cmd)
		must(t, err)
	}
	var pending store.RTCInvitation
	must(t, s.db.First(&pending, "id = ?", first.ID).Error)
	if !pending.ExpiresAt.Equal(first.ExpiresAt) || permitCount(t, s, actors[0].UserID, "invite") != 1 {
		t.Fatal("repeated selection renewed ringing or consumed target budget")
	}
	var created int64
	must(t, s.db.Model(&store.RTCNotification{}).Where("session_id = ? AND event = 'rtc.invitation.created'", v.ID).Count(&created).Error)
	if created != 1 {
		t.Fatal("duplicate invitation rang twice")
	}
	_, err = s.Mutate(ctx, actors[1], "reject", first.ID, "", key(), Command{})
	must(t, err)
	_, err = s.Mutate(ctx, actors[0], "invite", v.ID, "", key(), cmd)
	must(t, err)
	var second store.RTCInvitation
	must(t, s.db.First(&second, "session_id = ? AND status = 'pending'", v.ID).Error)
	if second.ID == first.ID {
		t.Fatal("explicit reinvite reused rejected invitation")
	}
	// An expired pending row is finalized even before the deadline worker runs.
	must(t, s.db.Model(&second).Update("expires_at", time.Now().UTC().Add(-time.Second)).Error)
	_, err = s.Mutate(ctx, actors[0], "invite", v.ID, "", key(), cmd)
	must(t, err)
	var expired store.RTCInvitation
	must(t, s.db.First(&expired, "id = ?", second.ID).Error)
	if expired.Status != "expired" || expired.ResolvedAt == nil {
		t.Fatal("expired invitation still held its pending slot")
	}
}

func TestInviteRateUsesUniqueTargetsAndRollsBackBatch(t *testing.T) {
	s, _, actors, cid := setup(t, "group")
	ctx := context.Background()
	s.cfg.InvitePerMinute = 3
	s.cfg.InviteBurst = 2
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	_, err := s.Mutate(ctx, actors[0], "invite", v.ID, "", key(), Command{UserIDs: []string{actors[1].UserID, actors[2].UserID, actors[1].UserID}})
	must(t, err)
	_, err = s.Mutate(ctx, actors[0], "invite", v.ID, "", key(), Command{UserIDs: []string{actors[3].UserID}})
	if _, code := ErrorInfo(err); code != "rate_limited" {
		t.Fatal(err)
	}
	var count int64
	must(t, s.db.Model(&store.RTCInvitation{}).Where("session_id = ?", v.ID).Count(&count).Error)
	if count != 2 {
		t.Fatal("rate rejected partial batch")
	}
	var permit store.RTCRequestPermit
	must(t, s.db.First(&permit, "category = 'invite'").Error)
	if permit.Cost != 2 {
		t.Fatal("duplicate invite targets consumed allowance")
	}
}

func TestBusinessBatchFailurePreservesOnlyItsRequestReceipt(t *testing.T) {
	s, _, actors, cid := setup(t, "group")
	ctx := context.Background()
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	pref := store.RTCPreference{UserID: actors[2].UserID, ReceiveCalls: "members", DoNotDisturb: true, UpdatedAt: time.Now().UTC()}
	must(t, s.db.Create(&pref).Error)
	k := key()
	cmd := Command{UserIDs: []string{actors[1].UserID, actors[2].UserID}}
	_, err := s.Mutate(ctx, actors[0], "invite", v.ID, "", k, cmd)
	if _, code := ErrorInfo(err); code != "recipient_unavailable" {
		t.Fatal(err)
	}
	var invitations, notifications int64
	must(t, s.db.Model(&store.RTCInvitation{}).Where("session_id = ?", v.ID).Count(&invitations).Error)
	must(t, s.db.Model(&store.RTCNotification{}).Where("session_id = ?", v.ID).Count(&notifications).Error)
	if invitations != 0 || notifications != 0 || permitCount(t, s, actors[0].UserID, "invite") != 1 {
		t.Fatal("batch failure leaked invitations or lost accounting")
	}
	must(t, s.db.Model(&pref).Update("do_not_disturb", false).Error)
	_, err = s.Mutate(ctx, actors[0], "invite", v.ID, "", k, cmd)
	if _, code := ErrorInfo(err); code != "recipient_unavailable" {
		t.Fatal("lost rejection response changed its result", err)
	}
	_, err = s.Mutate(ctx, actors[0], "invite", v.ID, "", key(), cmd)
	must(t, err)
	if permitCount(t, s, actors[0].UserID, "invite") != 2 {
		t.Fatal("new explicit attempt did not count separately")
	}
}

func TestExistingConnectionAndSDKRecoveryWorkAtJoinRateLimit(t *testing.T) {
	s, f, actors, cid := setup(t, "group")
	ctx := context.Background()
	s.cfg.JoinPerMinute = 1
	s.cfg.JoinBurst = 1
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	connection := connectMember(t, s, f, actors[0], v.ID)
	for i := 0; i < 3; i++ {
		result, err := s.Mutate(ctx, actors[0], "join", v.ID, "", key(), Command{})
		must(t, err)
		if result.(JoinResult).CredentialStatus != "reuse_connected" {
			t.Fatal("credential fetch changed connection")
		}
	}
	if permitCount(t, s, actors[0].UserID, "join") != 1 {
		t.Fatal("current connection counted repeatedly")
	}
	// SDK recovery authenticates the original SID independently from requests
	// for a new business connection generation.
	token, err := f.Token("unused", "unused", time.Now())
	must(t, err)
	var room store.RTCRoom
	must(t, s.db.First(&room, "id = ?", connection.RoomID).Error)
	f.mu.Lock()
	f.tokens[token] = [2]string{connection.Identity, room.Name}
	f.mu.Unlock()
	_, err = s.Admit(ctx, token, connection.SID, true, false)
	must(t, err)
	_, err = s.Mutate(ctx, actors[0], "join", v.ID, "", key(), Command{Intent: "rejoin", RoomID: connection.RoomID, Generation: connection.Generation})
	if _, code := ErrorInfo(err); code != "rate_limited" {
		t.Fatal(err)
	}
	_, err = s.Mutate(ctx, actors[0], "leave", v.ID, "", key(), Command{})
	must(t, err)
}

func TestRequestReceiptCleanupKeepsBusinessIdempotency(t *testing.T) {
	s, _, actors, cid := setup(t, "group")
	if s.db.Dialector.Name() != "postgres" {
		must(t, s.db.AutoMigrate(&store.RTCWebhookInbox{}))
	}
	ctx := context.Background()
	k := key()
	cmd := Command{ConversationID: cid, MediaMode: "audio"}
	result, err := s.Mutate(ctx, actors[0], "create", "", "", k, cmd)
	must(t, err)
	old := time.Now().UTC().Add(-25 * time.Hour)
	must(t, s.db.Model(&store.RTCRequestPermit{}).Where("user_id = ?", actors[0].UserID).Update("created_at", old).Error)
	must(t, s.Maintain(ctx, time.Now().UTC()))
	if permitCount(t, s, actors[0].UserID, "create") != 0 {
		t.Fatal("expired receipt retained")
	}
	retry, err := s.Mutate(ctx, actors[0], "create", "", "", k, cmd)
	must(t, err)
	if retry.(Snapshot).ID != result.(Snapshot).ID || permitCount(t, s, actors[0].UserID, "create") != 0 {
		t.Fatal("receipt cleanup duplicated business creation")
	}
}
