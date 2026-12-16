package message

import (
	"context"
	"encoding/json"

	"gorm.io/gorm"
)

// The caller owns the outer transaction and invokes publish only after commit.
// The existing app sender enforces recipient policy, group membership and quota.
func (s *Service) CreateIntegrationNotification(ctx context.Context, tx *gorm.DB, cmd CreateAsAppCommand) (CreateResult, func(), error) {
	current := *s
	current.db = tx
	var publish func()
	cmd.AfterCommit = func(fn func()) { publish = fn }
	result, err := current.CreateAsApp(ctx, cmd)
	return result, publish, err
}

func FinalizeDocumentNotification(title string) FinalizeBody {
	return func(_ context.Context, body json.RawMessage) (json.RawMessage, string, error) {
		return body, "[文档] " + title, nil
	}
}
