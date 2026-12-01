package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type changingGateTokens struct {
	mu    sync.Mutex
	value string
}

func (t *changingGateTokens) accessToken(_ context.Context, _, _ string) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.value, nil
}

func TestFleetVehicleDataDiscardsResultAfterAuthorizationChanges(t *testing.T) {
	tokens := &changingGateTokens{value: "old"}
	started, release := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RawQuery == "" {
			close(started)
			<-release
		}
		_, _ = w.Write([]byte(`{"response":{"charge_state":{"battery_level":50}}}`))
	}))
	defer server.Close()
	p := &fleetProvider{tokens: tokens, client: server.Client(), baseURL: server.URL}
	result := make(chan error, 1)
	go func() { _, _, err := p.vehicleData(context.Background(), "u", "car"); result <- err }()
	<-started
	tokens.mu.Lock()
	tokens.value = "new"
	tokens.mu.Unlock()
	close(release)
	if err := <-result; !errors.Is(err, errTeslaUnavailable) {
		t.Fatalf("changed authorization result: %v", err)
	}
}

func TestFleetVehicleDataFreshReadBypassesBackoff(t *testing.T) {
	var count atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if count.Add(1) == 1 {
			w.WriteHeader(http.StatusRequestTimeout)
			return
		}
		_, _ = w.Write([]byte(`{"response":{}}`))
	}))
	defer server.Close()
	p := &fleetProvider{tokens: &changingGateTokens{value: "auth"}, client: server.Client(), baseURL: server.URL}
	_, _, err := p.vehicleData(context.Background(), "u", "car")
	if !errors.Is(err, errTeslaUnavailable) {
		t.Fatalf("initial failure: %v", err)
	}
	_, _, err = p.vehicleData(context.WithValue(context.Background(), freshFleetStatusKey{}, true), "u", "car")
	if err != nil || count.Load() != 3 {
		t.Fatalf("fresh read was throttled: count=%d err=%v", count.Load(), err)
	}
}

func TestFleetStatusGateSharesConcurrentAndBacksOffFailures(t *testing.T) {
	var gate fleetStatusGate
	var calls atomic.Int32
	start, release := make(chan struct{}), make(chan struct{})
	call := func() (teslaVehicleDataEnvelope, bool, error) {
		if calls.Add(1) == 1 {
			close(start)
			<-release
		}
		return teslaVehicleDataEnvelope{}, false, errTeslaUnavailable
	}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() { defer wg.Done(); _, _, _ = gate.do(context.Background(), "u", "v", "a", call) }()
	<-start
	wg.Add(1)
	go func() { defer wg.Done(); _, _, _ = gate.do(context.Background(), "u", "v", "a", call) }()
	time.Sleep(20 * time.Millisecond)
	close(release)
	wg.Wait()
	if calls.Load() != 1 {
		t.Fatalf("calls=%d, want 1", calls.Load())
	}
	_, _, err := gate.do(context.Background(), "u", "v", "a", call)
	if !errors.Is(err, errTeslaUnavailable) || calls.Load() != 1 {
		t.Fatal("failure was not preserved during backoff")
	}
	_, _, _ = gate.do(context.Background(), "u", "v", "new-auth", call)
	_, _, _ = gate.do(context.Background(), "u", "other-vehicle", "a", call)
	_, _, _ = gate.do(context.Background(), "other-user", "v", "a", call)
	if calls.Load() != 4 {
		t.Fatalf("scope isolation calls=%d", calls.Load())
	}
}

func TestFleetStatusGateRetryAndCancellation(t *testing.T) {
	var gate fleetStatusGate
	var calls int
	fail := func() (teslaVehicleDataEnvelope, bool, error) {
		calls++
		return teslaVehicleDataEnvelope{}, false, errTeslaUnavailable
	}
	_, _, _ = gate.do(context.Background(), "u", "v", "auth", fail)
	gate.mu.Lock()
	for _, c := range gate.calls {
		c.retryAt = time.Now().Add(-time.Second)
	}
	gate.mu.Unlock()
	success := func() (teslaVehicleDataEnvelope, bool, error) { calls++; return teslaVehicleDataEnvelope{}, false, nil }
	_, _, err := gate.do(context.Background(), "u", "v", "auth", success)
	if err != nil || calls != 2 {
		t.Fatalf("recovery calls=%d err=%v", calls, err)
	}
	_, _, _ = gate.do(context.Background(), "u", "v", "auth", success)
	if calls != 3 {
		t.Fatalf("success was cached: calls=%d", calls)
	}
	started, release := make(chan struct{}), make(chan struct{})
	go func() {
		_, _, _ = gate.do(context.Background(), "u", "v", "auth", func() (teslaVehicleDataEnvelope, bool, error) {
			close(started)
			<-release
			return teslaVehicleDataEnvelope{}, false, nil
		})
	}()
	<-started
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, _, err = gate.do(ctx, "u", "v", "auth", success)
	close(release)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled waiter: %v", err)
	}
}
