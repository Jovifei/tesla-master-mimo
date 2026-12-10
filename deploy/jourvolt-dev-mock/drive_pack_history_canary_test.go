package main

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"testing"
	"time"
)

func TestHistoricalPackScopeConfigurationFailsClosed(t *testing.T) {
	for _, test := range []struct{ user, vehicle string }{
		{"owner-a", ""}, {"", "7"}, {"owner-a", "0"}, {"owner-a", "-7"},
		{"owner-a", "07"}, {"owner-a", "not-a-number"}, {" owner-a", "7"},
	} {
		if _, err := parseHistoricalPackScope(test.user, test.vehicle); err == nil {
			t.Fatal("invalid or incomplete scope accepted")
		}
	}
	if scope, err := parseHistoricalPackScope("", ""); err != nil || scope != nil {
		t.Fatal("empty scope must preserve baseline")
	}
	values := telemetryTestEnv()
	values["TELEMETRY_PACK_HISTORY_USER_ID"] = "owner-a"
	values["TELEMETRY_PACK_HISTORY_VEHICLE_ID"] = "7"
	config, err := loadTelemetryConfig(func(key string) string { return values[key] })
	if err != nil {
		t.Fatal(err)
	}
	service := &telemetryService{config: config}
	if !service.historicalPackEnabled("owner-a", 7) ||
		service.historicalPackEnabled("owner-b", 7) ||
		service.historicalPackEnabled("owner-a", 8) ||
		service.historicalPackEnabled("", 7) ||
		service.historicalPackEnabled("owner-a", 0) {
		t.Fatal("scope failed to enforce exact user and positive vehicle")
	}
	values["TELEMETRY_PACK_HISTORY_VEHICLE_ID"] = ""
	if _, err = loadTelemetryConfig(func(key string) string { return values[key] }); err == nil {
		t.Fatal("incomplete configured scope must fail closed")
	}
}

