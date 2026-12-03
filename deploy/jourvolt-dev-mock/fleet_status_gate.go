package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"sync"
	"time"
)

type fleetStatusCall struct {
	done       chan struct{}
	data       teslaVehicleDataEnvelope
	permission bool
	err        error
	retryAt    time.Time
}

type fleetStatusGate struct {
	mu    sync.Mutex
	calls map[[32]byte]*fleetStatusCall
}

type freshFleetStatusKey struct{}

func (g *fleetStatusGate) do(ctx context.Context, user, vehicle, authorization string, fetch func() (teslaVehicleDataEnvelope, bool, error)) (teslaVehicleDataEnvelope, bool, error) {
	encoded, _ := json.Marshal([]string{user, vehicle, authorization})
	key := sha256.Sum256(encoded)
	g.mu.Lock()
	if g.calls == nil {
		g.calls = make(map[[32]byte]*fleetStatusCall)
	}
	now := time.Now()
	for k, c := range g.calls {
		if !c.retryAt.IsZero() && !now.Before(c.retryAt) {
			delete(g.calls, k)
		}
	}
	if c := g.calls[key]; c != nil {
		g.mu.Unlock()
		select {
		case <-ctx.Done():
			return teslaVehicleDataEnvelope{}, false, ctx.Err()
		case <-c.done:
			return c.data, c.permission, c.err
		}
	}
	// Keep the registry bounded even when many accounts fail concurrently.
	if len(g.calls) >= 256 {
		g.mu.Unlock()
		return fetch()
	}
	c := &fleetStatusCall{done: make(chan struct{})}
	g.calls[key] = c
	g.mu.Unlock()
	c.data, c.permission, c.err = fetch()
	g.mu.Lock()
	if ctx.Err() == nil && (errors.Is(c.err, errTeslaUnavailable) || errors.Is(c.err, errTeslaRateLimited)) {
		c.retryAt = time.Now().Add(30 * time.Second)
	} else {
		delete(g.calls, key)
	}
	close(c.done)
	g.mu.Unlock()
	return c.data, c.permission, c.err
}
