package main

import (
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"
)

func chargeWithSparseVoltage(stride time.Duration) telemetrySession {
	charge := packTestCharge(1)
	points := charge.ChargePoints[:0]
	for _, p := range charge.ChargePoints {
		// Fixture voltage timestamps are 50 ms around each current receipt.
		if p.SampleField == "PackVoltage" && p.ObservedAt.Sub(charge.StartAt).Round(time.Second)%stride != 0 {
			continue
		}
		points = append(points, p)
	}
	charge.ChargePoints = points
	return charge
}

func TestPackChargeBracketsRestoreScopedHistory(t *testing.T) {
	if os.Getenv("MATELINK_TEST_ISOLATED_POSTGRES") != "1" {
		t.Skip("requires disposable isolated PostgreSQL")
	}
	db := boundedHistoryTestStore(t)
	ctx := context.Background()
	user, car := boundedHistoryTestTenant(t, db, "charge-brackets")
	other, otherCar := boundedHistoryTestTenant(t, db, "charge-brackets-other")
	charge := chargeWithSparseVoltage(6 * time.Second)
	if _, ok := drivePackCalibrationFromCharge(charge); ok {
		t.Fatal("direct two-second pairing must not qualify the sparse charge")
	}
	raw, err := json.Marshal(charge.ChargePoints)
	if err != nil {
		t.Fatal(err)
	}
	chargeID := boundedHistoryInsertSession(t, db, user, car, "charge", charge.StartAt, "telemetry_mqtt", "observed", nil, "")
	if _, err := db.pool.Exec(ctx, "UPDATE jourvolt_telemetry_sessions SET ended_at=$1,charge_points_json=$2::jsonb WHERE user_id=$3 AND vehicle_id=$4 AND public_id=$5", *charge.EndAt, raw, user, car, chargeID); err != nil {
		t.Fatal(err)
	}
	start := charge.EndAt.Add(time.Hour)
	end := start.Add(100 * time.Second)
	driveID := boundedHistoryInsertSession(t, db, user, car, "drive", start, "telemetry_mqtt", "observed", nil, "")
	if _, err := db.pool.Exec(ctx, "UPDATE jourvolt_telemetry_sessions SET ended_at=$1 WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4", end, user, car, driveID); err != nil {
		t.Fatal(err)
	}
	for _, channel := range []struct {
		field, unit string
		value       float64
	}{{"PackCurrent", "A", -60}, {"PackVoltage", "V", 400}} {
		_, err := db.pool.Exec(ctx, "INSERT INTO jourvolt_drive_sensor_samples(user_id,vehicle_id,event_id,field_name,observed_at,observed_at_text,value,unit,source,time_basis,quality,value_hash) "+
			"SELECT $1,$2,$3||n::text,$4,at,to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD')||'T'||to_char(at AT TIME ZONE 'UTC','HH24:MI:SS.US')||'Z',$5,$6,'telemetry_mqtt','collector_received_at','observed','test' "+
			"FROM (SELECT $7::timestamptz + n*interval '1 second' AS at,n FROM generate_series(0,100)n) q", user, car, "brackets-"+channel.field+"-", channel.field, channel.value, channel.unit, start)
		if err != nil {
			t.Fatal(err)
		}
	}
	svc := &telemetryService{store: db, config: &telemetryConfig{}}
	read := func() (map[string]any, map[string]any) {
		t.Helper()
		list, _, _, _, err := svc.historyPageContext(ctx, user, car, "drive", time.Time{}, time.Time{}, 1, 20)
		if err != nil || len(list) != 1 {
			t.Fatal("fixture list unavailable")
		}
		detail, ok, err := svc.historyDetailContext(ctx, user, car, "drive", driveID)
		if err != nil || !ok {
			t.Fatal("fixture detail unavailable")
		}
		return list[0], detail
	}
	for _, scope := range []*telemetryHistoricalPackScope{nil, {UserID: other, VehicleID: car}, {UserID: user, VehicleID: otherCar}} {
		svc.config.HistoricalPackScope = scope
		list, detail := read()
		if historyHasNumericEnergy(list) || historyHasNumericEnergy(detail) {
			t.Fatal("default or wrong account/vehicle admitted bracket calibration")
		}
	}
	svc.config.HistoricalPackScope = &telemetryHistoricalPackScope{UserID: user, VehicleID: car}
	list, detail := read()
	for _, item := range []map[string]any{list, detail} {
		contract := item["energy_contract"].(map[string]any)
		net := contract["net_energy"].(map[string]any)
		if !historyHasNumericEnergy(item) || net["calibration_voltage_basis"] != "interpolated_bracketing_observations" {
			t.Fatal("exact scope should recover a fully qualified charge and publish its proof")
		}
	}
}

func TestPackChargeVoltageBracketsKeepPhysicalBoundaries(t *testing.T) {
	at := packTestStart()
	voltage := func(offset time.Duration, value float64, quality string) driveSensorSample {
		return packTestSensor("PackVoltage", at.Add(offset), packTestFloat(value), quality)
	}
	current := func(offset time.Duration) driveSensorSample {
		return packTestSensor("PackCurrent", at.Add(offset), packTestFloat(-40), "observed")
	}
	left, right := voltage(0, 396, "observed"), voltage(10*time.Second, 404, "observed")
	for _, tc := range []struct {
		name    string
		samples []driveSensorSample
		known   bool
	}{
		{"both observed endpoints exactly five seconds away", []driveSensorSample{left, right, current(5 * time.Second)}, true},
		{"one endpoint outside five seconds", []driveSensorSample{left, right, current(5*time.Second + time.Nanosecond)}, false},
		{"absent future voltage", []driveSensorSample{left, current(5 * time.Second)}, false},
		{"invalid nearest voltage", []driveSensorSample{voltage(0, 396, "invalid"), right, current(5 * time.Second)}, false},
		{"conflicting duplicate is not an observation", []driveSensorSample{left, voltage(0, 395, "observed"), right, current(5 * time.Second)}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			strict, charge := drivePackPowerSamples(tc.samples), drivePackPowerSamplesWithChargeVoltage(tc.samples, true)
			if len(strict) != 1 || strict[0].PowerKW != nil || len(charge) != 1 || (charge[0].PowerKW != nil) != tc.known {
				t.Fatal("direct pairing, charge interpolation, or missing evidence changed at a physical boundary")
			}
			if tc.known && (*charge[0].PowerKW != -16 || charge[0].CurrentA == nil || *charge[0].CurrentA != -40) {
				t.Fatal("brackets must linearly interpolate voltage without changing observed current")
			}
		})
	}
	if _, ok := drivePackCalibrationFromChargeWithVoltage(chargeWithSparseVoltage(12*time.Second), true); ok {
		t.Fatal("voltage outside the bracket radius cannot produce calibration")
	}
}
