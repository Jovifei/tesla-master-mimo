package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestDriveSensorPostgresHTTPDurabilityAndGPSIsolation(t *testing.T) {
	if os.Getenv("MATELINK_TEST_ISOLATED_POSTGRES") != "1" {
		t.Skip("requires disposable isolated PostgreSQL")
	}
	db := boundedHistoryTestStore(t)
	ctx := context.Background()
	user, car := boundedHistoryTestTenant(t, db, "sensor-http")
	other, otherCar := boundedHistoryTestTenant(t, db, "sensor-other")
	start := time.Now().UTC().Truncate(time.Hour).Add(-3 * time.Hour)
	end := start.Add(998 * time.Second)
	route := make([]telemetryRoutePoint, 84)
	for i := range route {
		route[i] = telemetryRoutePoint{ObservedAt: start.Add(time.Duration(i) * 12 * time.Second), Latitude: 31 + float64(i)/10000, Longitude: 121, Speed: floatPointerForHistoryTest(42)}
	}
	publicID := boundedHistoryInsertSession(t, db, user, car, "drive", start, "telemetry_mqtt", "derived", route, "")
	if _, err := db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET ended_at=$1 WHERE public_id=$2`, end, publicID); err != nil {
		t.Fatal(err)
	}
	vin := "sensor-vin-" + mustRandomToken(t)
	service := &telemetryService{store: db, config: &telemetryConfig{StopDebounce: defaultDriveStopDebounce}}
	if err := service.registerVehicle(ctx, telemetryVehicleRef{UserID: user, VehicleID: car, VINHash: vin}); err != nil {
		t.Fatal(err)
	}
	record := func(id, field string, at time.Time, value any) telemetryRecord {
		return telemetryRecord{VINHash: vin, EventID: id, FieldName: field, ObservedAt: at, Value: value, Source: "telemetry_mqtt"}
	}
	records := []telemetryRecord{
		record("voltage-new", "PackVoltage", start.Add(900*time.Second), float64(360)),
		record("voltage-late", "PackVoltage", start.Add(time.Second+123456789), float64(0)),
		record("current-negative", "PackCurrent", start.Add(2*time.Second), -31.5),
		record("current-conflict-a", "PackCurrent", start.Add(3*time.Second), float64(5)),
		record("current-conflict-b", "PackCurrent", start.Add(3*time.Second), float64(6)),
		record("soc-zero", "Soc", start.Add(4*time.Second+123456789), float64(0)),
	}
	for _, r := range records {
		if _, err := service.ingest(ctx, r); err != nil {
			t.Fatal(err)
		}
	}
	if n, err := service.ingest(ctx, records[1]); err != nil || n != 0 {
		t.Fatalf("replay n=%d err=%v", n, err)
	}
	conflicting := records[1]
	conflicting.Value = float64(9)
	if _, err := service.ingest(ctx, conflicting); err == nil {
		t.Fatal("changed event identity accepted")
	}
	// Scope and exact window exclusions; these rows have real values but do not belong to this trip.
	for _, r := range []telemetryRecord{record("pre", "PackCurrent", start.Add(-time.Second), float64(9)), record("post", "PackCurrent", end.Add(time.Nanosecond), float64(9))} {
		if _, err := service.ingest(ctx, r); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.pool.Exec(ctx, `INSERT INTO jourvolt_soc_observations(user_id,vehicle_id,event_id,observed_at,soc_percent,source,time_basis) VALUES($1,$2,'other',$3,99,'telemetry_mqtt','collector_received_at'),($4,$5,'wrong-source',$3,99,'fleet_api','collector_received_at')`, other, otherCar, start.Add(5*time.Second), user, car); err != nil {
		t.Fatal(err)
	}
	var routeBefore string
	if err := db.pool.QueryRow(ctx, `SELECT route_json::text FROM jourvolt_telemetry_sessions WHERE public_id=$1`, publicID).Scan(&routeBefore); err != nil {
		t.Fatal(err)
	}
	// Open a new handle: no process-local sample state may be required.
	reopened, err := openStore(ctx, os.Getenv("JOURVOLT_TEST_DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()
	api := &app{telemetry: &telemetryService{store: reopened}}
	res := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/v1/cars/%d/drives/%d", car, publicID), nil)
	api.telemetryHistory(res, req, user, car, "drive", []string{strconv.Itoa(publicID)})
	if res.Code != 200 {
		t.Fatalf("detail HTTP=%d %s", res.Code, res.Body.String())
	}
	var envelope struct {
		Data struct {
			Drive struct {
				Samples []driveSensorSample `json:"drive_sensor_samples"`
				Meta    driveSensorMeta     `json:"drive_sensor_samples_meta"`
				Details []map[string]any    `json:"drive_details"`
			} `json:"drive"`
		} `json:"data"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	got := envelope.Data.Drive
	if len(got.Details) != 84 || len(got.Samples) != 5 || got.Meta.ConflictCount != 1 {
		t.Fatalf("GPS=%d samples=%+v meta=%+v", len(got.Details), got.Samples, got.Meta)
	}
	seen := map[string]bool{}
	for _, p := range got.Samples {
		seen[p.Field] = true
		if p.Field == "PackCurrent" && p.ObservedAt == start.Add(2*time.Second).Format(time.RFC3339Nano) && (p.Value == nil || *p.Value != -31.5) {
			t.Fatalf("signed sample %+v", p)
		}
		if p.Field == "PackVoltage" && p.ObservedAt == records[1].ObservedAt.Format(time.RFC3339Nano) && (p.Value == nil || *p.Value != 0) {
			t.Fatalf("late zero voltage %+v", p)
		}
		if p.Field == "Soc" && (p.Value == nil || *p.Value != 0 || p.ObservedAt != records[5].ObservedAt.Format(time.RFC3339Nano) || p.Precision != "nanosecond") {
			t.Fatalf("SOC precision %+v", p)
		}
	}
	if len(seen) != 3 {
		t.Fatalf("missing channels %+v", seen)
	}
	var routeAfter string
	if err := db.pool.QueryRow(ctx, `SELECT route_json::text FROM jourvolt_telemetry_sessions WHERE public_id=$1`, publicID).Scan(&routeAfter); err != nil || routeAfter != routeBefore {
		t.Fatal("sensor read rewrote GPS")
	}
	if _, ok, err := api.telemetry.historyDetailContext(ctx, other, car, "drive", publicID); err != nil || ok {
		t.Fatalf("cross-owner detail ok=%v err=%v", ok, err)
	}
	items, _, _, _, err := api.telemetry.historyPageContext(ctx, user, car, "drive", time.Time{}, time.Time{}, 1, 10)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range items {
		if _, ok := item["drive_sensor_samples"]; ok {
			t.Fatal("list loaded detail sensor lane")
		}
	}
	// CASCADE cleanup is exercised only against the disposable tenant.
	if err := db.deleteUser(ctx, user); err != nil {
		t.Fatal(err)
	}
	var residual int
	if err := db.pool.QueryRow(ctx, `SELECT count(*) FROM jourvolt_drive_sensor_samples WHERE user_id=$1`, user).Scan(&residual); err != nil || residual != 0 {
		t.Fatalf("residual=%d err=%v", residual, err)
	}
}

