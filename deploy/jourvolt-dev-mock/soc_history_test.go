package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestSOCHistoryInputBounds(t *testing.T) {
	for _, tc := range []struct {
		query string
		days  int
		ok    bool
	}{
		{"", 7, true}, {"days=7", 7, true}, {"days=30", 30, true},
		{"days=0", 0, false}, {"days=31", 0, false}, {"days=7&days=30", 0, false}, {"days=07", 0, false}, {"extra=x", 0, false},
	} {
		query, err := url.ParseQuery(tc.query)
		if err != nil {
			t.Fatal(err)
		}
		got, ok := socHistoryDays(query)
		if got != tc.days || ok != tc.ok {
			t.Errorf("%q got %d/%t", tc.query, got, ok)
		}
	}
}

func TestSOCObservationValidation(t *testing.T) {
	now := time.Date(2026, 11, 28, 10, 0, 0, 123456000, time.UTC)
	for _, tc := range []struct {
		name  string
		value any
		valid bool
	}{
		{"zero", float64(0), true}, {"hundred", float64(100), true}, {"fraction", float64(39.5), true},
		{"negative", float64(-1), false}, {"over100", float64(101), false}, {"nan", math.NaN(), false}, {"nil", nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sample, ok := socObservationFromRecord(telemetryRecord{FieldName: "Soc", Value: tc.value, ObservedAt: now, EventID: "test-event", Source: "telemetry_mqtt"})
			if ok != tc.valid {
				t.Fatalf("valid=%t want %t", ok, tc.valid)
			}
			if ok && (sample.Source != "telemetry_mqtt" || sample.TimeBasis != "collector_received_at" || !sample.ObservedAt.Equal(now)) {
				t.Fatalf("sample=%+v", sample)
			}
		})
	}
	sample, ok := socObservationFromRecord(telemetryRecord{FieldName: "Soc", Value: float64(0), ObservedAt: now, EventID: "other", Source: "other"})
	if !ok || sample.TimeBasis != "unknown" {
		t.Fatalf("unknown source timing=%+v valid=%t", sample, ok)
	}
	if _, ok := socObservationFromRecord(telemetryRecord{FieldName: "Soc", Value: float64(42), ObservedAt: now}); ok {
		t.Fatal("missing event ID accepted")
	}
}

func TestSOCHistoryRouteDoesNotConsultProviderWithoutStore(t *testing.T) {
	a := &app{}
	for _, tc := range []struct {
		method, path string
		status       int
		code         string
	}{
		{http.MethodGet, "/api/v1/cars/7/soc-history?days=7", 503, "soc_history_unavailable"},
		{http.MethodGet, "/api/v1/cars/7/soc-history?days=31", 400, "soc_history_invalid_days"},
		{http.MethodGet, "/api/v1/cars/7/soc-history?days=7%25zz", 400, "soc_history_invalid_days"},
		{http.MethodPost, "/api/v1/cars/7/soc-history", 404, "not_found"},
		{http.MethodGet, "/api/v1/cars/7/soc-history/extra", 404, "not_found"},
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(tc.method, tc.path, nil)
		a.carResource(rec, req, "test-user", req.URL.Path)
		var result map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("%s: %v", tc.path, err)
		}
		if rec.Code != tc.status || result["error"] != tc.code {
			t.Errorf("%s: status=%d body=%v", tc.path, rec.Code, result)
		}
	}
}