func TestPackHistoricalCalibrationUsesDriveTimeAndStaysScoped(t *testing.T) {
	if os.Getenv("MATELINK_TEST_ISOLATED_POSTGRES") != "1" {
		t.Skip("requires disposable isolated PostgreSQL")
	}
	db := boundedHistoryTestStore(t)
	ctx := context.Background()
	user, car := boundedHistoryTestTenant(t, db, "historical-pack")
	other, otherCar := boundedHistoryTestTenant(t, db, "historical-other")
	service := &telemetryService{store: db}
	charge := packTestCharge(1)
	shift := -72 * time.Hour
	charge.StartAt = charge.StartAt.Add(shift)
	endCharge := charge.EndAt.Add(shift)
	charge.EndAt = &endCharge
	for i := range charge.ChargePoints {
		charge.ChargePoints[i].ObservedAt = charge.ChargePoints[i].ObservedAt.Add(shift)
	}
	if !charge.EndAt.Before(time.Now().UTC().Add(-48 * time.Hour)) {
		t.Fatal("fixture calibration must have aged out of the wall-clock window")
	}
	raw, err := json.Marshal(charge.ChargePoints)
	if err != nil {
		t.Fatal(err)
	}
	chargeID := boundedHistoryInsertSession(t, db, user, car, "charge", charge.StartAt, "telemetry_mqtt", "observed", nil, "")
	if _, err := db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET ended_at=$1,charge_points_json=$2::jsonb WHERE user_id=$3 AND vehicle_id=$4 AND public_id=$5`, *charge.EndAt, raw, user, car, chargeID); err != nil {
		t.Fatal(err)
	}

	start := charge.EndAt.Add(time.Hour)
	end := start.Add(100 * time.Second)
	driveID := boundedHistoryInsertSession(t, db, user, car, "drive", start, "telemetry_mqtt", "observed", nil, "")
	if _, err := db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET ended_at=$1,odometer_start=NULL,odometer_end=NULL,energy_added=NULL WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, end, user, car, driveID); err != nil {
		t.Fatal(err)
	}
	for _, channel := range []struct {
		field, unit string
		value       float64
	}{{"PackCurrent", "A", -60}, {"PackVoltage", "V", 400}} {
		_, err := db.pool.Exec(ctx, `INSERT INTO jourvolt_drive_sensor_samples(user_id,vehicle_id,event_id,field_name,observed_at,observed_at_text,value,unit,source,time_basis,quality,value_hash)
SELECT $1,$2,$3||n::text,$4,at,to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),$5,$6,'telemetry_mqtt','collector_received_at','observed','test'
FROM (SELECT $7::timestamptz + n*interval '1 second' AS at,n FROM generate_series(0,79)n) q`, user, car, "historical-"+channel.field+"-", channel.field, channel.value, channel.unit, start)
		if err != nil {
			t.Fatal(err)
		}
	}

	checkDefault := func() {
		t.Helper()
		rows, _, _, _, err := service.historyPageContext(ctx, user, car, "drive", time.Time{}, time.Time{}, 1, 20)
		if err != nil || len(rows) != 1 || rows[0]["covered_net_energy"] != nil {
			t.Fatal("non-opted-in historical drive did not follow baseline")
		}
	}
	checkDefault()
	service.config = &telemetryConfig{HistoricalPackScope: &telemetryHistoricalPackScope{UserID: other, VehicleID: car}}
	checkDefault()
	service.config.HistoricalPackScope = &telemetryHistoricalPackScope{UserID: user, VehicleID: otherCar}
	checkDefault()
	service.config.HistoricalPackScope = &telemetryHistoricalPackScope{UserID: user, VehicleID: car}
	list, _, _, _, err := service.historyPageContext(ctx, user, car, "drive", time.Time{}, time.Time{}, 1, 20)
	if err != nil || len(list) != 1 {
		t.Fatalf("list len=%d err=%v", len(list), err)
	}
	detail, found, err := service.historyDetailContext(ctx, user, car, "drive", driveID)
	if err != nil || !found {
		t.Fatalf("detail found=%v err=%v", found, err)
	}

	listCovered, listOK := list[0]["covered_net_energy"].(map[string]any)
	detailCovered, detailOK := detail["covered_net_energy"].(map[string]any)
	if !listOK || !detailOK || !reflect.DeepEqual(listCovered, detailCovered) ||
		historyHasNumericEnergy(list[0]) || historyHasNumericEnergy(detail) {
		t.Fatal("missing odometer endpoints must preserve only measured fragment evidence")
	}
	if _, err := db.pool.Exec(ctx, "UPDATE jourvolt_telemetry_sessions SET odometer_start=100,odometer_end=105 WHERE user_id=$1 AND vehicle_id=$2 AND public_id=$3", user, car, driveID); err != nil {
		t.Fatal(err)
	}
	list, _, _, _, err = service.historyPageContext(ctx, user, car, "drive", time.Time{}, time.Time{}, 1, 20)
	if err != nil || len(list) != 1 {
		t.Fatalf("list with measured distance len=%d err=%v", len(list), err)
	}
	detail, found, err = service.historyDetailContext(ctx, user, car, "drive", driveID)
	if err != nil || !found {
		t.Fatalf("detail with measured distance found=%v err=%v", found, err)
	}

	listContract, listOK := list[0]["energy_contract"].(map[string]any)
	detailContract, detailOK := detail["energy_contract"].(map[string]any)
	if !listOK || !detailOK || !reflect.DeepEqual(listContract, detailContract) {
		t.Fatalf("aged historical calibration must produce matching estimates")
	}
	net := listContract["net_energy"].(map[string]any)
	if ratio, ok := net["coverage_ratio"].(float64); !ok || ratio <= 0 || ratio >= drivePowerMinCoverageRatio {
		t.Fatalf("wrong observed coverage %v", net["coverage_ratio"])
	}
	if net["gap_fill_method"] != "last_valid_sample" {
		t.Fatal("same-vehicle gap-filled estimate missing provenance")
	}
	service.config.HistoricalPackScope = nil
	checkDefault()
	service.config.HistoricalPackScope = &telemetryHistoricalPackScope{UserID: user, VehicleID: car}
	if foreign, _, _, _, err := service.historyPageContext(ctx, other, otherCar, "drive", time.Time{}, time.Time{}, 1, 20); err != nil || len(foreign) != 0 {
		t.Fatal("other owner and vehicle must not receive the drive")
	}
	if _, ok := service.drivePackHistoricalCalibrationContext(ctx, user, car, start, end, nil); !ok {
		t.Fatal("same-vehicle calibration inside the drive-relative window rejected")
	}
	if _, ok := service.drivePackHistoricalCalibrationContext(ctx, other, car, start, end, nil); ok {
		t.Fatal("different owner borrowed calibration")
	}
	if _, ok := service.drivePackHistoricalCalibrationContext(ctx, user, otherCar, start, end, nil); ok {
		t.Fatal("different vehicle borrowed calibration")
	}
	boundaryStart := charge.EndAt.Add(drivePackCalibrationAge)
	if _, ok := service.drivePackHistoricalCalibrationContext(ctx, user, car, boundaryStart, boundaryStart.Add(time.Minute), nil); !ok {
		t.Fatal("calibration exactly 48 hours from the drive was rejected")
	}
	for _, age := range []time.Duration{48*time.Hour + time.Second, 72 * time.Hour} {
		start := charge.EndAt.Add(age)
		if _, ok := service.drivePackHistoricalCalibrationContext(ctx, user, car, start, start.Add(time.Minute), nil); !ok {
			t.Fatalf("previous calibration at %s rejected for the scoped vehicle", age)
		}
	}
	distantStart := charge.EndAt.Add(72*time.Hour + time.Second)
	if _, ok := service.drivePackHistoricalCalibrationContext(ctx, user, car, distantStart, distantStart.Add(time.Minute), nil); ok {
		t.Fatal("calibration farther than 72 hours was accepted")
	}
	cache := make(map[string]drivePackHistoricalCacheEntry)
	if _, ok := service.drivePackHistoricalCalibrationContext(ctx, user, car, start, end, cache); !ok {
		t.Fatal("initial cached calibration rejected")
	}
	changedEnd := charge.EndAt.Add(time.Second)
	if _, err = db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET ended_at=$1 WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, changedEnd, user, car, chargeID); err != nil {
		t.Fatal(err)
	}
	if _, ok := service.drivePackHistoricalCalibrationContext(ctx, user, car, start, end, cache); ok {
		t.Fatal("changed charge window reused stale calibration")
	}
	if _, err = db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET ended_at=$1 WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, *charge.EndAt, user, car, chargeID); err != nil {
		t.Fatal(err)
	}

	negative := packTestCharge(-1)
	offset := charge.EndAt.Add(20 * time.Minute).Sub(negative.StartAt)
	negative.StartAt = negative.StartAt.Add(offset)
	negativeEnd := negative.EndAt.Add(offset)
	negative.EndAt = &negativeEnd
	for i := range negative.ChargePoints {
		negative.ChargePoints[i].ObservedAt = negative.ChargePoints[i].ObservedAt.Add(offset)
	}
	negativeRaw, err := json.Marshal(negative.ChargePoints)
	if err != nil {
		t.Fatal(err)
	}
	negativeID := boundedHistoryInsertSession(t, db, user, car, "charge", negative.StartAt, "telemetry_mqtt", "observed", nil, "")
	if _, err = db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET ended_at=$1,charge_points_json=$2::jsonb WHERE user_id=$3 AND vehicle_id=$4 AND public_id=$5`, *negative.EndAt, negativeRaw, user, car, negativeID); err != nil {
		t.Fatal(err)
	}
	if _, ok := service.drivePackHistoricalCalibrationContext(ctx, user, car, start, end, nil); ok {
		t.Fatal("conflicting charge polarity was accepted")
	}
	if _, err = db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET quality_state='quarantined' WHERE user_id=$1 AND vehicle_id=$2 AND public_id=$3`, user, car, negativeID); err != nil {
		t.Fatal(err)
	}
	boundedHistoryInsertSession(t, db, user, car, "charge", charge.StartAt.Add(5*time.Minute), "telemetry_mqtt", "observed", nil, "")
	if _, ok := service.drivePackHistoricalCalibrationContext(ctx, user, car, start, end, nil); ok {
		t.Fatal("overlapping charge calibration was accepted")
	}
}

func TestPackHistoricalFallbackUsesOnlyScopedChargeEvidenceAndCurrentDrive(t *testing.T) {
	if os.Getenv("MATELINK_TEST_ISOLATED_POSTGRES") != "1" {
		t.Skip("requires disposable isolated PostgreSQL")
	}
	db := boundedHistoryTestStore(t)
	ctx := context.Background()
	user, car := boundedHistoryTestTenant(t, db, "fallback-pack")
	other, otherCar := boundedHistoryTestTenant(t, db, "fallback-other")
	service := &telemetryService{store: db, config: &telemetryConfig{HistoricalPackScope: &telemetryHistoricalPackScope{UserID: user, VehicleID: car}}}
	start := packTestStart().Add(-4 * 24 * time.Hour)
	end := start.Add(100 * time.Second)
	addCharge := func(owner string, vehicle int, source string, age time.Duration, polarity float64) int {
		t.Helper()
		charge := packTestCharge(polarity)
		ended := start.Add(-age)
		shift := ended.Sub(*charge.EndAt)
		charge.StartAt = charge.StartAt.Add(shift)
		for i := range charge.ChargePoints {
			charge.ChargePoints[i].ObservedAt = charge.ChargePoints[i].ObservedAt.Add(shift)
		}
		raw, err := json.Marshal(charge.ChargePoints)
		if err != nil {
			t.Fatal(err)
		}
		id := boundedHistoryInsertSession(t, db, owner, vehicle, "charge", charge.StartAt, source, "observed", nil, "")
		if _, err := db.pool.Exec(ctx, "UPDATE jourvolt_telemetry_sessions SET ended_at=$1,charge_points_json=$2::jsonb WHERE user_id=$3 AND vehicle_id=$4 AND public_id=$5", ended, raw, owner, vehicle, id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	quarantine := func(id int) {
		t.Helper()
		if _, err := db.pool.Exec(ctx, "UPDATE jourvolt_telemetry_sessions SET quality_state='quarantined' WHERE user_id=$1 AND vehicle_id=$2 AND public_id=$3", user, car, id); err != nil {
			t.Fatal(err)
		}
	}
	calibrate := func() (drivePackCalibration, bool) {
		return service.drivePackHistoricalCalibrationContext(ctx, user, car, start, end, nil)
	}
	addCharge(other, otherCar, "telemetry_mqtt", 61*time.Hour, 1)
	addCharge(user, car, "teslamate_archive", 62*time.Hour, 1)
	addCharge(user, car, "telemetry_mqtt", -60*time.Hour, 1)
	addCharge(user, car, "telemetry_mqtt", 73*time.Hour, 1)
	if _, ok := calibrate(); ok {
		t.Fatal("borrowed charge evidence from a foreign owner, source or invalid window")
	}
	addCharge(user, car, "telemetry_mqtt", 66*time.Hour, 1)
	scope := service.config.HistoricalPackScope
	for _, ignored := range []*telemetryHistoricalPackScope{nil, {UserID: other, VehicleID: car}, {UserID: user, VehicleID: otherCar}} {
		service.config.HistoricalPackScope = ignored
		if _, ok := calibrate(); ok {
			t.Fatal("an unscoped account or vehicle received the older calibration")
		}
	}
	service.config.HistoricalPackScope = scope
	cal, ok := calibrate()
	if !ok || !cal.End.Equal(start.Add(-66*time.Hour)) {
		t.Fatal("valid 66-hour calibration was not selected")
	}
	driveID := boundedHistoryInsertSession(t, db, user, car, "drive", start, "telemetry_mqtt", "observed", nil, "")
	if _, err := db.pool.Exec(ctx, "UPDATE jourvolt_telemetry_sessions SET ended_at=$1 WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4", end, user, car, driveID); err != nil {
		t.Fatal(err)
	}
	for _, sensor := range []struct {
		field, unit string
		value       float64
	}{{"PackVoltage", "V", 360}, {"PackCurrent", "A", -30}} {
		_, err := db.pool.Exec(ctx, `INSERT INTO jourvolt_drive_sensor_samples(user_id,vehicle_id,event_id,field_name,observed_at,observed_at_text,value,unit,source,time_basis,quality,value_hash)
