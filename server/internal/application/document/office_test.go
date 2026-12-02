package document

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"app/internal/config"
	"app/internal/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

type memoryOfficeStorage struct {
	mu   sync.Mutex
	data map[string][]byte
	fail bool
}

func (m *memoryOfficeStorage) PutPrivate(_ context.Context, key string, data []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.fail {
		return io.ErrClosedPipe
	}
	m.data[key] = bytes.Clone(data)
	return nil
}
func (m *memoryOfficeStorage) GetPrivate(_ context.Context, key string) (io.ReadCloser, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	data, ok := m.data[key]
	if !ok {
		return nil, io.EOF
	}
	return io.NopCloser(bytes.NewReader(data)), nil
}
func officeFixture(t *testing.T) (*OfficeService, *Service, *gorm.DB, store.User, store.UserSession, store.Project, *memoryOfficeStorage) {
	t.Helper()
	db := openDocumentTestDB(t)
	if err := db.AutoMigrate(&store.UserSession{}, &store.DocumentOfficeContent{}, &store.DocumentOfficeRevision{}, &store.DocumentOfficeSession{}, &store.DocumentOfficeParticipant{}, &store.DocumentOfficeSaveRequest{}, &store.DocumentOfficeCallback{}, &store.DocumentOfficeIdempotency{}, &store.DocumentOfficeEvent{}, &store.DocumentMigration{}); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	user := insertDocumentTestUser(t, db, "office@example.com", now)
	project := insertDocumentTestProject(t, db, user, "Office", now)
	login := store.UserSession{ID: uuid.NewString(), UserID: user.ID, TokenHash: strings.Repeat("a", 64), ExpiresAt: now.Add(time.Hour), CreatedAt: now, LastSeenAt: now}
	if err := db.Create(&login).Error; err != nil {
		t.Fatal(err)
	}
	blobs := &memoryOfficeStorage{data: map[string][]byte{}}
	capabilities := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"protocol_version":1,"authorization":true,"durable_edit_events":true}`)
	}))
	t.Cleanup(capabilities.Close)
	office := NewOfficeService(db, config.MagicDocConfig{Enabled: true, ProjectIDs: []string{project.ID}, EditorURL: "https://editor.example.test", InternalURL: capabilities.URL, HostURL: "http://server.internal", JWTSecret: strings.Repeat("j", 32), BridgeSecret: strings.Repeat("b", 32)}, blobs)
	return office, NewService(Dependencies{DB: db, Office: office}), db, user, login, project, blobs
}
func createOffice(t *testing.T, service *Service, user store.User, login store.UserSession, project store.Project) Document {
	t.Helper()
	doc, err := service.Create(context.Background(), CreateCommand{AccountID: user.ID, SessionID: login.ID, IdempotencyKey: uuid.NewString(), ProjectID: project.ID, Kind: Field[string]{Present: true, Value: KindDocument}, Title: Field[string]{Present: true, Value: "测试文档"}})
	if err != nil {
		t.Fatal(err)
	}
	return doc
}

func TestOfficeCreateOpenPermissionsAndTitle(t *testing.T) {
	office, service, db, user, login, project, _ := officeFixture(t)
	ctx := context.Background()
	doc := createOffice(t, service, user, login, project)
	if doc.ContentEngine == nil || *doc.ContentEngine != EngineMagicDoc {
		t.Fatal("wrong engine")
	}
	connection, key := uuid.NewString(), uuid.NewString()
	a, err := office.Open(ctx, user.ID, login.ID, doc.ID, connection, key)
	if err != nil {
		t.Fatal(err)
	}
	b, err := office.Open(ctx, user.ID, login.ID, doc.ID, uuid.NewString(), uuid.NewString())
	if err != nil {
		t.Fatal(err)
	}
	if a.SessionID != b.SessionID || a.ParticipantID == b.ParticipantID {
		t.Fatal("room or device identity mismatch")
	}
	if _, err = office.Open(ctx, user.ID, login.ID, doc.ID, uuid.NewString(), key); ErrorCodeOf(err) != CodeConflict {
		t.Fatal("idempotency accepted a different connection", err)
	}
	if _, err = office.AuthorizeParticipant(ctx, a.ParticipantID, a.Config["document"].(map[string]any)["key"].(string)); err != nil {
		t.Fatal(err)
	}
	wrong := int64(0)
	if _, err = service.Update(ctx, UpdateCommand{AccountID: user.ID, DocumentID: doc.ID, Title: Field[string]{Present: true, Value: "新标题"}, ExpectedVersion: &wrong}); ErrorCodeOf(err) != CodeConflict {
		t.Fatal("stale title accepted", err)
	}
	version := doc.MetadataVersion
	updated, err := service.Update(ctx, UpdateCommand{AccountID: user.ID, DocumentID: doc.ID, Title: Field[string]{Present: true, Value: "新标题"}, ExpectedVersion: &version})
	if err != nil || updated.Title != "新标题" || updated.MetadataVersion != version+1 {
		t.Fatal(updated, err)
	}
	if err = db.Delete(&login).Error; err != nil {
		t.Fatal(err)
	}
	if _, err = office.AuthorizeParticipant(ctx, a.ParticipantID, a.Config["document"].(map[string]any)["key"].(string)); err == nil {
		t.Fatal("revoked login authorized")
	}
	md, err := service.Create(ctx, CreateCommand{AccountID: user.ID, ProjectID: project.ID, Kind: Field[string]{Present: true, Value: KindDocument}, DocumentType: Field[string]{Present: true, Value: "markdown"}, Title: Field[string]{Present: true, Value: "MD"}})
	if err != nil || md.ContentEngine == nil || *md.ContentEngine != EngineYjs {
		t.Fatal(md, err)
	}
}

func TestOfficeCallbacksIdempotencyAndFinalSave(t *testing.T) {
	office, service, db, user, login, project, blobs := officeFixture(t)
	ctx := context.Background()
	doc := createOffice(t, service, user, login, project)
	output := blankDOCX()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/magicchat/capabilities" {
			w.Header().Set("Content-Type", "application/json")
			io.WriteString(w, `{"protocol_version":1,"authorization":true,"durable_edit_events":true}`)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/cache/files/") {
			w.Write(output)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"error":0}`)
	}))
	defer server.Close()
	office.cfg.InternalURL = server.URL
	opened, err := office.Open(ctx, user.ID, login.ID, doc.ID, uuid.NewString(), uuid.NewString())
	if err != nil {
		t.Fatal(err)
	}
	key := opened.Config["document"].(map[string]any)["key"].(string)
	r, err := office.RequestSave(ctx, user.ID, login.ID, doc.ID, uuid.NewString())
	if err != nil {
		t.Fatal(err)
	}
	userdata := string(office.marshal(map[string]any{"request_id": r.RequestID, "save_seq": r.SaveSeq}))
	raw := office.marshal(map[string]any{"key": key, "status": 6, "url": server.URL + "/cache/files/result.docx", "userdata": userdata})
	signed, _ := office.token(office.cfg.JWTSecret, mapClaimsPayload(t, raw))
	if err = office.VerifyCallback(raw, "Bearer "+signed); err != nil {
		t.Fatal(err)
	}
	changed := bytes.Replace(raw, []byte(`"status":6`), []byte(`"status":2`), 1)
	if err = office.VerifyCallback(changed, "Bearer "+signed); err == nil {
		t.Fatal("tampered callback accepted")
	}
	blobs.fail = true
	if err = office.Callback(ctx, opened.SessionID, raw); err == nil {
		t.Fatal("storage failure acknowledged")
	}
	blobs.fail = false
	if err = office.Callback(ctx, opened.SessionID, raw); err != nil {
		t.Fatal(err)
	}
	if err = office.Callback(ctx, opened.SessionID, raw); err != nil {
		t.Fatal(err)
	}
	status, err := office.SaveStatus(ctx, user.ID, doc.ID, r.RequestID)
	if err != nil || status.Status != "persisted" || status.RevisionID == nil {
		t.Fatal(status, err)
	}
	var count int64
	db.Model(&store.DocumentOfficeRevision{}).Where("document_id = ?", doc.ID).Count(&count)
	if count != 2 {
		t.Fatal("duplicate callback created versions", count)
	}
	final := office.marshal(map[string]any{"key": key, "status": 2, "url": server.URL + "/cache/files/final.docx"})
	if err = office.Callback(ctx, opened.SessionID, final); err != nil {
		t.Fatal(err)
	}
	next, err := office.Open(ctx, user.ID, login.ID, doc.ID, uuid.NewString(), uuid.NewString())
	if err != nil || next.Generation != opened.Generation+1 {
		t.Fatal(next, err)
	}
	late := office.marshal(map[string]any{"key": key, "status": 6, "url": server.URL + "/cache/files/late.docx", "userdata": userdata})
	if err = office.Callback(ctx, opened.SessionID, late); err != nil {
		t.Fatal(err)
	}
	current, _ := office.Status(ctx, user.ID, doc.ID)
	if current.Generation != next.Generation {
		t.Fatal("late callback replaced room")
	}
	if _, _, err = office.Download(ctx, user.ID, uuid.NewString(), *status.RevisionID); err == nil {
		t.Fatal("cross document download accepted")
	}
}

