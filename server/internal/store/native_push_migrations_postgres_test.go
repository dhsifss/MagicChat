package store

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestPostgresNativePushMigrationMerge(t *testing.T) {
	dsn := os.Getenv("POSTGRES_TEST_DSN")
	if dsn == "" {
		t.Skip("POSTGRES_TEST_DSN is not configured")
	}
	base, err := OpenPostgres(dsn)
	if err != nil {
		t.Fatal(err)
	}
	pool, _ := base.DB()
	defer pool.Close()
	for _, legacy := range []bool{true, false} {
		t.Run(fmt.Sprintf("legacy_native_push_%t", legacy), func(t *testing.T) {
			schema := "push_merge_" + strings.ReplaceAll(uuid.NewString(), "-", "")
			if err := base.Exec("CREATE SCHEMA " + schema).Error; err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { base.Exec("DROP SCHEMA " + schema + " CASCADE") })
			scope, err := postgresDSNWithSearchPath(dsn, schema)
			if err != nil {
				t.Fatal(err)
			}
			db, err := OpenPostgres(scope)
			if err != nil {
				t.Fatal(err)
			}
			conn, _ := db.DB()
			defer conn.Close()
			dir := t.TempDir()
			files, err := filepath.Glob("../../migrations/*.sql")
			if err != nil {
				t.Fatal(err)
			}
			for _, file := range files {
				name := filepath.Base(file)
				version, _ := strconv.Atoi(name[:5])
				if legacy && version >= 47 && version <= 50 || !legacy && version > 50 {
					continue
				}
				if legacy && version >= 51 {
					name = fmt.Sprintf("%05d%s", version-4, name[5:])
				}
				data, err := os.ReadFile(file)
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, name), data, 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := RunPostgresMigrations(db, dir); err != nil {
				t.Fatal(err)
			}
			if legacy {
				if err := db.Exec("INSERT INTO mobile_push_endpoint_revocations(id,installation_id,send_token_ciphertext) VALUES(?,?,?)", uuid.NewString(), uuid.NewString(), []byte("preserved-ciphertext")).Error; err != nil {
					t.Fatal(err)
				}
			}
			for i := 0; i < 2; i++ {
				if err := RunPostgresMigrations(db, "../../migrations"); err != nil {
					t.Fatal(err)
				}
			}
			if !db.Migrator().HasTable("conversation_events") || !db.Migrator().HasColumn("conversations", "last_event_seq") || !db.Migrator().HasColumn("mobile_push_jobs", "submission_token_ciphertext") {
				t.Fatal("merged schema is incomplete")
			}
			var count int64
			if err := db.Table("goose_db_version").Where("version_id BETWEEN 47 AND 53 AND is_applied=true").Count(&count).Error; err != nil || count != 7 {
				t.Fatalf("versions=%d err=%v", count, err)
			}
			if legacy {
				var row struct{ SendTokenCiphertext []byte }
				if err := db.Raw("SELECT send_token_ciphertext FROM mobile_push_endpoint_revocations").Scan(&row).Error; err != nil {
					t.Fatal(err)
				}
				if string(row.SendTokenCiphertext) != "preserved-ciphertext" {
					t.Fatalf("cleanup data changed: %q", row.SendTokenCiphertext)
				}
			}
		})
	}
}