func TestDriveSensorPostgresLegacySOCReadOnlyAndOptionalBounds(t *testing.T) {
	if os.Getenv("MATELINK_TEST_ISOLATED_POSTGRES") != "1" {
		t.Skip("requires disposable isolated PostgreSQL")
	}
	db := boundedHistoryTestStore(t)
	ctx := context.Background()
	user, car := boundedHistoryTestTenant(t, db, "sensor-legacy")
	start := time.Now().UTC().Truncate(time.Hour).Add(-6 * time.Hour)
	end := start.Add(998 * time.Second)
	id := boundedHistoryInsertSession(t, db, user, car, "drive", start, "telemetry_mqtt", "derived", []telemetryRoutePoint{{ObservedAt: start, Latitude: 31, Longitude: 121}}, "")
	if _, err := db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET ended_at=$1 WHERE public_id=$2`, end, id); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5; i++ {
		if _, err := db.pool.Exec(ctx, `INSERT INTO jourvolt_soc_observations VALUES($1,$2,$3,$4,$5,'telemetry_mqtt','collector_received_at')`, user, car, fmt.Sprintf("legacy-%d", i), start.Add(time.Duration(i*100)*time.Second+123456000), float64(50-i)); err != nil {
			t.Fatal(err)
		}
	}
	service := &telemetryService{store: db}
	session, ok, err := service.historyDetailPostgresBounded(ctx, user, car, "drive", id)
	if err != nil || !ok {
		t.Fatal(err)
	}
	item := historySessionMap(session, "drive", 0)
	var before string
	if err := db.pool.QueryRow(ctx, `SELECT md5(row_to_json(s)::text) FROM jourvolt_telemetry_sessions s WHERE public_id=$1`, id).Scan(&before); err != nil {
		t.Fatal(err)
	}
	service.attachDriveSensorSamples(ctx, user, car, session, item)
	samples := item["drive_sensor_samples"].([]driveSensorSample)
	meta := item["drive_sensor_samples_meta"].(driveSensorMeta)
	if len(samples) != 5 || len(meta.MissingChannels) != 2 || meta.Partial {
		t.Fatalf("samples=%+v meta=%+v", samples, meta)
	}
	for _, p := range samples {
		if p.Field != "Soc" || p.Precision != "microsecond" || p.Origin != "soc_observation" {
			t.Fatalf("invented legacy sample %+v", p)
		}
	}
	var after string
	if err := db.pool.QueryRow(ctx, `SELECT md5(row_to_json(s)::text) FROM jourvolt_telemetry_sessions s WHERE public_id=$1`, id).Scan(&after); err != nil || after != before {
		t.Fatalf("legacy session changed before=%s after=%s err=%v", before, after, err)
	}
	ctxCanceled, cancel := context.WithCancel(ctx)
	cancel()
	service.attachDriveSensorSamples(ctxCanceled, user, car, session, item)
	if m := item["drive_sensor_samples_meta"].(driveSensorMeta); !m.Partial || m.Reason != "read_timeout" {
		t.Fatalf("cancel %+v", m)
	}
	item = historySessionMap(session, "drive", 0)
	item["padding"] = strings.Repeat("x", driveSensorMaxBytes)
	service.attachDriveSensorSamples(ctx, user, car, session, item)
	if m := item["drive_sensor_samples_meta"].(driveSensorMeta); !m.Partial || m.Reason != "byte_limit_exceeded" {
		t.Fatalf("byte bound %+v", m)
	}
	session.Route = make([]telemetryRoutePoint, driveSensorMaxSamples)
	item = map[string]any{}
	service.attachDriveSensorSamples(ctx, user, car, session, item)
	if m := item["drive_sensor_samples_meta"].(driveSensorMeta); !m.Partial || m.Reason != "sample_limit_exceeded" {
		t.Fatalf("point bound %+v", m)
	}
}

func TestDriveSensorPostgresQueryCapAndAmbiguousBoundary(t *testing.T) {
	if os.Getenv("MATELINK_TEST_ISOLATED_POSTGRES") != "1" {
		t.Skip("requires disposable isolated PostgreSQL")
	}
	db := boundedHistoryTestStore(t)
	ctx := context.Background()
	user, car := boundedHistoryTestTenant(t, db, "sensor-cap")
	start := time.Now().UTC().Truncate(time.Hour).Add(-12 * time.Hour)
	id := boundedHistoryInsertSession(t, db, user, car, "drive", start, "telemetry_mqtt", "derived", []telemetryRoutePoint{}, "")
	service := &telemetryService{store: db}
	session, ok, err := service.historyDetailPostgresBounded(ctx, user, car, "drive", id)
	if err != nil || !ok {
		t.Fatal(err)
	}
	_, err = db.pool.Exec(ctx, `INSERT INTO jourvolt_drive_sensor_samples(user_id,vehicle_id,event_id,field_name,observed_at,observed_at_text,value,unit,source,time_basis,quality,reason,value_hash)
SELECT $1,$2,'cap-'||i,'PackCurrent',$3::timestamptz+i*interval '1 millisecond',to_char(($3::timestamptz+i*interval '1 millisecond') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),i%10,'A','telemetry_mqtt','collector_received_at','observed','','fixture'
FROM generate_series(1,$4) i`, user, car, start, driveSensorMaxSamples+1)
	if err != nil {
		t.Fatal(err)
	}
	item := historySessionMap(session, "drive", 0)
	service.attachDriveSensorSamples(ctx, user, car, session, item)
	samples := item["drive_sensor_samples"].([]driveSensorSample)
	meta := item["drive_sensor_samples_meta"].(driveSensorMeta)
	if !meta.Partial || (meta.Reason != "sample_limit_exceeded" && meta.Reason != "byte_limit_exceeded") || len(samples) > driveSensorMaxSamples || meta.CutoffAt == nil {
		t.Fatalf("query bound count=%d meta=%+v", len(samples), meta)
	}
	encoded, err := json.Marshal(item)
	if err != nil || len(encoded) > driveSensorMaxBytes {
		t.Fatalf("combined JSON bytes=%d err=%v", len(encoded), err)
	}
	// The single remaining slot lands inside two contradictory same-time events.
	if _, err := db.pool.Exec(ctx, `DELETE FROM jourvolt_drive_sensor_samples WHERE user_id=$1 AND vehicle_id=$2`, user, car); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		_, err = db.pool.Exec(ctx, `INSERT INTO jourvolt_drive_sensor_samples VALUES($1,$2,$3,'PackCurrent',$4,$5,$6,'A','telemetry_mqtt','collector_received_at','observed','','fixture')`, user, car, fmt.Sprintf("ambiguous-%d", i), start.Add(time.Second), start.Add(time.Second).Format(time.RFC3339Nano), float64(i))
		if err != nil {
			t.Fatal(err)
		}
	}
	session.Route = make([]telemetryRoutePoint, driveSensorMaxSamples-1)
	item = map[string]any{}
	service.attachDriveSensorSamples(ctx, user, car, session, item)
	if got := item["drive_sensor_samples"].([]driveSensorSample); len(got) != 0 {
		t.Fatalf("read cap chose half a conflict %+v", got)
	}
	if m := item["drive_sensor_samples_meta"].(driveSensorMeta); !m.Partial || m.Reason != "sample_limit_exceeded" {
		t.Fatalf("ambiguous boundary %+v", m)
	}
}

func TestDriveSensorPostgresFutureReplayNeverRevivesAndVehicleCascade(t *testing.T) {
	if os.Getenv("MATELINK_TEST_ISOLATED_POSTGRES") != "1" {
		t.Skip("requires disposable isolated PostgreSQL")
	}
	db := boundedHistoryTestStore(t)
	ctx := context.Background()
	user, car := boundedHistoryTestTenant(t, db, "sensor-future")
	vin := "sensor-future-" + mustRandomToken(t)
	service := &telemetryService{store: db, config: &telemetryConfig{StopDebounce: defaultDriveStopDebounce}}
	if err := service.registerVehicle(ctx, telemetryVehicleRef{UserID: user, VehicleID: car, VINHash: vin}); err != nil {
		t.Fatal(err)
	}
	r := telemetryRecord{VINHash: vin, EventID: "future", FieldName: "PackVoltage", Value: float64(300), ObservedAt: time.Now().UTC().Add(time.Hour), Source: "telemetry_mqtt"}
	if _, err := service.ingest(ctx, r); err != nil {
		t.Fatal(err)
	}
	// Simulate the already-persisted quarantine result: classification is immutable on replay.
	if _, err := db.pool.Exec(ctx, `UPDATE jourvolt_drive_sensor_samples SET quality='invalid',reason='invalid_time',value=NULL WHERE user_id=$1 AND vehicle_id=$2`, user, car); err != nil {
		t.Fatal(err)
	}
	if n, err := service.ingest(ctx, r); err != nil || n != 0 {
		t.Fatalf("future replay n=%d err=%v", n, err)
	}
	var quality string
	var value *float64
	if err := db.pool.QueryRow(ctx, `SELECT quality,value FROM jourvolt_drive_sensor_samples WHERE user_id=$1 AND vehicle_id=$2`, user, car).Scan(&quality, &value); err != nil || quality != "invalid" || value != nil {
		t.Fatalf("revived invalid q=%s value=%v err=%v", quality, value, err)
	}
	if _, err := db.pool.Exec(ctx, `DELETE FROM jourvolt_vehicles WHERE id=$1 AND user_id=$2`, car, user); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := db.pool.QueryRow(ctx, `SELECT count(*) FROM jourvolt_drive_sensor_samples WHERE user_id=$1`, user).Scan(&count); err != nil || count != 0 {
		t.Fatalf("vehicle residual=%d err=%v", count, err)
	}
}

func TestDriveSensorPostgresOptionalEnrichmentCannotStarveDetail(t *testing.T) {
	if os.Getenv("MATELINK_TEST_ISOLATED_POSTGRES") != "1" {
		t.Skip("requires disposable isolated PostgreSQL")
	}
	db := boundedHistoryTestStore(t)
	ctx := context.Background()
	user, car := boundedHistoryTestTenant(t, db, "sensor-enrichment-budget")
	start := time.Now().UTC().Truncate(time.Hour).Add(-24 * time.Hour)
	id := boundedHistoryInsertSession(t, db, user, car, "drive", start, "telemetry_mqtt", "derived", []telemetryRoutePoint{{ObservedAt: start, Latitude: 31, Longitude: 121}}, "")
	service := &telemetryService{store: db, config: &telemetryConfig{StopDebounce: defaultDriveStopDebounce}}
	vin := "sensor-enrichment-" + mustRandomToken(t)
	if err := service.registerVehicle(ctx, telemetryVehicleRef{UserID: user, VehicleID: car, VINHash: vin}); err != nil {
		t.Fatal(err)
	}
	record := telemetryRecord{VINHash: vin, EventID: "sensor-before-enrichment", FieldName: "PackVoltage", Value: float64(360), ObservedAt: start.Add(time.Second), Source: "telemetry_mqtt"}
	if _, err := service.ingest(ctx, record); err != nil {
		t.Fatal(err)
	}
	// This table is used only by optional battery enrichment, never by GPS or sensor reads.
	lock, err := db.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Rollback(ctx)
	if _, err := lock.Exec(ctx, `LOCK TABLE jourvolt_battery_trend_evidence IN ACCESS EXCLUSIVE MODE`); err != nil {
		t.Fatal(err)
	}
	requestCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	api := &app{telemetry: service}
	response := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/v1/cars/%d/drives/%d", car, id), nil).WithContext(requestCtx)
	api.telemetryHistory(response, request, user, car, "drive", []string{strconv.Itoa(id)})
	if requestCtx.Err() == nil {
		t.Fatal("optional enrichment did not encounter the held lock/deadline")
	}
	if response.Code != http.StatusOK {
		t.Fatalf("HTTP=%d %s", response.Code, response.Body.String())
	}
	var envelope struct {
		Data struct {
			Drive struct {
				Samples []driveSensorSample `json:"drive_sensor_samples"`
				Meta    driveSensorMeta     `json:"drive_sensor_samples_meta"`
				Details []map[string]any    `json:"drive_details"`
			} `json:"drive"`
		} `json:"data"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	got := envelope.Data.Drive
	if len(got.Samples) != 1 || got.Samples[0].Value == nil || *got.Samples[0].Value != 360 || got.Meta.Partial {
		t.Fatalf("optional enrichment starved stored sensor: count=%d meta=%+v", len(got.Samples), got.Meta)
	}
	if len(got.Details) != 1 {
		t.Fatalf("optional enrichment dropped GPS: %d", len(got.Details))
	}
}