func mapClaimsPayload(t *testing.T, data []byte) map[string]any {
	t.Helper()
	var payload map[string]any
	if err := json.Unmarshal(data, &payload); err != nil {
		t.Fatal(err)
	}
	return map[string]any{"payload": payload}
}

func TestOfficeCreateStorageFailureAndIdempotency(t *testing.T) {
	_, service, db, user, login, project, blobs := officeFixture(t)
	ctx := context.Background()
	cmd := CreateCommand{AccountID: user.ID, SessionID: login.ID, IdempotencyKey: uuid.NewString(), ProjectID: project.ID, Kind: Field[string]{Present: true, Value: KindDocument}, Title: Field[string]{Present: true, Value: "创建"}}
	blobs.fail = true
	if _, err := service.Create(ctx, cmd); err == nil {
		t.Fatal("storage failure accepted")
	}
	var count int64
	db.Model(&store.Document{}).Count(&count)
	if count != 0 {
		t.Fatal("dangling visible document")
	}
	blobs.fail = false
	a, err := service.Create(ctx, cmd)
	if err != nil {
		t.Fatal(err)
	}
	b, err := service.Create(ctx, cmd)
	if err != nil || a.ID != b.ID {
		t.Fatal("duplicate create", a, b, err)
	}
	cmd.Title.Value = "different"
	if _, err = service.Create(ctx, cmd); ErrorCodeOf(err) != CodeConflict {
		t.Fatal("different request accepted", err)
	}
}

