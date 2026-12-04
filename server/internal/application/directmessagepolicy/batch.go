package directmessagepolicy

import (
	"app/internal/store"
	"gorm.io/gorm"
)

type Pair struct {
	SenderID, RecipientID string
}

// AllowedPairs applies Require's directional block and directory rules to a
// batch. Results are read live; database/settings failures abort the whole read.
func (p *Policy) AllowedPairs(db *gorm.DB, pairs []Pair) (map[Pair]bool, error) {
	allowed := make(map[Pair]bool, len(pairs))
	senders, recipients := []string{}, []string{}
	for _, pair := range pairs {
		if _, exists := allowed[pair]; !exists {
			senders = append(senders, pair.SenderID)
			recipients = append(recipients, pair.RecipientID)
			allowed[pair] = true
		}
	}
	if p == nil || len(allowed) == 0 {
		return allowed, nil
	}
	var blocks []store.UserBlock
	if err := db.Select("blocker_user_id,blocked_user_id").Where("blocker_user_id IN ? AND blocked_user_id IN ?", recipients, senders).Find(&blocks).Error; err != nil {
		return nil, err
	}
	for _, block := range blocks {
		pair := Pair{SenderID: block.BlockedUserID, RecipientID: block.BlockerUserID}
		if _, exists := allowed[pair]; exists {
			allowed[pair] = false
		}
	}
	if p.settings == nil {
		return allowed, nil
	}
	anyAllowed := false
	for _, ok := range allowed {
		anyAllowed = anyAllowed || ok
	}
	if !anyAllowed {
		return allowed, nil
	}
	mode, err := p.settings.ContactDirectoryMode(db.Statement.Context)
	if err != nil {
		return nil, err
	}
	if mode != store.ContactDirectoryModeFriends {
		return allowed, nil
	}
	var friends []store.UserFriendship
	if err := db.Select("user_id_low,user_id_high").Where("(user_id_low IN ? AND user_id_high IN ?) OR (user_id_low IN ? AND user_id_high IN ?)", senders, recipients, recipients, senders).Find(&friends).Error; err != nil {
		return nil, err
	}
	friendships := map[Pair]bool{}
	for _, friend := range friends {
		friendships[Pair{SenderID: friend.UserIDLow, RecipientID: friend.UserIDHigh}] = true
	}
	for pair, ok := range allowed {
		low, high := pair.SenderID, pair.RecipientID
		if low > high {
			low, high = high, low
		}
		allowed[pair] = ok && friendships[Pair{SenderID: low, RecipientID: high}]
	}
	return allowed, nil
}