func TestDriveSensorPostEnrichmentBudgetUsesFinalPayload(t *testing.T) {
	start := time.Date(2026, 11, 28, 1, 0, 0, 0, time.UTC)
	end := start.Add(time.Minute)
	var candidates []driveSensorCandidate
	fields := []string{"Soc", "PackVoltage", "PackCurrent"}
	values := []float64{50, 360, -5}
	for i := 0; i < 12; i++ {
		value := values[i%3]
		if i == 1 || i == 10 {
			value = 1501
		}
		p, _ := driveSensorSampleFromRecord(telemetryRecord{EventID: strconv.Itoa(i), FieldName: fields[i%3], Value: value, ObservedAt: start.Add(time.Duration(i) * time.Second), Source: "telemetry_mqtt"})
		candidates = append(candidates, driveSensorCandidate{EventID: strconv.Itoa(i), Sample: p})
		if i == 2 || i == 11 {
			conflict := p
			other := float64(6)
			conflict.Value = &other
			candidates = append(candidates, driveSensorCandidate{EventID: "conflict-" + strconv.Itoa(i), Sample: conflict})
		}
	}
	outside := candidates[0]
	outside.EventID = "outside"
	outside.Sample.ObservedAt = start.Add(-time.Second).Format(time.RFC3339Nano)
	candidates = append(candidates, outside)
	samples, meta := mergeDriveSensorSamples(context.Background(), candidates, start, end, driveSensorMaxSamples, driveSensorMaxBytes)
	if len(samples) != 12 || meta.RejectedCount != 3 || meta.ConflictCount != 2 {
		t.Fatalf("invalid test precondition count=%d meta=%+v", len(samples), meta)
	}
	item := map[string]any{
		"drive_details":             []map[string]any{{"date": start.Format(time.RFC3339Nano), "latitude": 31, "longitude": 121}},
		"drive_sensor_samples":      samples,
		"drive_sensor_samples_meta": meta,
	}
	// Model optional enrichment adding a large address and another display field after the read.
	item["start_address"] = strings.Repeat("街道", (driveSensorMaxBytes-3000)/6)
	item["place_note"] = strings.Repeat("x", 500)
	before, err := json.Marshal(item)
	if err != nil || len(before) <= driveSensorMaxBytes {
		t.Fatalf("test did not cross final byte cap: bytes=%d err=%v", len(before), err)
	}
	finalizeDriveSensorSamplesBudget(item)
	encoded, err := json.Marshal(item)
	if err != nil || len(encoded) > driveSensorMaxBytes {
		t.Fatalf("final JSON bytes=%d err=%v", len(encoded), err)
	}
	got := item["drive_sensor_samples"].([]driveSensorSample)
	m := item["drive_sensor_samples_meta"].(driveSensorMeta)
	if len(got) < 3 || len(got) >= 10 || !m.Partial || m.Reason != "byte_limit_exceeded" || m.ReturnedCount != len(got) || m.RejectedCount != 2 || m.ConflictCount != 1 {
		t.Fatalf("trimmed count=%d meta=%+v", len(got), m)
	}
	if m.CutoffAt == nil || *m.CutoffAt != got[len(got)-1].ObservedAt || len(item["drive_details"].([]map[string]any)) != 1 {
		t.Fatal("cutoff or GPS changed incorrectly")
	}
	for _, point := range got {
		if point.Quality != "observed" && point.Value != nil {
			t.Fatal("final budget revived a bad observation")
		}
	}
}

