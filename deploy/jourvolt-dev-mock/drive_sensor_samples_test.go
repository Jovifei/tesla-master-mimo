package main

import (
	"context"
	"math"
	"testing"
	"time"
)

func TestDriveSensorRecordValidationAndOriginalTime(t *testing.T) {
	at := time.Date(2026, 11, 28, 1, 2, 3, 123456789, time.UTC)
	for _, tc := range []struct {
		field   string
		value   any
		quality string
	}{
		{"Soc", float64(0), "observed"}, {"PackVoltage", float64(0), "observed"}, {"PackCurrent", -31.5, "observed"},
		{"Soc", 101.0, "invalid"}, {"PackVoltage", -1.0, "invalid"}, {"PackCurrent", math.Inf(1), "invalid"},
		{"PackVoltage", 1500.0, "observed"}, {"PackVoltage", 1500.1, "invalid"},
		{"PackCurrent", -3000.0, "observed"}, {"PackCurrent", 3000.0, "observed"}, {"PackCurrent", -3000.1, "invalid"}, {"PackCurrent", 3000.1, "invalid"},
		{"PackCurrent", map[string]any{"invalid": true}, "invalid"},
	} {
		r := telemetryRecord{EventID: "event", FieldName: tc.field, Value: tc.value, ObservedAt: at, Source: "telemetry_mqtt"}
		p, ok := driveSensorSampleFromRecord(r)
		if !ok || p.Quality != tc.quality || p.ObservedAt != at.Format(time.RFC3339Nano) || p.Precision != "nanosecond" {
			t.Fatalf("%s %+v %v", tc.field, p, ok)
		}
		if tc.quality == "invalid" && p.Value != nil {
			t.Fatal("invalid sample retained a number")
		}
	}
	for _, r := range []telemetryRecord{
		{EventID: "x", FieldName: "Speed", ObservedAt: at, Source: "telemetry_mqtt"},
		{EventID: "x", FieldName: "Soc", ObservedAt: at, Source: "fleet"},
		{EventID: "x", FieldName: "Soc", Source: "telemetry_mqtt"},
	} {
		if _, ok := driveSensorSampleFromRecord(r); ok {
			t.Fatalf("accepted unsupported identity %+v", r)
		}
	}
}

func TestDriveSensorMergeConflictWindowAndSharedBudget(t *testing.T) {
	start := time.Date(2026, 11, 28, 1, 0, 0, 0, time.UTC)
	end := start.Add(998 * time.Second)
	sample := func(id, field string, offset time.Duration, value float64) driveSensorCandidate {
		p, _ := driveSensorSampleFromRecord(telemetryRecord{EventID: id, FieldName: field, Value: value, ObservedAt: start.Add(offset), Source: "telemetry_mqtt"})
		return driveSensorCandidate{EventID: id, Sample: p}
	}
	rows := []driveSensorCandidate{sample("soc", "Soc", time.Second, 0), sample("a", "PackCurrent", 2*time.Second, -5), sample("b", "PackCurrent", 2*time.Second, 6), sample("v", "PackVoltage", 2*time.Second, 360), sample("outside", "Soc", 999*time.Second, 40)}
	// A legacy copy of the same SOC event must not manufacture another point or false conflict.
	legacy := rows[0]
	legacy.Sample.Precision = "microsecond"
	legacy.Sample.Origin = "soc_observation"
	rows = append(rows, legacy)
	got, meta := mergeDriveSensorSamples(context.Background(), rows, start, end, 20000, 5<<20)
	if len(got) != 3 || meta.ConflictCount != 1 || meta.RejectedCount != 1 || !meta.Partial {
		t.Fatalf("samples=%+v meta=%+v", got, meta)
	}
	for _, p := range got {
		if p.Field == "PackCurrent" && (p.Quality != "conflict" || p.Value != nil) {
			t.Fatalf("conflict lost %+v", p)
		}
	}
	got, meta = mergeDriveSensorSamples(context.Background(), rows[:4], start, end, 1, 5<<20)
	if len(got) != 1 || !meta.Partial || meta.Reason != "sample_limit_exceeded" || meta.CutoffAt == nil {
		t.Fatalf("point bound %+v %+v", got, meta)
	}
	got, meta = mergeDriveSensorSamples(context.Background(), rows[:1], start, end, 20000, 1)
	if len(got) != 0 || !meta.Partial || meta.Reason != "byte_limit_exceeded" {
		t.Fatalf("byte bound %+v %+v", got, meta)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	got, meta = mergeDriveSensorSamples(ctx, rows, start, end, 20000, 5<<20)
	if len(got) != 0 || !meta.Partial || meta.Reason != "read_timeout" {
		t.Fatalf("cancel %+v %+v", got, meta)
	}
}

func TestDriveSensorSameMicrosecondDistinctOriginalTimes(t *testing.T) {
	start := time.Date(2026, 11, 28, 1, 0, 0, 0, time.UTC)
	end := start.Add(time.Second)
	var rows []driveSensorCandidate
	for i, n := range []int64{123456100, 123456900} {
		p, _ := driveSensorSampleFromRecord(telemetryRecord{EventID: string(rune('a' + i)), FieldName: "Soc", Value: float64(i), ObservedAt: start.Add(time.Duration(n)), Source: "telemetry_mqtt"})
		rows = append(rows, driveSensorCandidate{EventID: string(rune('a' + i)), Sample: p})
	}
	got, meta := mergeDriveSensorSamples(context.Background(), rows, start, end, 20000, 5<<20)
	if len(got) != 2 || meta.ConflictCount != 0 {
		t.Fatalf("sub-microsecond points merged %+v %+v", got, meta)
	}
}

func TestDriveSensorReadBoundaryCannotChooseHalfAConflict(t *testing.T) {
	start := time.Date(2026, 11, 28, 1, 0, 0, 0, time.UTC)
	makePoint := func(offset time.Duration, value float64) driveSensorCandidate {
		p, _ := driveSensorSampleFromRecord(telemetryRecord{EventID: "id", FieldName: "PackCurrent", Value: value, ObservedAt: start.Add(offset), Source: "telemetry_mqtt"})
		return driveSensorCandidate{EventID: "id", Sample: p}
	}
	rows := []driveSensorCandidate{makePoint(time.Second, 4), makePoint(2*time.Second+123456100, 5)}
	next := makePoint(2*time.Second+123456900, 6)
	got := trimDriveSensorBoundary(rows, next.Sample)
	if len(got) != 1 || got[0].Sample.ObservedAt != start.Add(time.Second).Format(time.RFC3339Nano) {
		t.Fatalf("partial timestamp escaped boundary: %+v", got)
	}
}
