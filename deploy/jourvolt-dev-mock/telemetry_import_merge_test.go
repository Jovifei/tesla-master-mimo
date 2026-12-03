package main

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"testing"
	"time"
)

func importMergeFixture(t *testing.T, id string) telemetrySession {
	t.Helper()
	row, err := (historyImportSession{SessionID: id, StartedAt: rfc3339(1), EndedAt: rfc3339(1),
		EnergyAdded: floatPointer(8), Route: []historyImportRoutePoint{{Date: rfc3339(1), Latitude: floatPointer(1), Longitude: floatPointer(2), Speed: floatPointer(0)}}}).toTelemetrySession("user-a", 1, "drive")
	if err != nil {
		t.Fatal(err)
	}
	return row
}

func TestImportMergePreservesPointsEvidenceAndCanonicalIdentity(t *testing.T) {
	old := importMergeFixture(t, "old-phone")
	old.PublicID = 99
	incoming := importMergeFixture(t, "new-phone")
	incoming.EnergyAdded = nil
	incoming.Route = nil
	got := mergeImportedSession(incoming, old)
	if got.ID != old.ID || got.PublicID != 99 || got.EnergyAdded == nil || *got.EnergyAdded != 8 || len(got.Route) != 1 {
		t.Fatalf("lost saved evidence: %+v", got)
	}
	incoming.Route = append(incoming.Route, telemetryRoutePoint{ObservedAt: old.StartAt.Add(time.Second), Latitude: 1, Longitude: 3})
	got = mergeImportedSession(incoming, got)
	if len(got.Route) != 2 || got.Route[0].Speed == nil || *got.Route[0].Speed != 0 {
		t.Fatal("lost observations or zero speed")
	}
	again := mergeImportedSession(incoming, got)
	if len(again.Route) != 2 || again.QualityState != "incomplete" {
		t.Fatal("duplicate/promotion")
	}
	old.Source = "telemetry_mqtt"
	old.QualityState = "observed"
	if protected := mergeImportedSession(incoming, old); protected.Source != "telemetry_mqtt" || protected.QualityState != "observed" {
		t.Fatal("native evidence overwritten")
	}
}

func TestMemoryImportAliasesDeduplicateWithinAccountOnly(t *testing.T) {
	s := newTelemetryServiceForTest("partner.example.com")
	a := importMergeFixture(t, "old-phone")
	b := importMergeFixture(t, "new-phone")
	b.EnergyAdded = nil
	b.Route = nil
	s.memory.importSessions("user-a", 1, []telemetrySession{a}, nil)
	s.memory.importSessions("user-a", 1, []telemetrySession{b}, nil)
	rows := s.memory.sessions("user-a", 1, "drive")
	if len(rows) != 1 || rows[0].ID != a.ID || len(rows[0].Route) != 1 {
		t.Fatalf("bad merge: %+v", rows)
	}
	if len(s.memory.sessions("user-b", 1, "drive")) != 0 {
		t.Fatal("cross-account history leak")
	}
}

