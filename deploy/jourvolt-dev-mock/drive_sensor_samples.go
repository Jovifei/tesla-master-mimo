package main

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
)

const driveSensorMaxSamples = 20000
const driveSensorMaxBytes = 5 << 20

type driveSensorSample struct {
	ObservedAt string   `json:"observed_at"`
	Field      string   `json:"field"`
	Value      *float64 `json:"value"`
	Unit       string   `json:"unit"`
	Source     string   `json:"source"`
	TimeBasis  string   `json:"time_basis"`
	Quality    string   `json:"quality"`
	Reason     string   `json:"reason,omitempty"`
	Precision  string   `json:"precision"`
	Origin     string   `json:"origin"`
}

type driveSensorCandidate struct {
	EventID string
	Sample  driveSensorSample
}

type driveSensorMeta struct {
	WindowStart     string   `json:"window_start"`
	WindowEnd       string   `json:"window_end"`
	Source          string   `json:"source"`
	TimeBasis       string   `json:"time_basis"`
	Scope           string   `json:"scope"`
	Partial         bool     `json:"partial"`
	Reason          any      `json:"reason"`
	ReturnedCount   int      `json:"returned_count"`
	RejectedCount   int      `json:"rejected_count"`
	ConflictCount   int      `json:"conflict_count"`
	CutoffAt        *string  `json:"cutoff_at"`
	MissingChannels []string `json:"missing_channels"`
}

func driveSensorUnit(field string) string {
	switch field {
	case "Soc":
		return "%"
	case "PackVoltage":
		return "V"
	case "PackCurrent":
		return "A"
	}
	return ""
}

func validDriveSensorValue(field string, value any) (float64, bool) {
	v, ok := numberFromJSONValue(value)
	if !ok {
		return 0, false
	}
	switch field {
	case "Soc":
		return v, v >= 0 && v <= 100
	case "PackVoltage":
		return v, v >= 0 && v <= 1500
	case "PackCurrent":
		return v, v >= -3000 && v <= 3000
	}
	return 0, false
}

func driveSensorSampleFromRecord(record telemetryRecord) (driveSensorSample, bool) {
	unit := driveSensorUnit(record.FieldName)
	if unit == "" || record.Source != "telemetry_mqtt" || record.EventID == "" || record.ObservedAt.IsZero() {
		return driveSensorSample{}, false
	}
	p := driveSensorSample{ObservedAt: record.ObservedAt.UTC().Format(time.RFC3339Nano), Field: record.FieldName, Unit: unit, Source: record.Source, TimeBasis: "collector_received_at", Quality: "observed", Precision: "nanosecond", Origin: "drive_sensor_observation"}
	v, ok := validDriveSensorValue(record.FieldName, record.Value)
	if !ok {
		p.Quality = "invalid"
		p.Reason = "invalid_value"
	} else {
		p.Value = &v
	}
	if record.ObservedAt.After(time.Now()) {
		p.Value = nil
		p.Quality = "invalid"
		p.Reason = "invalid_time"
	}
	return p, true
}

// The caller already resolved VIN ownership; this row shares the original ingest transaction.
func recordDriveSensorObservation(ctx context.Context, tx pgx.Tx, ref telemetryVehicleRef, record telemetryRecord) (bool, error) {
	p, ok := driveSensorSampleFromRecord(record)
	if !ok {
		return false, nil
	}
	// Receipt-time validation may depend on the clock; replay identity must not.
	hash := hashTelemetryValue(struct {
		Field  string
		At     string
		Source string
		Value  any
	}{record.FieldName, record.ObservedAt.UTC().Format(time.RFC3339Nano), record.Source, record.Value})
	tag, err := tx.Exec(ctx, `INSERT INTO jourvolt_drive_sensor_samples
(user_id,vehicle_id,event_id,field_name,observed_at,observed_at_text,value,unit,source,time_basis,quality,reason,value_hash)
VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(user_id,vehicle_id,event_id) DO NOTHING`, ref.UserID, ref.VehicleID, record.EventID, p.Field, record.ObservedAt.UTC().Truncate(time.Microsecond), p.ObservedAt, p.Value, p.Unit, p.Source, p.TimeBasis, p.Quality, p.Reason, hash)
	if err != nil {
		return false, err
	}
	if tag.RowsAffected() == 1 {
		return true, nil
	}
	var previous string
	err = tx.QueryRow(ctx, `SELECT value_hash FROM jourvolt_drive_sensor_samples WHERE user_id=$1 AND vehicle_id=$2 AND event_id=$3`, ref.UserID, ref.VehicleID, record.EventID).Scan(&previous)
	if err != nil {
		return false, err
	}
	if previous != hash {
		return false, errors.New("conflicting drive sensor event identity")
	}
	return false, nil
}

