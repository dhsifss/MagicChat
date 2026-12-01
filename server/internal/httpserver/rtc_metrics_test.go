package httpserver

import (
	"app/internal/application/rtc"
	"strings"
	"testing"

	"github.com/prometheus/common/expfmt"
	"github.com/prometheus/common/model"
)

func TestRTCControlMetricsAreValidPrometheusAndBounded(t *testing.T) {
	m := rtc.QueueMetrics{Usage: map[string]int64{"rooms": 2}, Limits: map[string]int64{"rooms": 10}, Backlog: map[string]int64{"cleanup": 1}, OldestQueuedSeconds: map[string]float64{"cleanup": 1.2}, PendingPermissions: 1, OldestPermissionSeconds: 6,
		Control: rtc.ControlSnapshot{Operations: map[string]rtc.ControlOperationMetrics{"inspect": {Inflight: 1, Results: map[string]int64{"success": 2, "timeout": 1}, DurationCount: 3, DurationSum: 1.75, DurationBuckets: []int64{0, 0, 1, 2, 3, 3, 3, 3, 3}}}, Queue: map[string]rtc.QueueObservation{"cleanup": {Count: 1, Sum: 1.2, Buckets: []int64{0, 0, 0, 0, 0, 1, 1, 1, 1}}}, Rejections: map[string]int64{"rooms": 2}}}
	var text strings.Builder
	writeRTCControlMetrics(&text, m)
	parser := expfmt.NewTextParser(model.UTF8Validation)
	families, err := parser.TextToMetricFamilies(strings.NewReader(text.String()))
	if err != nil {
		t.Fatal(err)
	}
	hist := families["magicchat_rtc_control_duration_seconds"].Metric[0].GetHistogram()
	if hist.GetSampleCount() != 3 || hist.GetSampleSum() != 1.75 {
		t.Fatalf("invalid histogram: %+v", hist)
	}
	for name, family := range families {
		for _, metric := range family.Metric {
			for _, label := range metric.Label {
				if label.GetName() != "operation" && label.GetName() != "resource" && label.GetName() != "result" && label.GetName() != "category" {
					t.Fatalf("unbounded label on %s: %s", name, label)
				}
			}
		}
	}
	for _, name := range []string{"magicchat_rtc_control_inflight", "magicchat_rtc_control_requests_total", "magicchat_rtc_capacity_rejections_total", "magicchat_rtc_resources", "magicchat_rtc_resource_limit", "magicchat_rtc_reconcile_backlog", "magicchat_rtc_oldest_queued_seconds", "magicchat_rtc_pending_permissions", "magicchat_rtc_oldest_permission_seconds", "magicchat_rtc_queue_delay_seconds"} {
		if families[name] == nil {
			t.Fatalf("missing metric: %s", name)
		}
	}
}
