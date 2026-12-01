package main

import (
	"context"
	"encoding/json"
	"math"
	"os"
	"reflect"
	"testing"
	"time"
)

func TestPackPostgresScopedCalibrationAndListDetail(t *testing.T) {
	if os.Getenv("MATELINK_TEST_ISOLATED_POSTGRES") != "1" {
		t.Skip("requires disposable isolated PostgreSQL")
	}
	db := boundedHistoryTestStore(t)
	ctx := context.Background()
	user, car := boundedHistoryTestTenant(t, db, "pack-owner")
	other, otherCar := boundedHistoryTestTenant(t, db, "pack-other")
	svc := &telemetryService{store: db}
	charge := packTestCharge(1)
	chargeID := boundedHistoryInsertSession(t, db, user, car, "charge", charge.StartAt, "telemetry_mqtt", "observed", nil, "")
	chargeJSON, err := json.Marshal(charge.ChargePoints)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET ended_at=$1,charge_points_json=$2::jsonb WHERE user_id=$3 AND vehicle_id=$4 AND public_id=$5`, *charge.EndAt, chargeJSON, user, car, chargeID); err != nil {
		t.Fatal(err)
	}
	// A newer malformed scalar JSON charge must not poison an otherwise usable calibration.
	malformedID := boundedHistoryInsertSession(t, db, user, car, "charge", charge.StartAt.Add(70*time.Minute), "telemetry_mqtt", "observed", nil, "")
	if _, err = db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET charge_points_json='null'::jsonb WHERE user_id=$1 AND vehicle_id=$2 AND public_id=$3`, user, car, malformedID); err != nil {
		t.Fatal(err)
	}
	// Even the same account cannot borrow a second vehicle's calibration.
	var secondCar int
	if err = db.pool.QueryRow(ctx, `INSERT INTO jourvolt_vehicles(user_id,provider_vehicle_id,vin_ciphertext,display_name,state,updated_at) VALUES ($1,$2,'ciphertext','second vehicle','online',now()) RETURNING id`, user, "pack-other-"+mustRandomToken(t)).Scan(&secondCar); err != nil {
		t.Fatal(err)
	}
	secondChargeID := boundedHistoryInsertSession(t, db, user, secondCar, "charge", charge.StartAt, "telemetry_mqtt", "observed", nil, "")
	if _, err = db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET ended_at=$1,charge_points_json=$2::jsonb WHERE user_id=$3 AND vehicle_id=$4 AND public_id=$5`, *charge.EndAt, chargeJSON, user, secondCar, secondChargeID); err != nil {
		t.Fatal(err)
	}
	if _, err = db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET quality_state='quarantined' WHERE user_id=$1 AND vehicle_id=$2 AND public_id=$3`, user, car, chargeID); err != nil {
		t.Fatal(err)
	}
	if _, ok := svc.drivePackCalibrationContext(ctx, user, car); ok {
		t.Fatal("borrowed another vehicle calibration")
	}
	if _, ok := svc.drivePackCalibrationContext(ctx, user, secondCar); !ok {
		t.Fatal("second car own calibration unavailable")
	}
	if _, err = db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET quality_state='observed' WHERE user_id=$1 AND vehicle_id=$2 AND public_id=$3`, user, car, chargeID); err != nil {
		t.Fatal(err)
	}
	start := charge.EndAt.Add(5 * time.Minute)
	end := start.Add(600 * time.Second)
	route := make([]telemetryRoutePoint, 61)
	for i := range route {
		route[i] = telemetryRoutePoint{ObservedAt: start.Add(time.Duration(i) * 10 * time.Second), Latitude: 30, Longitude: 120}
	}
	driveID := boundedHistoryInsertSession(t, db, user, car, "drive", start, "telemetry_mqtt", "observed", route, "")
	var sessionID string
	if err = db.pool.QueryRow(ctx, `UPDATE jourvolt_telemetry_sessions SET ended_at=$1 WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4 RETURNING id`, end, user, car, driveID).Scan(&sessionID); err != nil {
		t.Fatal(err)
	}
	session := telemetrySession{ID: sessionID, Kind: "drive", Source: "telemetry_mqtt", QualityState: "observed", StartAt: start, EndAt: &end, Route: route}
	// Individual MQTT receipt timestamps are offset; no invented timestamp synchronization.
	for _, tc := range []struct {
		field, unit string
		value       float64
		offset      string
	}{{"PackCurrent", "A", -60, "0 milliseconds"}, {"PackVoltage", "V", 400, "50 milliseconds"}} {
		_, err = db.pool.Exec(ctx, `INSERT INTO jourvolt_drive_sensor_samples(user_id,vehicle_id,event_id,field_name,observed_at,observed_at_text,value,unit,source,time_basis,quality,value_hash)
