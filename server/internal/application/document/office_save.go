package document

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"app/internal/store"
	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type OfficeSaveResult struct {
	RequestID  string  `json:"request_id"`
	SessionID  string  `json:"session_id"`
	Generation int64   `json:"generation"`
	SaveSeq    int64   `json:"save_seq"`
	Status     string  `json:"status"`
	RevisionID *string `json:"revision_id"`
}

func saveResult(r store.DocumentOfficeSaveRequest, room store.DocumentOfficeSession) OfficeSaveResult {
	return OfficeSaveResult{RequestID: r.ID, SessionID: r.SessionID, Generation: room.Generation, SaveSeq: r.SaveSeq, Status: r.Status, RevisionID: r.RevisionID}
}
func (s *OfficeService) RequestSave(ctx context.Context, userID, loginID, documentID, key string) (OfficeSaveResult, error) {
	var result OfficeSaveResult
	if !s.Configured() {
		return result, officeUnavailable("文档服务未配置")
	}
	if _, err := uuid.Parse(key); err != nil {
		return result, invalid("Idempotency-Key 必须为 UUID", err)
	}
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		doc, err := s.authorizeDocument(ctx, tx, userID, documentID, true)
		if err != nil {
			return err
		}
		if err = s.validateLogin(ctx, tx, userID, loginID); err != nil {
			return err
		}
		var content store.DocumentOfficeContent
		if err = tx.First(&content, "document_id = ?", doc.ID).Error; err != nil {
			return err
		}
		if content.CurrentSessionID == nil {
			return officeConflict("文档尚未打开")
		}
		var room store.DocumentOfficeSession
		if err = tx.First(&room, "id = ?", *content.CurrentSessionID).Error; err != nil {
			return err
		}
		scope := digest([]byte("save:" + userID + ":" + loginID + ":" + documentID + ":" + key))
		var idem store.DocumentOfficeIdempotency
		if err = tx.First(&idem, "id = ?", scope).Error; err == nil {
			var req store.DocumentOfficeSaveRequest
			if err = tx.First(&req, "id = ?", idem.ResultID).Error; err != nil {
				return err
			}
			var original store.DocumentOfficeSession
			if err = tx.First(&original, "id = ?", req.SessionID).Error; err != nil {
				return err
			}
			result = saveResult(req, original)
			return nil
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if room.State == "recovering" || room.State == "finalizing" {
			return officeUnavailable("文档正在保存或恢复")
		}
		var req store.DocumentOfficeSaveRequest
		if room.State == "sealed" {
			req = store.DocumentOfficeSaveRequest{ID: uuid.NewString(), SessionID: room.ID, SaveSeq: room.NextSaveSeq + 1, Source: "manual", Status: "persisted", RevisionID: &content.CurrentRevisionID, CreatedAt: s.now(), UpdatedAt: s.now()}
			room.NextSaveSeq++
		} else if err = tx.Where("session_id = ? AND status IN ?", room.ID, []string{"queued", "processing", "recovering"}).First(&req).Error; errors.Is(err, gorm.ErrRecordNotFound) {
			room.NextSaveSeq++
			req = store.DocumentOfficeSaveRequest{ID: uuid.NewString(), SessionID: room.ID, SaveSeq: room.NextSaveSeq, Source: "manual", Status: "queued", CreatedAt: s.now(), UpdatedAt: s.now()}
		} else if err != nil {
			return err
		} else {
			return officeUnavailable("已有保存处理中，请稍后重试")
		}
		if err = tx.Create(&req).Error; err != nil {
			return err
		}
		if err = tx.Model(&room).Update("next_save_seq", room.NextSaveSeq).Error; err != nil {
			return err
		}
		if err = tx.Create(&store.DocumentOfficeIdempotency{ID: scope, RequestHash: digest([]byte(documentID)), ResultID: req.ID, CreatedAt: s.now()}).Error; err != nil {
			return err
		}
		result = saveResult(req, room)
		return nil
	})
	return result, officeError(err)
}

func (s *OfficeService) SaveStatus(ctx context.Context, userID, documentID, requestID string) (OfficeSaveResult, error) {
	var out OfficeSaveResult
	if _, err := s.authorizeDocument(ctx, s.db, userID, documentID, false); err != nil {
		return out, err
	}
	var req store.DocumentOfficeSaveRequest
	var room store.DocumentOfficeSession
	if err := s.db.WithContext(ctx).First(&req, "id = ?", requestID).Error; err != nil {
		return out, officeError(err)
	}
	if err := s.db.WithContext(ctx).First(&room, "id = ? AND document_id = ?", req.SessionID, documentID).Error; err != nil {
		return out, officeError(err)
	}
	return saveResult(req, room), nil
}

