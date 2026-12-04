package store

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestPostgresRTCUpgradePreservesPushMigrationHistory(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("POSTGRES_TEST_DSN"))
	if dsn == "" {
		t.Skip("POSTGRES_TEST_DSN is not configured")
	}
	base, err := OpenPostgres(dsn)
	if err != nil {
		t.Fatal(err)
	}
	baseSQL, _ := base.DB()
	defer baseSQL.Close()
	schema := "rtc_upgrade_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if err = base.Exec("CREATE SCHEMA " + quotePostgresTestIdentifier(schema)).Error; err != nil {
		t.Fatal(err)
	}
	defer func() { _ = base.Exec("DROP SCHEMA " + quotePostgresTestIdentifier(schema) + " CASCADE").Error }()
	scoped, err := postgresDSNWithSearchPath(dsn, schema)
	if err != nil {
		t.Fatal(err)
	}
	db, err := OpenPostgres(scoped)
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	defer sqlDB.Close()
	if err = runPostgresTestMigrationsTo(db, 49); err != nil {
		t.Fatalf("migrate existing push release: %v", err)
	}
	if db.Migrator().HasTable("rtc_sessions") {
		t.Fatal("RTC reused an existing push version")
	}
	if !db.Migrator().HasTable("mobile_push_endpoint_revocations") || !db.Migrator().HasColumn("mobile_push_jobs", "submission_token_ciphertext") {
		t.Fatal("push schema not preserved")
	}
	if err = runPostgresTestMigrationsTo(db, 57); err != nil {
		t.Fatalf("migrate prior RTC schema: %v", err)
	}
	sessionID, roomID, userID, loginID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	session := RTCSession{ID: sessionID, ConversationID: uuid.NewString(), Kind: "meeting", MediaMode: "audio", CreatedBy: userID, Status: "active", Version: 3, CreatedAt: time.Now().UTC()}
	if err = db.Omit("Targeted", "HasTargets").Create(&session).Error; err != nil {
		t.Fatal(err)
	}
	room := RTCRoom{ID: roomID, SessionID: sessionID, Name: uuid.NewString(), Status: "ready", CleanupStatus: "none", NextAttemptAt: time.Now().UTC()}
	if err = db.Create(&room).Error; err != nil {
		t.Fatal(err)
	}
	previous := RTCConnection{ID: uuid.NewString(), SessionID: sessionID, RoomID: roomID, UserID: userID, LoginSessionID: uuid.NewString(), DeviceID: "old-device", Identity: uuid.NewString(), Generation: 1, Status: "left", LeftReason: "superseded", TransportStatus: "closed", MediaAuthorizationStatus: "revoked", CleanupStatus: "succeeded", AllocatedAt: time.Now().UTC(), JoinDeadline: time.Now().UTC(), CredentialExpiresAt: time.Now().UTC()}
	if err = db.Omit("ReplacementLoginSessionID", "ReplacementDeviceID").Create(&previous).Error; err != nil {
		t.Fatal(err)
	}
	pending := RTCIdempotency{Scope: strings.Join([]string{userID, loginID, "target-device", "takeover", sessionID, ""}, ":"), Key: uuid.NewString(), Digest: "takeover", SessionID: sessionID, ConnectionID: previous.ID, CreatedAt: time.Now().UTC()}
	if err = db.Create(&pending).Error; err != nil {
		t.Fatal(err)
	}
	if err = RunGooseMigrations(db, "postgres", "../../migrations"); err != nil {
		t.Fatalf("upgrade RTC ownership: %v", err)
	}
	var migrated RTCConnection
	if err = db.First(&migrated, "id = ?", previous.ID).Error; err != nil {
		t.Fatal(err)
	}
	if migrated.ReplacementLoginSessionID != loginID || migrated.ReplacementDeviceID != "target-device" {
		t.Fatalf("pending takeover owner not restored: %+v", migrated)
	}
	for _, table := range []string{"rtc_sessions", "rtc_participants", "rtc_notifications", "rtc_notification_deliveries", "rtc_device_preferences", "mobile_push_endpoint_revocations"} {
		if !db.Migrator().HasTable(table) {
			t.Fatalf("missing table %s", table)
		}
	}
	if err = runPostgresTestMigrationsDownTo(db, 49); err != nil {
		t.Fatalf("rollback RTC: %v", err)
	}
	if db.Migrator().HasTable("rtc_sessions") || !db.Migrator().HasColumn("mobile_push_jobs", "submission_token_ciphertext") {
		t.Fatal("rollback changed push schema")
	}
	if err = RunGooseMigrations(db, "postgres", "../../migrations"); err != nil {
		t.Fatalf("reapply RTC: %v", err)
	}
}
