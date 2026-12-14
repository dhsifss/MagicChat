package rtc

import (
	"context"
	"errors"
	"sync"
	"time"
)

var ControlHistogramBounds = []float64{0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30}

type ControlOperationMetrics struct {
	Inflight        int64
	Results         map[string]int64
	DurationSum     float64
	DurationCount   int64
	DurationBuckets []int64
}
type QueueObservation struct {
	Count   int64
	Sum     float64
	Buckets []int64
}
type ControlSnapshot struct {
	Operations map[string]ControlOperationMetrics
	Queue      map[string]QueueObservation
	Rejections map[string]int64
}
type controlMetrics struct {
	mu    sync.Mutex
	value ControlSnapshot
}

func newControlMetrics() *controlMetrics {
	m := &controlMetrics{value: ControlSnapshot{Operations: map[string]ControlOperationMetrics{}, Queue: map[string]QueueObservation{}, Rejections: map[string]int64{}}}
	for _, op := range []string{"inspect", "create", "update", "remove", "delete", "reconcile", "admission_check"} {
		m.value.Operations[op] = ControlOperationMetrics{Results: map[string]int64{"success": 0, "missing": 0, "timeout": 0, "error": 0}, DurationBuckets: make([]int64, len(ControlHistogramBounds))}
	}
	for _, category := range []string{"cleanup", "activation", "stable"} {
		m.value.Queue[category] = QueueObservation{Buckets: make([]int64, len(ControlHistogramBounds))}
	}
	for _, resource := range []string{"rooms", "seats", "admissions", "invitations", "control_plane", "request_create", "request_invite", "request_join"} {
		m.value.Rejections[resource] = 0
	}
	return m
}
func observeBuckets(buckets []int64, value float64) {
	for i, bound := range ControlHistogramBounds {
		if value <= bound {
			buckets[i]++
		}
	}
}
func (m *controlMetrics) begin(op string) func(context.Context, error) {
	started := time.Now()
	m.mu.Lock()
	value := m.value.Operations[op]
	value.Inflight++
	m.value.Operations[op] = value
	m.mu.Unlock()
	return func(ctx context.Context, err error) {
		result := "success"
		if errors.Is(err, ErrRoomMissing) {
			result = "missing"
		} else if err != nil {
			result = "error"
			if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
				result = "timeout"
			}
		}
		duration := time.Since(started).Seconds()
		m.mu.Lock()
		defer m.mu.Unlock()
		value := m.value.Operations[op]
		value.Inflight--
		value.Results[result]++
		value.DurationCount++
		value.DurationSum += duration
		observeBuckets(value.DurationBuckets, duration)
		m.value.Operations[op] = value
	}
}
func (m *controlMetrics) queued(priority int, delay time.Duration) {
	category := priorityName(priority)
	m.mu.Lock()
	defer m.mu.Unlock()
	v := m.value.Queue[category]
	v.Count++
	seconds := max(0, delay.Seconds())
	v.Sum += seconds
	observeBuckets(v.Buckets, seconds)
	m.value.Queue[category] = v
}
func priorityName(priority int) string {
	if priority == 0 {
		return "cleanup"
	}
	if priority == 1 {
		return "activation"
	}
	return "stable"
}
func (m *controlMetrics) rejected(resource string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.value.Rejections[resource]++
}
func (m *controlMetrics) snapshot() ControlSnapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	snapshot := ControlSnapshot{Operations: map[string]ControlOperationMetrics{}, Queue: map[string]QueueObservation{}, Rejections: map[string]int64{}}
	for name, v := range m.value.Operations {
		copy := v
		copy.Results = map[string]int64{}
		for result, n := range v.Results {
			copy.Results[result] = n
		}
		copy.DurationBuckets = append([]int64(nil), v.DurationBuckets...)
		snapshot.Operations[name] = copy
	}
	for name, v := range m.value.Queue {
		copy := v
		copy.Buckets = append([]int64(nil), v.Buckets...)
		snapshot.Queue[name] = copy
	}
	for name, n := range m.value.Rejections {
		snapshot.Rejections[name] = n
	}
	return snapshot
}

type measuredRooms struct {
	RoomProvider
	metrics *controlMetrics
}

func (p *measuredRooms) Inspect(ctx context.Context, name string) (room RemoteRoom, err error) {
	done := p.metrics.begin("inspect")
	defer func() { done(ctx, err) }()
	return p.RoomProvider.Inspect(ctx, name)
}
func (p *measuredRooms) Create(ctx context.Context, name string, limit int) (sid string, err error) {
	done := p.metrics.begin("create")
	defer func() { done(ctx, err) }()
	return p.RoomProvider.Create(ctx, name, limit)
}
func (p *measuredRooms) Update(ctx context.Context, name, identity string, policy MediaPolicy) (err error) {
	done := p.metrics.begin("update")
	defer func() { done(ctx, err) }()
	return p.RoomProvider.Update(ctx, name, identity, policy)
}
func (p *measuredRooms) Remove(ctx context.Context, name, identity string) (err error) {
	done := p.metrics.begin("remove")
	defer func() { done(ctx, err) }()
	return p.RoomProvider.Remove(ctx, name, identity)
}
func (p *measuredRooms) Delete(ctx context.Context, name string) (err error) {
	done := p.metrics.begin("delete")
	defer func() { done(ctx, err) }()
	return p.RoomProvider.Delete(ctx, name)
}