func (s *OfficeService) command(ctx context.Context, payload map[string]any) (int, error) {
	claims := jwt.MapClaims{}
	for k, v := range payload {
		claims[k] = v
	}
	claims["exp"] = s.now().Add(time.Minute).Unix()
	signed, err := s.token(s.cfg.JWTSecret, claims)
	if err != nil {
		return 0, err
	}
	payload["token"] = signed
	data, err := json.Marshal(payload)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.cfg.InternalURL+"/coauthoring/CommandService.ashx", bytes.NewReader(data))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := s.http.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("DocumentServer command status %d", res.StatusCode)
	}
	var out struct {
		Error int `json:"error"`
	}
	if err = json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&out); err != nil {
		return 0, err
	}
	return out.Error, nil
}

// Run keeps saves durable across process restarts. The context belongs to the
// HTTP server lifecycle; no detached goroutine owns document writes.
func (s *OfficeService) Run(ctx context.Context) {
	if !s.Configured() {
		return
	}
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	lastSchedule := time.Time{}
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if s.now().Sub(lastSchedule) >= s.cfg.SaveInterval {
				s.schedulePeriodic(ctx)
				lastSchedule = s.now()
			}
			s.processSaves(ctx)
			s.retryCallbacks(ctx)
		}
	}
}
func (s *OfficeService) schedulePeriodic(ctx context.Context) {
	var rooms []store.DocumentOfficeSession
	if s.db.WithContext(ctx).Where("state = ?", "active").Order("updated_at").Limit(100).Find(&rooms).Error != nil {
		return
	}
	for _, candidate := range rooms {
		_ = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			var doc store.Document
			if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&doc, "id = ? AND content_engine = ?", candidate.DocumentID, EngineMagicDoc).Error; err != nil {
				return err
			}
			var room store.DocumentOfficeSession
			if err := tx.First(&room, "id = ? AND state = ?", candidate.ID, "active").Error; err != nil {
				return err
			}
			var n int64
			if err := tx.Model(&store.DocumentOfficeSaveRequest{}).Where("session_id = ? AND status IN ?", room.ID, []string{"queued", "processing", "recovering"}).Count(&n).Error; err != nil || n > 0 {
				return err
			}
			room.NextSaveSeq++
			if err := tx.Model(&room).Update("next_save_seq", room.NextSaveSeq).Error; err != nil {
				return err
			}
			return tx.Create(&store.DocumentOfficeSaveRequest{ID: uuid.NewString(), SessionID: room.ID, SaveSeq: room.NextSaveSeq, Source: "timer", Status: "queued", CreatedAt: s.now(), UpdatedAt: s.now()}).Error
		})
	}
}
func (s *OfficeService) processSaves(ctx context.Context) {
	var requests []store.DocumentOfficeSaveRequest
	if s.db.WithContext(ctx).Where("status IN ? AND (lease_until IS NULL OR lease_until < ?)", []string{"queued", "processing", "recovering"}, s.now()).Order("created_at").Limit(20).Find(&requests).Error != nil {
		return
	}
	for _, r := range requests {
		until := s.now().Add(time.Minute)
		claim := s.db.WithContext(ctx).Model(&r).Where("status IN ? AND (lease_until IS NULL OR lease_until < ?)", []string{"queued", "processing", "recovering"}, s.now()).Updates(map[string]any{"status": "processing", "lease_until": until, "attempts": gorm.Expr("attempts + 1")})
		if claim.Error != nil || claim.RowsAffected != 1 {
			continue
		}
		var room store.DocumentOfficeSession
		if s.db.WithContext(ctx).First(&room, "id = ?", r.SessionID).Error != nil {
			continue
		}
		if room.State == "sealed" {
			s.db.WithContext(ctx).Model(&r).Updates(map[string]any{"status": "persisted", "revision_id": room.LastSavedRevisionID})
			continue
		}
		if room.State != "active" && room.State != "opening" {
			continue
		}
		code, err := s.command(ctx, map[string]any{"c": "forcesave", "key": room.DocumentKey, "userdata": string(s.marshal(map[string]any{"request_id": r.ID, "save_seq": r.SaveSeq}))})
		if err != nil {
			retry := s.now().Add(5 * time.Second)
			s.db.WithContext(ctx).Model(&r).Where("status = ?", "processing").Updates(map[string]any{"lease_until": retry, "last_error": "DocumentServer command unavailable"})
			continue
		}
		if code == 4 {
			confirmed, stateErr := s.confirmSaved(ctx, room.DocumentKey)
			if stateErr == nil && confirmed {
				var latest store.DocumentOfficeSession
				if s.db.WithContext(ctx).First(&latest, "id = ?", room.ID).Error == nil {
					s.db.WithContext(ctx).Model(&r).Where("status = ?", "processing").Updates(map[string]any{"status": "persisted", "revision_id": latest.LastSavedRevisionID, "last_error": ""})
				}
			} else {
				retry := s.now().Add(5 * time.Second)
				s.db.WithContext(ctx).Model(&r).Where("status = ?", "processing").Updates(map[string]any{"lease_until": retry, "last_error": "Waiting for confirmed snapshot"})
			}
			continue
		}
		if code != 0 {
			retry := s.now().Add(5 * time.Second)
			s.db.WithContext(ctx).Model(&r).Where("status = ?", "processing").Updates(map[string]any{"status": "recovering", "lease_until": retry, "last_error": fmt.Sprint("DocumentServer error ", code)})
		}
	}
}

