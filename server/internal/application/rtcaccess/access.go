package rtcaccess

import (
	"app/internal/store"
	"gorm.io/gorm"
	"strings"
)

// Predicate takes trusted SQL identifiers, never request values. All RTC entry
// points share live account, destination membership and audience checks.
func Predicate(session, user string) string {
	return strings.NewReplacer("$s", session, "$u", user).Replace(`
 EXISTS (SELECT 1 FROM users au WHERE au.id=$u AND au.status='active') AND (
 (NOT $s.targeted AND EXISTS (SELECT 1 FROM conversations ac
  JOIN conversation_members am ON am.conversation_id=ac.id AND am.member_type='user' AND am.member_id=$u AND am.left_at IS NULL
  WHERE ac.id=$s.conversation_id AND ac.status='active' AND ac.kind IN ('direct','group')))
 OR (($s.targeted OR $s.has_targets) AND (($s.targeted AND $s.created_by=$u) OR EXISTS (
  SELECT 1 FROM rtc_targets atg JOIN conversations ac ON ac.id=atg.conversation_id AND ac.status='active'
  JOIN conversation_members am ON am.conversation_id=ac.id AND am.member_type='user' AND am.member_id=$u AND am.left_at IS NULL
  JOIN conversation_members ah ON ah.conversation_id=ac.id AND ah.member_type='user' AND ah.member_id=COALESCE(atg.inviter_id,$s.created_by) AND ah.left_at IS NULL
  JOIN users granting_user ON granting_user.id=ah.member_id AND granting_user.status='active'
  WHERE atg.session_id=$s.id AND ((atg.type='group' AND ac.kind='group') OR (atg.type='user' AND atg.id=$u AND ac.kind='direct'))
 )))
 )`)
}

func CanAccess(db *gorm.DB, sessionID, userID string) (bool, error) {
	var count int64
	err := db.Model(&store.RTCSession{}).Table("rtc_sessions s").
		Joins("JOIN users viewer ON viewer.id = ?", userID).
		Where("s.id = ?", sessionID).Where(Predicate("s", "viewer.id")).Count(&count).Error
	return count > 0, err
}
