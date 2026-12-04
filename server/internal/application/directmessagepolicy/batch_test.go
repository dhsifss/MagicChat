package directmessagepolicy

import (
	"app/internal/store"
	"context"
	"errors"
	"testing"

	"github.com/glebarez/sqlite"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

type batchDirectory struct {
	mode  string
	err   error
	calls int
}

func (s *batchDirectory) ContactDirectoryMode(context.Context) (string, error) {
	s.calls++
	return s.mode, s.err
}

func TestAllowedPairsMatchesLiveIndividualPolicy(t *testing.T) {
	db, err := gorm.Open(sqlite.Open("file:"+uuid.NewString()+"?mode=memory&cache=shared"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sql, _ := db.DB()
	t.Cleanup(func() { sql.Close() })
	if err = db.AutoMigrate(&store.User{}, &store.UserBlock{}, &store.UserFriendship{}); err != nil {
		t.Fatal(err)
	}
	a, b, c := createPolicyTestUser(t, db, "a"), createPolicyTestUser(t, db, "b"), createPolicyTestUser(t, db, "c")
	pairs := []Pair{{a.ID, b.ID}, {b.ID, a.ID}, {a.ID, c.ID}, {c.ID, b.ID}, {a.ID, b.ID}}
	if err = db.Create(&store.UserBlock{BlockerUserID: b.ID, BlockedUserID: a.ID}).Error; err != nil {
		t.Fatal(err)
	}
	low, high := a.ID, b.ID
	if low > high {
		low, high = high, low
	}
	if err = db.Create(&store.UserFriendship{UserIDLow: low, UserIDHigh: high}).Error; err != nil {
		t.Fatal(err)
	}
	for name, policy := range map[string]*Policy{"disabled": nil, "blocks": New(nil), "directory": New(&batchDirectory{mode: "all"}), "friends": New(&batchDirectory{mode: store.ContactDirectoryModeFriends})} {
		t.Run(name, func(t *testing.T) {
			for i := 0; i < 2; i++ {
				allowed, err := policy.AllowedPairs(db, pairs)
				if err != nil {
					t.Fatal(err)
				}
				for _, pair := range pairs {
					if got, want := allowed[pair], policy.Require(db, pair.SenderID, pair.RecipientID) == nil; got != want {
						t.Errorf("pair=%+v allowed=%v want=%v", pair, got, want)
					}
				}
				// Each pass must read the current block direction and friendship.
				if err := db.Model(&store.UserBlock{}).Where("blocker_user_id=? AND blocked_user_id=?", b.ID, a.ID).Updates(map[string]any{"blocker_user_id": a.ID, "blocked_user_id": b.ID}).Error; err != nil {
					t.Fatal(err)
				}
			}
		})
	}
	settings := &batchDirectory{mode: store.ContactDirectoryModeFriends}
	reads := 0
	if err = db.Callback().Query().Before("gorm:query").Register("batch-policy-reads", func(*gorm.DB) { reads++ }); err != nil {
		t.Fatal(err)
	}
	_, err = New(settings).AllowedPairs(db, pairs)
	_ = db.Callback().Query().Remove("batch-policy-reads")
	if err != nil || reads != 2 || settings.calls != 1 {
		t.Fatalf("reads=%d settings_calls=%d err=%v", reads, settings.calls, err)
	}
	injected := errors.New("directory unavailable")
	if _, err = New(&batchDirectory{err: injected}).AllowedPairs(db, pairs); !errors.Is(err, injected) {
		t.Fatalf("directory failure=%v", err)
	}
	for _, table := range []string{"user_blocks", "user_friendships"} {
		if err = db.Callback().Query().Before("gorm:query").Register("batch-policy-failure", func(tx *gorm.DB) {
			if tx.Statement.Table == table {
				tx.AddError(injected)
			}
		}); err != nil {
			t.Fatal(err)
		}
		_, err = New(&batchDirectory{mode: store.ContactDirectoryModeFriends}).AllowedPairs(db, pairs)
		_ = db.Callback().Query().Remove("batch-policy-failure")
		if !errors.Is(err, injected) {
			t.Fatalf("%s lookup failure=%v", table, err)
		}
	}
}
