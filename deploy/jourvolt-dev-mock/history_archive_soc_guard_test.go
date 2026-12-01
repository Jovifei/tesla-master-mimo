package main

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

func prepareArchiveDriveTestSession(s *telemetrySession) archiveDriveEvidenceKey {
	s.SourceInstanceID, s.SourceVehicleID = "synthetic-instance", "synthetic-vehicle"
	if s.StartAt.IsZero() {
		s.StartAt = time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)
	}
	end := s.StartAt.Add(20 * time.Minute)
	s.EndAt = &end
	key, _ := archiveDriveKey(s.SourceInstanceID, s.SourceVehicleID, s.SourceRecordID, s.StartAt, s.EndAt)
	return key
}

func TestArchiveDriveBoundarySOCRequiresActualBoundaryTime(t *testing.T) {
	start := time.Date(2026, 11, 2, 10, 0, 0, 123456000, time.UTC)
	end := start.Add(20 * time.Minute)
	eighty, twenty := 80, 20
	s := telemetrySession{Source: "teslamate_archive", StartAt: start, EndAt: &end,
		ArchiveRoute: []historyImportRoutePoint{
			{Date: start.Add(time.Second).Format(time.RFC3339Nano), BatteryLevel: &eighty},
			{Date: end.Add(-time.Second).Format(time.RFC3339Nano), BatteryLevel: &twenty},
		}}
	a, b := driveBatteryBounds(s)
	if a != nil || b != nil {
		t.Fatalf("intermediate observations are not endpoints: %v %v", a, b)
	}
}

func TestArchiveBoundarySOCZeroPrecisionConflictAndInvalidDate(t *testing.T) {
	start := time.Date(2026, 11, 2, 10, 0, 0, 123456000, time.UTC)
	end := start.Add(20 * time.Minute)
	zero, sixty, seventy := 0, 60, 70
	s := telemetrySession{Source: "teslamate_archive", StartAt: start, EndAt: &end, ArchiveRoute: []historyImportRoutePoint{
		{Date: start.Add(400 * time.Nanosecond).Format(time.RFC3339Nano), BatteryLevel: &zero},
		{Date: "invalid", BatteryLevel: &sixty},
		{Date: end.Format(time.RFC3339Nano), BatteryLevel: &sixty},
	}}
	a, b := driveBatteryBounds(s)
	if a == nil || *a != 0 || b == nil || *b != 60 {
		t.Fatalf("valid endpoints not preserved: %v %v", a, b)
	}
	s.ArchiveRoute = append(s.ArchiveRoute, historyImportRoutePoint{Date: end.Format(time.RFC3339Nano), BatteryLevel: &seventy})
	a, b = driveBatteryBounds(s)
	if a == nil || *a != 0 || b != nil {
		t.Fatalf("conflicting endpoint should be unknown: %v %v", a, b)
	}
}

func TestArchiveEvidenceDoesNotBorrowDifferentWindowOrSource(t *testing.T) {
	start := time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)
	end := start.Add(20 * time.Minute)
	session := telemetrySession{Source: "telemetry_mqtt", StartAt: start, EndAt: &end, SourceRecordID: "teslamate:drive:1"}
	window := &historyDriveWindow{InstanceID: "a", VehicleID: "v", RecordID: "teslamate:drive:1", StartAt: start.Add(time.Second), EndAt: end}
	key, _ := archiveDriveKey(window.InstanceID, window.VehicleID, window.RecordID, window.StartAt, &window.EndAt)
	evidence := map[archiveDriveEvidenceKey]driveBatteryEvidence{key: {StartSOC: intPointerForTest(80), EndSOC: intPointerForTest(60)}}
	item := map[string]any{}
	(&telemetryService{}).enrichDriveItem(item, session, window, evidence, nil, 60)
	if item["battery_details"] != nil || item["energy_contract"] != nil {
		t.Fatalf("mismatched window supplied evidence: %#v", item)
	}
}

func TestArchiveDriveWindowAmbiguityFailsClosed(t *testing.T) {
	start := time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)
	end := start.Add(20 * time.Minute)
	index := historyPlaceIndex{Drives: []historyDriveWindow{
		{RecordID: "synthetic-a", StartAt: start, EndAt: end},
		{RecordID: "synthetic-b", StartAt: start, EndAt: end},
	}}
	if got := index.archiveDriveAt(start, &end); got != nil {
		t.Fatalf("ambiguous archive window matched: %+v", got)
	}
}

