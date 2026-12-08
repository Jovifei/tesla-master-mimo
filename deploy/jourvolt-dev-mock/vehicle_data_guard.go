package main

import (
	"log"
	"sync"
	"time"
)

// vehicleDataGuard gates live Fleet vehicle_data calls per (user, vehicle)
// after failures. Before this guard existed, every client status poll was
// forwarded straight to the Fleet API: when a vehicle fell asleep, Tesla
// answered 408 (vehicle did not respond) for hours while web (5s), the
// miniprogram (10s in the unknown state) and app pollers kept asking, and
// the backend amplified all of it unchanged (2026-12-07 18:27 CST onward:
// ~1,495 failed vehicle_data calls in ~14h, zero successes).
//
// Behaviour:
//   - A failure (vehicle unavailable / rate limited) starts an exponential
//     backoff of 30s, 60s, 120s, 240s, capped at 5 minutes. While a key is
//     inside its backoff window, callers receive errTeslaUnavailable
//     immediately and no Fleet request is made.
//   - After 5 consecutive failures the circuit opens: only one real probe
//     per 5 minutes is allowed through, so a sleeping vehicle is retried at
//     a low fixed cadence instead of at client poll frequency.
//   - Any success resets the key completely, so recovery is immediate once
//     the vehicle answers again.
//   - State transitions (first failure, circuit open, recovery) are logged.
//     Successful polls stay silent, but a silent log after a failure streak
//     now provably means "gated or recovered", never an unexplained stall.
type vehicleDataGuard struct {
	mu      sync.Mutex
	now     func() time.Time
	entries map[string]*vehicleDataGuardEntry
}

type vehicleDataGuardEntry struct {
	consecutiveFailures int
	nextAttempt         time.Time
	circuitOpen         bool
}

const (
	vehicleDataBackoffBase      = 30 * time.Second
	vehicleDataBackoffMax       = 5 * time.Minute
	vehicleDataCircuitThreshold = 5
	vehicleDataProbeInterval    = 5 * time.Minute
)

func newVehicleDataGuard() *vehicleDataGuard {
	return &vehicleDataGuard{
		now:     time.Now,
		entries: make(map[string]*vehicleDataGuardEntry),
	}
}

func vehicleDataGuardKey(userID, vin string) string {
	return userID + "\x00" + vin
}

// allow reports whether a live vehicle_data call may proceed right now.
func (g *vehicleDataGuard) allow(userID, vin string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	entry, ok := g.entries[vehicleDataGuardKey(userID, vin)]
	if !ok {
		return true
	}
	return !g.now().Before(entry.nextAttempt)
}

// recordFailure registers one failed live call and arms the next backoff
// (or the circuit probe interval once the threshold is reached).
func (g *vehicleDataGuard) recordFailure(userID, vin string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := vehicleDataGuardKey(userID, vin)
	entry, ok := g.entries[key]
	if !ok {
		entry = &vehicleDataGuardEntry{}
		g.entries[key] = entry
	}
	entry.consecutiveFailures++
	now := g.now()
	if entry.consecutiveFailures >= vehicleDataCircuitThreshold {
		if !entry.circuitOpen {
			entry.circuitOpen = true
			log.Printf("fleet vehicle_data circuit open failures=%d probe_interval=%s", entry.consecutiveFailures, vehicleDataProbeInterval)
		}
		entry.nextAttempt = now.Add(vehicleDataProbeInterval)
		return
	}
	if entry.consecutiveFailures == 1 {
		log.Printf("fleet vehicle_data backoff start base=%s max=%s", vehicleDataBackoffBase, vehicleDataBackoffMax)
	}
	entry.nextAttempt = now.Add(vehicleDataBackoff(entry.consecutiveFailures))
}

// recordSuccess clears all failure state for the key after a live call
// succeeded, logging the recovery when a failure streak ends.
func (g *vehicleDataGuard) recordSuccess(userID, vin string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := vehicleDataGuardKey(userID, vin)
	if entry, ok := g.entries[key]; ok && entry.consecutiveFailures > 0 {
		log.Printf("fleet vehicle_data recovered after_failures=%d", entry.consecutiveFailures)
		delete(g.entries, key)
	}
}

func vehicleDataBackoff(consecutiveFailures int) time.Duration {
	backoff := vehicleDataBackoffBase
	for i := 1; i < consecutiveFailures; i++ {
		backoff *= 2
		if backoff >= vehicleDataBackoffMax {
			return vehicleDataBackoffMax
		}
	}
	return backoff
}
