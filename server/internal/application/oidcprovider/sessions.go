package oidcprovider

import (
	"net/http"
	"time"

	"app/internal/auth"
	"app/internal/store"
)

func (s *Service) SessionsCheck(w http.ResponseWriter, r *http.Request) {
	securityHeaders(w)
	req, e := s.Authenticate(r.Context(), bearer(r), "identity.sessions.check", false)
	if e != nil {
		fail(w, 401, "invalid_token")
		return
	}
	var body struct {
		Sessions []struct {
			Subject string `json:"subject"`
			SID     string `json:"sid"`
		} `json:"sessions"`
	}
	if decodeJSON(r, &body) != nil || len(body.Sessions) == 0 || len(body.Sessions) > 100 {
		fail(w, 400, "invalid_request")
		return
	}
	started := time.Now()
	until := started.Add(5 * time.Second)
	result := make([]map[string]any, 0, len(body.Sessions))
	for _, item := range body.Sessions {
		// Unknown and out-of-scope subjects are indistinguishable and disclose no account state.
		valid := false
		parentUntil := started
		var row store.OIDCRecord
		e := s.Storage.db(r.Context()).First(&row, "kind = ? AND key = ? AND client_id = ? AND subject = ? AND active = ?", "parent", auth.HashSessionToken(item.SID), req.GetClient().GetID(), item.Subject, true).Error
		if e == nil {
			_, expiry, err := s.Storage.Parent(r.Context(), row.ParentID, item.Subject)
			if err == nil && s.SID(req.GetClient().GetID(), row.ParentID) == item.SID {
				valid = true
				parentUntil = expiry
			}
		}
		validUntil := until
		if parentUntil.Before(validUntil) {
			validUntil = parentUntil
		}
		result = append(result, map[string]any{"subject": item.Subject, "sid": item.SID, "active": valid, "account_active": valid, "parent_active": valid, "client_approved": true, "parent_valid_until": parentUntil, "valid_until": validUntil})
	}
	writeJSON(w, 200, map[string]any{"sessions": result, "valid_until": until})
}
