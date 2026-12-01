package rtc

import (
	"app/internal/store"
	"context"
	"time"

	"gorm.io/gorm"
)

type PreferenceView struct {
	store.RTCPreference
	DeviceRingEnabled bool `json:"device_ring_enabled"`
}

func ringDevice(a Actor) string {
	if a.RingDeviceID != "" {
		return a.RingDeviceID
	}
	return a.DeviceID
}
func (s *Service) preferenceView(tx *gorm.DB, a Actor) (PreferenceView, error) {
	p, err := s.preference(tx, a.UserID)
	if err != nil {
		return PreferenceView{}, err
	}
	var device store.RTCDevicePreference
	result := tx.Where("user_id = ? AND device_id = ?", a.UserID, ringDevice(a)).Limit(1).Find(&device)
	if result.Error != nil {
		return PreferenceView{}, result.Error
	}
	return PreferenceView{RTCPreference: p, DeviceRingEnabled: result.RowsAffected == 0 || device.RingEnabled}, nil
}
func (s *Service) Preference(ctx context.Context, a Actor) (PreferenceView, error) {
	return s.preferenceView(s.db.WithContext(ctx), a)
}
func (s *Service) saveDevicePreference(tx *gorm.DB, a Actor, enabled bool) error {
	if ringDevice(a) == "" {
		return fail("invalid_device", 400)
	}
	return tx.Save(&store.RTCDevicePreference{UserID: a.UserID, DeviceID: ringDevice(a), RingEnabled: enabled, UpdatedAt: time.Now().UTC()}).Error
}
