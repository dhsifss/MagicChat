package document

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"app/internal/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type MigrationOptions struct {
	DocumentID       string
	Apply            bool
	NodeBinary       string
	ConverterPath    string
	CollaborationURL string
	ResolveImage     func(context.Context, string) ([]byte, string, int, int, error)
}
type MigrationResult struct {
	DocumentID  string          `json:"document_id"`
	MigrationID string          `json:"migration_id,omitempty"`
	State       string          `json:"state"`
	Report      json.RawMessage `json:"report,omitempty"`
	RevisionID  string          `json:"revision_id,omitempty"`
}

func (s *OfficeService) migrationControl(ctx context.Context, base, documentID, action string, task store.DocumentMigration) ([]byte, int64, error) {
	token, err := s.token(s.cfg.BridgeSecret, map[string]any{"purpose": "migration", "sub": documentID, "exp": s.now().Add(time.Minute).Unix(), "migration_id": task.ID, "fence": task.Fence, "epoch": task.SourceEpoch})
	if err != nil {
		return nil, 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/internal/documents/"+documentID+"/"+action, nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	response, err := s.http.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return nil, 0, fmt.Errorf("collaboration %s failed: %d", action, response.StatusCode)
	}
	var out struct {
		State    []byte `json:"state"`
		Revision int64  `json:"state_revision"`
	}
	if err = json.NewDecoder(io.LimitReader(response.Body, 32<<20)).Decode(&out); err != nil {
		return nil, 0, err
	}
	return out.State, out.Revision, nil
}

