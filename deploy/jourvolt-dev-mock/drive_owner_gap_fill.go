package main

import (
	"math"
	"sort"
	"time"
)

func integrateDrivePowerWithGapFill(start, end time.Time, samples []drivePowerSample, maxGapSeconds float64) (drivePowerIntegral, bool) {
	start, end = start.UTC(), end.UTC()
	if start.IsZero() || !end.After(start) || maxGapSeconds <= 0 {
		return drivePowerIntegral{}, false
	}
	type grouped struct {
		at    time.Time
		power *float64
	}
	groups := make(map[int64]grouped, len(samples))
	for _, sample := range samples {
		if sample.At.IsZero() {
			return drivePowerIntegral{}, false
		}
		at := sample.At.UTC()
		if at.Before(start) || at.After(end) {
			continue
		}
		value := sample.PowerKW
		if value != nil && (math.IsNaN(*value) || math.IsInf(*value, 0)) {
			value = nil
		}
		key := at.UnixNano()
		old, exists := groups[key]
		if exists && (old.power == nil || value == nil || *old.power != *value) {
			return drivePowerIntegral{}, false
		} else {
			groups[key] = grouped{at: at, power: value}
		}
	}
	points := make([]grouped, 0, len(groups))
	for _, point := range groups {
		points = append(points, point)
	}
	sort.Slice(points, func(i, j int) bool { return points[i].at.Before(points[j].at) })
	result := drivePowerIntegral{WindowSeconds: end.Sub(start).Seconds()}
	var held *float64
	for i, point := range points {
		if point.power != nil {
			held = point.power
			if result.ObservedStartAt.IsZero() {
				result.ObservedStartAt = point.at
			}
		}
		if held == nil {
			continue
		}
		until := end
		if i+1 < len(points) {
			until = points[i+1].at
		}
		seconds := until.Sub(point.at).Seconds()
		if seconds <= 0 {
			continue
		}
		if i+1 < len(points) && point.power != nil && points[i+1].power != nil && seconds <= maxGapSeconds {
			energy := (*point.power/2 + *points[i+1].power/2) * seconds / 3600
			result.CoveredEnergyKwh += energy
			result.CoverageSeconds += seconds
		} else {
			result.EnergyKwh += *held * seconds / 3600
			result.GapFillSeconds += seconds
		}
	}
	result.EnergyKwh += result.CoveredEnergyKwh
	result.Complete = result.CoverageSeconds >= result.WindowSeconds-1e-6
	if result.CoverageSeconds+result.GapFillSeconds <= 0 || math.IsNaN(result.EnergyKwh) || math.IsInf(result.EnergyKwh, 0) || math.Abs(result.EnergyKwh) > drivePowerMaxEnergyKwh {
		return drivePowerIntegral{}, false
	}
	return result, true
}

func drivePackObservationsHaveConflict(samples []driveSensorSample) bool {
	values := make(map[string]*float64, len(samples))
	for _, sample := range samples {
		if sample.Field != "PackCurrent" && sample.Field != "PackVoltage" {
			continue
		}
		if sample.Quality == "conflict" {
			return true
		}
		at, err := time.Parse(time.RFC3339Nano, sample.ObservedAt)
		if err != nil || at.IsZero() {
			return true
		}
		value := sample.Value
		if sample.Source != "telemetry_mqtt" || sample.TimeBasis != "collector_received_at" || sample.Unit != driveSensorUnit(sample.Field) || sample.Quality != "observed" || value == nil {
			value = nil
		} else if _, valid := validDriveSensorValue(sample.Field, *value); !valid {
			value = nil
		} else if sample.Field == "PackVoltage" && *value <= 0 {
			value = nil
		}
		key := sample.Field + "/" + at.UTC().Format(time.RFC3339Nano)
		if old, exists := values[key]; exists {
			if (old == nil) != (value == nil) || (old != nil && value != nil && *old != *value) {
				return true
			}
		}
		values[key] = value
	}
	return false
}

func drivePackIntegralWithGapFill(start, end time.Time, points []drivePackPoint, chargeSign float64) (drivePowerIntegral, bool) {
	samples := make([]drivePowerSample, 0, len(points))
	for _, point := range points {
		var power *float64
		if point.PowerKW != nil {
			value := -*point.PowerKW * chargeSign
			power = &value
		}
		samples = append(samples, drivePowerSample{At: point.At, PowerKW: power})
	}
	return integrateDrivePowerWithGapFill(start, end, samples, drivePackMaxGapSeconds)
}
