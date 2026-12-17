package servicedelegation

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"

	"app/internal/config"
	"app/internal/store"
	"github.com/go-jose/go-jose/v3"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func ReadSettings(db *gorm.DB, strength string) (store.ServiceDelegationSettings, Settings, error) {
	var row store.ServiceDelegationSettings
	q := db
	if strength != "" {
		q = q.Clauses(clause.Locking{Strength: strength})
	}
	err := q.First(&row, "id = ?", 1).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		row = store.ServiceDelegationSettings{ID: 1, Version: 1, Payload: "{}", UpdatedAt: time.Now().UTC()}
		if err = db.Clauses(clause.OnConflict{DoNothing: true}).Create(&row).Error; err != nil {
			return row, Settings{}, err
		}
		q = db
		if strength != "" {
			q = q.Clauses(clause.Locking{Strength: strength})
		}
		err = q.First(&row, "id = ?", 1).Error
	}
	var cfg Settings
	if err == nil {
		err = json.Unmarshal([]byte(row.Payload), &cfg)
	}
	return row, cfg, err
}
func View(db *gorm.DB, clients []config.OIDCClient) (State, int64, error) {
	row, cfg, err := ReadSettings(db, "")
	if err != nil {
		return State{}, 0, err
	}
	view := State{Config: cfg.Config, ActivationGeneration: cfg.Activation, Bindings: []Binding{}, ScopeCatalog: ScopeCatalog()}
	if view.Senders == nil {
		view.Senders = []Sender{}
	}
	if view.Resources == nil {
		view.Resources = []Resource{}
	}
	if view.Policies == nil {
		view.Policies = []Policy{}
	}
	// Optional policy lists are arrays in the management contract, including
	// configurations saved with omitted or null fields by API clients.
	for i := range view.Policies {
		if view.Policies[i].SubjectIDs == nil {
			view.Policies[i].SubjectIDs = []string{}
		}
		if view.Policies[i].IdentityContext == nil {
			view.Policies[i].IdentityContext = []string{}
		}
	}
	ids := make([]string, 0, len(cfg.Instances))
	for id := range cfg.Instances {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	for _, id := range ids {
		var instance string
		for _, c := range clients {
			if c.ID == id {
				instance = c.InstanceID
				break
			}
		}
		view.Bindings = append(view.Bindings, Binding{id, cfg.Instances[id], instance == "" || instance != cfg.Instances[id]})
	}
	// The registry is authoritative after Secret resets and disablement.
	var keys []store.ServiceDelegationSenderKey
	if len(view.Senders) > 0 {
		if err = db.Where("active = ?", true).Find(&keys).Error; err != nil {
			return State{}, 0, err
		}
	}
	for i := range view.Senders {
		view.Senders[i].DPoPJKTs = []string{}
		c, ok := clientByID(clients, view.Senders[i].ClientID)
		for _, k := range keys {
			if ok && k.OwnerInstance == cfg.Instances[c.ID] && k.OwnerInstance == c.InstanceID && k.CredentialGeneration == c.CredentialGeneration {
				view.Senders[i].DPoPJKTs = append(view.Senders[i].DPoPJKTs, k.JKT)
			}
		}
		slices.Sort(view.Senders[i].DPoPJKTs)
	}
	return view, row.Version, nil
}

var scopeName = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]*\.[A-Za-z0-9_.:-]+$`)

func set(values []string, validate func(string) bool) bool {
	seen := map[string]bool{}
	for _, v := range values {
		if seen[v] || !validate(v) {
			return false
		}
		seen[v] = true
	}
	return true
}
func subset(a, b []string) bool {
	for _, v := range a {
		if !slices.Contains(b, v) {
			return false
		}
	}
	return true
}
func validUUID(v string) bool { u, e := uuid.Parse(v); return e == nil && u.String() == v }
func jktValid(v string) bool {
	b, e := base64.RawURLEncoding.DecodeString(v)
	return e == nil && len(b) == 32 && base64.RawURLEncoding.EncodeToString(b) == v
}
func validScopes(v []string) bool {
	return len(v) > 0 && len(v) <= 100 && set(v, func(s string) bool { return len(s) <= 120 && scopeName.MatchString(s) && !strings.Contains(s, "*") })
}
func approved(p Policy, subject string) bool {
	return p.SubjectPolicy == "active_users" || slices.Contains(p.SubjectIDs, subject)
}
func policyShrunk(old, next Policy) bool {
	return old.Enabled && !next.Enabled || !subset(old.Scopes, next.Scopes) || !subset(old.IdentityContext, next.IdentityContext) || old.SubjectPolicy == "active_users" && next.SubjectPolicy != "active_users" || old.SubjectPolicy == "allowlist" && next.SubjectPolicy == "allowlist" && !subset(old.SubjectIDs, next.SubjectIDs)
}
func SaveSettings(db *gorm.DB, clients []config.OIDCClient, expected int64, input Config, reapprove []string) error {
	row, old, err := ReadSettings(db, "UPDATE")
	if err != nil {
		return err
	}
	if row.Version != expected {
		return ErrConflict
	}
	if len(input.Senders) > 100 || len(input.Resources) > 100 || len(input.Policies) > 1000 {
		return invalid("委托配置过大")
	}
	next := old
	next.Config = input
	if next.Instances == nil {
		next.Instances = map[string]string{}
	}
	if next.ResourceGenerations == nil {
		next.ResourceGenerations = map[string]string{}
	}
	if next.PolicyGenerations == nil {
		next.PolicyGenerations = map[string]string{}
	}
	if next.Activation == "" || old.Config.Enabled != input.Enabled {
		next.Activation = uuid.NewString()
	}
	rebinding := map[string]bool{}
	if !set(reapprove, func(id string) bool {
		c, ok := clientByID(clients, id)
		bound := old.Instances[id]
		return ok && bound != "" && bound != c.InstanceID
	}) {
		return invalid("重新批准名单必须是当前实例失配的客户端")
	}
	for _, id := range reapprove {
		rebinding[id] = true
	}
	referenced := map[string]bool{}
	bind := func(id string) error {
		c, ok := clientByID(clients, id)
		bound := old.Instances[id]
		if !ok && bound == "" {
			return invalid("来源和目标必须已登记且启用")
		}
		if bound == "" || rebinding[id] {
			next.Instances[id] = c.InstanceID
		}
		referenced[id] = true
		return nil
	}
	senders := map[string]Sender{}
	resources := map[string]Resource{}
	policies := map[string]Policy{}
	for _, p := range old.Config.Policies {
		policies[edge(p.SourceClientID, p.TargetClientID)] = p
	}
	for _, sender := range input.Senders {
		if _, exists := senders[sender.ClientID]; exists || len(sender.DPoPJKTs) > 16 || !set(sender.DPoPJKTs, jktValid) {
			return invalid("来源或 DPoP 指纹无效或重复")
		}
		if err = bind(sender.ClientID); err != nil {
			return err
		}
		senders[sender.ClientID] = sender
	}
	audiences := map[string]bool{"magicchat-integrations": true}
	for _, c := range clients {
		audiences[c.ID] = true
	}
	for i, r := range input.Resources {
		if _, exists := resources[r.ClientID]; exists || r.Audience == "" || len(r.Audience) > 200 || strings.ContainsAny(r.Audience, " \t\r\n") || audiences[r.Audience] || !validResourceScopes(r.Audience, r.Scopes) {
			return invalid("目标、audience 或 scopes 无效或重复")
		}
		if err = bind(r.ClientID); err != nil {
			return err
		}
		audiences[r.Audience] = true
		if rebinding[r.ClientID] {
			r.Enabled = false
			next.Config.Resources[i] = r
		}
		var prior *Resource
		for _, o := range old.Config.Resources {
			if o.ClientID == r.ClientID {
				copy := o
				prior = &copy
			}
		}
		if prior == nil || rebinding[r.ClientID] || prior.Audience != r.Audience || prior.Enabled && !r.Enabled || !subset(prior.Scopes, r.Scopes) {
			next.ResourceGenerations[r.ClientID] = uuid.NewString()
		}
		resources[r.ClientID] = r
	}
	seen := map[string]bool{}
	for i, p := range input.Policies {
		key := edge(p.SourceClientID, p.TargetClientID)
		r, ok := resources[p.TargetClientID]
		sender, senderOK := senders[p.SourceClientID]
		if p.SubjectPolicy == "" {
			p.SubjectPolicy = "allowlist"
		}
		if seen[key] || !ok || !senderOK || p.SourceClientID == p.TargetClientID || p.ApprovalSource != "admin_policy" || !validScopes(p.Scopes) || !subset(p.Scopes, r.Scopes) || len(p.SubjectIDs) > 1000 || !set(p.SubjectIDs, validUUID) || !set(p.IdentityContext, func(v string) bool { return v == "groups.membership" }) || p.SubjectPolicy != "allowlist" && p.SubjectPolicy != "active_users" || p.SubjectPolicy == "active_users" && len(p.SubjectIDs) > 0 {
			return invalid("委托策略、用户范围或身份上下文无效")
		}
		seen[key] = true
		// Lifecycle prerequisites gate activation, not emergency shutdown or
		// retention of a disabled configuration. Structural checks above and
		// key ownership/retirement checks below remain mandatory for every save.
		if input.Enabled && len(p.SubjectIDs) > 0 {
			var count int64
			if err = db.Model(&store.User{}).Where("id IN ? AND status = ?", p.SubjectIDs, store.UserStatusActive).Count(&count).Error; err != nil {
				return err
			}
			if count != int64(len(p.SubjectIDs)) {
				return invalid("用户范围包含未知或停用用户")
			}
		}
		if rebinding[p.SourceClientID] || rebinding[p.TargetClientID] {
			p.Enabled = false
		}
		if input.Enabled && p.Enabled && len(sender.DPoPJKTs) == 0 {
			return invalid("启用委托策略前必须批准来源 DPoP 密钥")
		}
		prior, exists := policies[key]
		if !exists || rebinding[p.SourceClientID] || rebinding[p.TargetClientID] || policyShrunk(prior, p) {
			next.PolicyGenerations[key] = uuid.NewString()
		}
		next.Config.Policies[i] = p
	}
	// Preserve binding history, including removed references, so delete/readd cannot rebind.
	for _, id := range reapprove {
		if !referenced[id] {
			return invalid("重新批准必须完整提交关联配置")
		}
		for _, p := range old.Config.Policies {
			if (p.SourceClientID == id || p.TargetClientID == id) && !seen[edge(p.SourceClientID, p.TargetClientID)] {
				return invalid("重新批准必须完整提交关联策略")
			}
		}
	}
	// Retire removals before admitting new keys. A retired key can never be revived.
	var active []store.ServiceDelegationSenderKey
	if err = db.Where("active = ?", true).Find(&active).Error; err != nil {
		return err
	}
	now := time.Now().UTC()
	desired := map[string]bool{}
	for _, sender := range input.Senders {
		c, ok := clientByID(clients, sender.ClientID)
		instance := next.Instances[sender.ClientID]
		for _, jkt := range sender.DPoPJKTs {
			desired[jkt] = true
			var k store.ServiceDelegationSenderKey
			err = db.First(&k, "jkt = ?", jkt).Error
			if errors.Is(err, gorm.ErrRecordNotFound) {
				if !ok || instance != c.InstanceID {
					return invalid("失配来源不能批准新密钥")
				}
				k = store.ServiceDelegationSenderKey{JKT: jkt, OwnerInstance: instance, CredentialGeneration: c.CredentialGeneration, Active: true, CreatedAt: now}
				if err = db.Create(&k).Error; err != nil {
					return err
				}
			} else if err != nil {
				return err
			} else if !k.Active || k.OwnerInstance != instance || !ok || k.CredentialGeneration != c.CredentialGeneration {
				return invalid("DPoP 指纹已退休或属于其他实例/凭据版本")
			}
		}
	}
	for _, k := range active {
		if !desired[k.JKT] {
			if err = db.Model(&k).Updates(map[string]any{"active": false, "retired_at": now}).Error; err != nil {
				return err
			}
		}
	}
	if input.Enabled && len(next.SigningKeys) == 0 {
		key, e := rsa.GenerateKey(rand.Reader, 3072)
		if e != nil {
			return e
		}
		next.SigningKeys = []jose.JSONWebKey{{Key: key, KeyID: uuid.NewString(), Algorithm: "RS256", Use: "sig"}}
		b := make([]byte, 32)
		if _, e = rand.Read(b); e != nil {
			return e
		}
		next.NonceKey = base64.RawURLEncoding.EncodeToString(b)
	}
	data, err := json.Marshal(next)
	if err != nil {
		return err
	}
	return db.Model(&row).Updates(map[string]any{"version": row.Version + 1, "payload": string(data), "updated_at": now}).Error
}
func RetireClientKeys(db *gorm.DB, instance string) error {
	return db.Model(&store.ServiceDelegationSenderKey{}).Where("owner_instance = ? AND active = ?", instance, true).Updates(map[string]any{"active": false, "retired_at": time.Now().UTC()}).Error
}
func ActiveKey(db *gorm.DB, c config.OIDCClient, jkt string) (bool, error) {
	var n int64
	err := db.Model(&store.ServiceDelegationSenderKey{}).Where("jkt = ? AND owner_instance = ? AND credential_generation = ? AND active = ?", jkt, c.InstanceID, c.CredentialGeneration, true).Count(&n).Error
	return n == 1, err
}