func TestOfficeMigrationConvertsAndPreservesSource(t *testing.T) {
	converter, err := filepath.Abs("../../../../document-server/dist/convert-cli.js")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(converter); err != nil {
		t.Skip("build document-server to run converter integration")
	}
	office, _, db, user, _, project, blobs := officeFixture(t)
	ctx := context.Background()
	service := NewService(Dependencies{DB: db})
	doc, err := service.Create(ctx, CreateCommand{AccountID: user.ID, ProjectID: project.ID, Kind: Field[string]{Present: true, Value: KindDocument}, Title: Field[string]{Present: true, Value: "原文档"}})
	if err != nil {
		t.Fatal(err)
	}
	source, err := base64.StdEncoding.DecodeString("AQT/3em4AgAEAQV0aXRsZQnljp/mlofmoaMHAQRib2R5AwlwYXJhZ3JhcGgHAP/d6bgCAwYEAP/d6bgCBBfov4Hnp7vkv53nlZnlhoXlrrkg8J+YgAA=")
	if err != nil {
		t.Fatal(err)
	}
	state := store.DocumentCollabState{DocumentID: doc.ID, YDocState: source, StateRevision: 7, SchemaVersion: 1, UpdatedAt: time.Now()}
	if err = db.Create(&state).Error; err != nil {
		t.Fatal(err)
	}
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"status": "drained", "state_revision": 7, "state": source})
	}))
	defer control.Close()
	preview, err := office.Migrate(ctx, MigrationOptions{DocumentID: doc.ID, ConverterPath: converter})
	if err != nil {
		t.Fatal(err)
	}
	if preview.State != "inspected" || !bytes.Contains(preview.Report, []byte("迁移保留内容")) {
		t.Fatal(preview)
	}
	var count int64
	db.Model(&store.DocumentMigration{}).Count(&count)
	if count != 0 {
		t.Fatal("inspection changed migration state")
	}
	result, err := office.Migrate(ctx, MigrationOptions{DocumentID: doc.ID, Apply: true, ConverterPath: converter, CollaborationURL: control.URL})
	if err != nil {
		t.Fatal(err)
	}
	if result.State != "migrated" || result.RevisionID == "" {
		t.Fatal(result)
	}
	var migrated store.Document
	if err = db.First(&migrated, "id = ?", doc.ID).Error; err != nil {
		t.Fatal(err)
	}
	if migrated.ContentEngine == nil || *migrated.ContentEngine != EngineMagicDoc || !migrated.CreatedAt.Equal(doc.CreatedAt) {
		t.Fatal("metadata lost", migrated)
	}
	var preserved store.DocumentCollabState
	db.First(&preserved, "document_id = ?", doc.ID)
	if !bytes.Equal(preserved.YDocState, source) || preserved.StateRevision != 7 {
		t.Fatal("source snapshot changed")
	}
	var migration store.DocumentMigration
	db.First(&migration, "id = ?", result.MigrationID)
	if !bytes.Equal(blobs.data[migration.SnapshotObjectKey], source) {
		t.Fatal("private snapshot missing")
	}
	if !strings.HasSuffix(migration.SnapshotObjectKey, "/1.ydoc") {
		t.Fatal("migration snapshot is not fenced by worker generation")
	}
	second, err := office.Migrate(ctx, MigrationOptions{DocumentID: doc.ID, Apply: true, ConverterPath: converter, CollaborationURL: control.URL})
	if err != nil || second.State != "migrated" {
		t.Fatal(second, err)
	}
}

