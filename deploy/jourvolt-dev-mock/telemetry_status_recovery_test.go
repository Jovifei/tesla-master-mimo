package main

import (
	"context"
	"reflect"
	"testing"
	"time"
)

func TestTelemetryStatusRecoversOnlyFromNewerScopedMQTT(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	yes, no := true, false
	base := telemetryPairing{Status: "telemetry_error", UpdatedAt: now.Add(-10 * time.Minute), ConfigSynced: &yes}
	tests := []struct {
		name                  string
		pairing               telemetryPairing
		at                    time.Time
		source                string
		value                 any
		owner                 string
		vehicle               int
		wantStatus, wantPhase string
	}{
		{"fresh", base, now.Add(-time.Second), "telemetry_mqtt", 0, "owner", 7, "available", "ready"},
		{"stale but newer", base, now.Add(-3 * time.Minute), "telemetry_mqtt", 45, "owner", 7, "collecting", "ready"},
		{"equal error time", base, base.UpdatedAt, "telemetry_mqtt", 45, "owner", 7, "telemetry_error", "error"},
		{"older", base, base.UpdatedAt.Add(-time.Second), "telemetry_mqtt", 45, "owner", 7, "telemetry_error", "error"},
		{"no timestamp", base, time.Time{}, "telemetry_mqtt", 45, "owner", 7, "telemetry_error", "error"},
		{"future", base, now.Add(time.Hour), "telemetry_mqtt", 45, "owner", 7, "telemetry_error", "error"},
		{"null", base, now.Add(-time.Second), "telemetry_mqtt", nil, "owner", 7, "telemetry_error", "error"},
		{"other source", base, now.Add(-time.Second), "fleet_api", 45, "owner", 7, "telemetry_error", "error"},
		{"other owner", base, now.Add(-time.Second), "telemetry_mqtt", 45, "other", 7, "telemetry_error", "error"},
		{"other car", base, now.Add(-time.Second), "telemetry_mqtt", 45, "owner", 8, "telemetry_error", "error"},
		{"not synced", telemetryPairing{Status: "telemetry_error", UpdatedAt: base.UpdatedAt, ConfigSynced: &no}, now.Add(-time.Second), "telemetry_mqtt", 45, "owner", 7, "telemetry_error", "error"},
		{"unknown sync", telemetryPairing{Status: "telemetry_error", UpdatedAt: base.UpdatedAt}, now.Add(-time.Second), "telemetry_mqtt", 45, "owner", 7, "telemetry_error", "error"},
		{"unknown error time", telemetryPairing{Status: "telemetry_error", ConfigSynced: &yes}, now.Add(-time.Second), "telemetry_mqtt", 45, "owner", 7, "telemetry_error", "error"},
		{"error class", telemetryPairing{Status: "telemetry_error", UpdatedAt: base.UpdatedAt, ConfigSynced: &yes, ErrorClass: "command_transport"}, now.Add(-time.Second), "telemetry_mqtt", 45, "owner", 7, "telemetry_error", "error"},
		{"failure stage", telemetryPairing{Status: "telemetry_error", UpdatedAt: base.UpdatedAt, ConfigSynced: &yes, FailureStage: "config"}, now.Add(-time.Second), "telemetry_mqtt", 45, "owner", 7, "telemetry_error", "error"},
		{"upstream status", telemetryPairing{Status: "telemetry_error", UpdatedAt: base.UpdatedAt, ConfigSynced: &yes, UpstreamStatus: 403}, now.Add(-time.Second), "telemetry_mqtt", 45, "owner", 7, "telemetry_error", "error"},
		{"correlation", telemetryPairing{Status: "telemetry_error", UpdatedAt: base.UpdatedAt, ConfigSynced: &yes, CorrelationID: "diagnostic"}, now.Add(-time.Second), "telemetry_mqtt", 45, "owner", 7, "telemetry_error", "error"},
		{"billing blocked", telemetryPairing{Status: "billing_blocked", UpdatedAt: base.UpdatedAt, ConfigSynced: &yes}, now.Add(-time.Second), "telemetry_mqtt", 45, "owner", 7, "billing_blocked", "blocked"},
		{"permission required", telemetryPairing{Status: "permission_required", UpdatedAt: base.UpdatedAt, ConfigSynced: &yes}, now.Add(-time.Second), "telemetry_mqtt", 45, "owner", 7, "permission_required", "permission_required"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			memory := newTelemetryMemoryStore()
			memory.setPairing(telemetryVehicleRef{UserID: "owner", VehicleID: 7}, tc.pairing)
			memory.latest[telemetryKey{UserID: tc.owner, VehicleID: tc.vehicle}] = map[string]telemetryLatestValue{"Soc": {FieldName: "Soc", Value: tc.value, ObservedAt: tc.at, Source: tc.source}}
			service := &telemetryService{memory: memory, config: &telemetryConfig{}}
			got, err := service.pairing(context.Background(), "owner", 7)
			if err != nil || got.Status != tc.wantStatus || got.Phase != tc.wantPhase {
				t.Fatalf("pairing=%+v err=%v; want %s/%s", got, err, tc.wantStatus, tc.wantPhase)
			}
			raw, ok := memory.pairing("owner", 7)
			if !ok || !reflect.DeepEqual(raw, tc.pairing) {
				t.Fatalf("raw pairing changed: got %+v want %+v", raw, tc.pairing)
			}
		})
	}
}

func TestTelemetryReadinessReportsOnlyAcceptedScopedMQTTTime(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	yes := true
	for _, tc := range []struct {
		name     string
		at       time.Time
		source   string
		value    any
		owner    string
		car      int
		wantTime bool
	}{
		{"fresh", now.Add(-time.Second), "telemetry_mqtt", 0, "owner", 7, true},
		{"stale", now.Add(-3 * time.Minute), "telemetry_mqtt", 42, "owner", 7, true},
		{"future", now.Add(time.Hour), "telemetry_mqtt", 42, "owner", 7, false},
		{"null", now.Add(-time.Second), "telemetry_mqtt", nil, "owner", 7, false},
		{"other source", now.Add(-time.Second), "fleet_api", 42, "owner", 7, false},
		{"other owner", now.Add(-time.Second), "telemetry_mqtt", 42, "other", 7, false},
		{"other car", now.Add(-time.Second), "telemetry_mqtt", 42, "owner", 8, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			memory := newTelemetryMemoryStore()
			memory.setPairing(telemetryVehicleRef{UserID: "owner", VehicleID: 7}, telemetryPairing{Status: "telemetry_error", UpdatedAt: now.Add(-10 * time.Minute), ConfigSynced: &yes})
			memory.latest[telemetryKey{UserID: tc.owner, VehicleID: tc.car}] = map[string]telemetryLatestValue{"Soc": {FieldName: "Soc", Value: tc.value, ObservedAt: tc.at, Source: tc.source}}
			item := (&app{telemetry: &telemetryService{memory: memory, config: &telemetryConfig{}}}).telemetryReadiness(context.Background(), "owner", 7)
			if !tc.wantTime {
				if item.LastObservedAt != nil {
					t.Fatalf("unexpected last observed: %q", *item.LastObservedAt)
				}
				return
			}
			if item.LastObservedAt == nil {
				t.Fatal("missing accepted observation time")
			}
			parsed, err := time.Parse(time.RFC3339Nano, *item.LastObservedAt)
			if err != nil || !parsed.Equal(tc.at) {
				t.Fatalf("observed %q, want %v (parse error %v)", *item.LastObservedAt, tc.at, err)
			}
		})
	}
}
