package servicedelegation

import (
	"app/internal/store"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"github.com/go-jose/go-jose/v3"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"time"
)

func RotateSigningKey(db *gorm.DB, key *rsa.PrivateKey, compromised ...string) error {
	row, cfg, err := ReadSettings(db, "UPDATE")
	if err != nil {
		return err
	}
	remove := ""
	if len(compromised) > 0 {
		remove = compromised[0]
	}
	if remove != "" {
		found := false
		for _, k := range cfg.SigningKeys {
			if k.KeyID == remove {
				found = true
			}
		}
		if !found {
			return invalid("委托签名密钥不存在")
		}
		cfg.Activation = uuid.NewString()
	}
	keys := []jose.JSONWebKey{{Key: key, KeyID: uuid.NewString(), Algorithm: "RS256", Use: "sig"}}
	for _, old := range cfg.SigningKeys {
		if old.KeyID != remove {
			keys = append(keys, old.Public())
		}
	}
	cfg.SigningKeys = keys
	if cfg.NonceKey == "" {
		b := make([]byte, 32)
		if _, err = rand.Read(b); err != nil {
			return err
		}
		cfg.NonceKey = base64.RawURLEncoding.EncodeToString(b)
	}
	data, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	return db.Model(&store.ServiceDelegationSettings{}).Where("id = ?", 1).Updates(map[string]any{"payload": string(data), "version": row.Version + 1, "updated_at": time.Now().UTC()}).Error
}
