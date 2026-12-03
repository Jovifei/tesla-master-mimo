package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"
	"time"
)

func historyChargeTestCandidate(before bool, boundary time.Time, gap time.Duration, lat, lon float64) historyChargeDriveCandidate {
	c := historyChargeDriveCandidate{before: before, quality: "observed", address: "测试商场"}
	var at time.Time
	if before {
		c.end = boundary.Add(-gap)
		c.start = c.end.Add(-10 * time.Minute)
		at = c.end
	} else {
		c.start = boundary.Add(gap)
		c.end = c.start.Add(10 * time.Minute)
		at = c.start
	}
	c.point, _ = json.Marshal(telemetryRoutePoint{ObservedAt: at, Latitude: lat, Longitude: lon})
	return c
}
func TestHistoryChargeLocationCandidateRules(t *testing.T) {
	start := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	end := start.Add(time.Hour)
	charge := telemetrySession{Source: "telemetry_mqtt", QualityState: "observed", StartAt: start, EndAt: &end}
	before := historyChargeTestCandidate(true, start, 2*time.Minute, 39.9, 116.4)
	after := historyChargeTestCandidate(false, end, 10*time.Minute, 39.9003, 116.4)
	archive := telemetrySession{Source: "teslamate_archive", SourceInstanceID: "instance", SourceVehicleID: "vehicle", SourceRecordID: "record", QualityState: "observed", StartAt: start, EndAt: &end}
	tests := []struct {
		name       string
		charge     telemetrySession
		candidates []historyChargeDriveCandidate
		want       bool
	}{
		{"both close", charge, []historyChargeDriveCandidate{before, after}, true},
		{"single short", charge, []historyChargeDriveCandidate{before}, true},
		{"single too late", charge, []historyChargeDriveCandidate{after}, false},
		{"two distant", charge, []historyChargeDriveCandidate{before, historyChargeTestCandidate(false, end, time.Minute, 40, 116.4)}, false},
		{"equal nearest boundaries", charge, []historyChargeDriveCandidate{before, before}, false},
		{"missing point", charge, []historyChargeDriveCandidate{{before: true, start: before.start, end: before.end}, after}, false},
		{"nearer invalid no fallback", charge, []historyChargeDriveCandidate{{before: true, start: before.start, end: before.end}, historyChargeTestCandidate(true, start, 3*time.Minute, 39.9, 116.4)}, false},
		{"archive scoped single short", archive, []historyChargeDriveCandidate{before}, true},
		{"archive missing instance", telemetrySession{Source: "teslamate_archive", SourceVehicleID: "vehicle", SourceRecordID: "record", StartAt: start, EndAt: &end}, []historyChargeDriveCandidate{before}, false},
		{"archive missing vehicle", telemetrySession{Source: "teslamate_archive", SourceInstanceID: "instance", SourceRecordID: "record", StartAt: start, EndAt: &end}, []historyChargeDriveCandidate{before}, false},
		{"archive missing record", telemetrySession{Source: "teslamate_archive", SourceInstanceID: "instance", SourceVehicleID: "vehicle", StartAt: start, EndAt: &end}, []historyChargeDriveCandidate{before}, false},
		{"archive quarantined", telemetrySession{Source: "teslamate_archive", SourceInstanceID: "instance", SourceVehicleID: "vehicle", SourceRecordID: "record", QualityState: "quarantined", StartAt: start, EndAt: &end}, []historyChargeDriveCandidate{before}, false},
		{"archive ongoing", telemetrySession{Source: "teslamate_archive", SourceInstanceID: "instance", SourceVehicleID: "vehicle", SourceRecordID: "record", StartAt: start}, []historyChargeDriveCandidate{before}, false},
		{"other source", telemetrySession{Source: "unknown", StartAt: start, EndAt: &end}, []historyChargeDriveCandidate{before}, false},
		{"quarantined", telemetrySession{Source: "telemetry_mqtt", QualityState: "quarantined", StartAt: start, EndAt: &end}, []historyChargeDriveCandidate{before}, false},
		{"ongoing", telemetrySession{Source: "telemetry_mqtt", StartAt: start}, []historyChargeDriveCandidate{before}, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, ok := historyChargeLocationFromCandidates(tc.charge, tc.candidates)
			if ok != tc.want {
				t.Fatalf("inference accepted=%v want=%v", ok, tc.want)
			}
		})
	}
	stale := before
	stale.point, _ = json.Marshal(telemetryRoutePoint{ObservedAt: before.end.Add(-91 * time.Second), Latitude: 39.9, Longitude: 116.4})
	if _, ok := historyChargeLocationFromCandidates(charge, []historyChargeDriveCandidate{stale}); ok {
		t.Fatal("point more than 90 seconds from boundary")
	}
	outside := before
	outside.point, _ = json.Marshal(telemetryRoutePoint{ObservedAt: before.start.Add(-time.Second), Latitude: 39.9, Longitude: 116.4})
	if _, ok := historyChargeLocationFromCandidates(charge, []historyChargeDriveCandidate{outside}); ok {
		t.Fatal("point outside drive window")
	}
	outside = before
	outside.quality = "quarantined"
	if _, ok := historyChargeLocationFromCandidates(charge, []historyChargeDriveCandidate{outside}); ok {
		t.Fatal("quarantined nearest candidate used")
	}
}

