package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

// This test creates isolated tenants and must only target an explicitly disposable test database.
func TestSOCPostgresDurabilityOwnerScopeAndConflict(t *testing.T) {
	if os.Getenv("JOURVOLT_SOC_ISOLATED_DB") != "1" {
		t.Skip("explicit disposable SOC test database not authorized")
	}
	db := boundedHistoryTestStore(t)
	ctx := context.Background()
	user, car := boundedHistoryTestTenant(t, db, "soc_history")
	otherUser, otherCar := boundedHistoryTestTenant(t, db, "soc_other")
	vinHash := "soc-vin-" + mustRandomToken(t)
	service := &telemetryService{store: db, config: &telemetryConfig{StopDebounce: defaultDriveStopDebounce}}
	for _, ref := range []telemetryVehicleRef{{UserID: user, VehicleID: car, VINHash: vinHash}, {UserID: otherUser, VehicleID: otherCar, VINHash: vinHash}} {
		if err := service.registerVehicle(ctx, ref); err != nil {
			t.Fatal(err)
		}
	}
	base := time.Now().UTC().Truncate(time.Hour).Add(-3 * time.Hour)
	record := func(id string, offset time.Duration, value float64) telemetryRecord {
		return telemetryRecord{VINHash: vinHash, FieldName: "Soc", EventID: id, ObservedAt: base.Add(offset), Value: value, Source: "telemetry_mqtt"}
	}
	newest := record("fresh", time.Hour+20*time.Minute, 60)
	if n, err := service.ingest(ctx, newest); err != nil || n != 2 {
		t.Fatalf("fresh=%d error=%v", n, err)
	}
	if n, err := service.ingest(ctx, newest); err != nil || n != 0 {
		t.Fatalf("duplicate=%d error=%v", n, err)
	}
	zero := record("real-zero", 5*time.Minute, 0)
	if n, err := service.ingest(ctx, zero); err != nil || n != 2 {
		t.Fatalf("late zero=%d error=%v", n, err)
	}
	oldMonth := record("month-only", -9*24*time.Hour, 75)
	if n, err := service.ingest(ctx, oldMonth); err != nil || n != 2 {
		t.Fatalf("late month=%d error=%v", n, err)
	}
	conflictAt := time.Hour + 5*time.Minute
	for _, r := range []telemetryRecord{record("same-time-a", conflictAt, 40), record("same-time-b", conflictAt, 50)} {
		if n, err := service.ingest(ctx, r); err != nil || n != 2 {
			t.Fatalf("same-time=%d error=%v", n, err)
		}
	}
	var count int
	if err := db.pool.QueryRow(ctx, `SELECT count(*) FROM jourvolt_soc_observations WHERE user_id=$1 AND vehicle_id=$2`, user, car).Scan(&count); err != nil || count != 5 {
		t.Fatalf("stored=%d error=%v", count, err)
	}
	var latest float64
	if err := db.pool.QueryRow(ctx, `SELECT (value_json #>> '{}')::float8 FROM jourvolt_telemetry_latest WHERE user_id=$1 AND vehicle_id=$2 AND field_name='Soc'`, user, car).Scan(&latest); err != nil || latest != 60 {
		t.Fatalf("latest=%v error=%v", latest, err)
	}
	var sessions int
	if err := db.pool.QueryRow(ctx, `SELECT count(*) FROM jourvolt_telemetry_sessions WHERE user_id=$1 AND vehicle_id=$2`, user, car).Scan(&sessions); err != nil || sessions != 0 {
		t.Fatalf("invented sessions=%d error=%v", sessions, err)
	}
	// A fresh service handle exercises data that survived process-local state loss.
	reopened, err := openStore(ctx, os.Getenv("JOURVOLT_TEST_DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(reopened.close)
	restarted := &telemetryService{store: reopened, config: &telemetryConfig{StopDebounce: defaultDriveStopDebounce}}
	if n, err := restarted.ingest(ctx, zero); err != nil || n != 0 {
		t.Fatalf("restart replay=%d error=%v", n, err)
	}
	a := &app{store: reopened}
	get := func(owner string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/v1/cars/%d/soc-history?days=7", car), nil)
		rec := httptest.NewRecorder()
		a.carResource(rec, req, owner, req.URL.Path)
		return rec
	}
	response := get(user)
	var parsed struct {
		Data struct {
			CarID   int `json:"car_id"`
			Samples []struct {
				ObservedAt string   `json:"observed_at"`
				Percent    *float64 `json:"soc_percent"`
				Quality    string   `json:"quality"`
				TimeBasis  string   `json:"time_basis"`
			} `json:"samples"`
			Meta struct {
				ConflictHours int    `json:"conflict_hours"`
				Start         string `json:"window_start"`
				End           string `json:"window_end"`
			} `json:"meta"`
		} `json:"data"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &parsed); err != nil || response.Code != 200 {
		t.Fatalf("HTTP=%d parse=%v", response.Code, err)
	}
	if parsed.Data.CarID != car || len(parsed.Data.Samples) != 2 || parsed.Data.Meta.ConflictHours != 1 {
		t.Fatalf("unexpected response %+v", parsed.Data)
	}
	first, last := parsed.Data.Samples[0], parsed.Data.Samples[1]
	if first.Percent == nil || *first.Percent != 0 || first.Quality != "observed" || first.TimeBasis != "collector_received_at" {
		t.Fatalf("zero sample %+v", first)
	}
	conflictTime, err := time.Parse(time.RFC3339Nano, last.ObservedAt)
	if err != nil || !conflictTime.Equal(base.Add(conflictAt)) || last.Percent != nil || last.Quality != "conflict" {
		t.Fatalf("conflict sample %+v", last)
	}
	start, startErr := time.Parse(time.RFC3339Nano, parsed.Data.Meta.Start)
	end, endErr := time.Parse(time.RFC3339Nano, parsed.Data.Meta.End)
	if startErr != nil || endErr != nil || end.Sub(start) != 7*24*time.Hour {
		t.Fatalf("invalid window %v %v", start, end)
	}
	monthPath := fmt.Sprintf("/api/v1/cars/%d/soc-history?days=30", car)
	monthRequest := httptest.NewRequest(http.MethodGet, monthPath, nil)
	monthResponse := httptest.NewRecorder()
	a.carResource(monthResponse, monthRequest, user, monthRequest.URL.Path)
	var monthParsed struct {
		Data struct {
			Samples []socHistorySample `json:"samples"`
		} `json:"data"`
	}
	if err := json.Unmarshal(monthResponse.Body.Bytes(), &monthParsed); err != nil || monthResponse.Code != 200 || len(monthParsed.Data.Samples) != 3 {
		t.Fatalf("30 day status=%d samples=%d error=%v", monthResponse.Code, len(monthParsed.Data.Samples), err)
	}
	if foreign := get(otherUser); foreign.Code != 404 {
		t.Fatalf("foreign read status=%d", foreign.Code)
	}
	// The same ID with different evidence must fail the full multi-owner transaction.
	collision := record("collision", 2*time.Hour, 31)
	if _, err := db.pool.Exec(ctx, `INSERT INTO jourvolt_soc_observations(user_id,vehicle_id,event_id,observed_at,soc_percent,source,time_basis) VALUES($1,$2,$3,$4,$5,'telemetry_mqtt','collector_received_at')`, otherUser, otherCar, collision.EventID, collision.ObservedAt, collision.Value); err != nil {
		t.Fatal(err)
	}
	collision.Value = float64(49)
	if _, err := service.ingest(ctx, collision); err == nil {
		t.Fatal("conflicting event id accepted")
	}
	if err := db.pool.QueryRow(ctx, `SELECT count(*) FROM jourvolt_soc_observations WHERE user_id=$1 AND vehicle_id=$2 AND event_id=$3`, user, car, "collision").Scan(&count); err != nil || count != 0 {
		t.Fatalf("partial transaction count=%d error=%v", count, err)
	}
}

func TestSOCPostgresChargeEvidenceScopeInvalidAndLimit(t *testing.T) {
	if os.Getenv("JOURVOLT_SOC_ISOLATED_DB") != "1" {
		t.Skip("explicit disposable SOC test database not authorized")
	}
	db := boundedHistoryTestStore(t)
	ctx := context.Background()
	user, car := boundedHistoryTestTenant(t, db, "soc_charge")
	otherUser, otherCar := boundedHistoryTestTenant(t, db, "soc_charge_other")
	base := time.Now().UTC().Truncate(time.Hour).Add(-4 * time.Hour)
	insert := func(owner string, vehicle int, when time.Time, source string, points []map[string]any) int {
		id := boundedHistoryInsertSession(t, db, owner, vehicle, "charge", when, source, "observed", nil, "")
		data, err := json.Marshal(points)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET charge_points_json=$1::jsonb WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, data, owner, vehicle, id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	goodAt := base.Add(5 * time.Minute)
	conflictAt := base.Add(time.Hour + 5*time.Minute)
	point := func(at time.Time, value int) map[string]any {
		return map[string]any{"ObservedAt": at.Format(time.RFC3339Nano), "BatteryLevel": value}
	}
	firstID := insert(user, car, base, "telemetry_mqtt", []map[string]any{point(goodAt, 40), {"ObservedAt": "broken", "BatteryLevel": 20}, {"ObservedAt": base.Add(9 * time.Minute).Format(time.RFC3339Nano), "ChargerPower": 7}})
	insert(user, car, base.Add(time.Hour), "telemetry_mqtt", []map[string]any{point(conflictAt, 52)})
	insert(user, car, base.Add(2*time.Hour), "teslamate_archive", []map[string]any{point(base.Add(2*time.Hour+5*time.Minute), 88)})
	insert(otherUser, otherCar, base.Add(3*time.Hour), "telemetry_mqtt", []map[string]any{point(base.Add(3*time.Hour+5*time.Minute), 91)})
	for _, r := range []struct {
		id    string
		at    time.Time
		value float64
	}{{"good-raw", goodAt, 39.7}, {"conflict-raw", conflictAt, 50}} {
		if _, err := db.pool.Exec(ctx, `INSERT INTO jourvolt_soc_observations(user_id,vehicle_id,event_id,observed_at,soc_percent,source,time_basis) VALUES($1,$2,$3,$4,$5,'telemetry_mqtt','collector_received_at')`, user, car, r.id, r.at, r.value); err != nil {
			t.Fatal(err)
		}
	}
	a := &app{store: db}
	path := fmt.Sprintf("/api/v1/cars/%d/soc-history?days=7", car)
	get := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		rec := httptest.NewRecorder()
		a.carResource(rec, req, user, req.URL.Path)
		return rec
	}
	rec := get()
	var result struct {
		Data struct {
			Samples []socHistorySample `json:"samples"`
			Meta    struct {
				Partial          bool   `json:"partial"`
				Rejected         int    `json:"rejected_charge_points"`
				RejectedSessions int    `json:"rejected_charge_sessions"`
				Reason           string `json:"reason"`
			} `json:"meta"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil || rec.Code != 200 {
		t.Fatalf("status=%d error=%v", rec.Code, err)
	}
	if len(result.Data.Samples) != 2 || !result.Data.Meta.Partial || result.Data.Meta.Rejected != 1 || result.Data.Meta.Reason != "invalid_charge_observations" {
		t.Fatalf("unexpected evidence %+v", result.Data)
	}
	first, second := result.Data.Samples[0], result.Data.Samples[1]
	if first.Percent == nil || *first.Percent != 39.7 || first.Origin != "telemetry_and_charge_session" || first.Precision != "reported_percent" {
		t.Fatalf("compatible %+v", first)
	}
	if second.Percent != nil || second.Quality != "conflict" {
		t.Fatalf("conflicting %+v", second)
	}
	// A real-size 1.3 MiB session containing a qualified SOC remains admitted.
	if _, err := db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET charge_points_json=jsonb_build_array(jsonb_build_object('ObservedAt',$1::text,'BatteryLevel',40,'padding',repeat('x',1300853))) WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, goodAt.Format(time.RFC3339Nano), user, car, firstID); err != nil {
		t.Fatal(err)
	}
	rec = get()
	result = struct {
		Data struct {
			Samples []socHistorySample `json:"samples"`
			Meta    struct {
				Partial          bool   `json:"partial"`
				Rejected         int    `json:"rejected_charge_points"`
				RejectedSessions int    `json:"rejected_charge_sessions"`
				Reason           string `json:"reason"`
			} `json:"meta"`
		} `json:"data"`
	}{}
	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil || rec.Code != 200 || result.Data.Meta.Partial || len(result.Data.Samples) != 2 || result.Data.Samples[0].Origin != "telemetry_and_charge_session" {
		t.Fatalf("1.3MiB session status=%d result=%+v error=%v", rec.Code, result, err)
	}
	// An oversized session is rejected with partial metadata while independent SOC remains visible.
	if _, err := db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET charge_points_json=jsonb_build_array(jsonb_build_object('padding',repeat('x',$1))) WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, maxSOCChargeSessionBytes+1, user, car, firstID); err != nil {
		t.Fatal(err)
	}
	rec = get()
	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil || rec.Code != 200 || !result.Data.Meta.Partial || result.Data.Meta.RejectedSessions != 1 || len(result.Data.Samples) != 2 || result.Data.Samples[0].Percent == nil || *result.Data.Samples[0].Percent != 39.7 || result.Data.Samples[0].Origin != "telemetry_observation" || result.Data.Samples[1].Quality != "conflict" {
		t.Fatalf("over-limit session status=%d result=%+v error=%v", rec.Code, result, err)
	}
	// Over 25,000 points is also a partial session rather than a whole-request failure.
	if _, err := db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET charge_points_json=(SELECT jsonb_agg('{}'::jsonb) FROM generate_series(1,$1)) WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, maxSOCChargePoints+1, user, car, firstID); err != nil {
		t.Fatal(err)
	}
	rec = get()
	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil || rec.Code != 200 || !result.Data.Meta.Partial || result.Data.Meta.RejectedSessions != 1 || len(result.Data.Samples) != 2 || result.Data.Samples[0].Percent == nil || *result.Data.Samples[0].Percent != 39.7 {
		t.Fatalf("point-over-limit status=%d result=%+v error=%v", rec.Code, result, err)
	}
	// A legacy nullable column may contain SQL NULL. It is rejected as a partial
	// session, while the separately observed SOC and other sessions remain usable.
	if _, err := db.pool.Exec(ctx, `ALTER TABLE jourvolt_telemetry_sessions ALTER COLUMN charge_points_json DROP NOT NULL`); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET charge_points_json='[]'::jsonb WHERE user_id=$1 AND vehicle_id=$2 AND public_id=$3`, user, car, firstID); err != nil {
			t.Errorf("restore fixture: %v", err)
		}
		if _, err := db.pool.Exec(ctx, `ALTER TABLE jourvolt_telemetry_sessions ALTER COLUMN charge_points_json SET NOT NULL`); err != nil {
			t.Errorf("restore schema: %v", err)
		}
	}()
	if _, err := db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET charge_points_json=NULL WHERE user_id=$1 AND vehicle_id=$2 AND public_id=$3`, user, car, firstID); err != nil {
		t.Fatal(err)
	}
	rec = get()
	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil || rec.Code != 200 || !result.Data.Meta.Partial || result.Data.Meta.RejectedSessions != 1 || len(result.Data.Samples) != 2 || result.Data.Samples[0].Percent == nil || *result.Data.Samples[0].Percent != 39.7 {
		t.Fatalf("legacy-null status=%d result=%+v error=%v", rec.Code, result, err)
	}
	// Cumulative payload budget is enforced in SQL; earlier admissible sessions and
	// independent SOC still survive when another session exceeds the 8 MiB budget.
	for i := 0; i < 5; i++ {
		when := base.Add(time.Duration(-i-1) * time.Hour)
		id := insert(user, car, when, "telemetry_mqtt", []map[string]any{point(when.Add(5*time.Minute), 55)})
		if _, err := db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET charge_points_json=jsonb_build_array(jsonb_build_object('ObservedAt',$1::text,'BatteryLevel',55,'padding',repeat('x',1800000))) WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, when.Add(5*time.Minute).Format(time.RFC3339Nano), user, car, id); err != nil {
			t.Fatal(err)
		}
	}
	rec = get()
	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil || rec.Code != 200 || !result.Data.Meta.Partial || result.Data.Meta.RejectedSessions < 2 || len(result.Data.Samples) < 3 {
		t.Fatalf("total-byte-limit status=%d result=%+v error=%v", rec.Code, result, err)
	}
}