func TestArchiveSOCListDetailBoundaryAndSourceIdentity(t *testing.T) {
	db := boundedHistoryTestStore(t)
	user, car := boundedHistoryTestTenant(t, db, "archive-soc-synthetic")
	service := &telemetryService{store: db}
	base := time.Date(2026, 10, 7, 4, 0, 0, 123456000, time.UTC)
	wants := map[int]int{}
	for i, level := range []int{0, 80} {
		start := base.Add(time.Duration(i) * time.Hour)
		end := start.Add(17 * time.Minute)
		record := "teslamate:drive:1"
		id := boundedHistoryInsertSession(t, db, user, car, "drive", start, "teslamate_archive", "observed", []historyImportRoutePoint{}, record)
		wants[id] = level
		instance := []string{"synthetic-a", "synthetic-b"}[i]
		if _, err := db.pool.Exec(context.Background(), `UPDATE jourvolt_telemetry_sessions SET source_instance_id=$1 WHERE user_id=$2 AND vehicle_id=$3 AND public_id=$4`, instance, user, car, id); err != nil {
			t.Fatal(err)
		}
		payload, _ := json.Marshal(map[string]any{"source_record_id": record, "started_at": start.Format(time.RFC3339Nano), "ended_at": end.Format(time.RFC3339Nano), "start": map[string]any{"soc_percent": level}, "end": map[string]any{"soc_percent": level + 10}})
		if _, err := db.pool.Exec(context.Background(), `INSERT INTO jourvolt_battery_trend_evidence(user_id,vehicle_id,source_instance_id,source_vehicle_id,source_record_id,started_at,ended_at,payload_json,payload_sha256) VALUES($1,$2,$3,'archive-vehicle',$4,$5,$6,$7,'synthetic')`, user, car, instance, record, start, end, string(payload)); err != nil {
			t.Fatal(err)
		}
	}
	start := base.Add(2 * time.Hour)
	end := start.Add(17 * time.Minute)
	a, b := 70, 60
	id := boundedHistoryInsertSession(t, db, user, car, "drive", start, "teslamate_archive", "observed", []historyImportRoutePoint{{Date: start.Add(time.Second).Format(time.RFC3339Nano), BatteryLevel: &a}, {Date: end.Add(-time.Second).Format(time.RFC3339Nano), BatteryLevel: &b}}, "synthetic-interior")
	wrongStart := base.Add(3 * time.Hour)
	wrongEnd := wrongStart.Add(17 * time.Minute)
	wrongID := boundedHistoryInsertSession(t, db, user, car, "drive", wrongStart, "teslamate_archive", "observed", []historyImportRoutePoint{}, "synthetic-wrong-window")
	payload, _ := json.Marshal(map[string]any{"source_record_id": "synthetic-wrong-window", "started_at": wrongStart.Add(time.Second).Format(time.RFC3339Nano), "ended_at": wrongEnd.Format(time.RFC3339Nano), "start": map[string]any{"soc_percent": 90}})
	if _, err := db.pool.Exec(context.Background(), `INSERT INTO jourvolt_battery_trend_evidence(user_id,vehicle_id,source_instance_id,source_vehicle_id,source_record_id,started_at,ended_at,payload_json,payload_sha256) VALUES($1,$2,'archive-instance','archive-vehicle','synthetic-wrong-window',$3,$4,$5,'synthetic')`, user, car, wrongStart.Add(time.Second), wrongEnd, string(payload)); err != nil {
		t.Fatal(err)
	}
	// Exercise the real bounded list and detail serializers and enrichment paths.
	items, _, _, _, err := service.historyPageContext(context.Background(), user, car, "drive", time.Time{}, time.Time{}, 1, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 4 {
		t.Fatalf("list length %d", len(items))
	}
	for _, item := range items {
		itemID, ok := item["drive_id"].(int)
		if !ok {
			t.Fatalf("unexpected drive ID %T", item["drive_id"])
		}
		if itemID == id || itemID == wrongID {
			if item["battery_details"] != nil {
				t.Fatalf("interior SOC leaked in list: %v", item["battery_details"])
			}
		} else {
			level, ok := wants[itemID]
			if !ok {
				t.Fatal("unexpected drive")
			}
			details, ok := item["battery_details"].(map[string]any)
			if !ok || details["start_battery_level"] != level || details["end_battery_level"] != level+10 {
				t.Fatalf("cross-source evidence mismatch: %#v", item["battery_details"])
			}
		}
		detail, found, err := service.historyDetailContext(context.Background(), user, car, "drive", itemID)
		if err != nil || !found {
			t.Fatalf("detail found=%v err=%v", found, err)
		}
		if (itemID == id || itemID == wrongID) && detail["battery_details"] != nil {
			t.Fatalf("interior SOC leaked in detail: %v", detail["battery_details"])
		}
		if itemID != id && itemID != wrongID {
			details, ok := detail["battery_details"].(map[string]any)
			if !ok || details["start_battery_level"] != wants[itemID] {
				t.Fatalf("detail source mismatch: %#v", detail["battery_details"])
			}
		}
	}
}

func TestArchiveSOCOffsetBoundaryConsistency(t *testing.T) {
	db := boundedHistoryTestStore(t)
	user, car := boundedHistoryTestTenant(t, db, "archive-offset")
	start := time.Date(2026, 10, 7, 4, 0, 0, 123456000, time.UTC)
	end := start.Add(17 * time.Minute)
	zero, forty := 0, 40
	zone := time.FixedZone("synthetic", 8*60*60)
	id := boundedHistoryInsertSession(t, db, user, car, "drive", start, "teslamate_archive", "observed", []historyImportRoutePoint{{Date: start.In(zone).Format(time.RFC3339Nano), BatteryLevel: &zero}, {Date: end.In(zone).Format(time.RFC3339Nano), BatteryLevel: &forty}}, "offset")
	service := &telemetryService{store: db}
	items, _, _, _, err := service.historyPageContext(context.Background(), user, car, "drive", time.Time{}, time.Time{}, 1, 10)
	if err != nil || len(items) != 1 {
		t.Fatalf("list: %v %v", items, err)
	}
	detail, found, err := service.historyDetailContext(context.Background(), user, car, "drive", id)
	if err != nil || !found {
		t.Fatalf("detail: %v", err)
	}
	for _, item := range []map[string]any{items[0], detail} {
		values, ok := item["battery_details"].(map[string]any)
		if !ok || values["start_battery_level"] != 0 || values["end_battery_level"] != 40 {
			t.Fatalf("offset endpoints: %#v", item["battery_details"])
		}
	}
}