func TestDriveSensorPostEnrichmentPointCapKeepsInstantWhole(t *testing.T) {
	start := time.Date(2026, 11, 28, 1, 0, 0, 0, time.UTC)
	end := start.Add(time.Minute)
	p, _ := driveSensorSampleFromRecord(telemetryRecord{EventID: "v", FieldName: "PackVoltage", Value: float64(360), ObservedAt: start, Source: "telemetry_mqtt"})
	conflict := p
	conflict.Field, conflict.Unit, conflict.Value, conflict.Quality, conflict.Reason = "PackCurrent", "A", nil, "conflict", "conflicting_observations"
	meta := newDriveSensorMeta(start, end)
	meta.Partial, meta.Reason, meta.ReturnedCount, meta.ConflictCount = true, "conflicting_observations", 2, 1
	item := map[string]any{"drive_details": make([]map[string]any, driveSensorMaxSamples-1), "drive_sensor_samples": []driveSensorSample{conflict, p}, "drive_sensor_samples_meta": meta}
	finalizeDriveSensorSamplesBudget(item)
	got := item["drive_sensor_samples"].([]driveSensorSample)
	m := item["drive_sensor_samples_meta"].(driveSensorMeta)
	if len(got) != 0 || !m.Partial || m.Reason != "sample_limit_exceeded" || m.ReturnedCount != 0 || m.ConflictCount != 0 || m.RejectedCount != 0 || m.CutoffAt != nil || len(m.MissingChannels) != 3 {
		t.Fatalf("partial timestamp group escaped: count=%d meta=%+v", len(got), m)
	}
	if len(item["drive_details"].([]map[string]any)) != driveSensorMaxSamples-1 {
		t.Fatal("final budget trimmed GPS")
	}
}

