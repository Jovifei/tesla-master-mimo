package main

import (
	"context"
	"testing"
	"time"
)

func TestDrivePowerFallbackBoundedRouteAndScalarJSON(t *testing.T) {
	db := boundedHistoryTestStore(t)
	user, car := boundedHistoryTestTenant(t, db, "power-bounded")
	start := time.Date(2026, 10, 7, 0, 0, 0, 0, time.UTC)
	end := start.Add(17 * time.Minute)
	power := 4.0
	points := make([]historyImportRoutePoint, 35)
	for i := range points {
		points[i] = historyImportRoutePoint{Date: start.Add(time.Duration(i) * 30 * time.Second).Format(time.RFC3339Nano), Power: &power}
	}
	publicID := boundedHistoryInsertSession(t, db, user, car, "drive", start, "teslamate_archive", "observed", points, "power-bounded")
	var sessionID string
	if err := db.pool.QueryRow(context.Background(), `SELECT id FROM jourvolt_telemetry_sessions WHERE user_id=$1 AND vehicle_id=$2 AND public_id=$3`, user, car, publicID).Scan(&sessionID); err != nil {
		t.Fatal(err)
	}
	session := telemetrySession{ID: sessionID, Kind: "drive", Source: "teslamate_archive", StartAt: start, EndAt: &end}
	read := func() map[string]any {
		item := map[string]any{"start_date": start.Format(time.RFC3339Nano), "end_date": end.Format(time.RFC3339Nano)}
		(&telemetryService{store: db}).attachDrivePowerEnergyContracts(context.Background(), user, car, []map[string]any{item}, []telemetrySession{session})
		return item
	}
	if !historyHasNumericEnergy(read()) {
		t.Fatal("qualified route lost its power estimate")
	}
	for _, raw := range []string{"null", "{}", "[1,2,3]"} {
		if _, err := db.pool.Exec(context.Background(), `UPDATE jourvolt_telemetry_sessions SET route_json=$1::jsonb WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, raw, user, car, publicID); err != nil {
			t.Fatal(err)
		}
		if historyHasNumericEnergy(read()) {
			t.Fatalf("invalid route %s invented energy", raw)
		}
	}
	if _, err := db.pool.Exec(context.Background(), `UPDATE jourvolt_telemetry_sessions SET route_json=(SELECT jsonb_agg('{}'::jsonb) FROM generate_series(1,$1)) WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, drivePowerMaxSamples+1, user, car, publicID); err != nil {
		t.Fatal(err)
	}
	if historyHasNumericEnergy(read()) {
		t.Fatal("oversized point array invented energy")
	}
}