func TestPostgresImportMergeRetainsArchiveAndProtectsNativeSession(t *testing.T) {
	dsn := os.Getenv("JOURVOLT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("JOURVOLT_TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	db, err := openStore(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.close)
	user := "import_merge_" + mustRandomToken(t)
	if err = db.ensureUser(ctx, user); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.deleteUser(context.Background(), user) })
	var car int
	err = db.pool.QueryRow(ctx, `INSERT INTO jourvolt_vehicles(user_id,provider_vehicle_id,vin_ciphertext,display_name,state,updated_at) VALUES($1,$2,'c','Test','online',now()) RETURNING id`, user, "merge-"+mustRandomToken(t)).Scan(&car)
	if err != nil {
		t.Fatal(err)
	}
	s := &telemetryService{store: db}
	rich := historyImportSession{SessionID: "old-phone", StartedAt: rfc3339(1), EndedAt: rfc3339(1), EnergyAdded: floatPointer(8), Route: []historyImportRoutePoint{{Date: rfc3339(1), Latitude: floatPointer(1), Longitude: floatPointer(2), Speed: floatPointer(0)}}}
	if _, err = s.importHistory(ctx, user, car, historyImportRequest{Drives: []historyImportSession{rich}}); err != nil {
		t.Fatal(err)
	}
	var originalID string
	var publicID int64
	if err = db.pool.QueryRow(ctx, `SELECT id,public_id FROM jourvolt_telemetry_sessions WHERE user_id=$1 AND vehicle_id=$2`, user, car).Scan(&originalID, &publicID); err != nil {
		t.Fatal(err)
	}
	weak := rich
	weak.SessionID = "new-phone"
	weak.EnergyAdded = nil
	weak.Route = nil
	for i := 0; i < 2; i++ {
		if _, err = s.importHistory(ctx, user, car, historyImportRequest{Drives: []historyImportSession{weak}}); err != nil {
			t.Fatal(err)
		}
	}
	var count int
	var energy *float64
	var raw []byte
	var currentPublic int64
	if err = db.pool.QueryRow(ctx, `SELECT count(*) FROM jourvolt_telemetry_sessions WHERE user_id=$1 AND vehicle_id=$2`, user, car).Scan(&count); err != nil || count != 1 {
		t.Fatalf("count=%d err=%v", count, err)
	}
	if err = db.pool.QueryRow(ctx, `SELECT energy_added,route_json,public_id FROM jourvolt_telemetry_sessions WHERE id=$1`, originalID).Scan(&energy, &raw, &currentPublic); err != nil {
		t.Fatal(err)
	}
	var route []telemetryRoutePoint
	if err = json.Unmarshal(raw, &route); err != nil {
		t.Fatal(err)
	}
	if energy == nil || *energy != 8 || len(route) != 1 || currentPublic != publicID {
		t.Fatal("cloud archive was overwritten")
	}
	// A local upload cannot mutate the native row, even with the same session times.
	if _, err = db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET source='telemetry_mqtt',quality_state='observed' WHERE id=$1`, originalID); err != nil {
		t.Fatal(err)
	}
	weak.EnergyAdded = floatPointer(999)
	if _, err = s.importHistory(ctx, user, car, historyImportRequest{Drives: []historyImportSession{weak}}); err != nil {
		t.Fatal(err)
	}
	var source, quality string
	if err = db.pool.QueryRow(ctx, `SELECT source,quality_state,energy_added FROM jourvolt_telemetry_sessions WHERE id=$1`, originalID).Scan(&source, &quality, &energy); err != nil {
		t.Fatal(err)
	}
	if source != "telemetry_mqtt" || quality != "observed" || energy == nil || *energy != 8 {
		t.Fatal("native evidence mutated")
	}
}

func TestPostgresHistoryReadsLegacyRowsWithNullArchiveIdentity(t *testing.T) {
	dsn := os.Getenv("JOURVOLT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("JOURVOLT_TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	db, err := openStore(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.close)
	user := "history_null_archive_" + mustRandomToken(t)
	if err = db.ensureUser(ctx, user); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.deleteUser(context.Background(), user) })
	var car int
	err = db.pool.QueryRow(ctx, `INSERT INTO jourvolt_vehicles(user_id,provider_vehicle_id,vin_ciphertext,display_name,state,updated_at) VALUES($1,$2,'c','Test','online',now()) RETURNING id`, user, "null-archive-"+mustRandomToken(t)).Scan(&car)
	if err != nil {
		t.Fatal(err)
	}
	start := time.Date(2026, time.September, 28, 1, 0, 0, 0, time.UTC)
	_, err = db.pool.Exec(ctx, `INSERT INTO jourvolt_telemetry_sessions(id,user_id,vehicle_id,kind,started_at,ended_at,source,quality_state,quality_reason) VALUES($1,$2,$3,'drive',$4,$5,'telemetry_mqtt','observed','telemetry_evidence')`, "native-null-archive-"+mustRandomToken(t), user, car, start, start.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	service := &telemetryService{store: db}
	rows, _, err := service.historyPostgres(ctx, user, car, "drive")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0].SourceInstanceID != "" || rows[0].SourceVehicleID != "" || rows[0].SourceRecordID != "" {
		t.Fatalf("legacy native history = %#v", rows)
	}
}

func TestPostgresHistorySummaryReadsOnlyRouteEndpoints(t *testing.T) {
	dsn := os.Getenv("JOURVOLT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("JOURVOLT_TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	db, err := openStore(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.close)
	user := "history_summary_" + mustRandomToken(t)
	if err = db.ensureUser(ctx, user); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.deleteUser(context.Background(), user) })
	var car int
	if err = db.pool.QueryRow(ctx, `INSERT INTO jourvolt_vehicles(user_id,provider_vehicle_id,vin_ciphertext,display_name,state,updated_at) VALUES($1,$2,'c','Test','online',now()) RETURNING id`, user, "summary-"+mustRandomToken(t)).Scan(&car); err != nil {
		t.Fatal(err)
	}
	start := time.Date(2026, time.September, 28, 2, 0, 0, 0, time.UTC)
	route, _ := json.Marshal([]historyImportRoutePoint{
		{Date: start.Format(time.RFC3339), Latitude: floatPointer(30), Longitude: floatPointer(120)},
		{Date: start.Add(time.Second).Format(time.RFC3339), Latitude: floatPointer(31), Longitude: floatPointer(121)},
		{Date: start.Add(2 * time.Second).Format(time.RFC3339), Latitude: floatPointer(32), Longitude: floatPointer(122)},
	})
	_, err = db.pool.Exec(ctx, `INSERT INTO jourvolt_telemetry_sessions(id,user_id,vehicle_id,kind,started_at,ended_at,route_json,source,quality_state,quality_reason,source_instance_id,source_vehicle_id,source_record_id) VALUES($1,$2,$3,'drive',$4,$5,$6::jsonb,'teslamate_archive','observed','teslamate_archive','home','1','drive:1')`, "summary-route-"+mustRandomToken(t), user, car, start, start.Add(time.Minute), route)
	if err != nil {
		t.Fatal(err)
	}
	service := &telemetryService{store: db}
	rows, _, err := service.historySummariesPostgres(ctx, user, car, "drive")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || len(rows[0].Route) != 2 || rows[0].Route[0].Latitude != 30 || rows[0].Route[1].Latitude != 32 || len(rows[0].ArchiveRoute) != 0 {
		t.Fatalf("summary route = %#v", rows)
	}
}

func TestPostgresHistoryDetailLoadsOnlyTheRequestedFullRoute(t *testing.T) {
	dsn := os.Getenv("JOURVOLT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("JOURVOLT_TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	db, err := openStore(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.close)
	user := "history_detail_" + mustRandomToken(t)
	if err = db.ensureUser(ctx, user); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.deleteUser(context.Background(), user) })
	var car int
	if err = db.pool.QueryRow(ctx, `INSERT INTO jourvolt_vehicles(user_id,provider_vehicle_id,vin_ciphertext,display_name,state,updated_at) VALUES($1,$2,'c','Test','online',now()) RETURNING id`, user, "detail-"+mustRandomToken(t)).Scan(&car); err != nil {
		t.Fatal(err)
	}
	start := time.Date(2026, time.September, 28, 3, 0, 0, 0, time.UTC)
	route, _ := json.Marshal([]historyImportRoutePoint{{Date: start.Format(time.RFC3339), Latitude: floatPointer(30), Longitude: floatPointer(120)}, {Date: start.Add(time.Second).Format(time.RFC3339), Latitude: floatPointer(31), Longitude: floatPointer(121)}})
	var publicID int
	if err = db.pool.QueryRow(ctx, `INSERT INTO jourvolt_telemetry_sessions(id,user_id,vehicle_id,kind,started_at,ended_at,route_json,source,quality_state,quality_reason,source_instance_id,source_vehicle_id,source_record_id) VALUES($1,$2,$3,'drive',$4,$5,$6::jsonb,'teslamate_archive','observed','teslamate_archive','home','1','drive:2') RETURNING public_id`, "detail-route-"+mustRandomToken(t), user, car, start, start.Add(time.Minute), route).Scan(&publicID); err != nil {
		t.Fatal(err)
	}
	service := &telemetryService{store: db}
	row, ok, err := service.historyDetailPostgres(ctx, user, car, "drive", publicID)
	if err != nil || !ok {
		t.Fatalf("detail ok=%v err=%v", ok, err)
	}
	if len(row.ArchiveRoute) != 2 || len(row.Route) != 2 {
		t.Fatalf("detail route = %#v", row)
	}
}

// Archive replay must retain every saved field except an eligible coordinate pair.
func TestArchiveChargeReplayCoordinatesStrictMerge(t *testing.T) {
	start := time.Date(2026, 11, 28, 1, 0, 0, 0, time.UTC)
	end := start.Add(time.Hour)
	stamp := start.Add(5 * time.Minute)
	old := telemetrySession{ID: scopedArchiveSessionID("owner-a", 7, "charge", "instance", "vehicle", "record"), PublicID: 42, Kind: "charge", Source: "teslamate_archive", QualityState: "observed", SourceInstanceID: "instance", SourceVehicleID: "vehicle", SourceRecordID: "record", StartAt: start, EndAt: &end, Cost: floatPointer(77), EnergyAdded: floatPointer(9), ChargePoints: []telemetryChargePoint{{ObservedAt: stamp, BatteryLevel: intPointerForHistoryTest(54), ChargerPower: floatPointer(25), EnergyAdded: floatPointer(3)}}}
	incoming := *cloneTelemetrySession(&old)
	incoming.Cost = floatPointer(999)
	incoming.EnergyAdded = floatPointer(999)
	incoming.ChargePoints[0].ChargerPower = floatPointer(999)
	proof := []historyImportChargePoint{{Date: stamp.Format(time.RFC3339Nano), Latitude: floatPointer(30.2), Longitude: floatPointer(120.1)}}
	expected := *cloneTelemetrySession(&old)
	expected.ChargePoints[0].Latitude = floatPointer(30.2)
	expected.ChargePoints[0].Longitude = floatPointer(120.1)
	got := mergeImportedSession(incoming, old, proof)
	if !reflect.DeepEqual(got, expected) || old.ChargePoints[0].Latitude != nil {
		t.Fatal("replay changed fields other than coordinates or mutated cached input")
	}
	if again := mergeImportedSession(incoming, got, proof); !reflect.DeepEqual(again, got) {
		t.Fatal("replay not idempotent")
	}
	startOld := *cloneTelemetrySession(&old)
	startOld.ChargePoints[0].ObservedAt = start
	startIncoming := *cloneTelemetrySession(&startOld)
	startProof := []historyImportChargePoint{{Date: start.Format(time.RFC3339Nano), Latitude: floatPointer(30.2), Longitude: floatPointer(120.1), BatteryLevel: intPointerForHistoryTest(54), EnergyAdded: floatPointer(3), ChargerPower: floatPointer(25)}}
	startExpected := *cloneTelemetrySession(&startOld)
	startExpected.ChargePoints[0].Latitude = floatPointer(30.2)
	startExpected.ChargePoints[0].Longitude = floatPointer(120.1)
	if result := mergeImportedSession(startIncoming, startOld, startProof); !reflect.DeepEqual(result, startExpected) {
		t.Fatal("explicit start time with matching fingerprint rejected")
	}
	badProof := append([]historyImportChargePoint(nil), startProof...)
	badProof[0].ChargerPower = floatPointer(26)
	if result := mergeImportedSession(startIncoming, startOld, badProof); !reflect.DeepEqual(result, startOld) {
		t.Fatal("start timestamp fallback matched conflicting metrics")
	}
	emptyOld := *cloneTelemetrySession(&startOld)
	emptyOld.ChargePoints[0].BatteryLevel = nil
	emptyOld.ChargePoints[0].EnergyAdded = nil
	emptyOld.ChargePoints[0].ChargerPower = nil
	emptyIncoming := *cloneTelemetrySession(&emptyOld)
	emptyProof := append([]historyImportChargePoint(nil), startProof...)
	emptyProof[0].BatteryLevel = nil
	emptyProof[0].EnergyAdded = nil
	emptyProof[0].ChargerPower = nil
	if result := mergeImportedSession(emptyIncoming, emptyOld, emptyProof); !reflect.DeepEqual(result, emptyOld) {
		t.Fatal("start timestamp without observed metrics matched")
	}
	duplicateConverted := *cloneTelemetrySession(&startIncoming)
	duplicateConverted.ChargePoints = append(duplicateConverted.ChargePoints, duplicateConverted.ChargePoints[0])
	if result := mergeImportedSession(duplicateConverted, startOld, startProof); !reflect.DeepEqual(result, startOld) {
		t.Fatal("duplicate converted timestamp matched")
	}
	tests := []struct {
		name   string
		mutate func(*telemetrySession, *telemetrySession, *[]historyImportChargePoint)
	}{
		{"no proof", func(_, _ *telemetrySession, p *[]historyImportChargePoint) { *p = nil }},
		{"missing time", func(_, _ *telemetrySession, p *[]historyImportChargePoint) { (*p)[0].Date = "" }},
		{"malformed time", func(_, _ *telemetrySession, p *[]historyImportChargePoint) { (*p)[0].Date = "broken" }},
		{"ambiguous cached start", func(_ *telemetrySession, c *telemetrySession, p *[]historyImportChargePoint) {
			c.ChargePoints[0].ObservedAt = start
			(*p)[0].Date = start.Format(time.RFC3339Nano)
		}},
		{"cached duplicate", func(_ *telemetrySession, c *telemetrySession, _ *[]historyImportChargePoint) {
			c.ChargePoints = append(c.ChargePoints, c.ChargePoints[0])
		}},
		{"incoming duplicate", func(_, _ *telemetrySession, p *[]historyImportChargePoint) { *p = append(*p, (*p)[0]) }},
		{"partial incoming", func(_, _ *telemetrySession, p *[]historyImportChargePoint) { (*p)[0].Longitude = nil }},
		{"invalid incoming", func(_, _ *telemetrySession, p *[]historyImportChargePoint) { (*p)[0].Latitude = floatPointer(91) }},
		{"zero invalid incoming", func(_, _ *telemetrySession, p *[]historyImportChargePoint) {
			(*p)[0].Latitude = floatPointer(0)
			(*p)[0].Longitude = floatPointer(0)
		}},
		{"partial cached", func(_ *telemetrySession, c *telemetrySession, _ *[]historyImportChargePoint) {
			c.ChargePoints[0].Latitude = floatPointer(30)
		}},
		{"existing cached", func(_ *telemetrySession, c *telemetrySession, _ *[]historyImportChargePoint) {
			c.ChargePoints[0].Latitude = floatPointer(30)
			c.ChargePoints[0].Longitude = floatPointer(120)
		}},
		{"different identity", func(i, _ *telemetrySession, _ *[]historyImportChargePoint) { i.ID = "other" }},
		{"different instance", func(i, _ *telemetrySession, _ *[]historyImportChargePoint) { i.SourceInstanceID = "other" }},
		{"different vehicle", func(i, _ *telemetrySession, _ *[]historyImportChargePoint) { i.SourceVehicleID = "other" }},
		{"different record", func(i, _ *telemetrySession, _ *[]historyImportChargePoint) { i.SourceRecordID = "other" }},
		{"different end", func(i, _ *telemetrySession, _ *[]historyImportChargePoint) {
			other := end.Add(time.Second)
			i.EndAt = &other
		}},
		{"quarantined old", func(_ *telemetrySession, c *telemetrySession, _ *[]historyImportChargePoint) {
			c.QualityState = "quarantined"
		}},
		{"different source", func(i, _ *telemetrySession, _ *[]historyImportChargePoint) { i.Source = "telemetry_mqtt" }},
		{"different kind", func(i, _ *telemetrySession, _ *[]historyImportChargePoint) { i.Kind = "drive" }},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			i := *cloneTelemetrySession(&incoming)
			c := *cloneTelemetrySession(&old)
			p := append([]historyImportChargePoint(nil), proof...)
			tc.mutate(&i, &c, &p)
			before := *cloneTelemetrySession(&c)
			if result := mergeImportedSession(i, c, p); !reflect.DeepEqual(result, before) {
				t.Fatal("unqualified replay changed cached record")
			}
		})
	}
}

func TestArchiveChargeReplayPreservesUnknownJSONFields(t *testing.T) {
	raw := []byte(`[{"ObservedAt":"2026-11-28T01:05:00Z","Latitude":null,"Longitude":null,"BatteryLevel":54,"Mystery":{"source":"retain"}},{"ObservedAt":"2026-11-28T01:06:00Z","Latitude":30.1,"Longitude":null,"Extra":[1,2]}]`)
	var before []telemetryChargePoint
	if err := json.Unmarshal(raw, &before); err != nil {
		t.Fatal(err)
	}
	after := append([]telemetryChargePoint(nil), before...)
	after[0].Latitude = floatPointer(30.2)
	after[0].Longitude = floatPointer(120.1)
	after[1].Latitude = floatPointer(40)
	after[1].Longitude = floatPointer(50)
	patched, changed := patchArchiveChargeCoordinates(raw, before, after)
	if !changed {
		t.Fatal("qualified coordinates not patched")
	}
	var orig, got []map[string]json.RawMessage
	if json.Unmarshal(raw, &orig) != nil || json.Unmarshal(patched, &got) != nil {
		t.Fatal("invalid JSON")
	}
	for i := range orig {
		for key, value := range orig[i] {
			if i == 0 && (key == "Latitude" || key == "Longitude") {
				continue
			}
			if string(got[i][key]) != string(value) {
				t.Fatalf("other field changed: row %d key %s", i, key)
			}
		}
	}
	if string(got[0]["Latitude"]) != "30.2" || string(got[0]["Longitude"]) != "120.1" {
		t.Fatal("coordinate values missing")
	}
}

func TestArchiveChargeReplayPostgresBindingAndExactStart(t *testing.T) {
	if os.Getenv("MATELINK_TEST_ISOLATED_POSTGRES") != "1" {
		t.Skip("requires isolated PostgreSQL")
	}
	db := boundedHistoryTestStore(t)
	owner, car := boundedHistoryTestTenant(t, db, "archive-charge-replay")
	otherOwner, otherCar := boundedHistoryTestTenant(t, db, "archive-charge-other")
	ctx := context.Background()
	sourceInstance, sourceVehicle := "synthetic-instance", "synthetic-vehicle"
	token, binding, err := db.createArchiveBinding(ctx, owner, car, archiveBindingRequest{SourceType: "teslamate", SourceInstanceID: sourceInstance, SourceVehicleID: sourceVehicle})
	if err != nil {
		t.Fatal(err)
	}
	guard := archiveImportGuard{binding: binding, tokenHash: archiveBindingTokenHash(token)}
	start := time.Date(2026, 11, 28, 1, 0, 0, 0, time.UTC)
	end := start.Add(time.Hour)
	item := historyImportSession{SessionID: "synthetic-charge", SourceRecordID: "synthetic-record", StartedAt: start.Format(time.RFC3339Nano), EndedAt: end.Format(time.RFC3339Nano), Cost: floatPointer(77), EnergyAdded: floatPointer(9), ChargePoints: []historyImportChargePoint{{Date: start.Format(time.RFC3339Nano), BatteryLevel: intPointerForHistoryTest(54), EnergyAdded: floatPointer(3), ChargerPower: floatPointer(25)}}}
	request := historyImportRequest{Source: "teslamate", SourceInstanceID: sourceInstance, SourceVehicleID: sourceVehicle, ChunkID: "synthetic-1", Charges: []historyImportSession{item}}
	service := &telemetryService{store: db}
	if _, err = service.importBoundHistory(ctx, guard, request); err != nil {
		t.Fatal(err)
	}
	id := scopedArchiveSessionID(owner, car, "charge", sourceInstance, sourceVehicle, item.SourceRecordID)
	if _, err = db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET charge_points_json=jsonb_set(charge_points_json,'{0,Mystery}', '{"extra":true}'::jsonb, true) WHERE id=$1 AND user_id=$2 AND vehicle_id=$3`, id, owner, car); err != nil {
		t.Fatal(err)
	}
	var beforeRow, afterRow, beforePoints, afterPoints []byte
	get := func(row, points *[]byte) {
		t.Helper()
		if err := db.pool.QueryRow(ctx, `SELECT (to_jsonb(s)-'charge_points_json')::text, charge_points_json::text FROM jourvolt_telemetry_sessions s WHERE id=$1 AND user_id=$2 AND vehicle_id=$3`, id, owner, car).Scan(row, points); err != nil {
			t.Fatal(err)
		}
	}
	get(&beforeRow, &beforePoints)
	item.Cost = floatPointer(999)
	item.EnergyAdded = floatPointer(999)
	item.ChargePoints[0].Latitude = floatPointer(30.2)
	item.ChargePoints[0].Longitude = floatPointer(120.1)
	item.ChargePoints = append(item.ChargePoints, historyImportChargePoint{Date: start.Add(15 * time.Minute).Format(time.RFC3339Nano), Latitude: floatPointer(31), Longitude: floatPointer(121)})
	request.Charges = []historyImportSession{item}
	if _, err = service.importBoundHistory(ctx, guard, request); err != nil {
		t.Fatal(err)
	}
	get(&afterRow, &afterPoints)
	if string(beforeRow) != string(afterRow) {
		t.Fatal("archive replay changed non-coordinate session fields")
	}
	var beforeJSON, afterJSON []map[string]json.RawMessage
	if json.Unmarshal(beforePoints, &beforeJSON) != nil || json.Unmarshal(afterPoints, &afterJSON) != nil || len(beforeJSON) != 1 || len(afterJSON) != 1 {
		t.Fatal("existing samples changed")
	}
	for key, val := range beforeJSON[0] {
		if key == "Latitude" || key == "Longitude" {
			continue
		}
		if string(afterJSON[0][key]) != string(val) {
			t.Fatalf("sample field changed: %s", key)
		}
	}
	if string(afterJSON[0]["Latitude"]) != "30.2" || string(afterJSON[0]["Longitude"]) != "120.1" {
		t.Fatal("explicit exact-start pair not persisted")
	}
	if _, err = service.importBoundHistory(ctx, guard, request); err != nil {
		t.Fatal(err)
	}
	var replayRow, replayPoints []byte
	get(&replayRow, &replayPoints)
	if string(afterRow) != string(replayRow) || string(afterPoints) != string(replayPoints) {
		t.Fatal("archive replay not idempotent")
	}
	var foreign int
	if err = db.pool.QueryRow(ctx, `SELECT count(*) FROM jourvolt_telemetry_sessions WHERE user_id=$1 AND vehicle_id=$2 AND id=$3`, otherOwner, otherCar, id).Scan(&foreign); err != nil || foreign != 0 {
		t.Fatal("cross-owner/vehicle record appeared")
	}
}