func TestDriveSensorPostEnrichmentOversizedBaselineDoesNotRewriteGPS(t *testing.T) {
	start := time.Date(2026, 11, 28, 1, 0, 0, 0, time.UTC)
	p, _ := driveSensorSampleFromRecord(telemetryRecord{EventID: "v", FieldName: "PackVoltage", Value: float64(360), ObservedAt: start, Source: "telemetry_mqtt"})
	meta := newDriveSensorMeta(start, start.Add(time.Minute))
	meta.ReturnedCount = 1
	details := []map[string]any{{"date": start.Format(time.RFC3339Nano), "latitude": 31}}
	item := map[string]any{"drive_details": details, "start_address": strings.Repeat("x", driveSensorMaxBytes+1), "drive_sensor_samples": []driveSensorSample{p}, "drive_sensor_samples_meta": meta}
	finalizeDriveSensorSamplesBudget(item)
	if len(item["drive_sensor_samples"].([]driveSensorSample)) != 0 || item["drive_sensor_samples_meta"].(driveSensorMeta).Reason != "byte_limit_exceeded" || len(item["start_address"].(string)) != driveSensorMaxBytes+1 || len(item["drive_details"].([]map[string]any)) != 1 {
		t.Fatal("oversized original payload was silently rewritten")
	}
}