// Migrate defaults to inspection. Applying is explicit and never selected by a
// page open, deployment restart or project enable flag.
func (s *OfficeService) Migrate(ctx context.Context, opts MigrationOptions) (MigrationResult, error) {
	out := MigrationResult{DocumentID: opts.DocumentID, State: "inspected"}
	if !s.Configured() {
		return out, officeUnavailable("MagicDoc must be configured for migration")
	}
	if opts.Apply {
		if err := s.Ready(ctx); err != nil {
			return out, err
		}
	}
	if _, err := uuid.Parse(opts.DocumentID); err != nil {
		return out, err
	}
	if opts.NodeBinary == "" {
		opts.NodeBinary = "node"
	}
	if opts.ConverterPath == "" {
		return out, fmt.Errorf("converter path is required")
	}
	var doc store.Document
	if err := s.db.WithContext(ctx).Unscoped().First(&doc, "id = ?", opts.DocumentID).Error; err != nil {
		return out, err
	}
	if doc.Kind != KindDocument || doc.DocumentType == nil || *doc.DocumentType != "document" {
		return out, fmt.Errorf("only rich text documents can migrate")
	}
	if doc.ContentEngine != nil && *doc.ContentEngine == EngineMagicDoc {
		out.State = "migrated"
		return out, nil
	}
	if opts.Apply && !s.cfg.AllowsProject(doc.ProjectID) {
		return out, fmt.Errorf("MagicDoc migration is not enabled for this project")
	}
	if opts.Apply && doc.DeletedAt.Valid {
		return out, fmt.Errorf("soft deleted document must be preserved and restored before migration")
	}
	var state store.DocumentCollabState
	if err := s.db.WithContext(ctx).First(&state, "document_id = ?", doc.ID).Error; err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return out, err
	}
	if len(state.YDocState) == 0 && !opts.Apply {
		return out, fmt.Errorf("unopened document: use apply to initialize and capture its empty state")
	}
	var task store.DocumentMigration
	if opts.Apply {
		if opts.CollaborationURL == "" {
			return out, fmt.Errorf("collaboration URL required")
		}
		err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&doc, "id = ? AND content_engine = ?", doc.ID, EngineYjs).Error; err != nil {
				return err
			}
			var existing store.DocumentMigration
			if err := tx.Where("document_id = ? AND state IN ?", doc.ID, []string{"quiescing", "frozen", "converting", "recovering"}).First(&existing).Error; err == nil {
				if existing.LeaseUntil != nil && existing.LeaseUntil.After(s.now()) {
					return fmt.Errorf("migration worker lease is active")
				}
				if existing.State != "frozen" && existing.State != "converting" && existing.State != "quiescing" {
					return fmt.Errorf("migration drain is uncertain; recover or abort with verified source state")
				}
				task = existing
				task.Fence++
				until := s.now().Add(15 * time.Minute)
				task.LeaseUntil = &until
				return tx.Model(&task).Updates(map[string]any{"fence": task.Fence, "lease_until": until}).Error
			} else if !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
			until := s.now().Add(15 * time.Minute)
			task = store.DocumentMigration{ID: uuid.NewString(), DocumentID: doc.ID, ConverterVersion: "magicchat-docx-v1", State: "quiescing", Fence: 1, LeaseUntil: &until, SourceEpoch: doc.ContentEpoch, CreatedAt: s.now(), UpdatedAt: s.now()}
			return tx.Create(&task).Error
		})
		if err != nil {
			return out, err
		}
		out.MigrationID = task.ID
		if task.State == "quiescing" {
			data, revision, err := s.migrationControl(ctx, opts.CollaborationURL, doc.ID, "freeze", task)
			if err != nil {
				return out, err
			}
			if len(data) == 0 {
				return out, fmt.Errorf("freeze did not return source state")
			}
			snapshotKey := "documents/" + doc.ID + "/migration/" + task.ID + "/" + fmt.Sprint(task.Fence) + ".ydoc"
			if err = s.storage.PutPrivate(ctx, snapshotKey, data); err != nil {
				return out, err
			}
			err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
				var locked store.Document
				if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&locked, "id = ? AND content_engine = ? AND content_epoch = ?", doc.ID, EngineYjs, task.SourceEpoch).Error; err != nil {
					return err
				}
				var current store.DocumentCollabState
				if err := tx.First(&current, "document_id = ?", doc.ID).Error; err != nil {
					return err
				}
				if current.StateRevision != revision || digest(current.YDocState) != digest(data) {
					return fmt.Errorf("source changed after drain")
				}
				result := tx.Model(&task).Where("fence = ? AND lease_until > ?", task.Fence, s.now()).Updates(map[string]any{"state": "frozen", "source_revision": revision, "source_hash": digest(data), "source_state": data, "snapshot_object_key": snapshotKey})
				if result.Error != nil {
					return result.Error
				}
				if result.RowsAffected != 1 {
					return fmt.Errorf("migration lease lost")
				}
				return tx.Model(&locked).Update("content_epoch", gorm.Expr("content_epoch + 1")).Error
			})
			if err != nil {
				return out, err
			}
			task.State = "frozen"
			task.SourceState = data
			task.SourceHash = digest(data)
			task.SourceRevision = revision
			state.YDocState = data
		} else {
			state.YDocState = task.SourceState
		}
	}
	work, err := os.MkdirTemp("", "magicdoc-convert-")
	if err != nil {
		return out, err
	}
	defer os.RemoveAll(work)
	input := filepath.Join(work, "source.ydoc")
	output := filepath.Join(work, "output.docx")
	if err = os.WriteFile(input, state.YDocState, 0600); err != nil {
		return out, err
	}
	run := func(action string, extra ...string) ([]byte, error) {
		args := append([]string{opts.ConverterPath, action, input}, extra...)
		cmd := exec.CommandContext(ctx, opts.NodeBinary, args...)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		result, err := cmd.Output()
		if err != nil {
			return nil, fmt.Errorf("converter: %w: %s", err, stderr.String())
		}
		return result, nil
	}
	inspection, err := run("inspect")
	if err != nil {
		return out, err
	}
	var inspect struct {
		Report struct {
			Images []string `json:"images"`
		} `json:"report"`
	}
	if err = json.Unmarshal(inspection, &inspect); err != nil {
		return out, err
	}
	assets := map[string]any{}
	for index, key := range inspect.Report.Images {
		if _, ok := assets[key]; ok {
			continue
		}
		if opts.ResolveImage == nil {
			return out, fmt.Errorf("image resolver required for %s", key)
		}
		data, kind, width, height, err := opts.ResolveImage(ctx, key)
		if err != nil {
			return out, fmt.Errorf("image %s: %w", key, err)
		}
		assetKey := "documents/" + doc.ID + "/migration-assets/" + digest(data) + "." + kind
		if err = s.storage.PutPrivate(ctx, assetKey, data); err != nil {
			return out, err
		}
		path := filepath.Join(work, fmt.Sprintf("image-%d.%s", index, kind))
		if err = os.WriteFile(path, data, 0600); err != nil {
			return out, err
		}
		assets[key] = map[string]any{"path": path, "type": kind, "width": width, "height": height}
	}
	manifest := filepath.Join(work, "assets.json")
	if err = os.WriteFile(manifest, s.marshal(assets), 0600); err != nil {
		return out, err
	}
	report, err := run("convert", output, manifest)
	if err != nil {
		return out, err
	}
	out.Report = report
	data, err := os.ReadFile(output)
	if err != nil {
		return out, err
	}
	if err = ValidateDOCX(data); err != nil {
		return out, err
	}
	if err = validateConvertedText(data, report); err != nil {
		return out, err
	}
	if !opts.Apply {
		return out, nil
	}
	revision, err := s.initialRevision(ctx, doc.ID, data, "migration")
	if err != nil {
		return out, err
	}
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var locked store.Document
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&locked, "id = ? AND content_engine = ? AND content_epoch = ?", doc.ID, EngineYjs, task.SourceEpoch+1).Error; err != nil {
			return err
		}
		var current store.DocumentCollabState
		if err := tx.First(&current, "document_id = ?", doc.ID).Error; err != nil {
			return err
		}
		if current.StateRevision != task.SourceRevision || digest(current.YDocState) != task.SourceHash {
			return fmt.Errorf("frozen source changed")
		}
		if err := tx.Create(&revision).Error; err != nil {
			return err
		}
		result := tx.Model(&task).Where("fence = ? AND state IN ? AND lease_until > ?", task.Fence, []string{"frozen", "converting"}, s.now()).Updates(map[string]any{"state": "migrated", "revision_id": revision.ID, "report": []byte(report)})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return fmt.Errorf("migration task is no longer owned")
		}
		if err := tx.Create(&store.DocumentOfficeContent{DocumentID: doc.ID, CurrentRevisionID: revision.ID}).Error; err != nil {
			return err
		}
		return tx.Model(&locked).Updates(map[string]any{"content_engine": EngineMagicDoc, "content_epoch": gorm.Expr("content_epoch + 1")}).Error
	})
	if err != nil {
		return out, err
	}
	out.State = "migrated"
	out.RevisionID = revision.ID
	return out, nil
}

