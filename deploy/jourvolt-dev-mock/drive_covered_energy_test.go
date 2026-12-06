package main

import (
	"math"
	"reflect"
	"testing"
	"time"
)

func TestDriveCoveredArchiveGapUsesPreviousSample(t *testing.T) {
	start := time.Date(2026, 11, 1, 1, 0, 0, 0, time.UTC)
	end := start.Add(100 * time.Second)
	var route []historyImportRoutePoint
	for _, sec := range []int{0, 10, 20, 60, 70, 80, 90, 100} {
		p := 24.0
		route = append(route, historyImportRoutePoint{Date: start.Add(time.Duration(sec) * time.Second).Format(time.RFC3339Nano), Power: &p})
	}
	session := telemetrySession{Kind: "drive", Source: "teslamate_archive", QualityState: "observed", StartAt: start, EndAt: &end, ArchiveRoute: route}
	item := map[string]any{"start_date": start.Format(time.RFC3339Nano), "end_date": end.Format(time.RFC3339Nano)}
	before := append([]historyImportRoutePoint(nil), route...)
	attachDrivePowerEnergyContractFromSession(item, session)
	contract, ok := item["energy_contract"].(map[string]any)
	if !ok {
		t.Fatalf("missing estimated contract: %#v", item)
	}
	covered, ok := contract["net_energy"].(map[string]any)
	if !ok || covered["source"] != "teslamate_archive" || covered["method"] != "drive_power_integral" || covered["measurement_point"] != "drive_power" || covered["unit"] != "kWh" || math.Abs(covered["coverage_ratio"].(float64)-.6) > 1e-9 || math.Abs(covered["covered_energy_kwh"].(float64)-.4) > 1e-9 || covered["gap_fill_method"] != "last_valid_sample" || covered["gap_fill_seconds"] != float64(40) || math.Abs(covered["value_kwh"].(float64)-.6667) > 1e-9 {
		t.Fatalf("bad estimated contract %+v", covered)
	}
	if !reflect.DeepEqual(before, route) {
		t.Fatal("route mutated")
	}
	for _, kind := range []string{"numeric", "revoked", "foreign", "bad_window", "quarantined"} {
		t.Run(kind, func(t *testing.T) {
			x := map[string]any{"start_date": item["start_date"], "end_date": item["end_date"]}
			s := session
			switch kind {
			case "numeric":
				x["energy_consumed_net"] = float64(0)
			case "revoked":
				x["energy_contract"] = map[string]any{"version": 1, "net_energy": map[string]any{"value_kwh": nil, "reason": "explicitly_revoked"}}
			case "foreign":
				s.Source = "other"
			case "bad_window":
				x["end_date"] = end.Add(time.Second).Format(time.RFC3339Nano)
			case "quarantined":
				s.QualityState = "quarantined"
			}
			attachDrivePowerEnergyContractFromSession(x, s)
			if x["covered_net_energy"] != nil {
				t.Fatalf("%s partial wrongly admitted: %+v", kind, x)
			}
			if kind != "revoked" && x["energy_contract"] != nil {
				t.Fatalf("%s estimated contract wrongly admitted: %+v", kind, x)
			}
			if kind == "revoked" && x["energy_contract"].(map[string]any)["net_energy"].(map[string]any)["reason"] != "explicitly_revoked" {
				t.Fatal("revocation was replaced")
			}
		})
	}
}

func TestDriveCoveredIntegrationKeepsStrictFullAndSignedZero(t *testing.T) {
	start := time.Date(2026, 11, 1, 1, 0, 0, 0, time.UTC)
	end := start.Add(100 * time.Second)
	for _, value := range []float64{0, -24, 24} {
		samples := powerSamples(start, []float64{0, 10, 20, 60, 70, 80, 90, 100}, value)
		full, ok := integrateDrivePower(start, end, samples)
		if ok {
			t.Fatalf("low coverage full=%+v", full)
		}
		partial, ok := integrateDrivePowerCovered(start, end, samples, drivePowerMaxGapSeconds)
		if !ok || math.Abs(partial.CoverageSeconds-60) > 1e-9 || math.Abs(partial.EnergyKwh-value*60/3600) > 1e-9 {
			t.Fatalf("bad partial value=%v result=%+v ok=%v", value, partial, ok)
		}
	}
	sparse := powerSamples(start, []float64{0, 40, 80}, 24)
	if p, ok := integrateDrivePowerCovered(start, end, sparse, drivePowerMaxGapSeconds); ok {
		t.Fatalf("zero valid intervals accepted: %+v", p)
	}
}

func TestDriveCoveredPackIntegralRetainsSignAndZero(t *testing.T) {
	start := time.Date(2026, 11, 1, 1, 0, 0, 0, time.UTC)
	end := start.Add(100 * time.Second)
	for _, value := range []float64{0, -24, 24} {
		var points []drivePackPoint
		for s := 0; s <= 60; s++ {
			v := value
			points = append(points, drivePackPoint{At: start.Add(time.Duration(s) * time.Second), PowerKW: &v})
		}
		if full, ok := drivePackIntegral(start, end, points, 1); ok {
			t.Fatalf("low coverage full=%+v", full)
		}
		got, ok := drivePackIntegralCovered(start, end, points, 1)
		if !ok || got.CoverageSeconds != 60 || math.Abs(got.EnergyKwh+value*60/3600) > 1e-9 {
			t.Fatalf("pack partial: %+v %t", got, ok)
		}
		session := telemetrySession{Source: "telemetry_mqtt", StartAt: start, EndAt: &end}
		item := map[string]any{"start_date": start.Format(time.RFC3339Nano), "end_date": end.Format(time.RFC3339Nano)}
		estimate := driveCoveredEnergy(item, session, got, "pack_power_integral", "battery_terminal")
		if estimate == nil || estimate["coverage_ratio"] != .6 {
			t.Fatalf("estimate=%+v", estimate)
		}
	}
}