func newDriveSensorMeta(start, end time.Time) driveSensorMeta {
	return driveSensorMeta{WindowStart: start.UTC().Format(time.RFC3339Nano), WindowEnd: end.UTC().Format(time.RFC3339Nano), Source: "telemetry_mqtt", TimeBasis: "collector_received_at", Scope: "same_owner_car_source_completed_drive_window", MissingChannels: []string{"Soc", "PackVoltage", "PackCurrent"}}
}

func driveSensorPartial(meta *driveSensorMeta, reason string) {
	meta.Partial = true
	meta.Reason = reason
}

func mergeDriveSensorSamples(ctx context.Context, candidates []driveSensorCandidate, start, end time.Time, maxPoints, maxBytes int) ([]driveSensorSample, driveSensorMeta) {
	meta := newDriveSensorMeta(start, end)
	result := make([]driveSensorSample, 0)
	if start.IsZero() || !end.After(start) || end.After(time.Now()) {
		driveSensorPartial(&meta, "invalid_window")
		return result, meta
	}
	// Prefer the exact timestamp only for an identical event whose legacy copy lost sub-microseconds.
	byEvent := make(map[string]driveSensorSample, len(candidates))
	for _, c := range candidates {
		if ctx.Err() != nil {
			driveSensorPartial(&meta, "read_timeout")
			return result, meta
		}
		p := c.Sample
		at, err := time.Parse(time.RFC3339Nano, p.ObservedAt)
		if err != nil || at.Before(start) || at.After(end) {
			meta.RejectedCount++
			continue
		}
		if p.Source != "telemetry_mqtt" || p.TimeBasis != "collector_received_at" || p.Unit != driveSensorUnit(p.Field) || p.Unit == "" || c.EventID == "" {
			meta.RejectedCount++
			continue
		}
		if p.Quality != "observed" || p.Value == nil {
			p.Value = nil
			p.Quality = "invalid"
			if p.Reason != "invalid_time" {
				p.Reason = "invalid_value"
			}
		} else if _, ok := validDriveSensorValue(p.Field, *p.Value); !ok {
			p.Value = nil
			p.Quality = "invalid"
			p.Reason = "invalid_value"
		}
		if old, ok := byEvent[c.EventID]; ok {
			oldAt, _ := time.Parse(time.RFC3339Nano, old.ObservedAt)
			sameValue := old.Value != nil && p.Value != nil && *old.Value == *p.Value
			sameTime := at.Equal(oldAt) || ((p.Precision == "microsecond" || old.Precision == "microsecond") && at.Truncate(time.Microsecond).Equal(oldAt.Truncate(time.Microsecond)))
			if old.Field == p.Field && sameValue && sameTime {
				if p.Precision == "nanosecond" {
					byEvent[c.EventID] = p
				}
				continue
			}
			old.Value = nil
			old.Quality = "conflict"
			old.Reason = "conflicting_observations"
			byEvent[c.EventID] = old
			continue
		}
		byEvent[c.EventID] = p
	}
	type keyed struct {
		at time.Time
		p  driveSensorSample
	}
	groups := make(map[string]keyed, len(byEvent))
	for _, p := range byEvent {
		at, _ := time.Parse(time.RFC3339Nano, p.ObservedAt)
		key := p.Field + "/" + at.UTC().Format(time.RFC3339Nano)
		if old, ok := groups[key]; ok {
			if old.p.Quality == "observed" && p.Quality == "observed" && *old.p.Value == *p.Value {
				continue
			}
			p.Value = nil
			p.Quality = "conflict"
			p.Reason = "conflicting_observations"
		}
		groups[key] = keyed{at: at, p: p}
	}
	ordered := make([]keyed, 0, len(groups))
	for _, v := range groups {
		ordered = append(ordered, v)
	}
	sort.Slice(ordered, func(i, j int) bool {
		if ordered[i].at.Equal(ordered[j].at) {
			return ordered[i].p.Field < ordered[j].p.Field
		}
		return ordered[i].at.Before(ordered[j].at)
	})
	usedBytes := 2
	present := map[string]bool{}
	for _, v := range ordered {
		if ctx.Err() != nil {
			driveSensorPartial(&meta, "read_timeout")
			break
		}
		if len(result) >= maxPoints {
			driveSensorPartial(&meta, "sample_limit_exceeded")
			break
		}
		encoded, _ := json.Marshal(v.p)
		size := len(encoded) + 1
		if usedBytes+size > maxBytes {
			driveSensorPartial(&meta, "byte_limit_exceeded")
			break
		}
		usedBytes += size
		result = append(result, v.p)
		at := v.p.ObservedAt
		meta.CutoffAt = &at
		if v.p.Quality == "invalid" {
			meta.RejectedCount++
		}
		if v.p.Quality == "conflict" {
			meta.ConflictCount++
		}
		if v.p.Quality == "observed" {
			present[v.p.Field] = true
		}
	}
	meta.ReturnedCount = len(result)
	meta.MissingChannels = []string{}
	for _, field := range []string{"Soc", "PackVoltage", "PackCurrent"} {
		if !present[field] {
			meta.MissingChannels = append(meta.MissingChannels, field)
		}
	}
	if meta.Reason == nil {
		if meta.ConflictCount > 0 {
			driveSensorPartial(&meta, "conflicting_observations")
		} else if meta.RejectedCount > 0 {
			driveSensorPartial(&meta, "invalid_observations")
		} else if len(result) == 0 {
			meta.Reason = "no_recorded_sensor_samples"
		}
	}
	return result, meta
}