SELECT $1,$2,$3||n::text,$4,at,to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),$5,$6,'telemetry_mqtt','collector_received_at','observed','test'
FROM (SELECT $7::timestamptz + n*interval '1 second' AS at,n FROM generate_series(0,100)n) q`, user, car, "fallback-"+sensor.field+"-", sensor.field, sensor.value, sensor.unit, start)
		if err != nil {
			t.Fatal(err)
		}
	}
	list, _, _, _, err := service.historyPageContext(ctx, user, car, "drive", time.Time{}, time.Time{}, 1, 20)
	if err != nil || len(list) != 1 {
		t.Fatalf("list len=%d err=%v", len(list), err)
	}
	detail, found, err := service.historyDetailContext(ctx, user, car, "drive", driveID)
	if err != nil || !found || !reflect.DeepEqual(list[0]["energy_contract"], detail["energy_contract"]) {
		t.Fatalf("list and detail did not agree, found=%v err=%v", found, err)
	}
	metric := detail["energy_contract"].(map[string]any)["net_energy"].(map[string]any)
	if metric["value_kwh"] != 0.3 || metric["quality"] != "estimated" || metric["method"] != "pack_power_integral" {
		t.Fatalf("expected 0.3 kWh from this drive's own samples, got %v", metric["value_kwh"])
	}
	// A sparse trip uses the last good same-trip power only for the scoped owner.
	_, err = db.pool.Exec(ctx, `DELETE FROM jourvolt_drive_sensor_samples WHERE user_id=$1 AND vehicle_id=$2 AND observed_at>$3 AND observed_at<$4`, user, car, start.Add(30*time.Second), start.Add(80*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	list, _, _, _, err = service.historyPageContext(ctx, user, car, "drive", time.Time{}, time.Time{}, 1, 20)
	if err != nil || len(list) != 1 {
		t.Fatalf("sparse list len=%d err=%v", len(list), err)
	}
	detail, found, err = service.historyDetailContext(ctx, user, car, "drive", driveID)
	if err != nil || !found || !reflect.DeepEqual(list[0]["energy_contract"], detail["energy_contract"]) {
		t.Fatal("sparse list and detail differ")
	}
	metric = detail["energy_contract"].(map[string]any)["net_energy"].(map[string]any)
	if metric["value_kwh"] != 0.3 || metric["gap_fill_method"] != "last_valid_sample" || metric["activity_evidence"] != "same_vehicle_historical_calibration" || metric["calibration_max_age_hours"] != float64(72) {
		t.Fatalf("unexpected scoped estimated contract: %v", metric)
	}
	service.config.HistoricalPackScope = &telemetryHistoricalPackScope{UserID: other, VehicleID: otherCar}
	untouched := map[string]any{}
	service.attachDrivePackHistoricalEnergyContracts(ctx, user, car, []map[string]any{untouched}, []telemetrySession{{}})
	if len(untouched) != 0 {
		t.Fatal("foreign scope changed output")
	}
	service.config.HistoricalPackScope = scope
	conflictingOld := addCharge(user, car, "telemetry_mqtt", 68*time.Hour, -1)
	if _, ok := calibrate(); ok {
		t.Fatal("opposing older current polarities were accepted")
	}
	quarantine(conflictingOld)
	addCharge(user, car, "telemetry_mqtt", 2*time.Hour, -1)
	if cal, ok := calibrate(); !ok || cal.ChargeSign != -1 {
		t.Fatal("valid nearer calibration must take precedence")
	}
	addCharge(user, car, "telemetry_mqtt", 3*time.Hour, 1)
	if _, ok := calibrate(); ok {
		t.Fatal("disagreement in the 48-hour window enabled an older fallback")
	}
}

func TestPackHistoricalCalibrationPageFitsBoundedRead(t *testing.T) {
	if os.Getenv("MATELINK_TEST_ISOLATED_POSTGRES") != "1" {
		t.Skip("requires disposable isolated PostgreSQL")
	}
	db := boundedHistoryTestStore(t)
	ctx := context.Background()
	user, car := boundedHistoryTestTenant(t, db, "historical-page")
	charge := packTestCharge(1)
	originalPoints := append([]telemetryChargePoint(nil), charge.ChargePoints...)
	for i := 0; i < 3; i++ {
		charge.ChargePoints = append(charge.ChargePoints, originalPoints...)
	}
	raw, err := json.Marshal(charge.ChargePoints)
	if err != nil {
		t.Fatal(err)
	}
	chargeID := boundedHistoryInsertSession(t, db, user, car, "charge", charge.StartAt, "telemetry_mqtt", "observed", nil, "")
	if _, err = db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET ended_at=$1,charge_points_json=$2::jsonb WHERE user_id=$3 AND vehicle_id=$4 AND public_id=$5`, *charge.EndAt, raw, user, car, chargeID); err != nil {
		t.Fatal(err)
	}
	items := make([]map[string]any, 100)
	sessions := make([]telemetrySession, 100)
	for i := range sessions {
		start := charge.EndAt.Add(time.Duration(i+1) * time.Minute)
		end := start.Add(30 * time.Second)
		sessions[i] = telemetrySession{ID: "absent", Kind: "drive", Source: "telemetry_mqtt", QualityState: "observed", StartAt: start, EndAt: &end}
		items[i] = historySessionMap(sessions[i], "drive", i)
		if !drivePackCandidate(items[i], sessions[i]) {
			t.Fatal("page fixture is not an eligible calibration candidate")
		}
	}
	service := &telemetryService{store: db, config: &telemetryConfig{HistoricalPackScope: &telemetryHistoricalPackScope{UserID: user, VehicleID: car}}}
	if _, ok := service.drivePackHistoricalCalibrationContext(ctx, user, car, sessions[0].StartAt, *sessions[0].EndAt, nil); !ok {
		t.Fatal("large charge fixture does not produce a valid calibration")
	}
	readCtx, cancel := boundedHistoryContext(ctx)
	defer cancel()
	service.attachDrivePackEnergyContracts(readCtx, user, car, items, sessions)
	if err := readCtx.Err(); err != nil {
		t.Fatalf("100-row calibration exhausted history-read deadline: %v", err)
	}
}