type officeCallback struct {
	Key      string `json:"key"`
	Status   int    `json:"status"`
	URL      string `json:"url"`
	Userdata string `json:"userdata"`
}

func (s *OfficeService) VerifyCallback(raw []byte, authorization string) error {
	var body map[string]any
	if json.Unmarshal(raw, &body) != nil {
		return invalid("回调格式无效", nil)
	}
	token := strings.TrimPrefix(authorization, "Bearer ")
	if token == "" {
		token, _ = body["token"].(string)
	}
	claims, err := s.verify(token, s.cfg.JWTSecret)
	if err != nil {
		return err
	}
	delete(body, "token")
	payload, ok := claims["payload"].(map[string]any)
	if !ok {
		payload = map[string]any{}
		for k, v := range claims {
			if k != "exp" && k != "iat" && k != "nbf" {
				payload[k] = v
			}
		}
	}
	if !bytes.Equal(s.marshal(body), s.marshal(payload)) {
		return officeConflict("回调签名与正文不匹配")
	}
	return nil
}

func (s *OfficeService) fetchOutput(ctx context.Context, raw string, key string) ([]byte, error) {
	return s.fetchOutputAttempt(ctx, raw, key, true)
}

func (s *OfficeService) fetchOutputAttempt(ctx context.Context, raw, key string, recoverExpired bool) ([]byte, error) {
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Fragment != "" {
		return nil, invalid("回调文件地址无效", err)
	}
	internal, _ := url.Parse(s.cfg.InternalURL)
	public, _ := url.Parse(s.cfg.EditorURL)
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, invalid("回调文件地址无效", nil)
	}
	if u.Host != internal.Host && u.Host != public.Host {
		return nil, invalid("回调文件地址不受信任", nil)
	}
	if !strings.HasPrefix(u.Path, "/cache/files/") {
		return nil, invalid("回调文件路径不受信任", nil)
	}
	u.Scheme = internal.Scheme
	u.Host = internal.Host
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	res, err := s.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusForbidden && recoverExpired {
		// Only renew a previously authenticated callback's exact cached output.
		parts := strings.Split(strings.TrimPrefix(u.Path, "/cache/files/data/"), "/")
		if !strings.HasPrefix(u.Path, "/cache/files/data/") || len(parts) < 2 || !strings.HasPrefix(parts[0], key+"_") || parts[1] != "output.docx" || key == "" {
			return nil, fmt.Errorf("expired output path cannot be recovered")
		}
		token, err := s.scopedToken("recover-output", key, s.now().Add(time.Minute))
		if err != nil {
			return nil, err
		}
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, s.cfg.InternalURL+"/magicchat/recover-output?key="+url.QueryEscape(key)+"&object="+url.QueryEscape(parts[0]+"/"+parts[1]), nil)
		if err != nil {
			return nil, err
		}
		request.Header.Set("Authorization", "Bearer "+token)
		response, err := s.http.Do(request)
		if err != nil {
			return nil, err
		}
		defer response.Body.Close()
		var result struct {
			URL string `json:"url"`
		}
		if response.StatusCode != 200 || json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&result) != nil {
			return nil, fmt.Errorf("cached output recovery unavailable")
		}
		return s.fetchOutputAttempt(ctx, result.URL, key, false)
	}
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("output status %d", res.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, s.cfg.MaxDocumentBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > s.cfg.MaxDocumentBytes {
		return nil, fmt.Errorf("output exceeds size limit")
	}
	if err = ValidateDOCX(data); err != nil {
		return nil, err
	}
	return data, nil
}

