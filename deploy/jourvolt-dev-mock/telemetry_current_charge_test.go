package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestCurrentChargeDistinguishesUpstreamFailureFromIdle(t *testing.T) {
	for _, tc := range []struct {
		name    string
		failure error
		want    int
		body    string
	}{
		{"unavailable", errTeslaUnavailable, http.StatusServiceUnavailable, "tesla_temporarily_unavailable"},
		{"idle", nil, http.StatusOK, "No active charging in progress"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			idle := "Stopped"
			api := &app{provider: testProvider{statusError: map[string]error{"user": tc.failure}, statuses: map[string]vehicleStatus{"user": {ChargingState: &idle}}}}
			w := httptest.NewRecorder()
			api.currentCharge(w, httptest.NewRequest(http.MethodGet, "/", nil), "user", 1)
			if w.Code != tc.want || !strings.Contains(w.Body.String(), tc.body) {
				t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
			}
		})
	}
}

func TestCurrentChargeUnknownStateIsNotIdle(t *testing.T) {
	api := &app{provider: testProvider{}}
	w := httptest.NewRecorder()
	api.currentCharge(w, httptest.NewRequest(http.MethodGet, "/", nil), "user", 1)
	if w.Code != http.StatusServiceUnavailable || !strings.Contains(w.Body.String(), "charging_state_unavailable") {
		t.Fatalf("unknown state: %d %s", w.Code, w.Body.String())
	}
}

func TestFreshChargingTelemetryRequiresFreshChargeState(t *testing.T) {
	now := time.Now().UTC()
	for _, tc := range []struct {
		name      string
		fieldTime time.Time
		field     string
		want      bool
	}{
		{"fresh charging", now, "DetailedChargeState", true},
		{"stale charging", now.Add(-telemetryStaleAfter - time.Second), "DetailedChargeState", false},
		{"fresh unrelated field", now, "Locked", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := telemetrySnapshot{ObservedAt: now, Source: "telemetry_mqtt", Fields: map[string]any{tc.field: "Charging"}, FieldObservedAt: map[string]time.Time{tc.field: tc.fieldTime}, FieldSources: map[string]string{tc.field: "telemetry_mqtt"}}
			_, ok := freshChargingTelemetry(s, now)
			if ok != tc.want {
				t.Fatalf("usable=%v want=%v", ok, tc.want)
			}
		})
	}
	legacy := telemetrySnapshot{ObservedAt: now, Source: "telemetry_mqtt", Fields: map[string]any{"DetailedChargeState": "Charging"}}
	if _, ok := freshChargingTelemetry(legacy, now); ok {
		t.Fatal("aggregate timestamp must not certify charge field freshness")
	}
}

func TestCurrentChargeUsesOnlyFreshOwnChargeObservationWithoutLosingFleetFields(t *testing.T) {
	now := time.Now().UTC()
	base := vehicleStatus{Source: "fleet_api", ObservedAt: now.Add(-time.Second), BatteryLevel: intPointer(60), ACChargingPower: floatPointer(7)}
	for _, tc := range []struct {
		name    string
		clock   time.Time
		source  string
		include bool
		want    bool
	}{
		{"fresh", now, "telemetry_mqtt", true, true},
		{"stale charge even with fresh snapshot", now.Add(-telemetryStaleAfter - time.Second), "telemetry_mqtt", true, false},
		{"no charge clock", time.Time{}, "telemetry_mqtt", true, false},
		{"wrong source", now, "import", true, false},
		{"missing", now, "telemetry_mqtt", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := telemetrySnapshot{ObservedAt: now, Source: "telemetry_mqtt", Fields: map[string]any{}, FieldObservedAt: map[string]time.Time{}, FieldSources: map[string]string{}}
			if tc.include {
				s.Fields["DetailedChargeState"] = "Charging"
				s.FieldObservedAt["DetailedChargeState"] = tc.clock
				s.FieldSources["DetailedChargeState"] = tc.source
			}
			got, err := resolveChargeObservation(base, nil, s, true, now)
			if err != nil || (got.ChargingState != nil) != tc.want {
				t.Fatalf("state=%v err=%v", got.ChargingState, err)
			}
			if got.Source != base.Source || !got.ObservedAt.Equal(base.ObservedAt) || got.BatteryLevel != base.BatteryLevel || got.ACChargingPower != base.ACChargingPower {
				t.Fatal("Fleet data or provenance changed")
			}
			if tc.want && got.FieldSources["DetailedChargeState"] != "telemetry_mqtt" {
				t.Fatal("missing field source")
			}
		})
	}
}

func TestCurrentChargeHandlerUsesOwnFreshChargeState(t *testing.T) {
	now := time.Now().UTC()
	memory := newTelemetryMemoryStore()
	memory.latest[telemetryKey{UserID: "other", VehicleID: 1}] = map[string]telemetryLatestValue{"DetailedChargeState": {Value: "Charging", ObservedAt: now, Source: "telemetry_mqtt"}}
	provider := testProvider{statuses: map[string]vehicleStatus{"user": {Source: "fleet_api", ObservedAt: now, BatteryLevel: intPointer(60), ACChargingPower: floatPointer(7)}}}
	api := &app{provider: provider, telemetry: &telemetryService{memory: memory}}
	request := func() *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		api.currentCharge(w, httptest.NewRequest(http.MethodGet, "/", nil), "user", 1)
		return w
	}
	if w := request(); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("another owner's data was used: %d %s", w.Code, w.Body.String())
	}
	key := telemetryKey{UserID: "user", VehicleID: 1}
	memory.latest[key] = map[string]telemetryLatestValue{"DetailedChargeState": {Value: "Charging", ObservedAt: now, Source: "telemetry_mqtt"}}
	if w := request(); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"charging_state_source":"telemetry_mqtt"`) || !strings.Contains(w.Body.String(), `"current_battery_level":60`) || !strings.Contains(w.Body.String(), `"ac_charging_power":7`) {
		t.Fatalf("fresh response=%d %s", w.Code, w.Body.String())
	}
	memory.latest[key]["DetailedChargeState"] = telemetryLatestValue{Value: "Charging", ObservedAt: now.Add(-telemetryStaleAfter - time.Second), Source: "telemetry_mqtt"}
	memory.latest[key]["Locked"] = telemetryLatestValue{Value: true, ObservedAt: now, Source: "telemetry_mqtt"}
	if w := request(); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("stale charge used: %d %s", w.Code, w.Body.String())
	}
}

func TestCurrentChargeMapPreservesLiveElectricalFields(t *testing.T) {
	observed := time.Date(2026, 9, 6, 8, 0, 0, 0, time.UTC)
	charging := "charging"
	power := 11.5
	current := 16.0
	status := vehicleStatus{
		ObservedAt: observed, Source: "fleet_api", ChargingState: &charging,
		BatteryLevel: intPointer(54), ChargeEnergyAdded: floatPointer(3.2),
		ACChargingPower: &power, ChargeAmps: &current, ChargerPhases: intPointer(3),
	}
	item := currentChargeMapFromStatus(7, status)
	if item["source"] != "fleet_api" || item["is_charging"] != true {
		t.Fatalf("current charge identity = %#v", item)
	}
	if item["charge_energy_added"] == nil || item["ac_charging_power"] == nil || item["charge_amps"] == nil {
		t.Fatalf("live electrical fields were dropped: %#v", item)
	}
	points, ok := item["charge_details"].([]map[string]any)
	if !ok || len(points) != 1 {
		t.Fatalf("observed point = %#v", item["charge_details"])
	}
}
