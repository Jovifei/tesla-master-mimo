package main

import (
	"context"
	"encoding/json"
	"math"
	"testing"
	"time"
)

func TestChargeSensorSamplesKeepOwnTimeSourceUnitsAndRealZero(t *testing.T) {
	base := time.Date(2026, 11, 25, 10, 0, 0, 0, time.UTC)
	m := newTelemetrySessionMachine(time.Second)
	apply := func(field string, value any, at time.Time, id string) {
		m.apply(telemetrySessionEvent{FieldName: field, Value: value, ObservedAt: at, EventID: id})
	}
	apply("DetailedChargeState", "Charging", base, "start")
	apply("OutsideTemp", float64(-4.5), base.Add(time.Second), "temp")
	apply("ChargeAmps", float64(0), base.Add(2*time.Second), "amps")
	apply("PackVoltage", float64(360.2), base.Add(3*time.Second), "volts")
	apply("PackCurrent", float64(-21.7), base.Add(4*time.Second), "current")
	apply("OutsideTemp", math.Inf(1), base.Add(5*time.Second), "invalid")
	apply("DetailedChargeState", "Complete", base.Add(time.Minute), "end")
	sessions := m.completedSessions()
	if len(sessions) != 1 {
		t.Fatalf("sessions=%d", len(sessions))
	}
	body := historySessionMap(sessions[0], "charge", 0)
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	var decoded struct {
		Details []map[string]any `json:"charge_details"`
	}
	if err = json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	expected := map[string]struct {
		field, unit string
		value       float64
		at          time.Time
	}{"outside_temp": {"OutsideTemp", "C", -4.5, base.Add(time.Second)}, "ac_input_current": {"ChargeAmps", "A", 0, base.Add(2 * time.Second)}, "pack_voltage": {"PackVoltage", "V", 360.2, base.Add(3 * time.Second)}, "pack_current": {"PackCurrent", "A", -21.7, base.Add(4 * time.Second)}}
	for key, want := range expected {
		found := false
		for _, point := range decoded.Details {
			if point[key] != want.value {
				continue
			}
			p, ok := point["sample_provenance"].(map[string]any)
			if !ok || p["field"] != want.field || p["unit"] != want.unit || p["source"] != "telemetry_mqtt" || p["time_basis"] != "collector_received_at" || point["date"] != want.at.Format(time.RFC3339Nano) {
				t.Fatalf("%s invalid provenance %v", key, point)
			}
			found = true
		}
		if !found {
			t.Errorf("missing %s in %s", key, raw)
		}
	}
}

// PostgreSQL stores latest timestamps at microsecond precision, whereas the
// session's JSON retains the collector's original nanoseconds.
func TestChargeSensorPostgresSameInstantConflictAfterRestart(t *testing.T) {
	db := boundedHistoryTestStore(t)
	user, vehicle := boundedHistoryTestTenant(t, db, "charge-sensor-conflict")
	ref := telemetryVehicleRef{UserID: user, VehicleID: vehicle, VINHash: "synthetic-vin-" + mustRandomToken(t)}
	svc := &telemetryService{store: db, config: &telemetryConfig{StopDebounce: defaultDriveStopDebounce}}
	ctx := context.Background()
	if err := svc.registerVehicle(ctx, ref); err != nil {
		t.Fatal(err)
	}
	base := time.Date(2026, 11, 25, 10, 0, 0, 123456789, time.UTC)
	for _, record := range []telemetryRecord{
		{VINHash: ref.VINHash, FieldName: "DetailedChargeState", Value: "Charging", ObservedAt: base, EventID: "start", Source: "telemetry_mqtt"},
		{VINHash: ref.VINHash, FieldName: "OutsideTemp", Value: float64(12), ObservedAt: base.Add(time.Second), EventID: "one", Source: "telemetry_mqtt"},
		{VINHash: ref.VINHash, FieldName: "OutsideTemp", Value: float64(13), ObservedAt: base.Add(time.Second), EventID: "two", Source: "telemetry_mqtt"},
	} {
		if _, err := svc.ingest(ctx, record); err != nil {
			t.Fatal(err)
		}
	}
	// A fresh service object verifies the open session survives restart.
	svc = &telemetryService{store: db, config: svc.config}
	session, ok, err := svc.openSession(ctx, user, vehicle, "charge")
	if err != nil || !ok {
		t.Fatalf("open session: ok=%v err=%v", ok, err)
	}
	conflicts := 0
	for _, p := range session.ChargePoints {
		if p.SampleField == "OutsideTemp" && p.SampleConflict {
			conflicts++
		}
	}
	if conflicts != 2 {
		t.Fatalf("same-instant conflicting points marked=%d, want 2", conflicts)
	}
}

func TestChargeSensorSamplesExcludePreSessionAndRejectInvalidValues(t *testing.T) {
	base := time.Date(2026, 11, 25, 10, 0, 0, 0, time.UTC)
	m := newTelemetrySessionMachine(time.Second)
	m.apply(telemetrySessionEvent{FieldName: "DetailedChargeState", Value: "Charging", ObservedAt: base, EventID: "start"})
	for i, tc := range []struct {
		field string
		value float64
		at    time.Time
	}{{"OutsideTemp", 12, base.Add(-time.Second)}, {"OutsideTemp", 90, base.Add(time.Second)}, {"ChargeAmps", -1, base.Add(2 * time.Second)}, {"PackVoltage", -1, base.Add(3 * time.Second)}, {"PackCurrent", 3001, base.Add(4 * time.Second)}} {
		m.apply(telemetrySessionEvent{FieldName: tc.field, Value: tc.value, ObservedAt: tc.at, EventID: string(rune('a' + i))})
	}
	if len(m.charge.ChargePoints) != 0 {
		t.Fatalf("out-of-window or invalid samples persisted: %+v", m.charge.ChargePoints)
	}
}
