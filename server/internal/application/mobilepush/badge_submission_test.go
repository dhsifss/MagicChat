package mobilepush

import (
	"app/internal/store"
	"context"
	"errors"
	"testing"
	"time"
)

type badgeCountFunc func(context.Context, string) (int, error)

func (f badgeCountFunc) UnreadBadgeCount(ctx context.Context, userID string) (int, error) {
	return f(ctx, userID)
}

func TestBadgeSnapshotSurvivesUnreadChangesAndRetries(t *testing.T) {
	f := newPolicyFixture(t)
	count, reads := 9, 0
	f.service.badges = badgeCountFunc(func(_ context.Context, user string) (int, error) {
		if user != f.user.ID {
			t.Fatal("wrong badge owner")
		}
		reads++
		return count, nil
	})
	f.gateway.err = &GatewayError{Kind: GatewayErrorRetry, Code: "temporary"}
	f.dispatch(t)
	if len(f.gateway.calls) != 1 || f.gateway.calls[0].Notification.Badge == nil || *f.gateway.calls[0].Notification.Badge != 9 {
		t.Fatal("first badge missing")
	}
	count = 0
	f.gateway.err = nil
	f.advance(time.Minute)
	f.dispatch(t)
	if len(f.gateway.calls) != 2 || *f.gateway.calls[1].Notification.Badge != 9 || reads != 1 {
		t.Fatal("retry changed pinned badge", reads, f.gateway.calls)
	}
	if f.gateway.calls[0].SendToken != f.gateway.calls[1].SendToken {
		t.Fatal("badge envelope leaked into gateway target")
	}
}

func TestBadgeFailureDoesNotPreventNotificationAndLegacyReplayStaysUnchanged(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		f := newPolicyFixture(t)
		reads := 0
		f.service.badges = badgeCountFunc(func(context.Context, string) (int, error) {
			reads++
			return 0, errors.New("badge projection unavailable")
		})
		if legacy {
			raw, err := f.service.cipher.Decrypt(f.grant.SendTokenCiphertext, []byte(f.grant.ID))
			if err != nil {
				t.Fatal(err)
			}
			var job store.MobilePushJob
			if err := f.db.First(&job, "grant_id = ?", f.grant.ID).Error; err != nil {
				t.Fatal(err)
			}
			value, err := f.service.cipher.Encrypt(raw, []byte(job.ID))
			if err != nil {
				t.Fatal(err)
			}
			if err := f.db.Model(&job).Update("submission_token_ciphertext", value).Error; err != nil {
				t.Fatal(err)
			}
		}
		f.dispatch(t)
		if len(f.gateway.calls) != 1 || f.gateway.calls[0].Notification.Badge != nil {
			t.Fatal("optional badge error blocked alert or invented a count")
		}
		if legacy && reads != 0 {
			t.Fatal("legacy replay gained new payload")
		}
	}
}

func TestBadgeSubmissionExplicitZeroAndMalformedVersions(t *testing.T) {
	zero := 0
	value, err := encodeBadgeSubmission("opaque-target", &zero)
	if err != nil {
		t.Fatal(err)
	}
	target, badge, err := decodeBadgeSubmission(value)
	if err != nil || target != "opaque-target" || badge == nil || *badge != 0 {
		t.Fatal(target, badge, err)
	}
	for _, raw := range []string{`{"submission_version":2,"target":"t","badge":1}`, `{"submission_version":1,"target":"t","badge":-1}`, `{"submission_version":1,"target":"t"}`, `{"submission_version":1,"target":"t","badge":0,"extra":1}`} {
		if _, _, err := decodeBadgeSubmission(raw); err == nil {
			t.Fatal("invalid snapshot accepted")
		}
	}
}
