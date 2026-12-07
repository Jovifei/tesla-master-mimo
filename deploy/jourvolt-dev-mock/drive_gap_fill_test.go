package main

import (
	"math"
	"testing"
	"time"
)

func TestDriveCarryForwardGapsAndNewZero(t *testing.T) {
	start := time.Date(2026, 12, 5, 0, 0, 0, 0, time.UTC)
	six, zero, nine := 6.0, 0.0, 9.0
	points := []drivePowerSample{
		{At: start, PowerKW: &six},
		{At: start.Add(time.Minute), PowerKW: nil},
		{At: start.Add(2 * time.Minute), PowerKW: &zero},
		{At: start.Add(3 * time.Minute), PowerKW: nil},
		{At: start.Add(4 * time.Minute), PowerKW: &nine},
	}
	got, ok := integrateDrivePowerWithGapFill(start, start.Add(5*time.Minute), points, 5)
	if !ok || math.Abs(got.EnergyKwh-0.35) > 1e-9 || got.CoverageSeconds != 0 || got.GapFillSeconds != 300 {
		t.Fatalf("unexpected held integral: %#v ok=%v", got, ok)
	}
}

func TestDriveCarryForwardDoesNotFillBeforeFirstSample(t *testing.T) {
	start := time.Date(2026, 12, 5, 0, 0, 0, 0, time.UTC)
	six := 6.0
	points := []drivePowerSample{{At: start.Add(time.Second), PowerKW: &six}}
	got, ok := integrateDrivePowerWithGapFill(start, start.Add(61*time.Second), points, 5)
	if !ok || got.GapFillSeconds != 60 || got.CoverageSeconds != 0 || math.Abs(got.EnergyKwh-.1) > 1e-9 || !got.ObservedStartAt.Equal(start.Add(time.Second)) {
		t.Fatalf("unexpected first-sample boundary: %#v ok=%v", got, ok)
	}
}

func TestDriveCarryForwardKeepsObservedIntegralsSeparate(t *testing.T) {
	start := time.Date(2026, 12, 5, 0, 0, 0, 0, time.UTC)
	six, twelve := 6.0, 12.0
	points := []drivePowerSample{{At: start, PowerKW: &six}, {At: start.Add(5 * time.Second), PowerKW: &twelve}, {At: start.Add(65 * time.Second), PowerKW: &six}}
	got, ok := integrateDrivePowerWithGapFill(start, start.Add(65*time.Second), points, 5)
	if !ok || got.CoverageSeconds != 5 || got.GapFillSeconds != 60 || math.Abs(got.CoveredEnergyKwh-.0125) > 1e-9 || math.Abs(got.EnergyKwh-.2125) > 1e-9 {
		t.Fatalf("unexpected integral: %#v ok=%v", got, ok)
	}
}

func TestDriveCarryForwardRejectsUnplacedAndConflictingSamples(t *testing.T) {
	start := time.Date(2026, 12, 5, 0, 0, 0, 0, time.UTC)
	a, b := 6.0, 9.0
	for _, samples := range [][]drivePowerSample{
		{{At: start, PowerKW: &a}, {At: time.Time{}, PowerKW: nil}},
		{{At: start, PowerKW: &a}, {At: start.Add(time.Second), PowerKW: &a}, {At: start.Add(time.Second), PowerKW: &b}},
	} {
		if result, ok := integrateDrivePowerWithGapFill(start, start.Add(time.Minute), samples, 5); ok {
			t.Fatalf("ambiguous observation admitted: %#v", result)
		}
	}
}