func TestHistoryChargeLocationNativeAndPrivatePOITrust(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		fmt.Fprint(w, `{"status":"1","regeocode":{"aois":[{"name":"测试小区","distance":"0"}]}}`)
	}))
	defer server.Close()
	resolver := newHistoryPlaceNameResolver("test-key")
	resolver.endpoint = server.URL
	service := &telemetryService{historyPlaceResolver: resolver}
	lat, lon := 39.9, 116.4
	item := map[string]any{"latitude": lat, "longitude": lon, "location_source": "adjacent_drive_endpoint", "location_inferred": true}
	session := telemetrySession{Source: "telemetry_mqtt"}
	service.enrichHistoryPlaceNames(context.Background(), "owner", 1, "charge", []map[string]any{item}, []telemetrySession{session})
	if calls.Load() != 0 || item["address"] != nil {
		t.Fatal("untrusted marker must not authorize provider lookup")
	}
	trusted := map[int]historyChargeLocation{0: {latitude: lat, longitude: lon}}
	service.enrichHistoryPlaceNames(context.Background(), "owner", 1, "charge", []map[string]any{item}, []telemetrySession{session}, trusted)
	if calls.Load() != 1 || item["address"] != "测试小区" {
		t.Fatal("trusted location not accepted")
	}
	native := map[string]any{"latitude": &lat, "longitude": &lon}
	if !historyChargeHasLocation(native, session) {
		t.Fatal("native pointer coordinates missed")
	}
}

