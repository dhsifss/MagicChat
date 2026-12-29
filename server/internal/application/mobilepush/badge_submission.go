package mobilepush

import (
	"bytes"
	"encoding/json"
	"errors"
)

type badgeSubmission struct {
	Version int    `json:"submission_version"`
	Target  string `json:"target"`
	Badge   *int   `json:"badge,omitempty"`
}

// The existing encrypted submission snapshot pins both the target and optional
// badge. Legacy snapshots remain byte-for-byte valid and never gain a new badge
// during an idempotent replay. No migration or credential format change.
func encodeBadgeSubmission(target string, badge *int) (string, error) {
	if badge == nil {
		return target, nil
	}
	value, err := json.Marshal(badgeSubmission{Version: 1, Target: target, Badge: badge})
	return string(value), err
}
func decodeBadgeSubmission(raw string) (string, *int, error) {
	var fields map[string]json.RawMessage
	if json.Unmarshal([]byte(raw), &fields) != nil || fields["submission_version"] == nil {
		return raw, nil, nil
	}
	var value badgeSubmission
	decoder := json.NewDecoder(bytes.NewBufferString(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&value) != nil || value.Version != 1 || value.Target == "" || value.Badge == nil || *value.Badge < 0 || *value.Badge > 2147483647 {
		return "", nil, errors.New("invalid badge submission")
	}
	return value.Target, value.Badge, nil
}
