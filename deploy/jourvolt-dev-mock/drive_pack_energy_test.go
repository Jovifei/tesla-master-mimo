package main

import (
	"encoding/json"
	"math"
	"reflect"
	"testing"
	"time"
)

func packTestFloat(v float64) *float64 { return &v }
func packTestInt(v int) *int           { return &v }
func packTestStart() time.Time         { return time.Now().UTC().Add(-2 * time.Hour).Truncate(time.Second) }
func packTestCharge(sign float64) telemetrySession {
	start := packTestStart()
	end := start.Add(600 * time.Second)
	session := telemetrySession{Kind: "charge", Source: "telemetry_mqtt", QualityState: "observed", StartAt: start, EndAt: &end}
	for sec := 0; sec <= 600; sec++ {
		at := start.Add(time.Duration(sec) * time.Second)
		vAt := at.Add(50 * time.Millisecond)
		if sec == 600 {
			vAt = at.Add(-50 * time.Millisecond)
		}
		session.ChargePoints = append(session.ChargePoints,
			telemetryChargePoint{ObservedAt: vAt, PackVoltage: packTestFloat(400), SampleField: "PackVoltage", SampleUnit: "V", SampleSource: "telemetry_mqtt", SampleTimeBasis: "collector_received_at"},
			telemetryChargePoint{ObservedAt: at, PackCurrent: packTestFloat(sign * 60), SampleField: "PackCurrent", SampleUnit: "A", SampleSource: "telemetry_mqtt", SampleTimeBasis: "collector_received_at"})
		if sec%10 == 0 {
			session.ChargePoints = append(session.ChargePoints, telemetryChargePoint{ObservedAt: at, BatteryCounter: packTestFloat(100 + 24*float64(sec)/3600)})
		}
	}
	session.ChargePoints = append(session.ChargePoints, telemetryChargePoint{ObservedAt: start, BatteryLevel: packTestInt(20)}, telemetryChargePoint{ObservedAt: end, BatteryLevel: packTestInt(26)})
	return session
}
func packTestSensor(field string, at time.Time, value *float64, quality string) driveSensorSample {
	return driveSensorSample{ObservedAt: at.Format(time.RFC3339Nano), Field: field, Value: value, Unit: driveSensorUnit(field), Source: "telemetry_mqtt", TimeBasis: "collector_received_at", Quality: quality}
}

func TestPackCalibrationRecognizesEitherCurrentPolarity(t *testing.T) {
	for _, sign := range []float64{1, -1} {
		session := packTestCharge(sign)
		before, _ := json.Marshal(session)
		cal, ok := drivePackCalibrationFromCharge(session)
		if !ok {
			t.Fatalf("sign %v calibration rejected: %+v", sign, cal)
		}
		if cal.ChargeSign != sign || cal.SampleCount < 20 || cal.AgreementRatio < 0.98 || cal.CounterKwh < 1 || cal.CoverageSeconds < 60 || cal.IntegralRatio < 0.75 || cal.IntegralRatio > 1.25 {
			t.Fatalf("bad calibration sign %v: %+v", sign, cal)
		}
		after, _ := json.Marshal(session)
		if string(before) != string(after) {
			t.Fatal("calibration mutated source charge")
		}
	}
}

func TestPackCalibrationRejectsUnsupportedEvidence(t *testing.T) {
	for _, kind := range []string{"magnitude", "counter_reset", "few_samples", "conflict", "no_soc_increase", "wrong_unit", "unknown_source"} {
		t.Run(kind, func(t *testing.T) {
			c := packTestCharge(1)
			switch kind {
			case "magnitude":
				for i := range c.ChargePoints {
					if c.ChargePoints[i].PackVoltage != nil {
						c.ChargePoints[i].PackVoltage = packTestFloat(100)
					}
				}
			case "counter_reset":
				for i := range c.ChargePoints {
					if c.ChargePoints[i].BatteryCounter != nil && c.ChargePoints[i].ObservedAt.After(c.StartAt.Add(300*time.Second)) {
						c.ChargePoints[i].BatteryCounter = packTestFloat(0)
						break
					}
				}
			case "few_samples":
				kept := make([]telemetryChargePoint, 0)
				for _, p := range c.ChargePoints {
					if p.SampleField == "" || p.ObservedAt.Sub(c.StartAt) <= 10*time.Second {
						kept = append(kept, p)
					}
				}
				c.ChargePoints = kept
			case "conflict":
				for i := range c.ChargePoints {
					if c.ChargePoints[i].SampleField == "PackCurrent" {
						c.ChargePoints[i].SampleConflict = true
					}
				}
			case "no_soc_increase":
				for i := range c.ChargePoints {
					if c.ChargePoints[i].BatteryLevel != nil {
						c.ChargePoints[i].BatteryLevel = packTestInt(20)
					}
				}
			case "wrong_unit":
				for i := range c.ChargePoints {
					if c.ChargePoints[i].SampleField == "PackVoltage" {
						c.ChargePoints[i].SampleUnit = "kV"
					}
				}
			case "unknown_source":
				c.Source = "teslamate_archive"
			}
			if cal, ok := drivePackCalibrationFromCharge(c); ok {
				t.Fatalf("unsafe %s accepted: %+v", kind, cal)
			}
		})
	}
}