// Do not expose a timestamp whose other values may have fallen beyond the read cap.
func trimDriveSensorBoundary(candidates []driveSensorCandidate, next driveSensorSample) []driveSensorCandidate {
	boundary, err := time.Parse(time.RFC3339Nano, next.ObservedAt)
	if err != nil {
		return nil
	}
	boundary = boundary.UTC().Truncate(time.Microsecond)
	kept := candidates[:0]
	for _, candidate := range candidates {
		at, err := time.Parse(time.RFC3339Nano, candidate.Sample.ObservedAt)
		if err == nil && at.UTC().Truncate(time.Microsecond).Before(boundary) {
			kept = append(kept, candidate)
		}
	}
	return kept
}

// Compute the array budget from the actual non-sensor payload and wire metadata,
// including the largest metadata encoding possible after truncation.
func driveSensorArrayByteBudget(item map[string]any, meta driveSensorMeta) (int, int, error) {
	base := make(map[string]any, len(item))
	for key, value := range item {
		if key != "drive_sensor_samples" && key != "drive_sensor_samples_meta" {
			base[key] = value
		}
	}
	encoded, err := json.Marshal(base)
	if err != nil {
		return 0, 0, err
	}
	maximum := meta
	maximum.ReturnedCount = driveSensorMaxSamples
	maximum.RejectedCount = driveSensorMaxSamples
	maximum.ConflictCount = driveSensorMaxSamples
	maximum.Partial = false // "false" has one more byte than "true".
	maximum.Reason = "conflicting_observations"
	if reason, ok := meta.Reason.(string); ok && len(reason) > len("conflicting_observations") {
		maximum.Reason = reason
	}
	maximum.MissingChannels = []string{"Soc", "PackVoltage", "PackCurrent"}
	cutoff := "2000-01-01T00:00:00.123456789Z"
	maximum.CutoffAt = &cutoff
	metaJSON, err := json.Marshal(maximum)
	if err != nil {
		return 0, 0, err
	}
	keysBytes := len(`"drive_sensor_samples":`) + len(`,"drive_sensor_samples_meta":`)
	if len(base) > 0 {
		keysBytes++
	}
	return driveSensorMaxBytes - len(encoded) - keysBytes - len(metaJSON), len(encoded), nil
}

// If even an empty optional envelope cannot fit, use the existing no-lane
// compatibility path rather than enlarging or rewriting the original payload.
func omitDriveSensorEnvelopeIfTooLarge(item map[string]any, meta driveSensorMeta, baseBytes int) {
	if baseBytes > driveSensorMaxBytes {
		return
	}
	encoded, err := json.Marshal(meta)
	if err != nil {
		return
	}
	keysBytes := len(`"drive_sensor_samples":[],"drive_sensor_samples_meta":`)
	if len(item) > 2 {
		keysBytes++
	}
	if baseBytes+keysBytes+len(encoded) > driveSensorMaxBytes {
		delete(item, "drive_sensor_samples")
		delete(item, "drive_sensor_samples_meta")
	}
}

