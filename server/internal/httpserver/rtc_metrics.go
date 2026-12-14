package httpserver

import (
	"app/internal/application/rtc"
	"fmt"
	"sort"
	"strings"
)

func writeRTCControlMetrics(out *strings.Builder, m rtc.QueueMetrics) {
	writeHelp := func(name, kind, help string) {
		fmt.Fprintf(out, "# HELP %s %s\n# TYPE %s %s\n", name, help, name, kind)
	}
	writeHelp("magicchat_rtc_resources", "gauge", "Deployment resources still reserved, including unconfirmed cleanup.")
	writeHelp("magicchat_rtc_resource_limit", "gauge", "Configured deployment resource limits; zero means drain-only configuration.")
	writeHelp("magicchat_rtc_capacity_rejections_total", "counter", "Resource or control-plane admission rejections on this instance.")
	writeHelp("magicchat_rtc_pending_permissions", "gauge", "Members awaiting confirmed media permission convergence.")
	writeHelp("magicchat_rtc_oldest_permission_seconds", "gauge", "Oldest unconfirmed permission change; acknowledgement alone does not clear this age.")
	fmt.Fprintf(out, "magicchat_rtc_pending_permissions %d\nmagicchat_rtc_oldest_permission_seconds %.6f\n", m.PendingPermissions, m.OldestPermissionSeconds)
	for _, name := range sortedKeys(m.Limits) {
		fmt.Fprintf(out, "magicchat_rtc_resources{resource=%q} %d\nmagicchat_rtc_resource_limit{resource=%q} %d\n", name, m.Usage[name], name, m.Limits[name])
	}
	for _, name := range sortedKeys(m.Control.Rejections) {
		fmt.Fprintf(out, "magicchat_rtc_capacity_rejections_total{resource=%q} %d\n", name, m.Control.Rejections[name])
	}
	writeHelp("magicchat_rtc_reconcile_backlog", "gauge", "Due rooms awaiting reconciliation by task category.")
	writeHelp("magicchat_rtc_oldest_queued_seconds", "gauge", "Oldest due-room scheduling delay by task category.")
	for _, name := range sortedKeys(m.Backlog) {
		fmt.Fprintf(out, "magicchat_rtc_reconcile_backlog{category=%q} %d\nmagicchat_rtc_oldest_queued_seconds{category=%q} %.6f\n", name, m.Backlog[name], name, m.OldestQueuedSeconds[name])
	}
	writeHelp("magicchat_rtc_control_inflight", "gauge", "In-flight media RPCs, room reconciliation or admission check batches on this instance.")
	writeHelp("magicchat_rtc_control_requests_total", "counter", "Completed media RPCs, room reconciliation and admission check batches by result on this instance.")
	writeHelp("magicchat_rtc_control_duration_seconds", "histogram", "Media RPC, room reconciliation and admission check batch durations on this instance.")
	for _, name := range sortedKeys(m.Control.Operations) {
		op := m.Control.Operations[name]
		fmt.Fprintf(out, "magicchat_rtc_control_inflight{operation=%q} %d\n", name, op.Inflight)
		for _, result := range sortedKeys(op.Results) {
			fmt.Fprintf(out, "magicchat_rtc_control_requests_total{operation=%q,result=%q} %d\n", name, result, op.Results[result])
		}
		writeRTCHistogram(out, "magicchat_rtc_control_duration_seconds", "operation", name, op.DurationBuckets, op.DurationCount, op.DurationSum)
	}
	writeHelp("magicchat_rtc_queue_delay_seconds", "histogram", "Delay from due time to room-lock acquisition on this instance.")
	for _, name := range sortedKeys(m.Control.Queue) {
		q := m.Control.Queue[name]
		writeRTCHistogram(out, "magicchat_rtc_queue_delay_seconds", "category", name, q.Buckets, q.Count, q.Sum)
	}
}
func sortedKeys[T any](values map[string]T) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}
func writeRTCHistogram(out *strings.Builder, name, label, value string, buckets []int64, count int64, sum float64) {
	for i, bound := range rtc.ControlHistogramBounds {
		var n int64
		if i < len(buckets) {
			n = buckets[i]
		}
		fmt.Fprintf(out, "%s_bucket{%s=%q,le=%q} %d\n", name, label, value, fmt.Sprint(bound), n)
	}
	fmt.Fprintf(out, "%s_bucket{%s=%q,le=\"+Inf\"} %d\n%s_count{%s=%q} %d\n%s_sum{%s=%q} %.6f\n", name, label, value, count, name, label, value, count, name, label, value, sum)
}