func TestOfficeAbortMigrationRetriesLostResumeResponse(t *testing.T) {
	office, _, db, user, _, project, _ := officeFixture(t)
	ctx := context.Background()
	service := NewService(Dependencies{DB: db})
	doc, err := service.Create(ctx, CreateCommand{AccountID: user.ID, ProjectID: project.ID, Kind: Field[string]{Present: true, Value: KindDocument}, Title: Field[string]{Present: true, Value: "恢复迁移"}})
	if err != nil {
		t.Fatal(err)
	}
	source := []byte{0, 0}
	if err = db.Create(&store.DocumentCollabState{DocumentID: doc.ID, YDocState: source, StateRevision: 1, SchemaVersion: 1, UpdatedAt: time.Now()}).Error; err != nil {
		t.Fatal(err)
	}
	expired := time.Now().UTC().Add(-time.Minute)
	task := store.DocumentMigration{ID: uuid.NewString(), DocumentID: doc.ID, State: "frozen", Fence: 7, SourceEpoch: 1, SourceHash: digest(source), LeaseUntil: &expired}
	if err = db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	calls := 0
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claims, err := office.verify(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), office.cfg.BridgeSecret)
		if err != nil || claims["migration_id"] != task.ID || claims["fence"] != float64(8) || claims["epoch"] != float64(1) {
			t.Errorf("resume control is not bound to the task generation: %v", err)
			w.WriteHeader(403)
			return
		}
		calls++
		if calls == 1 {
			w.WriteHeader(503)
			return
		}
		io.WriteString(w, `{"status":"resumed"}`)
	}))
	defer control.Close()
	if err = office.AbortMigration(ctx, doc.ID, control.URL); err == nil {
		t.Fatal("lost resume response was acknowledged")
	}
	if err = office.AbortMigration(ctx, doc.ID, control.URL); err != nil {
		t.Fatal("could not resume the already aborted migration", err)
	}
	var restored store.Document
	if err = db.First(&restored, "id = ?", doc.ID).Error; err != nil {
		t.Fatal(err)
	}
	if restored.ContentEpoch != doc.ContentEpoch+1 || calls != 2 {
		t.Fatal("retry changed the document epoch again", restored.ContentEpoch, calls)
	}
}

func TestOfficeSaveRetriesOriginalRequestAfterEditorRestart(t *testing.T) {
	office, service, db, user, login, project, _ := officeFixture(t)
	ctx := context.Background()
	doc := createOffice(t, service, user, login, project)
	opened, err := office.Open(ctx, user.ID, login.ID, doc.ID, uuid.NewString(), uuid.NewString())
	if err != nil {
		t.Fatal(err)
	}
	// Each call observes a distinct time, as it does on a high resolution
	// clock. Request persistence must not depend on timestamp equality.
	clock := time.Now().UTC()
	office.now = func() time.Time { clock = clock.Add(time.Microsecond); return clock }
	save, err := office.RequestSave(ctx, user.ID, login.ID, doc.ID, uuid.NewString())
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	var userdata string
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Error(err)
		}
		if calls > 0 && userdata != payload["userdata"] {
			t.Error("retry changed the persisted save identity")
		}
		userdata, _ = payload["userdata"].(string)
		calls++
		if calls == 1 {
			io.WriteString(w, `{"error":1}`)
		} else {
			io.WriteString(w, `{"error":0}`)
		}
	}))
	defer backend.Close()
	office.cfg.InternalURL = backend.URL
	now := time.Now().UTC()
	office.now = func() time.Time { return now }
	office.processSaves(ctx)
	var pending store.DocumentOfficeSaveRequest
	if err = db.First(&pending, "id = ?", save.RequestID).Error; err != nil {
		t.Fatal(err)
	}
	if pending.Status != "recovering" {
		t.Fatal("transient command error was not retained", pending.Status)
	}
	// Recreate the service to exercise only persisted recovery state.
	restarted := NewOfficeService(db, office.cfg, office.storage)
	restarted.now = func() time.Time { return now.Add(6 * time.Second) }
	restarted.processSaves(ctx)
	if calls != 2 {
		t.Fatal("recovering save was never retried", calls)
	}
	current, err := restarted.SaveStatus(ctx, user.ID, doc.ID, save.RequestID)
	if err != nil || current.Status != "processing" || current.SessionID != opened.SessionID || current.SaveSeq != save.SaveSeq {
		t.Fatal("restart lost the original save", current, err)
	}
}