func driveSensorTightEnvelopeFixture(t *testing.T, withSample bool) (map[string]any, []byte) {
	t.Helper()
	start := time.Date(2026, 11, 28, 1, 0, 0, 0, time.UTC)
	item := map[string]any{
		"drive_details": []map[string]any{{"date": start.Format(time.RFC3339Nano), "latitude": 31, "longitude": 121}},
		"start_address": "",
	}
	base, err := json.Marshal(item)
	if err != nil {
		t.Fatal(err)
	}
	item["start_address"] = strings.Repeat("x", driveSensorMaxBytes-len(base)-100)
	base, err = json.Marshal(item)
	if err != nil || len(base) != driveSensorMaxBytes-100 {
		t.Fatalf("base bytes=%d err=%v", len(base), err)
	}
	meta := newDriveSensorMeta(start, start.Add(time.Minute))
	samples := []driveSensorSample{}
	if withSample {
		p, _ := driveSensorSampleFromRecord(telemetryRecord{EventID: "v", FieldName: "PackVoltage", Value: float64(360), ObservedAt: start, Source: "telemetry_mqtt"})
		samples = append(samples, p)
		meta.ReturnedCount = 1
	} else {
		meta.Reason = "no_recorded_sensor_samples"
	}
	item["drive_sensor_samples"], item["drive_sensor_samples_meta"] = samples, meta
	return item, base
}