// Optional enrichment may add addresses after the sensor read. Trim only the
// validated sensor lane against that final baseline, without rewriting GPS.
func finalizeDriveSensorSamplesBudget(item map[string]any) {
	samples, ok := item["drive_sensor_samples"].([]driveSensorSample)
	if !ok {
		return
	}
	meta, ok := item["drive_sensor_samples_meta"].(driveSensorMeta)
	if !ok {
		return
	}
	byteBudget, baseBytes, err := driveSensorArrayByteBudget(item, meta)
	if err != nil {
		item["drive_sensor_samples"] = []driveSensorSample{}
		driveSensorPartial(&meta, "read_unavailable")
		for _, point := range samples {
			if point.Quality == "invalid" && meta.RejectedCount > 0 {
				meta.RejectedCount--
			}
		}
		meta.ReturnedCount, meta.ConflictCount, meta.CutoffAt = 0, 0, nil
		meta.MissingChannels = []string{"Soc", "PackVoltage", "PackCurrent"}
		item["drive_sensor_samples_meta"] = meta
		return
	}
	if len(samples) == 0 {
		omitDriveSensorEnvelopeIfTooLarge(item, meta, baseBytes)
		return
	}
	gpsCount := 0
	switch details := item["drive_details"].(type) {
	case []map[string]any:
		gpsCount = len(details)
	case []any:
		gpsCount = len(details)
	}
	pointBudget := driveSensorMaxSamples - gpsCount
	usedBytes, kept, reason := 2, 0, ""
	for _, point := range samples {
		if kept >= pointBudget {
			reason = "sample_limit_exceeded"
			break
		}
		encoded, _ := json.Marshal(point)
		size := len(encoded)
		if kept > 0 {
			size++
		}
		if usedBytes+size > byteBudget {
			reason = "byte_limit_exceeded"
			break
		}
		usedBytes += size
		kept++
	}
	if kept == len(samples) {
		return
	}
	// If the next field shares the cutoff instant, keep none of that instant.
	boundary, _ := time.Parse(time.RFC3339Nano, samples[kept].ObservedAt)
	for kept > 0 {
		previous, _ := time.Parse(time.RFC3339Nano, samples[kept-1].ObservedAt)
		if !previous.Equal(boundary) {
			break
		}
		kept--
	}
	// rejected_count also includes out-of-lane evidence rejected during the read.
	for _, point := range samples {
		if point.Quality == "invalid" && meta.RejectedCount > 0 {
			meta.RejectedCount--
		}
	}
	meta.ConflictCount, meta.ReturnedCount, meta.CutoffAt = 0, kept, nil
	present := map[string]bool{}
	for _, point := range samples[:kept] {
		if point.Quality == "invalid" {
			meta.RejectedCount++
		}
		if point.Quality == "conflict" {
			meta.ConflictCount++
		}
		if point.Quality == "observed" {
			present[point.Field] = true
		}
	}
	if kept > 0 {
		cutoff := samples[kept-1].ObservedAt
		meta.CutoffAt = &cutoff
	}
	meta.MissingChannels = []string{}
	for _, field := range []string{"Soc", "PackVoltage", "PackCurrent"} {
		if !present[field] {
			meta.MissingChannels = append(meta.MissingChannels, field)
		}
	}
	driveSensorPartial(&meta, reason)
	item["drive_sensor_samples"] = samples[:kept]
	item["drive_sensor_samples_meta"] = meta
	if kept == 0 {
		omitDriveSensorEnvelopeIfTooLarge(item, meta, baseBytes)
	}
}

