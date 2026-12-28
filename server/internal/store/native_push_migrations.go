package store

import (
	"fmt"
	"os"
	"path/filepath"

	"gorm.io/gorm"
)

// feat/native-push 发布前使用了 main 随后占用的 47–49。
// 只对具有原生推送表、完整旧基线且无 main 47 结构的数据库重编号，业务数据不变。
func reconcileNativePushMigrations(db *gorm.DB, dialect, dir string) (bool, error) {
	if dialect != "postgres" {
		return false, nil
	}
	for _, name := range []string{"00047_add_conversation_events.sql", "00051_add_push_endpoint_revocations.sql"} {
		if _, err := os.Stat(filepath.Join(dir, name)); os.IsNotExist(err) {
			return false, nil
		} else if err != nil {
			return false, err
		}
	}
	if !db.Migrator().HasTable("goose_db_version") || !db.Migrator().HasTable("mobile_push_endpoint_revocations") {
		return false, nil
	}
	allowMissing := false
	err := db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Exec("LOCK TABLE goose_db_version IN ACCESS EXCLUSIVE MODE").Error; err != nil {
			return err
		}
		type record struct {
			VersionID int64
			IsApplied bool
		}
		var rows []record
		if err := tx.Raw("SELECT DISTINCT ON (version_id) version_id,is_applied FROM goose_db_version ORDER BY version_id,id DESC").Scan(&rows).Error; err != nil {
			return err
		}
		applied := map[int64]bool{}
		for _, row := range rows {
			applied[row.VersionID] = row.IsApplied
		}
		if !applied[51] {
			if !applied[47] || applied[50] || applied[52] || applied[53] || tx.Migrator().HasColumn("conversations", "last_event_seq") {
				return fmt.Errorf("unrecognized migration history for existing native push tables; restore a verified backup before upgrading")
			}
			for v := int64(1); v <= 46; v++ {
				if !applied[v] {
					return fmt.Errorf("legacy native push migration history is missing version %d", v)
				}
			}
			if err := tx.Exec("UPDATE goose_db_version SET version_id=version_id+4 WHERE version_id BETWEEN 47 AND 49").Error; err != nil {
				return err
			}
			for v := int64(47); v <= 49; v++ {
				applied[v+4] = applied[v]
				delete(applied, v)
			}
		}
		for v := int64(1); v <= 46; v++ {
			if !applied[v] {
				return fmt.Errorf("native push migration history is missing version %d", v)
			}
		}
		// 重编号后也支持启动中断恢复；只允许补 main 引入的这四个版本。
		for v := int64(47); v <= 50; v++ {
			allowMissing = allowMissing || !applied[v]
		}
		return nil
	})
	return allowMissing, err
}