func TestOfficeExpiredFinalOutputRecoversAfterRestartWithoutReplacingRoom(t *testing.T) {
	office, service, db, user, login, project, blobs := officeFixture(t)
	ctx := context.Background()
	doc := createOffice(t, service, user, login, project)
	var key string
	available := false
	renewals := 0
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/magicchat/capabilities":
			io.WriteString(w, `{"protocol_version":1,"authorization":true,"durable_edit_events":true}`)
		case "/magicchat/recover-output":
			if err := office.VerifyScope(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), "recover-output", key); err != nil {
				t.Error(err)
				w.WriteHeader(403)
				return
			}
			if r.URL.Query().Get("object") != key+"_42/output.docx" {
				t.Error("renewed a different output")
			}
			renewals++
			if !available {
				w.WriteHeader(404)
				return
			}
			json.NewEncoder(w).Encode(map[string]string{"url": office.cfg.InternalURL + "/cache/files/data/" + key + "_42/output.docx/document.docx?fresh=1"})
		default:
			if r.URL.Query().Get("fresh") == "1" {
				w.Write(blankDOCX())
			} else {
				w.WriteHeader(403)
			}
		}
	}))
	defer backend.Close()
	office.cfg.InternalURL = backend.URL
	opened, err := office.Open(ctx, user.ID, login.ID, doc.ID, uuid.NewString(), uuid.NewString())
	if err != nil {
		t.Fatal(err)
	}
	key = opened.Config["document"].(map[string]any)["key"].(string)
	raw := office.marshal(map[string]any{"key": key, "status": 2, "url": backend.URL + "/cache/files/data/" + key + "_42/output.docx/document.docx?expired=1"})
	before, _ := office.Status(ctx, user.ID, doc.ID)
	if err = office.Callback(ctx, opened.SessionID, raw); err == nil {
		t.Fatal("missing final output was acknowledged")
	}
	blocked, _ := office.Status(ctx, user.ID, doc.ID)
	if blocked.State != "recovering" || blocked.RevisionID != before.RevisionID {
		t.Fatal("unconfirmed final output advanced the pointer", blocked)
	}
	if _, err = office.Open(ctx, user.ID, login.ID, doc.ID, uuid.NewString(), uuid.NewString()); ErrorCodeOf(err) != CodeServiceUnavailable {
		t.Fatal("created a competing room while recovering", err)
	}
	available = true
	restarted := NewOfficeService(db, office.cfg, blobs)
	now := time.Now().UTC().Add(time.Minute)
	restarted.now = func() time.Time { return now }
	// SQLite compares timestamps as text; keep the simulated retry cutoff in
	// UTC as well. PostgreSQL uses timestamptz in the production migration.
	if err = db.Model(&store.DocumentOfficeCallback{}).Where("session_id = ?", opened.SessionID).UpdateColumn("updated_at", now.Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	restarted.retryCallbacks(ctx)
	after, err := restarted.Status(ctx, user.ID, doc.ID)
	if err != nil || after.State != "sealed" || after.RevisionID == before.RevisionID || after.Generation != opened.Generation || renewals != 2 {
		t.Fatal("final output did not recover in the original room", after, renewals, err)
	}
	if err = restarted.Callback(ctx, opened.SessionID, raw); err != nil {
		t.Fatal(err)
	}
	var count int64
	db.Model(&store.DocumentOfficeRevision{}).Where("document_id = ?", doc.ID).Count(&count)
	if count != 2 {
		t.Fatal("replay published another revision", count)
	}
}