func TestHistoryChargeLocationPostgresTenantSelectionAndProtection(t *testing.T) {
	if os.Getenv("MATELINK_TEST_ISOLATED_POSTGRES") != "1" {
		t.Skip("requires explicit isolated PostgreSQL")
	}
	db := boundedHistoryTestStore(t)
	owner, vehicle := boundedHistoryTestTenant(t, db, "adjacent-a")
	otherOwner, otherVehicle := boundedHistoryTestTenant(t, db, "adjacent-b")
	ctx := context.Background()
	var otherCar int
	if err := db.pool.QueryRow(ctx, `INSERT INTO jourvolt_vehicles(user_id,provider_vehicle_id,vin_ciphertext,display_name,state,updated_at) VALUES ($1,$2,'cipher','synthetic','online',now()) RETURNING id`, owner, "adjacent-car-"+mustRandomToken(t)).Scan(&otherCar); err != nil {
		t.Fatal(err)
	}
	start := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	end := start.Add(time.Hour)
	insert := func(user string, car int, id string, before bool, boundary time.Time, gap time.Duration, lat float64, source, quality string, withPoint bool) {
		t.Helper()
		c := historyChargeTestCandidate(before, boundary, gap, lat, 116.4)
		if id == "tie-b" {
			c.start = c.start.Add(time.Second)
		}
		raw := []byte("[]")
		if withPoint {
			raw = []byte("[" + string(c.point) + "]")
		}
		_, err := db.pool.Exec(ctx, `INSERT INTO jourvolt_telemetry_sessions(id,user_id,vehicle_id,kind,started_at,ended_at,source,quality_state,route_json,charge_points_json) VALUES($1,$2,$3,'drive',$4,$5,$6,$7,$8::jsonb,'[]'::jsonb)`, id+mustRandomToken(t), user, car, c.start, c.end, source, quality, raw)
		if err != nil {
			t.Fatal(err)
		}
	}
	insert(owner, vehicle, "real", true, start, 2*time.Minute, 39.9, "telemetry_mqtt", "observed", true)
	insert(otherOwner, otherVehicle, "other-owner", true, start, time.Second, 41, "telemetry_mqtt", "observed", true)
	insert(owner, otherCar, "other-car", true, start, time.Second, 41, "telemetry_mqtt", "observed", true)
	insert(owner, vehicle, "other-source", true, start, time.Second, 41, "teslamate_archive", "observed", true)
	charge := telemetrySession{Source: "telemetry_mqtt", QualityState: "observed", StartAt: start, EndAt: &end}
	service := &telemetryService{store: db}
	item := map[string]any{}
	trusted := service.enrichHistoryChargeLocations(ctx, owner, vehicle, "charge", []map[string]any{item}, []telemetrySession{charge})
	if len(trusted) != 1 || item["location_source"] != "adjacent_drive_endpoint" || item["location_inferred"] != true || item["latitude"] != 39.9 {
		t.Fatal("tenant/source scoped inference failed")
	}
	archive := telemetrySession{Source: "teslamate_archive", SourceInstanceID: "instance", SourceVehicleID: "vehicle", SourceRecordID: "record", QualityState: "observed", StartAt: start, EndAt: &end}
	archiveItem := map[string]any{"cost": 31.0, "charger_power": 7.0}
	if got := service.enrichHistoryChargeLocations(ctx, owner, vehicle, "charge", []map[string]any{archiveItem}, []telemetrySession{archive}); len(got) != 1 || archiveItem["latitude"] != 39.9 || archiveItem["location_source"] != "adjacent_drive_endpoint" || archiveItem["location_inferred"] != true || archiveItem["cost"] != 31.0 || archiveItem["charger_power"] != 7.0 {
		t.Fatalf("archive inference or independent financial/power values wrong: %#v", archiveItem)
	}
	lat, lon := 40.1, 116.4
	nativeArchive := map[string]any{"latitude": &lat, "longitude": &lon}
	if got := service.enrichHistoryChargeLocations(ctx, owner, vehicle, "charge", []map[string]any{nativeArchive}, []telemetrySession{archive}); len(got) != 0 || nativeArchive["latitude"] != &lat {
		t.Fatal("archive native point overridden")
	}
	otherItem := map[string]any{}
	if got := service.enrichHistoryChargeLocations(ctx, otherOwner, otherVehicle, "charge", []map[string]any{otherItem}, []telemetrySession{archive}); len(got) != 1 || otherItem["latitude"] != 41.0 {
		t.Fatal("independent owner scope not selected")
	}
	native := map[string]any{"latitude": &lat, "longitude": &lon}
	if got := service.enrichHistoryChargeLocations(ctx, owner, vehicle, "charge", []map[string]any{native}, []telemetrySession{charge}); len(got) != 0 || native["latitude"] != &lat {
		t.Fatal("native point overridden")
	}
	insert(owner, vehicle, "invalid-nearer", true, start, time.Minute, 39.9, "telemetry_mqtt", "observed", false)
	item = map[string]any{}
	if got := service.enrichHistoryChargeLocations(ctx, owner, vehicle, "charge", []map[string]any{item}, []telemetrySession{charge}); len(got) != 0 || item["latitude"] != nil {
		t.Fatal("invalid nearest was skipped")
	}
	// The SQL must keep both nearest endpoints, not select a convenient side.
	conflictStart := start.Add(24 * time.Hour)
	conflictEnd := conflictStart.Add(time.Hour)
	insert(owner, vehicle, "conflict-before", true, conflictStart, time.Minute, 39.9, "telemetry_mqtt", "observed", true)
	insert(owner, vehicle, "conflict-after", false, conflictEnd, time.Minute, 40.0, "telemetry_mqtt", "observed", true)
	conflict := telemetrySession{Source: "telemetry_mqtt", QualityState: "observed", StartAt: conflictStart, EndAt: &conflictEnd}
	if got := service.enrichHistoryChargeLocations(ctx, owner, vehicle, "charge", []map[string]any{{}}, []telemetrySession{conflict}); len(got) != 0 {
		t.Fatal("conflicting sides accepted by SQL path")
	}
	singleStart := start.Add(48 * time.Hour)
	singleEnd := singleStart.Add(time.Hour)
	insert(owner, vehicle, "single-five", true, singleStart, 5*time.Minute, 39.9, "telemetry_mqtt", "observed", true)
	single := telemetrySession{Source: "telemetry_mqtt", QualityState: "observed", StartAt: singleStart, EndAt: &singleEnd}
	if got := service.enrichHistoryChargeLocations(ctx, owner, vehicle, "charge", []map[string]any{{}}, []telemetrySession{single}); len(got) != 1 {
		t.Fatal("five-minute single endpoint rejected")
	}
	lateStart := start.Add(72 * time.Hour)
	lateEnd := lateStart.Add(time.Hour)
	insert(owner, vehicle, "single-six", true, lateStart, 6*time.Minute, 39.9, "telemetry_mqtt", "observed", true)
	late := telemetrySession{Source: "telemetry_mqtt", QualityState: "observed", StartAt: lateStart, EndAt: &lateEnd}
	if got := service.enrichHistoryChargeLocations(ctx, owner, vehicle, "charge", []map[string]any{{}}, []telemetrySession{late}); len(got) != 0 {
		t.Fatal("six-minute single endpoint accepted")
	}
	duplicateStart := start.Add(96 * time.Hour)
	duplicateEnd := duplicateStart.Add(time.Hour)
	insert(owner, vehicle, "tie-a", true, duplicateStart, time.Minute, 39.9, "telemetry_mqtt", "observed", true)
	insert(owner, vehicle, "tie-b", true, duplicateStart, time.Minute, 39.9, "telemetry_mqtt", "observed", true)
	duplicate := telemetrySession{Source: "telemetry_mqtt", QualityState: "observed", StartAt: duplicateStart, EndAt: &duplicateEnd}
	if got := service.enrichHistoryChargeLocations(ctx, owner, vehicle, "charge", []map[string]any{{}}, []telemetrySession{duplicate}); len(got) != 0 {
		t.Fatal("tied nearest endpoints accepted")
	}
	manyItems := make([]map[string]any, 21)
	manySessions := make([]telemetrySession, 21)
	for i := range manyItems {
		manyItems[i] = map[string]any{}
		manySessions[i] = single
	}
	if got := service.enrichHistoryChargeLocations(ctx, owner, vehicle, "charge", manyItems, manySessions); len(got) != 20 || manyItems[20]["latitude"] != nil {
		t.Fatal("20 charge limit not enforced")
	}

}