func TestDriveSensorPostEnrichmentNonemptyLaneEnvelopeCannotFit(t *testing.T) {
	item, base := driveSensorTightEnvelopeFixture(t, true)
	finalizeDriveSensorSamplesBudget(item)
	if _, ok := item["drive_sensor_samples"]; ok {
		t.Fatal("optional sensor envelope itself exceeds remaining bytes")
	}
	if _, ok := item["drive_sensor_samples_meta"]; ok {
		t.Fatal("orphan sensor metadata survived envelope omission")
	}
	encoded, err := json.Marshal(item)
	if err != nil || len(encoded) > driveSensorMaxBytes || string(encoded) != string(base) {
		t.Fatalf("baseline changed or cap exceeded bytes=%d err=%v", len(encoded), err)
	}
}

func TestDriveSensorPostEnrichmentEmptyLaneEnvelopeCannotFit(t *testing.T) {
	item, base := driveSensorTightEnvelopeFixture(t, false)
	finalizeDriveSensorSamplesBudget(item)
	if _, ok := item["drive_sensor_samples"]; ok {
		t.Fatal("initial empty sensor lane bypassed envelope budget")
	}
	if _, ok := item["drive_sensor_samples_meta"]; ok {
		t.Fatal("orphan sensor metadata survived envelope omission")
	}
	encoded, err := json.Marshal(item)
	if err != nil || len(encoded) > driveSensorMaxBytes || string(encoded) != string(base) {
		t.Fatalf("baseline changed or cap exceeded bytes=%d err=%v", len(encoded), err)
	}
}
