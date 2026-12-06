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
