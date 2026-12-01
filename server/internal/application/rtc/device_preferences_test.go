package rtc

import (
	"context"
	"testing"

	"github.com/google/uuid"
)

func TestDeviceRingPreferencePersistsWithoutChangingAccountPolicy(t *testing.T) {
	s, _, actors, cid := setup(t, "direct")
	ctx := context.Background()
	device := actors[1]
	device.RingDeviceID = uuid.NewString()
	other := device
	other.RingDeviceID = uuid.NewString()
	other.DeviceID = "other-runtime"
	preferences, err := s.Preference(ctx, device)
	must(t, err)
	if !preferences.DeviceRingEnabled {
		t.Fatal("new device disabled by default")
	}
	disabled := false
	_, err = s.Mutate(ctx, device, "preferences", "", "", key(), Command{DeviceRingEnabled: &disabled})
	must(t, err)
	preferences, err = s.Preference(ctx, other)
	must(t, err)
	if !preferences.DeviceRingEnabled {
		t.Fatal("setting leaked to another device")
	}
	device.DeviceID = "new-renderer-runtime"
	device.LoginSessionID = uuid.NewString()
	preferences, err = s.Preference(ctx, device)
	must(t, err)
	if preferences.DeviceRingEnabled || preferences.DoNotDisturb || preferences.ReceiveCalls != "members" {
		t.Fatal("ring preference changed account-wide policy")
	}
	anotherUser := actors[0]
	anotherUser.RingDeviceID = device.RingDeviceID
	preferences, err = s.Preference(ctx, anotherUser)
	must(t, err)
	if !preferences.DeviceRingEnabled {
		t.Fatal("preference crossed account boundaries")
	}
	v := create(t, s, actors[0], cid, "audio")
	reconcile(t, s, v.ID)
	snapshot, err := s.Snapshot(ctx, device, v.ID)
	must(t, err)
	if snapshot.DeviceRingEnabled {
		t.Fatal("disabled device still presents incoming invitations")
	}
	if len(snapshot.Invitations) != 1 {
		t.Fatal("device setting removed access to the business invitation")
	}
	_, err = s.Mutate(ctx, device, "accept", snapshot.Invitations[0].ID, "", key(), Command{})
	must(t, err)
}