// Optional evidence never changes route, drive quality, or the power/energy contract.
func (s *telemetryService) attachDriveSensorSamples(ctx context.Context, userID string, vehicleID int, session telemetrySession, item map[string]any) {
	end := time.Time{}
	if session.EndAt != nil {
		end = *session.EndAt
	}
	meta := newDriveSensorMeta(session.StartAt, end)
	item["drive_sensor_samples"] = []driveSensorSample{}
	defer func() { item["drive_sensor_samples_meta"] = meta }()
	if session.Source != "telemetry_mqtt" {
		meta.Reason = "unsupported_source"
		return
	}
	if end.IsZero() || !end.After(session.StartAt) || end.After(time.Now()) {
		driveSensorPartial(&meta, "invalid_window")
		return
	}
	if s == nil || s.store == nil || s.store.pool == nil {
		driveSensorPartial(&meta, "read_unavailable")
		return
	}
	readCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	fail := func() {
		if readCtx.Err() != nil {
			driveSensorPartial(&meta, "read_timeout")
		} else {
			driveSensorPartial(&meta, "read_unavailable")
		}
	}
	if readCtx.Err() != nil {
		fail()
		return
	}
	remainingPoints := driveSensorMaxSamples - len(session.Route)
	if remainingPoints <= 0 {
		driveSensorPartial(&meta, "sample_limit_exceeded")
		return
	}
	remainingBytes, _, err := driveSensorArrayByteBudget(item, meta)
	if err != nil {
		fail()
		return
	}
	if remainingBytes <= 0 {
		driveSensorPartial(&meta, "byte_limit_exceeded")
		return
	}
	tx, err := s.store.pool.BeginTx(readCtx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		fail()
		return
	}
	defer tx.Rollback(readCtx)
	var valid, overlap bool
	err = tx.QueryRow(readCtx, `SELECT EXISTS(SELECT 1 FROM jourvolt_telemetry_sessions WHERE id=$1 AND user_id=$2 AND vehicle_id=$3 AND kind='drive' AND source='telemetry_mqtt' AND quality_state<>'quarantined' AND started_at=$4 AND ended_at=$5),
EXISTS(SELECT 1 FROM jourvolt_telemetry_sessions WHERE id<>$1 AND user_id=$2 AND vehicle_id=$3 AND kind='drive' AND source='telemetry_mqtt' AND quality_state<>'quarantined' AND started_at<=$5 AND (ended_at IS NULL OR ended_at>=$4))`, session.ID, userID, vehicleID, session.StartAt, end).Scan(&valid, &overlap)
	if err != nil {
		fail()
		return
	}
	if !valid {
		driveSensorPartial(&meta, "session_changed")
		return
	}
	if overlap {
		driveSensorPartial(&meta, "overlapping_session")
		return
	}
	// One ordered, limited UNION shares the scan budget across new rows and legacy SOC.
	rows, err := tx.Query(readCtx, `SELECT event_id,observed_at_text,field_name,value,unit,source,time_basis,quality,reason,precision,origin FROM (
 SELECT event_id,observed_at,observed_at_text,field_name,value,unit,source,time_basis,quality,reason,'nanosecond' AS precision,'drive_sensor_observation' AS origin
 FROM jourvolt_drive_sensor_samples WHERE user_id=$1 AND vehicle_id=$2 AND source='telemetry_mqtt' AND observed_at>=$3 AND observed_at<=$4
 UNION ALL
 SELECT o.event_id,o.observed_at,to_char(o.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'Soc',o.soc_percent,'%',o.source,o.time_basis,'observed','','microsecond','soc_observation'
 FROM jourvolt_soc_observations o WHERE o.user_id=$1 AND o.vehicle_id=$2 AND o.source='telemetry_mqtt' AND o.time_basis='collector_received_at' AND o.observed_at>=$3 AND o.observed_at<=$4
 AND NOT EXISTS(SELECT 1 FROM jourvolt_drive_sensor_samples n WHERE n.user_id=o.user_id AND n.vehicle_id=o.vehicle_id AND n.event_id=o.event_id AND n.field_name='Soc' AND n.source=o.source AND n.observed_at=o.observed_at AND n.value=o.soc_percent)
) samples ORDER BY observed_at,field_name,event_id LIMIT $5`, userID, vehicleID, session.StartAt, end, remainingPoints+1)
	if err != nil {
		fail()
		return
	}
	candidates := make([]driveSensorCandidate, 0)
	scannedBytes := 0
	limitReason := ""
	for rows.Next() {
		var c driveSensorCandidate
		p := &c.Sample
		if err = rows.Scan(&c.EventID, &p.ObservedAt, &p.Field, &p.Value, &p.Unit, &p.Source, &p.TimeBasis, &p.Quality, &p.Reason, &p.Precision, &p.Origin); err != nil {
			break
		}
		if len(candidates) >= remainingPoints {
			limitReason = "sample_limit_exceeded"
			candidates = trimDriveSensorBoundary(candidates, *p)
			break
		}
		b, _ := json.Marshal(p)
		scannedBytes += len(b) + len(c.EventID) + 1
		if scannedBytes > remainingBytes {
			limitReason = "byte_limit_exceeded"
			candidates = trimDriveSensorBoundary(candidates, *p)
			break
		}
		candidates = append(candidates, c)
	}
	if err == nil {
		err = rows.Err()
	}
	rows.Close()
	if err != nil {
		fail()
		return
	}
	if err = tx.Commit(readCtx); err != nil {
		fail()
		return
	}
	samples, merged := mergeDriveSensorSamples(readCtx, candidates, session.StartAt, end, remainingPoints, remainingBytes)
	meta = merged
	if limitReason != "" {
		driveSensorPartial(&meta, limitReason)
	}
	item["drive_sensor_samples"] = samples
}
