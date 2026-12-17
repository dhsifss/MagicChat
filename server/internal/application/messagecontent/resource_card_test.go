package messagecontent

import (
	"context"
	"encoding/json"
	"testing"
)

func TestResourceMetadataSurvivesNormalizationAndForwarding(t *testing.T) {
	service := NewService(Dependencies{})
	for _, raw := range []string{
		`{"type":"card","title":"年度预算","description":"在线表格","url":"/documents/external/docs/budget","format":".XLSX","source":"native"}`,
		`{"type":"text","content":"视频会议已结束。","rtc":{"session_id":"11111111-1111-4111-8111-111111111111","purpose":"session_ended","version":2,"kind":"meeting","media_mode":"video","duration_seconds":125}}`,
	} {
		normalized, err := service.Normalize(context.Background(), json.RawMessage(raw))
		if err != nil {
			t.Fatal(err)
		}
		var expected map[string]any
		_ = json.Unmarshal(normalized, &expected)
		forwarded, _, _, err := service.SanitizeForwardBody(normalized, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		var actual map[string]any
		_ = json.Unmarshal(forwarded, &actual)
		if expected["type"] == "card" {
			if actual["format"] != "xlsx" || actual["source"] != "native" {
				t.Fatalf("lost document metadata: %s", forwarded)
			}
		} else {
			reference, ok := actual["rtc"].(map[string]any)
			if !ok || reference["duration_seconds"] != float64(125) || reference["media_mode"] != "video" {
				t.Fatalf("lost meeting metadata: %s", forwarded)
			}
		}
	}
}
func TestInvalidResourceMetadataCannotEnterNormalMessages(t *testing.T) {
	service := NewService(Dependencies{})
	for _, raw := range []string{
		`{"type":"card","title":"预算","url":"/documents/external/docs/budget","format":"executable"}`,
		`{"type":"card","title":"预算","url":"/documents/external/docs/budget","format":"xlsx","source":"unexpected"}`,
		`{"type":"text","content":"会议","rtc":{"session_id":"not-a-uuid","purpose":"meeting_started","version":1}}`,
	} {
		if _, err := service.Normalize(context.Background(), json.RawMessage(raw)); err == nil {
			t.Fatalf("accepted invalid metadata: %s", raw)
		}
	}
}