func (s *OfficeService) Callback(ctx context.Context, sessionID string, raw []byte) error {
	var cb officeCallback
	if err := json.Unmarshal(raw, &cb); err != nil {
		return invalid("回调格式无效", err)
	}
	var room store.DocumentOfficeSession
	if err := s.db.WithContext(ctx).First(&room, "id = ? AND document_key = ?", sessionID, cb.Key).Error; err != nil {
		return officeError(err)
	}
	if cb.Status == 1 {
		if room.State == "opening" {
			s.db.WithContext(ctx).Model(&room).Where("state = ?", "opening").Update("state", "active")
		}
		return nil
	}
	if cb.Status == 3 || cb.Status == 7 {
		s.db.WithContext(ctx).Model(&room).Where("state <> ?", "sealed").Updates(map[string]any{"state": "recovering", "last_error": "DocumentServer save failed"})
		return officeUnavailable("文档保存失败，正在恢复")
	}
	if cb.Status == 4 {
		return officeError(s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			var doc store.Document
			if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Unscoped().First(&doc, "id = ?", room.DocumentID).Error; err != nil {
				return err
			}
			return tx.Model(&store.DocumentOfficeSession{}).Where("id = ? AND state IN ?", room.ID, []string{"opening", "active", "finalizing"}).Updates(map[string]any{"state": "sealed"}).Error
		}))
	}
	if cb.Status != 2 && cb.Status != 6 {
		return invalid("不支持的回调状态", nil)
	}
	var data map[string]any
	_ = json.Unmarshal(raw, &data)
	delete(data, "token")
	normalized := s.marshal(data)
	var receipt store.DocumentOfficeCallback
	err := s.db.WithContext(ctx).Where("session_id = ? AND digest = ?", room.ID, digest(normalized)).First(&receipt).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		receipt = store.DocumentOfficeCallback{ID: uuid.NewString(), SessionID: room.ID, Digest: digest(normalized), Status: cb.Status, State: "received", Payload: normalized, CreatedAt: s.now(), UpdatedAt: s.now()}
		receipt.ObjectKey = "documents/" + room.DocumentID + "/callbacks/" + receipt.ID + ".docx"
		if err = s.db.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&receipt).Error; err != nil {
			return internalError(err)
		}
		if err = s.db.WithContext(ctx).Where("session_id = ? AND digest = ?", room.ID, receipt.Digest).First(&receipt).Error; err != nil {
			return internalError(err)
		}
	} else if err != nil {
		return internalError(err)
	}
	if receipt.State == "committed" || receipt.State == "isolated" {
		return nil
	}
	if cb.Status == 2 {
		if err = s.db.WithContext(ctx).Model(&room).Where("state <> ?", "sealed").Updates(map[string]any{"state": "finalizing"}).Error; err != nil {
			return internalError(err)
		}
	}
	// Reuse a validated staging object after a database/response failure.
	output, err := s.readBlob(ctx, receipt.ObjectKey)
	if err != nil {
		output, err = s.fetchOutput(ctx, cb.URL, cb.Key)
		if err == nil {
			err = s.storage.PutPrivate(ctx, receipt.ObjectKey, output)
		}
	}
	if err != nil {
		s.db.WithContext(ctx).Model(&receipt).Updates(map[string]any{"state": "retry", "last_error": "DocumentServer output unavailable"})
		if cb.Status == 2 {
			s.db.WithContext(ctx).Model(&room).Where("state <> ?", "sealed").Updates(map[string]any{"state": "recovering", "last_error": "Final document output unavailable"})
		}
		return officeUnavailable("文档文件暂时无法保存")
	}
	return officeError(s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var doc store.Document
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Unscoped().First(&doc, "id = ?", room.DocumentID).Error; err != nil {
			return err
		}
		if err := tx.First(&room, "id = ?", sessionID).Error; err != nil {
			return err
		}
		if err := tx.First(&receipt, "id = ?", receipt.ID).Error; err != nil {
			return err
		}
		if receipt.State == "committed" || receipt.State == "isolated" {
			return nil
		}
		if room.State == "sealed" || doc.DeletedAt.Valid || doc.ContentEngine == nil || *doc.ContentEngine != EngineMagicDoc || doc.ContentEpoch != room.ContentEpoch {
			return tx.Model(&receipt).Update("state", "isolated").Error
		}
		var request store.DocumentOfficeSaveRequest
		if cb.Status == 6 {
			var user struct {
				RequestID string `json:"request_id"`
				SaveSeq   int64  `json:"save_seq"`
			}
			if json.Unmarshal([]byte(cb.Userdata), &user) != nil {
				return officeConflict("保存请求标识缺失")
			}
			if err := tx.First(&request, "id = ? AND session_id = ? AND save_seq = ?", user.RequestID, room.ID, user.SaveSeq).Error; err != nil {
				return err
			}
			if request.SaveSeq <= room.PublishedSaveSeq {
				return tx.Model(&receipt).Update("state", "isolated").Error
			}
		}
		var content store.DocumentOfficeContent
		if err := tx.First(&content, "document_id = ?", doc.ID).Error; err != nil {
			return err
		}
		if content.CurrentSessionID == nil || *content.CurrentSessionID != room.ID {
			return tx.Model(&receipt).Update("state", "isolated").Error
		}
		var current store.DocumentOfficeRevision
		if err := tx.First(&current, "id = ?", content.CurrentRevisionID).Error; err != nil {
			return err
		}
		rev := store.DocumentOfficeRevision{ID: uuid.NewString(), DocumentID: doc.ID, RevisionNo: current.RevisionNo + 1, ObjectKey: receipt.ObjectKey, SHA256: digest(output), SizeBytes: int64(len(output)), Source: "force-save", CreatedAt: s.now()}
		if cb.Status == 2 {
			rev.Source = "final-save"
		}
		if err := tx.Create(&rev).Error; err != nil {
			return err
		}
		if err := tx.Model(&content).Update("current_revision_id", rev.ID).Error; err != nil {
			return err
		}
		updates := map[string]any{"last_saved_revision_id": rev.ID, "last_saved_at": s.now(), "last_error": ""}
		if cb.Status == 2 {
			updates["state"] = "sealed"
		} else {
			updates["published_save_seq"] = request.SaveSeq
		}
		if err := tx.Model(&room).Updates(updates).Error; err != nil {
			return err
		}
		if cb.Status == 2 {
			if err := tx.Model(&store.DocumentOfficeSaveRequest{}).Where("session_id = ? AND status IN ?", room.ID, []string{"queued", "processing", "recovering"}).Updates(map[string]any{"status": "persisted", "revision_id": rev.ID, "last_error": ""}).Error; err != nil {
				return err
			}
		} else {
			if err := tx.Model(&request).Updates(map[string]any{"status": "persisted", "revision_id": rev.ID, "last_error": ""}).Error; err != nil {
				return err
			}
		}
		if err := tx.Model(&doc).Update("updated_at", s.now()).Error; err != nil {
			return err
		}
		return tx.Model(&receipt).Updates(map[string]any{"state": "committed", "revision_id": rev.ID, "last_error": ""}).Error
	}))
}

func (s *OfficeService) retryCallbacks(ctx context.Context) {
	var receipts []store.DocumentOfficeCallback
	if s.db.WithContext(ctx).Where("state IN ? AND updated_at < ?", []string{"received", "retry"}, s.now().Add(-5*time.Second)).Order("created_at").Limit(10).Find(&receipts).Error != nil {
		return
	}
	for _, receipt := range receipts {
		// Reprocessing uses the persisted, previously authenticated payload.
		// Publication remains serialized and fenced in Callback's transaction.
		_ = s.Callback(ctx, receipt.SessionID, receipt.Payload)
	}
}

func (s *OfficeService) confirmSaved(ctx context.Context, key string) (bool, error) {
	token, err := s.scopedToken("state", "magicdoc", s.now().Add(time.Minute))
	if err != nil {
		return false, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.cfg.InternalURL+"/magicchat/state?key="+url.QueryEscape(key), nil)
	if err != nil {
		return false, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := s.http.Do(req)
	if err != nil {
		return false, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return false, fmt.Errorf("snapshot confirmation failed")
	}
	var out struct {
		Persisted bool `json:"persisted"`
		Empty     bool `json:"empty"`
	}
	err = json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&out)
	return out.Persisted || out.Empty, err
}
