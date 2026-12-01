package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"testing"
	"time"
)

func TestBatteryCapacityUsesSameObservedPointsAndZero(t *testing.T) {
	db := boundedHistoryTestStore(t)
	user, car := boundedHistoryTestTenant(t, db, "capacity-paired")
	start := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	id := boundedHistoryInsertSession(t, db, user, car, "charge", start, "teslamate_archive", "observed", nil, "synthetic-capacity")
	zero, twentyFive, seventyFive, eighty := 0, 25, 75, 80
	one, thirty := 1.0, 30.0
	points := []telemetryChargePoint{
		{ObservedAt: start, BatteryLevel: &zero},
		{ObservedAt: start.Add(time.Minute), BatteryLevel: &twentyFive, EnergyAdded: &one},
		{ObservedAt: start.Add(2 * time.Minute), BatteryLevel: &seventyFive, EnergyAdded: &thirty},
		{ObservedAt: start.Add(3 * time.Minute), BatteryLevel: &eighty},
	}
	raw, err := json.Marshal(points)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.pool.Exec(context.Background(), `UPDATE jourvolt_telemetry_sessions SET charge_points_json=$1::jsonb WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, raw, user, car, id); err != nil {
		t.Fatal(err)
	}
	got, err := (&telemetryService{store: db}).batteryCapacitySamplesPostgres(context.Background(), user, car)
	if err != nil || len(got) != 1 || math.Abs(got[0].CapacityKwh-58) > 1e-9 {
		t.Fatalf("paired capacity=%#v err=%v; expected 58", got, err)
	}
	points[0].EnergyAdded = &one
	raw, _ = json.Marshal(points)
	if _, err = db.pool.Exec(context.Background(), `UPDATE jourvolt_telemetry_sessions SET charge_points_json=$1::jsonb WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, raw, user, car, id); err != nil {
		t.Fatal(err)
	}
	got, err = (&telemetryService{store: db}).batteryCapacitySamplesPostgres(context.Background(), user, car)
	if err != nil || len(got) != 1 || math.Abs(got[0].CapacityKwh-29.0/0.75) > 1e-9 {
		t.Fatalf("zero SOC dropped: %#v err=%v", got, err)
	}
}

func TestBatteryCapacityRejectsResetAndConflictingTimeButAllowsReordering(t *testing.T) {
	db := boundedHistoryTestStore(t)
	user, car := boundedHistoryTestTenant(t, db, "capacity-sequence")
	start := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	id := boundedHistoryInsertSession(t, db, user, car, "charge", start, "teslamate_archive", "observed", nil, "capacity-sequence")
	level0, level1, level2, level3 := 0, 20, 40, 60
	e0, e1, e2, e3 := 0.0, 10.0, 2.0, 30.0
	points := []telemetryChargePoint{{ObservedAt: start, BatteryLevel: &level0, EnergyAdded: &e0}, {ObservedAt: start.Add(time.Minute), BatteryLevel: &level1, EnergyAdded: &e1}, {ObservedAt: start.Add(2 * time.Minute), BatteryLevel: &level2, EnergyAdded: &e2}, {ObservedAt: start.Add(3 * time.Minute), BatteryLevel: &level3, EnergyAdded: &e3}}
	write := func(p []telemetryChargePoint) {
		t.Helper()
		raw, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = db.pool.Exec(context.Background(), `UPDATE jourvolt_telemetry_sessions SET charge_points_json=$1::jsonb WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, raw, user, car, id); err != nil {
			t.Fatal(err)
		}
	}
	read := func() []batteryCapacitySample {
		t.Helper()
		result, err := (&telemetryService{store: db}).batteryCapacitySamplesPostgres(context.Background(), user, car)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	write(points)
	if got := read(); len(got) != 0 {
		t.Fatalf("counter reset yielded capacity: %#v", got)
	}
	energyOnlyReset := append([]telemetryChargePoint(nil), points...)
	energyOnlyReset[2].BatteryLevel = nil
	write(energyOnlyReset)
	if got := read(); len(got) != 0 {
		t.Fatalf("unpaired counter reset yielded capacity: %#v", got)
	}
	e2 = 20.0
	write([]telemetryChargePoint{points[3], points[1], points[0], points[2]})
	if got := read(); len(got) != 1 || math.Abs(got[0].CapacityKwh-50) > 1e-9 {
		t.Fatalf("valid out-of-order data lost: %#v", got)
	}
	conflict := points[1]
	other := 11.0
	conflict.EnergyAdded = &other
	write(append(points, conflict))
	if got := read(); len(got) != 0 {
		t.Fatalf("same-time conflict yielded capacity: %#v", got)
	}
}

func TestBatteryCapacityReadLimitsFailExplicitly(t *testing.T) {
	for _, tc := range []string{"session_bytes", "point_count", "session_count"} {
		t.Run(tc, func(t *testing.T) {
			db := boundedHistoryTestStore(t)
			user, car := boundedHistoryTestTenant(t, db, "capacity-limit")
			start := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
			id := boundedHistoryInsertSession(t, db, user, car, "charge", start, "teslamate_archive", "observed", nil, "synthetic-limit")
			var err error
			switch tc {
			case "session_bytes":
				_, err = db.pool.Exec(context.Background(), `UPDATE jourvolt_telemetry_sessions SET charge_points_json=jsonb_build_array(repeat('x',$1)) WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, batteryHealthMaxChargeSessionBytes, user, car, id)
			case "point_count":
				_, err = db.pool.Exec(context.Background(), `UPDATE jourvolt_telemetry_sessions SET charge_points_json=(SELECT jsonb_agg('{}'::jsonb) FROM generate_series(1,$1)) WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, batteryHealthMaxChargePoints+1, user, car, id)
			case "session_count":
				_, err = db.pool.Exec(context.Background(), `INSERT INTO jourvolt_telemetry_sessions(id,user_id,vehicle_id,kind,started_at,ended_at,route_json,charge_points_json,source,quality_state,quality_reason,source_instance_id,source_vehicle_id,source_record_id)
SELECT 'capacity-limit-' || $1 || '-' || n, $1, $2, 'charge', $3::timestamptz + n * interval '1 minute', $3::timestamptz + (n+1) * interval '1 minute', '[]'::jsonb, '[]'::jsonb, 'teslamate_archive', 'observed', '', 'archive-instance', 'archive-vehicle', 'capacity-'||n
FROM generate_series(1,$4) n`, user, car, start, batteryHealthMaxChargeSessions)
			}
			if err != nil {
				t.Fatal(err)
			}
			_, err = (&telemetryService{store: db}).batteryCapacitySamplesPostgres(context.Background(), user, car)
			if !errors.Is(err, errBatteryHealthOverLimit) {
				t.Fatalf("expected explicit over-limit error, got %v", err)
			}
		})
	}
}