func TestPackPowerPairingRejectsSkewAndInvalidNearestBarrier(t *testing.T) {
	start := packTestStart()
	v := 400.0
	a := 60.0
	bad := math.NaN()
	samples := []driveSensorSample{
		packTestSensor("PackVoltage", start, &v, "observed"),
		packTestSensor("PackCurrent", start.Add(3*time.Second), &a, "observed"),
		packTestSensor("PackVoltage", start.Add(4*time.Second), &bad, "invalid"),
		packTestSensor("PackVoltage", start.Add(6*time.Second), &v, "observed"),
		packTestSensor("PackCurrent", start.Add(4100*time.Millisecond), &a, "observed"),
		packTestSensor("PackCurrent", start.Add(6050*time.Millisecond), &a, "observed"),
	}
	copyBefore := append([]driveSensorSample(nil), samples...)
	points := drivePackPowerSamples(samples)
	if len(points) != 3 || points[0].PowerKW != nil || points[1].PowerKW != nil || points[2].PowerKW == nil || math.Abs(*points[2].PowerKW-24) > 1e-9 {
		t.Fatalf("bad skew/barrier pairing: %+v", points)
	}
	if !reflect.DeepEqual(copyBefore, samples) {
		t.Fatal("sensor samples mutated")
	}
}

func TestPackIntegralRetainsConsumptionRegenZeroAndRejectsGaps(t *testing.T) {
	start := packTestStart()
	end := start.Add(100 * time.Second)
	makePoints := func(power float64, step int) []drivePackPoint {
		var p []drivePackPoint
		for s := 0; s <= 100; s += step {
			p = append(p, drivePackPoint{At: start.Add(time.Duration(s) * time.Second), PowerKW: packTestFloat(power)})
		}
		return p
	}
	for _, tc := range []struct {
		name            string
		raw, sign, want float64
	}{{"consume", -24, 1, 24 * 100.0 / 3600}, {"regen", 24, 1, -24 * 100.0 / 3600}, {"zero", 0, 1, 0}, {"inverse_polarity", 24, -1, 24 * 100.0 / 3600}} {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := drivePackIntegral(start, end, makePoints(tc.raw, 1), tc.sign)
			if !ok || math.Abs(got.EnergyKwh-tc.want) > 1e-9 || got.CoverageSeconds != 100 {
				t.Fatalf("got %+v ok=%v want=%v", got, ok, tc.want)
			}
		})
	}
	if got, ok := drivePackIntegral(start, end, makePoints(-24, 6), 1); ok {
		t.Fatalf("6s gaps accepted: %+v", got)
	}
	if got, ok := drivePackIntegral(start, end, makePoints(-24, 1)[:80], 1); ok {
		t.Fatalf("79%% coverage accepted: %+v", got)
	}
}

func TestPackCandidateNeverOverridesExplicitEnergyOrRevocation(t *testing.T) {
	start := packTestStart()
	end := start.Add(time.Minute)
	s := telemetrySession{Kind: "drive", Source: "telemetry_mqtt", QualityState: "observed", StartAt: start, EndAt: &end}
	unknown := func() map[string]any {
		return map[string]any{"energy_contract": map[string]any{"version": 1, "net_energy": map[string]any{"value_kwh": nil, "unit": "kWh", "source": "telemetry_mqtt", "quality": "unknown", "reason": "no_verified_driving_net_energy"}}}
	}
	if !drivePackCandidate(unknown(), s) {
		t.Fatal("default missing net energy rejected")
	}
	for _, mutation := range []func(map[string]any){
		func(x map[string]any) {
			x["energy_contract"].(map[string]any)["net_energy"].(map[string]any)["reason"] = "explicitly_revoked"
		},
		func(x map[string]any) {
			x["energy_contract"].(map[string]any)["net_energy"].(map[string]any)["value_kwh"] = float64(0)
		},
		func(x map[string]any) {
			x["energy_contract"].(map[string]any)["net_energy"].(map[string]any)["quality"] = "reported"
		},
		func(x map[string]any) {
			x["energy_contract"].(map[string]any)["net_energy"].(map[string]any)["revoked"] = true
		},
		func(x map[string]any) { x["energy_contract"].(map[string]any)["version"] = 2 },
	} {
		x := unknown()
		mutation(x)
		if drivePackCandidate(x, s) {
			t.Fatalf("explicit or unsupported contract accepted: %+v", x)
		}
	}
}

