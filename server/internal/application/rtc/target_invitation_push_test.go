package rtc

import (
	"app/internal/application/mobilepush"
	"app/internal/store"
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
)

type invitationPushGateway struct {
	requests []mobilepush.NotificationRequest
}

func (g *invitationPushGateway) Send(_ context.Context, _, _, _ string, request mobilepush.NotificationRequest) error {
	g.requests = append(g.requests, request)
	return nil
}

func assertReplacementInvitationPush(t *testing.T, s *Service, guest, inviter Actor, original store.RTCInvitation, conversation string) {
	t.Helper()
	if s.db.Dialector.Name() != "postgres" {
		must(t, s.db.AutoMigrate(&store.UserPushGrant{}, &store.MobilePushRoute{}))
	}
	cipher, err := mobilepush.NewTokenCipher(make([]byte, 32))
	must(t, err)
	id := uuid.NewString()
	encrypted, err := cipher.Encrypt("test-push-capability-abcdefghijklmnopqrstuvwxyz", []byte(id))
	must(t, err)
	now := time.Now().UTC()
	must(t, s.db.Create(&store.UserPushGrant{ID: id, UserID: guest.UserID, SessionID: guest.LoginSessionID, InstallationID: uuid.NewString(), GatewayGrantID: uuid.NewString(), SendTokenCiphertext: encrypted, Platform: "ios", Status: "active", ExpiresAt: now.Add(time.Hour), CreatedAt: now, UpdatedAt: now, LastSeenAt: now}).Error)
	low, high := guest.UserID, inviter.UserID
	if low > high {
		low, high = high, low
	}
	must(t, s.db.Create(&store.UserFriendship{UserIDLow: low, UserIDHigh: high}).Error)
	must(t, s.db.Create(&store.RTCPreference{UserID: guest.UserID, ReceiveCalls: "friends"}).Error)
	gateway := &invitationPushGateway{}
	push, err := mobilepush.NewService(mobilepush.Dependencies{DB: s.db, Cipher: cipher, Gateway: gateway, Enabled: true, RTCEnabled: true, RTCMaxDeliveries: 10})
	must(t, err)
	for i := 0; i < 2; i++ {
		_, err = push.DispatchRTCBatch(t.Context(), 10)
		must(t, err)
	}
	if len(gateway.requests) != 1 {
		t.Fatalf("replacement invitation delivered %d times", len(gateway.requests))
	}
	request := gateway.requests[0]
	if request.CallUUID != original.ID || request.CallExpiresAt != original.ExpiresAt.UnixMilli() || request.Event != "rtc.invitation.created" {
		t.Fatal("replacement notification lost its original identity or deadline")
	}
	route, err := push.ResolveRoute(t.Context(), guest.UserID, request.RouteToken)
	must(t, err)
	if route.ConversationID != conversation || route.RTCInvitationID != original.ID {
		t.Fatalf("replacement notification has stale navigation: %+v", route)
	}
}