func (s *OfficeService) AbortMigration(ctx context.Context, documentID, collaborationURL string) error {
	var task store.DocumentMigration
	if err := s.db.WithContext(ctx).Where("document_id = ? AND state IN ?", documentID, []string{"quiescing", "frozen", "converting", "recovering"}).First(&task).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			// The database transition may have succeeded before the resume
			// response was lost. Repeat that control with its original fence.
			if err = s.db.WithContext(ctx).Where("document_id = ? AND state = ?", documentID, "aborted").Order("updated_at DESC").First(&task).Error; err != nil {
				return err
			}
			_, _, err = s.migrationControl(ctx, collaborationURL, documentID, "resume", task)
		}
		return err
	}
	if task.LeaseUntil != nil && task.LeaseUntil.After(s.now()) {
		return fmt.Errorf("migration worker lease is active; wait for its bounded command to finish")
	}
	if task.State == "quiescing" {
		if _, _, err := s.migrationControl(ctx, collaborationURL, documentID, "freeze", task); err != nil {
			return err
		}
	}
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var doc store.Document
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&doc, "id = ? AND content_engine = ?", documentID, EngineYjs).Error; err != nil {
			return err
		}
		if task.SourceHash != "" {
			var state store.DocumentCollabState
			if err := tx.First(&state, "document_id = ?", documentID).Error; err != nil {
				return err
			}
			if digest(state.YDocState) != task.SourceHash {
				return fmt.Errorf("source state no longer matches migration snapshot")
			}
		}
		result := tx.Model(&task).Where("fence = ? AND (lease_until IS NULL OR lease_until <= ?)", task.Fence, s.now()).Updates(map[string]any{"state": "aborted", "fence": gorm.Expr("fence + 1")})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return fmt.Errorf("migration ownership changed")
		}
		return tx.Model(&doc).Update("content_epoch", gorm.Expr("content_epoch + 1")).Error
	})
	if err != nil {
		return err
	}
	task.Fence++
	_, _, err = s.migrationControl(ctx, collaborationURL, documentID, "resume", task)
	return err
}
