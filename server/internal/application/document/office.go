package document

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"app/internal/config"
	"app/internal/store"
	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const EngineYjs = "yjs"
const EngineMagicDoc = "magicdoc"

type OfficeStorage interface {
	PutPrivate(context.Context, string, []byte) error
	GetPrivate(context.Context, string) (io.ReadCloser, error)
}

type OfficeService struct {
	db      *gorm.DB
	cfg     config.MagicDocConfig
	storage OfficeStorage
	http    *http.Client
	now     func() time.Time
}

func NewOfficeService(db *gorm.DB, cfg config.MagicDocConfig, storage OfficeStorage) *OfficeService {
	if cfg.SaveInterval <= 0 {
		cfg.SaveInterval = 30 * time.Second
	}
	if cfg.MaxDocumentBytes <= 0 {
		cfg.MaxDocumentBytes = 50 << 20
	}
	return &OfficeService{db: db, cfg: cfg, storage: storage, http: &http.Client{Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, now: func() time.Time { return time.Now().UTC() }}
}

func (s *OfficeService) Configured() bool {
	return s != nil && len(s.cfg.JWTSecret) >= 32 && len(s.cfg.BridgeSecret) >= 32 && s.storage != nil
}

func (s *OfficeService) Ready(ctx context.Context) error {
	if !s.Configured() {
		return officeUnavailable("文档服务未配置")
	}
	token, err := s.scopedToken("state", "magicdoc", s.now().Add(time.Minute))
	if err != nil {
		return internalError(err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.cfg.InternalURL+"/magicchat/capabilities", nil)
	if err != nil {
		return internalError(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	response, err := s.http.Do(req)
	if err != nil {
		return officeUnavailable("文档编辑服务暂不可用")
	}
	defer response.Body.Close()
	var result struct {
		Version       int  `json:"protocol_version"`
		Authorization bool `json:"authorization"`
		Events        bool `json:"durable_edit_events"`
	}
	if response.StatusCode != 200 || json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&result) != nil || result.Version != 1 || !result.Authorization || !result.Events {
		return officeUnavailable("文档编辑服务接入能力未就绪")
	}
	return nil
}

func officeUnavailable(message string) error { return newError(CodeServiceUnavailable, message, nil) }
func officeConflict(message string) error    { return newError(CodeConflict, message, nil) }
func digest(data []byte) string              { sum := sha256.Sum256(data); return hex.EncodeToString(sum[:]) }

func (s *OfficeService) token(secret string, claims jwt.MapClaims) (string, error) {
	return jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(secret))
}
func (s *OfficeService) verify(raw, secret string) (jwt.MapClaims, error) {
	token, err := jwt.Parse(raw, func(t *jwt.Token) (any, error) { return []byte(secret), nil }, jwt.WithValidMethods([]string{"HS256"}), jwt.WithTimeFunc(s.now))
	if err != nil || !token.Valid {
		return nil, officeConflict("文档授权无效或已过期")
	}
	return token.Claims.(jwt.MapClaims), nil
}
func (s *OfficeService) scopedToken(purpose, id string, expiry time.Time) (string, error) {
	return s.token(s.cfg.BridgeSecret, jwt.MapClaims{"purpose": purpose, "sub": id, "exp": expiry.Unix()})
}
func (s *OfficeService) VerifyScope(raw, purpose, id string) error {
	if !s.Configured() {
		return officeUnavailable("文档服务未配置")
	}
	claims, err := s.verify(raw, s.cfg.BridgeSecret)
	if err != nil {
		return err
	}
	if claims["purpose"] != purpose || claims["sub"] != id {
		return officeConflict("文档授权用途不符")
	}
	return nil
}

func (s *OfficeService) authorizeDocument(ctx context.Context, tx *gorm.DB, userID, documentID string, lock bool) (store.Document, error) {
	var doc store.Document
	query := tx.WithContext(ctx)
	if err := query.First(&doc, "id = ?", documentID).Error; err != nil {
		return doc, mapLookupError(err)
	}
	if err := requireProjectAccess(tx.WithContext(ctx), doc.ProjectID, userID, lock); err != nil {
		return doc, mapLookupError(err)
	}
	if lock {
		// Match metadata mutations' project -> document lock order.
		if err := tx.WithContext(ctx).Clauses(clause.Locking{Strength: "UPDATE"}).First(&doc, "id = ?", documentID).Error; err != nil {
			return doc, mapLookupError(err)
		}
	}
	if doc.Kind != KindDocument || doc.DocumentType == nil || *doc.DocumentType != store.DocumentTypeDocument || doc.ContentEngine == nil || *doc.ContentEngine != EngineMagicDoc {
		return doc, officeConflict("该文档未使用 MagicDoc")
	}
	return doc, nil
}

func (s *OfficeService) validateLogin(ctx context.Context, tx *gorm.DB, userID, sessionID string) error {
	var count int64
	err := tx.WithContext(ctx).Table("user_sessions us").Joins("JOIN users u ON u.id = us.user_id").Where("us.id = ? AND us.user_id = ? AND us.expires_at > ? AND u.status = ?", sessionID, userID, s.now(), store.UserStatusActive).Count(&count).Error
	if err != nil {
		return internalError(err)
	}
	if count != 1 {
		return notFound(nil)
	}
	return nil
}

type EditorSessionResult struct {
	DocumentID    string         `json:"document_id"`
	SessionID     string         `json:"session_id"`
	ParticipantID string         `json:"participant_id"`
	ConnectionID  string         `json:"connection_id"`
	Generation    int64          `json:"generation"`
	EditorURL     string         `json:"editor_url"`
	ExpiresAt     time.Time      `json:"expires_at"`
	Config        map[string]any `json:"config"`
}

func (s *OfficeService) Open(ctx context.Context, userID, loginID, documentID, connectionID, idempotencyKey string) (EditorSessionResult, error) {
	var result EditorSessionResult
	if !s.Configured() {
		return result, officeUnavailable("文档服务未配置")
	}
	if err := s.Ready(ctx); err != nil {
		return result, err
	}
	if _, err := uuid.Parse(connectionID); err != nil {
		return result, invalid("connection_id 必须为 UUID", err)
	}
	if _, err := uuid.Parse(idempotencyKey); err != nil {
		return result, invalid("Idempotency-Key 必须为 UUID", err)
	}
	var room store.DocumentOfficeSession
	var participant store.DocumentOfficeParticipant
	var doc store.Document
	var user store.User
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var err error
		doc, err = s.authorizeDocument(ctx, tx, userID, documentID, true)
		if err != nil {
			return err
		}
		if err = s.validateLogin(ctx, tx, userID, loginID); err != nil {
			return err
		}
		scope := digest([]byte("open:" + userID + ":" + loginID + ":" + documentID + ":" + idempotencyKey))
		requestHash := digest([]byte(connectionID))
		var idem store.DocumentOfficeIdempotency
		if err = tx.First(&idem, "id = ?", scope).Error; err == nil {
			if idem.RequestHash != requestHash {
				return officeConflict("幂等键对应其他连接")
			}
			if err = tx.First(&participant, "id = ?", idem.ResultID).Error; err != nil {
				return err
			}
			if participant.RevokedAt != nil {
				return notFound(nil)
			}
			if err = tx.First(&room, "id = ? AND state IN ?", participant.SessionID, []string{"opening", "active"}).Error; err != nil {
				return officeConflict("原编辑连接已结束，请重新打开")
			}
			return tx.First(&user, "id = ?", userID).Error
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var content store.DocumentOfficeContent
		if err = tx.First(&content, "document_id = ?", doc.ID).Error; err != nil {
			return err
		}
		if content.CurrentSessionID != nil {
			if err = tx.First(&room, "id = ?", *content.CurrentSessionID).Error; err != nil {
				return err
			}
		}
		if room.ID == "" || room.State == "sealed" {
			var gen int64
			if err = tx.Model(&store.DocumentOfficeSession{}).Where("document_id = ?", doc.ID).Select("COALESCE(MAX(generation), 0)").Scan(&gen).Error; err != nil {
				return err
			}
			room = store.DocumentOfficeSession{ID: uuid.NewString(), DocumentID: doc.ID, Generation: gen + 1, ContentEpoch: doc.ContentEpoch, BaseRevisionID: content.CurrentRevisionID, LastSavedRevisionID: content.CurrentRevisionID, State: "opening", CreatedAt: s.now(), UpdatedAt: s.now()}
			room.DocumentKey = "mc_" + doc.ID + "_" + fmt.Sprint(room.Generation)
			if err = tx.Create(&room).Error; err != nil {
				return err
			}
			if err = tx.Model(&content).Update("current_session_id", room.ID).Error; err != nil {
				return err
			}
		}
		if room.State == "finalizing" || room.State == "recovering" {
			return officeUnavailable("文档正在保存或恢复，请稍后重试")
		}
		if err = tx.Where("session_id = ? AND user_session_id = ? AND connection_id = ?", room.ID, loginID, connectionID).First(&participant).Error; errors.Is(err, gorm.ErrRecordNotFound) {
			participant = store.DocumentOfficeParticipant{ID: uuid.NewString(), SessionID: room.ID, UserID: userID, UserSessionID: loginID, ConnectionID: connectionID, CreatedAt: s.now()}
			if err = tx.Create(&participant).Error; err != nil {
				return err
			}
		} else if err != nil {
			return err
		}
		if participant.RevokedAt != nil {
			return notFound(nil)
		}
		if err = tx.Create(&store.DocumentOfficeIdempotency{ID: scope, RequestHash: requestHash, ResultID: participant.ID, CreatedAt: s.now()}).Error; err != nil {
			return err
		}
		return tx.First(&user, "id = ?", userID).Error
	})
	if err != nil {
		return result, officeError(err)
	}
	expiry := s.now().Add(5 * time.Minute)
	contentToken, err := s.token(s.cfg.BridgeSecret, jwt.MapClaims{"purpose": "content", "sub": room.ID})
	if err != nil {
		return result, internalError(err)
	}
	callbackToken, err := s.token(s.cfg.BridgeSecret, jwt.MapClaims{"purpose": "callback", "sub": room.ID})
	if err != nil {
		return result, internalError(err)
	}
	name := strings.TrimSpace(user.Nickname)
	if name == "" {
		name = user.Name
	}
	configuration := map[string]any{
		"documentType": "word", "type": "desktop", "width": "100%", "height": "100%",
		"document":     map[string]any{"fileType": "docx", "key": room.DocumentKey, "title": doc.Title + ".docx", "url": s.cfg.HostURL + "/internal/magicdoc/sessions/" + room.ID + "/content?token=" + url.QueryEscape(contentToken), "permissions": map[string]any{"edit": true, "download": true, "print": true}},
		"editorConfig": map[string]any{"mode": "edit", "lang": "zh", "callbackUrl": s.cfg.HostURL + "/internal/magicdoc/sessions/" + room.ID + "/callback?token=" + url.QueryEscape(callbackToken), "user": map[string]any{"id": participant.ID, "name": name}, "customization": map[string]any{"forcesave": false, "autosave": true, "goback": map[string]any{"requestClose": true}}},
	}
	// Signed integration data is retained in the SDK configuration for the
	// server bridge, and never trusted from an unsigned client field.
	configuration["magicchat"] = map[string]any{"participant_id": participant.ID, "session_id": room.ID, "generation": room.Generation}
	claims := jwt.MapClaims{}
	for k, v := range configuration {
		claims[k] = v
	}
	claims["exp"] = expiry.Unix()
	signed, err := s.token(s.cfg.JWTSecret, claims)
	if err != nil {
		return result, internalError(err)
	}
	configuration["token"] = signed
	result = EditorSessionResult{DocumentID: doc.ID, SessionID: room.ID, ParticipantID: participant.ID, ConnectionID: connectionID, Generation: room.Generation, EditorURL: s.cfg.EditorURL + "/studio/?embed=1", ExpiresAt: expiry, Config: configuration}
	return result, nil
}

func officeError(err error) error {
	if err == nil {
		return nil
	}
	var e *Error
	if errors.As(err, &e) {
		return err
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return notFound(err)
	}
	return internalError(err)
}

type OfficeStatus struct {
	DocumentID      string    `json:"document_id"`
	ContentEngine   string    `json:"content_engine"`
	ContentEpoch    int64     `json:"content_epoch"`
	MetadataVersion int64     `json:"metadata_version"`
	Title           string    `json:"title"`
	SessionID       *string   `json:"session_id"`
	Generation      int64     `json:"generation"`
	State           string    `json:"state"`
	RevisionID      string    `json:"revision_id"`
	SavedAt         time.Time `json:"saved_at"`
	AllowedActions  []string  `json:"allowed_actions"`
	ServerTime      time.Time `json:"server_time"`
}

func (s *OfficeService) Status(ctx context.Context, userID, documentID string) (OfficeStatus, error) {
	var out OfficeStatus
	doc, err := s.authorizeDocument(ctx, s.db, userID, documentID, false)
	if err != nil {
		return out, err
	}
	var content store.DocumentOfficeContent
	if err = s.db.WithContext(ctx).First(&content, "document_id = ?", documentID).Error; err != nil {
		return out, officeError(err)
	}
	var rev store.DocumentOfficeRevision
	if err = s.db.WithContext(ctx).First(&rev, "id = ? AND document_id = ?", content.CurrentRevisionID, documentID).Error; err != nil {
		return out, officeError(err)
	}
	out = OfficeStatus{DocumentID: doc.ID, ContentEngine: EngineMagicDoc, ContentEpoch: doc.ContentEpoch, MetadataVersion: doc.MetadataVersion, Title: doc.Title, SessionID: content.CurrentSessionID, RevisionID: rev.ID, SavedAt: rev.CreatedAt, State: "sealed", AllowedActions: []string{"edit", "rename", "download", "delete", "share"}, ServerTime: s.now()}
	if content.CurrentSessionID != nil {
		var room store.DocumentOfficeSession
		if err = s.db.WithContext(ctx).First(&room, "id = ?", *content.CurrentSessionID).Error; err != nil {
			return out, officeError(err)
		}
		out.State = room.State
		out.Generation = room.Generation
	}
	return out, nil
}

func (s *OfficeService) revision(ctx context.Context, documentID, revisionID string) (store.DocumentOfficeRevision, error) {
	var r store.DocumentOfficeRevision
	err := s.db.WithContext(ctx).First(&r, "id = ? AND document_id = ?", revisionID, documentID).Error
	return r, officeError(err)
}
func (s *OfficeService) Download(ctx context.Context, userID, documentID, revisionID string) ([]byte, string, error) {
	doc, err := s.authorizeDocument(ctx, s.db, userID, documentID, false)
	if err != nil {
		return nil, "", err
	}
	rev, err := s.revision(ctx, documentID, revisionID)
	if err != nil {
		return nil, "", err
	}
	body, err := s.readBlob(ctx, rev.ObjectKey)
	return body, doc.Title, err
}
func (s *OfficeService) readBlob(ctx context.Context, key string) ([]byte, error) {
	r, err := s.storage.GetPrivate(ctx, key)
	if err != nil {
		return nil, internalError(err)
	}
	defer r.Close()
	data, err := io.ReadAll(io.LimitReader(r, s.cfg.MaxDocumentBytes+1))
	if err != nil {
		return nil, internalError(err)
	}
	if int64(len(data)) > s.cfg.MaxDocumentBytes {
		return nil, invalid("文档超过大小限制", nil)
	}
	return data, nil
}
func (s *OfficeService) Content(ctx context.Context, sessionID string) ([]byte, error) {
	var room store.DocumentOfficeSession
	if err := s.db.WithContext(ctx).First(&room, "id = ?", sessionID).Error; err != nil {
		return nil, officeError(err)
	}
	if room.State == "sealed" {
		return nil, notFound(nil)
	}
	var doc store.Document
	if err := s.db.WithContext(ctx).First(&doc, "id = ? AND content_engine = ? AND content_epoch = ?", room.DocumentID, EngineMagicDoc, room.ContentEpoch).Error; err != nil {
		return nil, officeError(err)
	}
	rev, err := s.revision(ctx, doc.ID, room.BaseRevisionID)
	if err != nil {
		return nil, err
	}
	return s.readBlob(ctx, rev.ObjectKey)
}

func (s *OfficeService) initialRevision(ctx context.Context, documentID string, data []byte, source string) (store.DocumentOfficeRevision, error) {
	var rev store.DocumentOfficeRevision
	if int64(len(data)) > s.cfg.MaxDocumentBytes {
		return rev, invalid("文档超过大小限制", nil)
	}
	if err := ValidateDOCX(data); err != nil {
		return rev, invalid("DOCX 文件无效", err)
	}
	rev = store.DocumentOfficeRevision{ID: uuid.NewString(), DocumentID: documentID, RevisionNo: 1, SHA256: digest(data), SizeBytes: int64(len(data)), Source: source, CreatedAt: s.now()}
	rev.ObjectKey = "documents/" + documentID + "/revisions/" + rev.ID + ".docx"
	if err := s.storage.PutPrivate(ctx, rev.ObjectKey, data); err != nil {
		return rev, internalError(err)
	}
	return rev, nil
}

func (s *OfficeService) AuthorizeParticipant(ctx context.Context, participantID, key string) (map[string]any, error) {
	var participant store.DocumentOfficeParticipant
	var room store.DocumentOfficeSession
	if err := s.db.WithContext(ctx).First(&participant, "id = ? AND revoked_at IS NULL", participantID).Error; err != nil {
		return nil, notFound(err)
	}
	if err := s.db.WithContext(ctx).First(&room, "id = ? AND document_key = ?", participant.SessionID, key).Error; err != nil {
		return nil, notFound(err)
	}
	if room.State != "opening" && room.State != "active" {
		return nil, notFound(nil)
	}
	doc, err := s.authorizeDocument(ctx, s.db, participant.UserID, room.DocumentID, false)
	if err != nil {
		return nil, err
	}
	if doc.ContentEpoch != room.ContentEpoch {
		return nil, notFound(nil)
	}
	if err = s.validateLogin(ctx, s.db, participant.UserID, participant.UserSessionID); err != nil {
		return nil, err
	}
	return map[string]any{"allowed": true, "participant_id": participant.ID, "session_id": room.ID, "generation": room.Generation, "user_id": participant.UserID, "expires_at": s.now().Add(20 * time.Second)}, nil
}

type OfficeEditEvent struct {
	ID            string    `json:"id"`
	ParticipantID string    `json:"participant_id"`
	Key           string    `json:"key"`
	OccurredAt    time.Time `json:"occurred_at"`
}

func (s *OfficeService) RecordEdit(ctx context.Context, event OfficeEditEvent) error {
	if event.ID == "" || len(event.ID) > 200 || event.OccurredAt.IsZero() || event.OccurredAt.After(s.now().Add(time.Minute)) {
		return invalid("编辑事件格式无效", nil)
	}
	return officeError(s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var p store.DocumentOfficeParticipant
		if err := tx.First(&p, "id = ?", event.ParticipantID).Error; err != nil {
			return err
		}
		var room store.DocumentOfficeSession
		if err := tx.First(&room, "id = ? AND document_key = ?", p.SessionID, event.Key).Error; err != nil {
			return err
		}
		if event.OccurredAt.Before(p.CreatedAt.Add(-time.Minute)) || (p.RevokedAt != nil && event.OccurredAt.After(*p.RevokedAt)) {
			return notFound(nil)
		}
		var doc store.Document
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&doc, "id = ? AND content_engine = ?", room.DocumentID, EngineMagicDoc).Error; err != nil {
			return err
		}
		e := store.DocumentOfficeEvent{ID: event.ID, SessionID: room.ID, ParticipantID: p.ID, OccurredAt: event.OccurredAt, CreatedAt: s.now()}
		result := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&e)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return nil
		}
		contributor := store.DocumentContributor{DocumentID: doc.ID, UserID: p.UserID, FirstEditedAt: event.OccurredAt, LastEditedAt: event.OccurredAt}
		if err := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "document_id"}, {Name: "user_id"}}, DoUpdates: clause.Assignments(map[string]any{"first_edited_at": gorm.Expr("CASE WHEN first_edited_at > ? THEN ? ELSE first_edited_at END", event.OccurredAt, event.OccurredAt), "last_edited_at": gorm.Expr("CASE WHEN last_edited_at < ? THEN ? ELSE last_edited_at END", event.OccurredAt, event.OccurredAt)})}).Create(&contributor).Error; err != nil {
			return err
		}
		var newer int64
		if err := tx.Table("document_office_events e").Joins("JOIN document_office_sessions r ON r.id=e.session_id").Where("r.document_id = ? AND e.occurred_at > ?", doc.ID, event.OccurredAt).Count(&newer).Error; err != nil {
			return err
		}
		if newer > 0 {
			return nil
		}
		return tx.Model(&doc).Updates(map[string]any{"updated_at": gorm.Expr("CASE WHEN updated_at < ? THEN ? ELSE updated_at END", event.OccurredAt, event.OccurredAt), "updated_by_user_id": p.UserID}).Error
	}))
}

func (s *OfficeService) marshal(value any) []byte { b, _ := json.Marshal(value); return b }
