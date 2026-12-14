package rtc

import (
	"context"
	"sort"
	"time"
)

const admissionCheckInterval = 500 * time.Millisecond
const admissionCheckBatchSize = 100

type admissionWatch struct {
	ctx     context.Context
	value   Admission
	invalid chan struct{}
}

type admissionWatchGroup struct {
	ctx     context.Context
	cancel  context.CancelFunc
	watches map[*admissionWatch]struct{}
}

// WatchAdmission checks current authority every 500ms. Sockets for the same
// session share a query, not cached permission results. Database errors still
// invalidate signaling. stop must be called when the proxy exits.
func (s *Service) WatchAdmission(ctx context.Context, a Admission) (<-chan struct{}, func()) {
	w := &admissionWatch{ctx: ctx, value: a, invalid: make(chan struct{})}
	key := a.SessionID
	if key == "" {
		key = a.ConnectionID
	}
	s.admissionMu.Lock()
	if s.admissionGroups == nil {
		s.admissionGroups = make(map[string]*admissionWatchGroup)
	}
	g := s.admissionGroups[key]
	if g == nil {
		groupCtx, cancel := context.WithCancel(context.Background())
		g = &admissionWatchGroup{ctx: groupCtx, cancel: cancel, watches: make(map[*admissionWatch]struct{})}
		s.admissionGroups[key] = g
		go s.runAdmissionWatchGroup(key, g)
	}
	g.watches[w] = struct{}{}
	s.admissionMu.Unlock()
	return w.invalid, func() {
		s.admissionMu.Lock()
		defer s.admissionMu.Unlock()
		delete(g.watches, w)
		s.releaseAdmissionWatchGroup(key, g)
	}
}

// Called with admissionMu held. The identity check protects a new group with
// the same key from an old group's delayed stop or query completion.
func (s *Service) releaseAdmissionWatchGroup(key string, g *admissionWatchGroup) {
	if len(g.watches) == 0 {
		g.cancel()
		if s.admissionGroups[key] == g {
			delete(s.admissionGroups, key)
		}
	}
}

func (s *Service) runAdmissionWatchGroup(key string, g *admissionWatchGroup) {
	ticker := time.NewTicker(admissionCheckInterval)
	defer ticker.Stop()
	for {
		select {
		case <-g.ctx.Done():
			return
		case <-ticker.C:
			s.checkAdmissionWatchGroup(key, g)
		}
	}
}

func (s *Service) checkAdmissionWatchGroup(key string, g *admissionWatchGroup) {
	s.admissionMu.Lock()
	byID := make(map[string][]*admissionWatch)
	for w := range g.watches {
		if w.ctx.Err() != nil {
			delete(g.watches, w)
			continue
		}
		byID[w.value.ConnectionID] = append(byID[w.value.ConnectionID], w)
	}
	s.releaseAdmissionWatchGroup(key, g)
	s.admissionMu.Unlock()
	ids := make([]string, 0, len(byID))
	for id := range byID {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for start := 0; start < len(ids) && g.ctx.Err() == nil; start += admissionCheckBatchSize {
		batch := ids[start:min(start+admissionCheckBatchSize, len(ids))]
		ctx, cancel := context.WithTimeout(g.ctx, time.Second)
		done := s.control.begin("admission_check")
		states, err := s.admissionStates(ctx, batch)
		for _, id := range batch {
			current, exists := states[id]
			for _, w := range byID[id] {
				if err == nil && exists && s.admissionStateValid(ctx, w.value, current) {
					continue
				}
				s.admissionMu.Lock()
				if _, watching := g.watches[w]; watching {
					delete(g.watches, w)
					if w.ctx.Err() == nil {
						close(w.invalid)
					}
				}
				s.releaseAdmissionWatchGroup(key, g)
				s.admissionMu.Unlock()
			}
		}
		done(ctx, err)
		cancel()
	}
}