func TestArchiveChargeReplayMemoryBinding(t *testing.T) {
	ctx := context.Background()
	service := newTelemetryServiceForTest("synthetic.example")
	owner, car := "synthetic-owner", 1
	scope := archiveBindingRequest{SourceType: "teslamate", SourceInstanceID: "synthetic-instance", SourceVehicleID: "synthetic-vehicle"}
	token, binding, err := service.memory.createArchiveBinding(ctx, owner, car, scope)
	if err != nil {
		t.Fatal(err)
	}
	guard := archiveImportGuard{binding: binding, tokenHash: archiveBindingTokenHash(token)}
	start := time.Date(2026, 11, 28, 1, 0, 0, 0, time.UTC)
	end := start.Add(time.Hour)
	item := historyImportSession{SourceRecordID: "synthetic-record", StartedAt: start.Format(time.RFC3339Nano), EndedAt: end.Format(time.RFC3339Nano), ChargePoints: []historyImportChargePoint{{Date: start.Format(time.RFC3339Nano), BatteryLevel: intPointerForHistoryTest(54), EnergyAdded: floatPointer(3), ChargerPower: floatPointer(25)}}}
	request := historyImportRequest{Source: "teslamate", SourceInstanceID: scope.SourceInstanceID, SourceVehicleID: scope.SourceVehicleID, ChunkID: "synthetic", Charges: []historyImportSession{item}}
	if _, err = service.importBoundHistory(ctx, guard, request); err != nil {
		t.Fatal(err)
	}
	item.ChargePoints[0].Latitude = floatPointer(30.2)
	item.ChargePoints[0].Longitude = floatPointer(120.1)
	request.Charges = []historyImportSession{item}
	if _, err = service.importBoundHistory(ctx, guard, request); err != nil {
		t.Fatal(err)
	}
	rows := service.memory.sessions(owner, car, "charge")
	if len(rows) != 1 || len(rows[0].ChargePoints) != 1 || rows[0].ChargePoints[0].Latitude == nil || *rows[0].ChargePoints[0].Latitude != 30.2 {
		t.Fatal("bound in-memory replay failed")
	}
	if len(service.memory.sessions("other-owner", car, "charge")) != 0 || len(service.memory.sessions(owner, car+1, "charge")) != 0 {
		t.Fatal("cross-scope replay")
	}
}