SELECT $1,$2,$3||n::text,$4,at, to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),$5,$6,'telemetry_mqtt','collector_received_at','observed','test'
FROM (SELECT $7::timestamptz + n*interval '1 second' + CASE WHEN n=600 AND $8::interval>interval '0 seconds' THEN -$8::interval ELSE $8::interval END AS at,n FROM generate_series(0,600)n) q`, user, car, "synthetic-"+tc.field+"-", tc.field, tc.value, tc.unit, start, tc.offset)
		if err != nil {
			t.Fatal(err)
		}
	}
	// Invalid SOC must not revoke valid independently recorded electrical observations.
	_, err = db.pool.Exec(ctx, `INSERT INTO jourvolt_drive_sensor_samples(user_id,vehicle_id,event_id,field_name,observed_at,observed_at_text,value,unit,source,time_basis,quality,reason,value_hash) VALUES($1,$2,'bad-soc','Soc',$3,to_char($3::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),NULL,'%','telemetry_mqtt','collector_received_at','invalid','invalid_value','test')`, user, car, start.Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	// Other owner and vehicle data cannot supply observations or a calibration for this car.
	if _, ok := svc.drivePackCalibrationContext(ctx, other, otherCar); ok {
		t.Fatal("cross-car calibration leaked")
	}
	if samples, ok := svc.readDrivePackObservations(ctx, other, otherCar, session); ok || len(samples) > 0 {
		t.Fatal("cross-owner samples leaked")
	}
	if samples, ok := svc.readDrivePackObservations(ctx, user, otherCar, session); ok || len(samples) > 0 {
		t.Fatal("cross-car samples leaked")
	}
	samples, ok := svc.readDrivePackObservations(ctx, user, car, session)
	if !ok || len(samples) != 1202 {
		t.Fatalf("scoped samples=%d ok=%v", len(samples), ok)
	}
	for _, p := range samples {
		if p.Field == "Soc" {
			t.Fatal("invalid SOC entered electrical read")
		}
	}
	list, _, _, _, err := svc.historyPageContext(ctx, user, car, "drive", time.Time{}, time.Time{}, 1, 20)
	if err != nil || len(list) != 1 {
		t.Fatalf("list length=%d err=%v", len(list), err)
	}
	detail, found, err := svc.historyDetailContext(ctx, user, car, "drive", driveID)
	if err != nil || !found {
		t.Fatalf("detail found=%v err=%v", found, err)
	}
	contract := func(row map[string]any) map[string]any {
		t.Helper()
		c, ok := row["energy_contract"].(map[string]any)
		if !ok {
			t.Fatalf("missing energy contract %T", row["energy_contract"])
		}
		m, ok := c["net_energy"].(map[string]any)
		if !ok {
			t.Fatalf("missing net energy %v", c)
		}
		return m
	}
	lm, dm := contract(list[0]), contract(detail)
	if lm["method"] != "pack_power_integral" || !reflect.DeepEqual(lm, dm) {
		t.Fatalf("list/detail diverged: %v / %v", lm, dm)
	}
	kwh, ok := lm["value_kwh"].(float64)
	if !ok || math.Abs(kwh-4) > 0.01 {
		t.Fatalf("energy=%v", lm["value_kwh"])
	}
	if distance, ok := historyItemFloat(list[0]["odometer_details"].(map[string]any), "odometer_distance"); !ok || distance <= 0 || math.Abs(kwh*100/distance-53.4045) > 0.1 {
		t.Fatalf("distance/efficiency=%v/%v", distance, kwh*100/distance)
	}
	curve, ok := detail["battery_power_samples"].([]map[string]any)
	if !ok || len(curve) == 0 || len(curve) > 600 || curve[0]["power_kw"] == nil {
		t.Fatalf("missing curve: %T", detail["battery_power_samples"])
	}
	for _, r := range route {
		if r.Power != nil {
			t.Fatal("original route modified")
		}
	}
	var stored []byte
	if err = db.pool.QueryRow(ctx, `SELECT route_json FROM jourvolt_telemetry_sessions WHERE user_id=$1 AND vehicle_id=$2 AND public_id=$3`, user, car, driveID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	var reread []telemetryRoutePoint
	if err = json.Unmarshal(stored, &reread); err != nil {
		t.Fatal(err)
	}
	for _, r := range reread {
		if r.Power != nil {
			t.Fatal("database raw power modified")
		}
	}
	// Real published/explicitly revoked contracts always beat derived estimates.
	for _, reason := range []string{"explicitly_revoked", "no_verified_driving_net_energy"} {
		m := map[string]any{"value_kwh": nil, "unit": "kWh", "source": "telemetry_mqtt", "quality": "unknown", "reason": reason}
		if reason == "no_verified_driving_net_energy" {
			m["value_kwh"] = float64(0)
		}
		original := map[string]any{"version": 1, "net_energy": m}
		item := map[string]any{"energy_contract": original}
		svc.attachDrivePackEnergyContracts(ctx, user, car, []map[string]any{item}, []telemetrySession{session})
		if !reflect.DeepEqual(item["energy_contract"], original) {
			t.Fatal("explicit contract overwritten")
		}
	}
	// Reader rejects a changed requested window, source, and any overlapping drive.
	changed := session
	changedEnd := end.Add(time.Second)
	changed.EndAt = &changedEnd
	if _, ok = svc.readDrivePackObservations(ctx, user, car, changed); ok {
		t.Fatal("changed window accepted")
	}
	changed = session
	changed.Source = "teslamate_archive"
	if _, ok = svc.readDrivePackObservations(ctx, user, car, changed); ok {
		t.Fatal("wrong source accepted")
	}
	overlapID := boundedHistoryInsertSession(t, db, user, car, "drive", start.Add(time.Minute), "telemetry_mqtt", "observed", nil, "")
	if _, ok = svc.readDrivePackObservations(ctx, user, car, session); ok {
		t.Fatal("overlapping drive accepted")
	}
	if _, err = db.pool.Exec(ctx, `DELETE FROM jourvolt_telemetry_sessions WHERE user_id=$1 AND vehicle_id=$2 AND public_id=$3`, user, car, overlapID); err != nil {
		t.Fatal(err)
	}
}
