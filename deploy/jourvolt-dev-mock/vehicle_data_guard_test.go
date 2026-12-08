package main

import (
	"testing"
	"time"
)

func newTestGuard(start time.Time) (*vehicleDataGuard, *time.Time) {
	now := start
	guard := newVehicleDataGuard()
	guard.now = func() time.Time { return now }
	return guard, &now
}

func TestVehicleDataGuardAllowsFirstCall(t *testing.T) {
	guard, _ := newTestGuard(time.Unix(1_700_000_000, 0))
	if !guard.allow("user", "VIN1") {
		t.Fatal("first call for a key must be allowed")
	}
}

func TestVehicleDataGuardExponentialBackoffWithCap(t *testing.T) {
	start := time.Unix(1_700_000_000, 0)
	guard, now := newTestGuard(start)

	// Failure 1 -> 30s backoff.
	guard.recordFailure("user", "VIN1")
	if guard.allow("user", "VIN1") {
		t.Fatal("call inside first backoff window must be gated")
	}
	*now = start.Add(29 * time.Second)
	if guard.allow("user", "VIN1") {
		t.Fatal("call at +29s must still be gated")
	}
	*now = start.Add(30 * time.Second)
	if !guard.allow("user", "VIN1") {
		t.Fatal("call at +30s must be allowed as the next probe")
	}

	// Failure 2 -> 60s, failure 3 -> 120s, failure 4 -> 240s.
	guard.recordFailure("user", "VIN1")
	*now = start.Add(30*time.Second + 59*time.Second)
	if guard.allow("user", "VIN1") {
		t.Fatal("second backoff must gate at +59s")
	}
	*now = start.Add(30*time.Second + 60*time.Second)
	if !guard.allow("user", "VIN1") {
		t.Fatal("second backoff must release at +60s")
	}
	guard.recordFailure("user", "VIN1")
	guard.recordFailure("user", "VIN1") // 4th failure overall is applied below via timing check
	entry := guard.entries[vehicleDataGuardKey("user", "VIN1")]
	if entry.consecutiveFailures != 4 {
		t.Fatalf("expected 4 consecutive failures, got %d", entry.consecutiveFailures)
	}
	want := (*now).Add(vehicleDataBackoff(4))
	if !entry.nextAttempt.Equal(want) {
		t.Fatalf("4th failure backoff: nextAttempt=%v want %v", entry.nextAttempt, want)
	}
	if vehicleDataBackoff(4) != 240*time.Second {
		t.Fatalf("backoff(4)=%s want 240s", vehicleDataBackoff(4))
	}
	if vehicleDataBackoff(10) != vehicleDataBackoffMax {
		t.Fatalf("backoff must cap at %s, got %s", vehicleDataBackoffMax, vehicleDataBackoff(10))
	}
}

func TestVehicleDataGuardCircuitOpensAndProbesSlowly(t *testing.T) {
	start := time.Unix(1_700_000_000, 0)
	guard, now := newTestGuard(start)
	for i := 0; i < vehicleDataCircuitThreshold; i++ {
		guard.recordFailure("user", "VIN1")
	}
	entry := guard.entries[vehicleDataGuardKey("user", "VIN1")]
	if !entry.circuitOpen {
		t.Fatal("circuit must open at the failure threshold")
	}
	*now = start.Add(vehicleDataProbeInterval - time.Second)
	if guard.allow("user", "VIN1") {
		t.Fatal("open circuit must gate before the probe interval elapses")
	}
	*now = start.Add(vehicleDataProbeInterval)
	if !guard.allow("user", "VIN1") {
		t.Fatal("open circuit must allow exactly the low-frequency recovery probe")
	}
	// A failed probe re-arms a full probe interval (no hot loop).
	guard.recordFailure("user", "VIN1")
	*now = start.Add(2*vehicleDataProbeInterval - time.Second)
	if guard.allow("user", "VIN1") {
		t.Fatal("failed probe must re-arm the full probe interval")
	}
}

func TestVehicleDataGuardSuccessResetsImmediately(t *testing.T) {
	start := time.Unix(1_700_000_000, 0)
	guard, _ := newTestGuard(start)
	for i := 0; i < vehicleDataCircuitThreshold; i++ {
		guard.recordFailure("user", "VIN1")
	}
	guard.recordSuccess("user", "VIN1")
	if !guard.allow("user", "VIN1") {
		t.Fatal("success must reset the gate so the next call goes live at once")
	}
	if _, ok := guard.entries[vehicleDataGuardKey("user", "VIN1")]; ok {
		t.Fatal("success must clear the failure entry")
	}
}

func TestVehicleDataGuardKeysAreIsolated(t *testing.T) {
	start := time.Unix(1_700_000_000, 0)
	guard, _ := newTestGuard(start)
	guard.recordFailure("user", "VIN1")
	if guard.allow("user", "VIN1") {
		t.Fatal("failing key must be gated")
	}
	if !guard.allow("user", "VIN2") {
		t.Fatal("a different vehicle must not be gated")
	}
	if !guard.allow("other-user", "VIN1") {
		t.Fatal("a different user must not be gated")
	}
}