func TestSOCMergeLegacyRoundingAndSameTimeConflict(t *testing.T) {
	at := time.Date(2026, 11, 28, 10, 15, 0, 123456000, time.UTC)
	raw := socHistoryCandidate{ObservedAt: at, Percent: 39.7, Source: "telemetry_mqtt", TimeBasis: "collector_received_at", Origin: "telemetry_observation", Precision: "reported_percent"}
	legacy := socHistoryCandidate{ObservedAt: at, Percent: 40, Source: "telemetry_mqtt", TimeBasis: "collector_received_at", Origin: "charge_session_point", Precision: "rounded_percent"}
	samples, conflicts := mergeSOCHistory([]socHistoryCandidate{raw, legacy})
	if len(samples) != 1 || conflicts != 0 || samples[0].Percent == nil || *samples[0].Percent != 39.7 || samples[0].Origin != "telemetry_and_charge_session" {
		t.Fatalf("compatible %+v conflicts %d", samples, conflicts)
	}
	legacy.Percent = 43
	later := raw
	later.ObservedAt = at.Add(20 * time.Minute)
	later.Percent = 45
	samples, conflicts = mergeSOCHistory([]socHistoryCandidate{raw, legacy, later})
	if len(samples) != 1 || conflicts != 1 || samples[0].Percent != nil || samples[0].Quality != "conflict" || samples[0].ObservedAt != at.Format(time.RFC3339Nano) {
		t.Fatalf("conflict %+v conflicts %d", samples, conflicts)
	}
}

func TestDecodeChargeSOCPointsRejectsBadPointsWithoutInventingTimes(t *testing.T) {
	start := time.Date(2026, 11, 28, 10, 0, 0, 0, time.UTC)
	end := start.Add(time.Hour)
	raw := []byte(`[{"ObservedAt":"2026-11-28T10:10:00Z","BatteryLevel":0},{"ObservedAt":"bad","BatteryLevel":50},{"ObservedAt":"2026-11-28T10:20:00Z","ChargerPower":7},{"ObservedAt":"2026-11-28T10:30:00Z","BatteryLevel":101},{"BatteryLevel":25}]`)
	points, rejected, total, err := decodeChargeSOCPoints(context.Background(), raw, start, &end, start, end)
	if err != nil || total != 5 || rejected != 3 || len(points) != 1 || points[0].Percent != 0 || points[0].Precision != "rounded_percent" {
		t.Fatalf("points=%+v rejected=%d total=%d err=%v", points, rejected, total, err)
	}
}

func TestPublicSOCSourceDoesNotInventCollectorProvenance(t *testing.T) {
	for _, tc := range []struct{ source, basis, wantSource, wantBasis string }{
		{"telemetry_mqtt", "collector_received_at", "telemetry_mqtt", "collector_received_at"},
		{"telemetry_mqtt", "unknown", "telemetry_mqtt", "unknown"},
		{"some_other_source", "collector_received_at", "unknown", "unknown"},
	} {
		source, basis := publicSOCSource(tc.source, tc.basis)
		if source != tc.wantSource || basis != tc.wantBasis {
			t.Errorf("%q/%q => %q/%q", tc.source, tc.basis, source, basis)
		}
	}
}

func TestDecodeChargeSOCPointsRejectsOversizedPointCount(t *testing.T) {
	start := time.Date(2026, 11, 28, 10, 0, 0, 0, time.UTC)
	end := start.Add(time.Hour)
	raw := []byte("[" + strings.Repeat("{},", maxSOCChargePoints) + "{}]")
	_, _, _, err := decodeChargeSOCPoints(context.Background(), raw, start, &end, start, end)
	if !errors.Is(err, errSOCHistoryOverLimit) {
		t.Fatalf("over-limit error=%v", err)
	}
}

func TestSOCMergePreservesUnrelatedHourWhenOneHourConflicts(t *testing.T) {
	base := time.Date(2026, 11, 28, 10, 10, 0, 0, time.UTC)
	item := func(at time.Time, value float64) socHistoryCandidate {
		return socHistoryCandidate{ObservedAt: at, Percent: value, Source: "telemetry_mqtt", TimeBasis: "collector_received_at", Origin: "telemetry_observation", Precision: "reported_percent"}
	}
	data, conflicts := mergeSOCHistory([]socHistoryCandidate{item(base, 30), item(base, 31), item(base.Add(time.Hour), 0)})
	if len(data) != 2 || conflicts != 1 || data[0].Percent != nil || data[1].Percent == nil || *data[1].Percent != 0 {
		t.Fatalf("data=%+v conflicts=%d", data, conflicts)
	}
}