func TestPackDuplicateConflictsNeverBecomeFillableGaps(t *testing.T) {
	start := time.Date(2026, 12, 5, 0, 0, 0, 0, time.UTC)
	six, nine := 6.0, 9.0
	for _, field := range []string{"PackCurrent", "PackVoltage"} {
		t.Run(field, func(t *testing.T) {
			sample := driveSensorSample{ObservedAt: start.Format(time.RFC3339Nano), Field: field, Value: &six, Unit: driveSensorUnit(field), Source: "telemetry_mqtt", TimeBasis: "collector_received_at", Quality: "observed"}
			different := sample
			different.Value = &nine
			if !drivePackObservationsHaveConflict([]driveSensorSample{sample, different}) {
				t.Fatal("contradictory duplicate admitted")
			}
			if drivePackObservationsHaveConflict([]driveSensorSample{sample, sample}) {
				t.Fatal("identical duplicate rejected")
			}
			missing := sample
			missing.Value = nil
			missing.Quality = "invalid"
			if drivePackObservationsHaveConflict([]driveSensorSample{sample, {ObservedAt: start.Add(time.Second).Format(time.RFC3339Nano), Field: field, Unit: driveSensorUnit(field), Source: "telemetry_mqtt", TimeBasis: "collector_received_at", Quality: "invalid"}}) {
				t.Fatal("ordinary missing value rejected")
			}
			if !drivePackObservationsHaveConflict([]driveSensorSample{sample, missing}) {
				t.Fatal("contradictory duplicate missing value admitted")
			}
		})
	}
}

func TestDriveCarryContractKeepsFractionalSeconds(t *testing.T) {
	start := time.Date(2026, 12, 5, 0, 0, 0, 0, time.UTC)
	end := start.Add(1000000400 * time.Nanosecond)
	power := 6.0
	points := []drivePowerSample{{At: start, PowerKW: &power}, {At: start.Add(500000333 * time.Nanosecond), PowerKW: &power}}
	integral, ok := integrateDrivePowerWithGapFill(start, end, points, 5)
	if !ok {
		t.Fatal("fractional sample rejected")
	}
	session := telemetrySession{Source: "teslamate_archive", StartAt: start, EndAt: &end}
	item := map[string]any{"start_date": start.Format(time.RFC3339Nano), "end_date": end.Format(time.RFC3339Nano)}
	net := drivePowerEnergyContract(item, session, integral)["net_energy"].(map[string]any)
	observed := net["coverage_seconds"].(float64)
	filled := net["gap_fill_seconds"].(float64)
	if observed != integral.CoverageSeconds || filled != integral.GapFillSeconds || observed+filled > integral.WindowSeconds+1e-9 {
		t.Fatalf("inconsistent fractional duration: %#v", net)
	}
}

func TestExtendedPackCalibrationWindowAndMarker(t *testing.T) {
	start := time.Date(2026, 12, 5, 0, 0, 0, 0, time.UTC)
	end := start.Add(time.Hour)
	session := telemetrySession{StartAt: start, EndAt: &end}
	item := map[string]any{"start_date": start.Format(time.RFC3339Nano), "end_date": end.Format(time.RFC3339Nano)}
	integral := drivePowerIntegral{EnergyKwh: 3, CoverageSeconds: 3000, WindowSeconds: 3600, GapFillSeconds: 600, ObservedStartAt: start}
	cal := drivePackCalibration{Start: start.Add(-52 * time.Hour), End: start.Add(-51 * time.Hour), ChargeSign: 1, extended: true}
	contract := drivePackContract(item, session, integral, cal)
	if contract == nil || contract["net_energy"].(map[string]any)["activity_evidence"] != "same_vehicle_historical_calibration" {
		t.Fatal("eligible historical calibration missing")
	}
	cal.End = start.Add(-72*time.Hour - time.Second)
	if drivePackContract(item, session, integral, cal) != nil {
		t.Fatal("calibration beyond 72 hours admitted")
	}
	cal.End = start.Add(time.Second)
	if drivePackContract(item, session, integral, cal) != nil {
		t.Fatal("future calibration admitted")
	}
	cal.End = start.Add(-51 * time.Hour)
	integral.GapFillSeconds = 0
	if drivePackContract(item, session, integral, cal) != nil {
		t.Fatal("extended calibration without gap fill admitted")
	}
}