func TestPackCurveBoundedAndKeepsOriginalRouteAndGaps(t *testing.T) {
	start := packTestStart()
	route := make([]telemetryRoutePoint, 2000)
	points := make([]drivePackPoint, 2000)
	for i := range route {
		at := start.Add(time.Duration(i) * time.Second)
		route[i] = telemetryRoutePoint{ObservedAt: at, Latitude: 1, Longitude: 2}
		points[i] = drivePackPoint{At: at, VoltageAt: at.Add(50 * time.Millisecond), PowerKW: packTestFloat(-24)}
	}
	points[0].PowerKW = nil
	beforeRoute, _ := json.Marshal(route)
	beforePoints, _ := json.Marshal(points)
	got := drivePackCurveSamples(route, points, drivePackCalibration{ChargeSign: 1})
	if len(got) > 600 || len(got) == 0 || got[0]["power_kw"] != nil || got[0]["date"] != start.Format(time.RFC3339Nano) {
		t.Fatalf("curve count=%d first=%+v", len(got), got[0])
	}
	if got[len(got)-1]["date"] != route[len(route)-1].ObservedAt.Format(time.RFC3339Nano) {
		t.Fatal("route end omitted")
	}
	if got[1]["power_kw"] != float64(24) {
		t.Fatalf("wrong signed power %+v", got[1])
	}
	afterRoute, _ := json.Marshal(route)
	afterPoints, _ := json.Marshal(points)
	if string(beforeRoute) != string(afterRoute) || string(beforePoints) != string(afterPoints) {
		t.Fatal("curve mutated original input")
	}
}

func TestPackPairSkewBoundaryAndConflictingDuplicate(t *testing.T) {
	start := packTestStart()
	voltage, current := 400.0, 60.0
	points := drivePackPowerSamples([]driveSensorSample{
		packTestSensor("PackVoltage", start, &voltage, "observed"),
		packTestSensor("PackCurrent", start.Add(2*time.Second), &current, "observed"),
		packTestSensor("PackCurrent", start.Add(2001*time.Millisecond), &current, "observed"),
	})
	if len(points) != 2 || points[0].PowerKW == nil || points[1].PowerKW != nil {
		t.Fatalf("2s/2.001s pairing boundary: %+v", points)
	}
	other := 401.0
	points = drivePackPowerSamples([]driveSensorSample{
		packTestSensor("PackVoltage", start, &voltage, "observed"),
		packTestSensor("PackVoltage", start, &other, "observed"),
		packTestSensor("PackCurrent", start.Add(50*time.Millisecond), &current, "observed"),
	})
	if len(points) != 1 || points[0].PowerKW != nil {
		t.Fatalf("conflicting voltage paired: %+v", points)
	}
}

func TestPackCurveKeepsUnknownNearestPointAndNeverCarriesForward(t *testing.T) {
	start := packTestStart()
	valid := 24.0
	points := []drivePackPoint{{At: start, VoltageAt: start, PowerKW: &valid}, {At: start.Add(time.Second)}, {At: start.Add(5 * time.Second), VoltageAt: start.Add(5 * time.Second), PowerKW: &valid}}
	route := []telemetryRoutePoint{{ObservedAt: start.Add(900 * time.Millisecond)}, {ObservedAt: start.Add(3*time.Second + time.Millisecond)}, {ObservedAt: start.Add(8 * time.Second)}}
	result := drivePackCurveSamples(route, points, drivePackCalibration{ChargeSign: 1})
	if len(result) != 3 || result[0]["power_kw"] != nil || result[1]["power_kw"] == nil || result[2]["power_kw"] != nil {
		t.Fatalf("route points guessed across unknown or >2s gap: %+v", result)
	}
}
