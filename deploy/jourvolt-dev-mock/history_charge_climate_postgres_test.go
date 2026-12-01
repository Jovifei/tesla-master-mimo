package main

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

func TestChargeDetailRestoresOnlyScopedInWindowClimate(t *testing.T) {
	db := boundedHistoryTestStore(t)
	user, car := boundedHistoryTestTenant(t, db, "climate-detail")
	other, otherCar := boundedHistoryTestTenant(t, db, "climate-other")
	start := time.Date(2026, 11, 25, 10, 0, 0, 123456000, time.UTC)
	end := start.Add(17 * time.Minute)
	id := boundedHistoryInsertSession(t, db, user, car, "charge", start, "telemetry_mqtt", "incomplete", nil, "")
	boundedHistoryInsertSession(t, db, other, otherCar, "charge", start, "telemetry_mqtt", "incomplete", nil, "")
	for _, p := range []struct {
		user string
		car  int
		at   time.Time
		temp float64
	}{{user, car, start.Add(time.Minute), 18.25}, {user, car, end.Add(time.Second), 50}, {other, otherCar, start.Add(2 * time.Minute), 70}} {
		if _, err := db.pool.Exec(context.Background(), `INSERT INTO jourvolt_climate_samples(user_id,vehicle_id,observed_at,outside_temp_c) VALUES($1,$2,$3,$4)`, p.user, p.car, p.at, p.temp); err != nil {
			t.Fatal(err)
		}
	}
	service := &telemetryService{store: db}
	detail, ok, err := service.historyDetailContext(context.Background(), user, car, "charge", id)
	if err != nil || !ok {
		t.Fatalf("detail ok=%v err=%v", ok, err)
	}
	points, ok := detail["charge_details"].([]map[string]any)
	if !ok {
		t.Fatal("missing charge points")
	}
	matched := 0
	for _, p := range points {
		if p["outside_temp"] != nil {
			matched++
			if p["outside_temp"] != 18.25 || p["outside_temp_unit"] != "C" || p["date"] != start.Add(time.Minute).Format(time.RFC3339Nano) {
				t.Fatalf("unexpected scoped sample %#v", p)
			}
		}
	}
	if matched != 1 {
		t.Fatalf("in-window sample count=%d", matched)
	}
	meta, ok := detail["outside_temp_history"].(map[string]any)
	if !ok || meta["source"] != "climate_samples" || meta["conflict_check"] != "stored_values_only" {
		t.Fatalf("missing qualified metadata %#v", meta)
	}
}

func TestChargeClimateRejectsOverlapAndConflictingStoredValues(t *testing.T) {
	for _, testCase := range []string{"overlap", "conflict", "sample_limit", "no_samples"} {
		t.Run(testCase, func(t *testing.T) {
			db := boundedHistoryTestStore(t)
			user, car := boundedHistoryTestTenant(t, db, "climate-guard")
			start := time.Date(2026, 11, 25, 10, 0, 0, 0, time.UTC)
			id := boundedHistoryInsertSession(t, db, user, car, "charge", start, "telemetry_mqtt", "incomplete", nil, "")
			pointTime := start.Add(time.Minute)
			if testCase == "overlap" {
				boundedHistoryInsertSession(t, db, user, car, "charge", start.Add(2*time.Minute), "teslamate_archive", "observed", nil, "another-session")
			}
			if testCase == "conflict" {
				value := 12.5
				power := 7.0
				raw, _ := json.Marshal([]telemetryChargePoint{{ObservedAt: pointTime.Add(400 * time.Nanosecond), OutsideTemp: &value, ChargerPower: &power}})
				if _, err := db.pool.Exec(context.Background(), `UPDATE jourvolt_telemetry_sessions SET charge_points_json=$1::jsonb WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, raw, user, car, id); err != nil {
					t.Fatal(err)
				}
			}
			if testCase == "sample_limit" {
				if _, err := db.pool.Exec(context.Background(), `INSERT INTO jourvolt_climate_samples(user_id,vehicle_id,observed_at,outside_temp_c) SELECT $1,$2,$3::timestamptz+n*interval '0.1 second',18 FROM generate_series(1,$4) n`, user, car, start, maxChargeClimateSamples+1); err != nil {
					t.Fatal(err)
				}
			} else if testCase != "no_samples" {
				if _, err := db.pool.Exec(context.Background(), `INSERT INTO jourvolt_climate_samples(user_id,vehicle_id,observed_at,outside_temp_c) VALUES($1,$2,$3,18.25)`, user, car, pointTime); err != nil {
					t.Fatal(err)
				}
			}
			detail, found, err := (&telemetryService{store: db}).historyDetailContext(context.Background(), user, car, "charge", id)
			if err != nil || !found {
				t.Fatalf("detail found=%v err=%v", found, err)
			}
			meta, _ := detail["outside_temp_history"].(map[string]any)
			want := map[string]string{"overlap": "overlapping_session", "conflict": "partial_conflict", "sample_limit": "sample_limit_exceeded", "no_samples": "no_samples"}[testCase]
			if meta["status"] != want {
				t.Fatalf("status=%v", meta)
			}
			points, _ := detail["charge_details"].([]map[string]any)
			conflictMarked := false
			for _, p := range points {
				if p["outside_temp"] != nil {
					t.Fatalf("untrusted temperature remained: %#v", p)
				}
				if p["outside_temp_conflict"] == true {
					if p["charger_details"] == nil {
						t.Fatal("temperature conflict erased an independent power channel")
					}
					conflictMarked = true
				}
			}
			if testCase == "conflict" && !conflictMarked {
				t.Fatal("temperature conflict must retain a timestamped channel break")
			}
		})
	}
}
