package main

import (
	"context"
	"encoding/json"
	"math"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	drivePackPairSkew            = 2 * time.Second
	drivePackChargeVoltageOffset = 5 * time.Second
	drivePackMaxGapSeconds       = 5.0
	drivePackCalibrationAge      = 48 * time.Hour
	drivePackMaxCurvePoints      = 600
)

// These are estimates aligned by reception time, never synchronous raw Power.
type drivePackPoint struct {
	At        time.Time
	VoltageAt time.Time
	CurrentA  *float64
	PowerKW   *float64
}

type drivePackCalibration struct {
	Start, End                                                 time.Time
	ChargeSign                                                 float64
	SampleCount                                                int
	AgreementRatio, CounterKwh, IntegralRatio, CoverageSeconds float64
	interpolatedVoltage                                        bool
	extended                                                   bool
}

// Keep conflicting raw V/I observations from being mistaken for missing samples.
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

func drivePackPowerSamples(samples []driveSensorSample) []drivePackPoint {
	return drivePackPowerSamplesWithChargeVoltage(samples, false)
}

func drivePackPowerSamplesWithChargeVoltage(samples []driveSensorSample, interpolateVoltage bool) []drivePackPoint {
	type fieldPoint struct {
		at    time.Time
		value *float64
	}
	groups := map[string]fieldPoint{}
	for _, p := range samples {
		if p.Field != "PackCurrent" && p.Field != "PackVoltage" {
			continue
		}
		at, err := time.Parse(time.RFC3339Nano, p.ObservedAt)
		if err != nil || at.IsZero() {
			continue
		}
		at = at.UTC()
		value := p.Value
		if p.Source != "telemetry_mqtt" || p.TimeBasis != "collector_received_at" || p.Unit != driveSensorUnit(p.Field) || p.Quality != "observed" || value == nil {
			value = nil
		} else if _, ok := validDriveSensorValue(p.Field, *value); !ok {
			value = nil
		}
		if p.Field == "PackVoltage" && value != nil && *value <= 0 {
			value = nil
		}
		key := p.Field + "/" + at.Format(time.RFC3339Nano)
		if old, exists := groups[key]; exists && (old.value == nil || value == nil || *old.value != *value) {
			value = nil
		}
		groups[key] = fieldPoint{at, value}
	}
	volts, currents := []fieldPoint{}, []fieldPoint{}
	for key, p := range groups {
		if len(key) >= 11 && key[:11] == "PackVoltage" {
			volts = append(volts, p)
		} else {
			currents = append(currents, p)
		}
	}
	sort.Slice(volts, func(i, j int) bool { return volts[i].at.Before(volts[j].at) })
	sort.Slice(currents, func(i, j int) bool { return currents[i].at.Before(currents[j].at) })
	result := make([]drivePackPoint, 0, len(currents))
	for _, current := range currents {
		point := drivePackPoint{At: current.at}
		at := sort.Search(len(volts), func(i int) bool { return !volts[i].at.Before(current.at) })
		pick := -1
		if at < len(volts) {
			pick = at
		}
		if at > 0 && (pick < 0 || current.at.Sub(volts[at-1].at) <= volts[pick].at.Sub(current.at)) {
			pick = at - 1
		}
		// An invalid nearest voltage is a barrier; do not skip it for an older valid value.
		if current.value != nil && pick >= 0 && volts[pick].value != nil {
			var voltage float64
			if volts[pick].at.Sub(current.at).Abs() <= drivePackPairSkew {
				voltage = *volts[pick].value
			} else if interpolateVoltage && at > 0 && at < len(volts) {
				left, right := volts[at-1], volts[at]
				before, after := current.at.Sub(left.at), right.at.Sub(current.at)
				// Charge calibration uses only actual brackets and still checks the independent battery counter.
				if left.value != nil && right.value != nil && before <= drivePackChargeVoltageOffset && after <= drivePackChargeVoltageOffset {
					weight := before.Seconds() / (before + after).Seconds()
					voltage = *left.value + (*right.value-*left.value)*weight
				}
			}
			if power := *current.value * voltage / 1000; voltage > 0 && !math.IsNaN(power) && !math.IsInf(power, 0) {
				point.PowerKW = &power
				point.CurrentA = current.value
				point.VoltageAt = volts[pick].at
			}
		}
		result = append(result, point)
	}
	return result
}

func drivePackIntegral(start, end time.Time, points []drivePackPoint, chargeSign float64) (drivePowerIntegral, bool) {
	integral, ok := drivePackIntegralCovered(start, end, points, chargeSign)
	if !ok || integral.CoverageSeconds/integral.WindowSeconds < drivePowerMinCoverageRatio {
		return drivePowerIntegral{}, false
	}
	return integral, true
}

func drivePackIntegralCovered(start, end time.Time, points []drivePackPoint, chargeSign float64) (drivePowerIntegral, bool) {
	samples := make([]drivePowerSample, 0, len(points))
	for _, p := range points {
		var power *float64
		if p.PowerKW != nil {
			value := -*p.PowerKW * chargeSign
			power = &value
		}
		samples = append(samples, drivePowerSample{At: p.At, PowerKW: power})
	}
	return integrateDrivePowerCovered(start, end, samples, drivePackMaxGapSeconds)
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

func drivePackCalibrationFromCharge(session telemetrySession) (drivePackCalibration, bool) {
	return drivePackCalibrationFromChargeWithVoltage(session, false)
}

func drivePackCalibrationFromChargeWithVoltage(session telemetrySession, interpolateVoltage bool) (drivePackCalibration, bool) {
	var empty drivePackCalibration
	if session.Kind != "charge" || session.Source != "telemetry_mqtt" || session.EndAt == nil || !session.EndAt.After(session.StartAt) || session.EndAt.After(time.Now()) || session.QualityState == "quarantined" {
		return empty, false
	}
	type counter struct {
		at    time.Time
		value float64
	}
	counters := map[time.Time]float64{}
	sensors := []driveSensorSample{}
	soc := map[time.Time]int{}
	for _, p := range session.ChargePoints {
		at := p.ObservedAt.UTC()
		if at.Before(session.StartAt) || at.After(*session.EndAt) || at.IsZero() {
			return empty, false
		}
		if p.BatteryCounter != nil {
			v := *p.BatteryCounter
			if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
				return empty, false
			}
			if old, ok := counters[at]; ok && old != v {
				return empty, false
			}
			counters[at] = v
		}
		if p.BatteryLevel != nil && *p.BatteryLevel >= 0 && *p.BatteryLevel <= 100 {
			if old, ok := soc[at]; ok && old != *p.BatteryLevel {
				return empty, false
			}
			soc[at] = *p.BatteryLevel
		}
		if p.SampleField != "PackCurrent" && p.SampleField != "PackVoltage" {
			continue
		}
		value := p.PackCurrent
		if p.SampleField == "PackVoltage" {
			value = p.PackVoltage
		}
		quality := "observed"
		if p.SampleConflict {
			quality = "conflict"
		}
		sensors = append(sensors, driveSensorSample{ObservedAt: at.Format(time.RFC3339Nano), Field: p.SampleField, Value: value, Unit: p.SampleUnit, Source: p.SampleSource, TimeBasis: p.SampleTimeBasis, Quality: quality})
	}
	ordered := make([]counter, 0, len(counters))
	for at, v := range counters {
		ordered = append(ordered, counter{at, v})
	}
	sort.Slice(ordered, func(i, j int) bool { return ordered[i].at.Before(ordered[j].at) })
	if len(ordered) < 2 {
		return empty, false
	}
	points := drivePackPowerSamplesWithChargeVoltage(sensors, interpolateVoltage)
	used := map[time.Time]bool{}
	var result drivePackCalibration
	positive, negative := 0, 0
	for i := 1; i < len(ordered); i++ {
		left, right := ordered[i-1], ordered[i]
		delta := right.value - left.value
		if delta < 0 {
			return empty, false
		}
		if delta == 0 || right.at.Sub(left.at) > time.Minute || delta > 200 {
			continue
		}
		integral, ok := drivePackIntegral(left.at, right.at, points, -1)
		if !ok {
			continue
		}
		ratio := math.Abs(integral.EnergyKwh) / delta
		if ratio < 0.75 || ratio > 1.25 {
			continue
		}
		if result.Start.IsZero() {
			result.Start = left.at
		}
		result.End = right.at
		result.CounterKwh += delta
		result.IntegralRatio += integral.EnergyKwh
		result.CoverageSeconds += integral.CoverageSeconds
		for _, p := range points {
			at := p.At
			if p.PowerKW == nil || p.CurrentA == nil || math.Abs(*p.CurrentA) < 5 || at.Before(left.at) || at.After(right.at) || used[at] {
				continue
			}
			used[at] = true
			if *p.CurrentA > 0 {
				positive++
			} else {
				negative++
			}
		}
	}
	result.SampleCount = positive + negative
	if result.CounterKwh < 1 || result.CoverageSeconds < 60 || result.SampleCount < 20 || result.End.Sub(result.Start) < time.Minute {
		return empty, false
	}
	var firstSOC, lastSOC *int
	var firstAt, lastAt time.Time
	for at, v := range soc {
		if at.Before(result.Start) || at.After(result.End) {
			continue
		}
		if firstSOC == nil || at.Before(firstAt) {
			value := v
			firstSOC = &value
			firstAt = at
		}
		if lastSOC == nil || at.After(lastAt) {
			value := v
			lastSOC = &value
			lastAt = at
		}
	}
	if firstSOC == nil || lastSOC == nil || *lastSOC-*firstSOC < 2 {
		return empty, false
	}
	result.ChargeSign = 1
	agree := positive
	if negative > positive {
		result.ChargeSign = -1
		agree = negative
	}
	result.AgreementRatio = float64(agree) / float64(result.SampleCount)
	result.IntegralRatio = result.IntegralRatio * result.ChargeSign / result.CounterKwh
	if result.AgreementRatio < 0.98 || result.IntegralRatio < 0.75 || result.IntegralRatio > 1.25 {
		return empty, false
	}
	result.interpolatedVoltage = interpolateVoltage
	return result, true
}

func drivePackCandidate(item map[string]any, session telemetrySession) bool {
	if session.Kind != "drive" || session.Source != "telemetry_mqtt" || session.EndAt == nil || !session.EndAt.After(session.StartAt) || session.QualityState == "quarantined" {
		return false
	}
	c, ok := item["energy_contract"].(map[string]any)
	if !ok || len(c) != 2 {
		return false
	}
	version, ok := historyItemInteger(c, "version")
	if !ok || version != 1 {
		return false
	}
	m, ok := c["net_energy"].(map[string]any)
	return ok && len(m) == 5 && m["value_kwh"] == nil && m["unit"] == "kWh" && m["source"] == "telemetry_mqtt" && m["quality"] == "unknown" && m["reason"] == "no_verified_driving_net_energy"
}

func drivePackContract(item map[string]any, session telemetrySession, integral drivePowerIntegral, cal drivePackCalibration) map[string]any {
	if session.EndAt == nil {
		return nil
	}
	age := drivePackCalibrationAge
	if cal.extended {
		age = 72 * time.Hour
		if integral.GapFillSeconds <= 0 || cal.End.After(session.StartAt) {
			return nil
		}
	}
	if cal.End.Before(session.StartAt.Add(-age)) || cal.Start.After(session.EndAt.Add(age)) {
		return nil
	}
	polarity := "positive_current_charging"
	if cal.ChargeSign < 0 {
		polarity = "negative_current_charging"
	}
	coveredEnergy := integral.EnergyKwh
	if integral.GapFillSeconds > 0 {
		coveredEnergy = integral.CoveredEnergyKwh
	}
	metric := map[string]any{
		"value_kwh": batteryHealthRound(integral.EnergyKwh, 6), "unit": "kWh", "method": "pack_power_integral", "measurement_point": "battery_terminal", "source": "telemetry_mqtt", "source_field": "PackVoltage*PackCurrent", "quality": "estimated", "time_basis": "collector_received_at", "coverage_kind": "time",
		"start_date": historyItemText(item, "start_date"), "end_date": historyItemText(item, "end_date"), "coverage_seconds": integral.CoverageSeconds, "coverage_ratio": integral.CoverageSeconds / integral.WindowSeconds, "covered_energy_kwh": batteryHealthRound(coveredEnergy, 6),
		"max_pair_skew_seconds": drivePackPairSkew.Seconds(), "integration_max_gap_seconds": drivePackMaxGapSeconds, "current_polarity": polarity, "calibration_basis": "same_vehicle_charge_counter_soc", "calibration_sample_count": cal.SampleCount, "calibration_agreement_ratio": cal.AgreementRatio, "calibration_counter_kwh": cal.CounterKwh, "calibration_integral_ratio": cal.IntegralRatio, "calibration_coverage_seconds": cal.CoverageSeconds, "calibration_start_date": cal.Start.UTC().Format(time.RFC3339Nano), "calibration_end_date": cal.End.UTC().Format(time.RFC3339Nano), "reason": "calibrated_pack_power_estimate",
	}
	if integral.GapFillSeconds > 0 {
		metric["gap_fill_method"] = "last_valid_sample"
		metric["gap_fill_seconds"] = integral.GapFillSeconds
		metric["observed_start_at"] = integral.ObservedStartAt.UTC().Format(time.RFC3339Nano)
	}
	if cal.interpolatedVoltage {
		metric["calibration_voltage_basis"] = "interpolated_bracketing_observations"
		metric["calibration_max_voltage_offset_seconds"] = drivePackChargeVoltageOffset.Seconds()
	}
	if cal.extended {
		metric["activity_evidence"] = "same_vehicle_historical_calibration"
	}
	return map[string]any{"version": 1, "net_energy": metric}
}

func drivePackCurveSamples(route []telemetryRoutePoint, points []drivePackPoint, cal drivePackCalibration) []map[string]any {
	result := []map[string]any{}
	stride := 1
	if len(route) > drivePackMaxCurvePoints {
		stride = (len(route) + drivePackMaxCurvePoints - 2) / (drivePackMaxCurvePoints - 1)
	}
	for i, r := range route {
		if i%stride != 0 && i != len(route)-1 {
			continue
		}
		row := map[string]any{"date": r.ObservedAt.UTC().Format(time.RFC3339Nano), "power_kw": nil, "current_observed_at": nil, "voltage_observed_at": nil}
		at := sort.Search(len(points), func(j int) bool { return !points[j].At.Before(r.ObservedAt) })
		pick := -1
		if at < len(points) {
			pick = at
		}
		if at > 0 && (pick < 0 || r.ObservedAt.Sub(points[at-1].At) <= points[pick].At.Sub(r.ObservedAt)) {
			pick = at - 1
		}
		if pick >= 0 && points[pick].PowerKW != nil && math.Abs(points[pick].At.Sub(r.ObservedAt).Seconds()) <= drivePackPairSkew.Seconds() {
			p := points[pick]
			row["power_kw"] = -*p.PowerKW * cal.ChargeSign
			row["current_observed_at"] = p.At.UTC().Format(time.RFC3339Nano)
			row["voltage_observed_at"] = p.VoltageAt.UTC().Format(time.RFC3339Nano)
		}
		result = append(result, row)
	}
	return result
}

func (s *telemetryService) drivePackCalibrationContext(ctx context.Context, userID string, vehicleID int) (drivePackCalibration, bool) {
	var result drivePackCalibration
	found := false
	rows, err := s.store.pool.Query(ctx, `SELECT started_at,ended_at,charge_points_json FROM jourvolt_telemetry_sessions s WHERE user_id=$1 AND vehicle_id=$2 AND kind='charge' AND source='telemetry_mqtt' AND quality_state<>'quarantined' AND ended_at>started_at AND ended_at<=now() AND ended_at>=now()-interval '48 hours' AND CASE WHEN jsonb_typeof(charge_points_json)='array' THEN jsonb_array_length(charge_points_json)<=20000 ELSE false END AND octet_length(charge_points_json::text)<=2097152 AND NOT EXISTS(SELECT 1 FROM jourvolt_telemetry_sessions other WHERE other.id<>s.id AND other.user_id=s.user_id AND other.vehicle_id=s.vehicle_id AND other.kind='charge' AND other.source=s.source AND other.quality_state<>'quarantined' AND other.started_at<s.ended_at AND (other.ended_at IS NULL OR other.ended_at>s.started_at)) ORDER BY started_at DESC LIMIT 3`, userID, vehicleID)
	if err != nil {
		return result, false
	}
	defer rows.Close()
	for rows.Next() {
		var session telemetrySession
		var raw []byte
		if rows.Scan(&session.StartAt, &session.EndAt, &raw) != nil {
			return result, false
		}
		session.Kind = "charge"
		session.Source = "telemetry_mqtt"
		if len(raw) > 2<<20 || json.Unmarshal(raw, &session.ChargePoints) != nil {
			continue
		}
		cal, ok := drivePackCalibrationFromCharge(session)
		if !ok {
			continue
		}
		if found && cal.ChargeSign != result.ChargeSign {
			return drivePackCalibration{}, false
		}
		if !found {
			result = cal
			found = true
		}
	}
	return result, found && rows.Err() == nil
}

// Read only the electrical channels: an invalid/unavailable SOC observation
// cannot revoke otherwise measured electrical intervals. Bad V/I remain gaps.
func (s *telemetryService) readDrivePackObservations(ctx context.Context, userID string, vehicleID int, session telemetrySession) ([]driveSensorSample, bool) {
	if session.EndAt == nil || session.Source != "telemetry_mqtt" {
		return nil, false
	}
	tx, err := s.store.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, false
	}
	defer tx.Rollback(ctx)
	var valid, overlap bool
	err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM jourvolt_telemetry_sessions WHERE id=$1 AND user_id=$2 AND vehicle_id=$3 AND kind='drive' AND source='telemetry_mqtt' AND quality_state<>'quarantined' AND started_at=$4 AND ended_at=$5),EXISTS(SELECT 1 FROM jourvolt_telemetry_sessions WHERE id<>$1 AND user_id=$2 AND vehicle_id=$3 AND kind='drive' AND source='telemetry_mqtt' AND quality_state<>'quarantined' AND started_at<=$5 AND (ended_at IS NULL OR ended_at>=$4))`, session.ID, userID, vehicleID, session.StartAt, *session.EndAt).Scan(&valid, &overlap)
	if err != nil || !valid || overlap {
		return nil, false
	}
	rows, err := tx.Query(ctx, `SELECT observed_at,observed_at_text,field_name,value,unit,source,time_basis,quality FROM jourvolt_drive_sensor_samples WHERE user_id=$1 AND vehicle_id=$2 AND source='telemetry_mqtt' AND field_name IN ('PackVoltage','PackCurrent') AND observed_at>=$3 AND observed_at<=$4 ORDER BY observed_at,field_name,event_id LIMIT $5`, userID, vehicleID, session.StartAt, *session.EndAt, driveSensorMaxSamples+1)
	if err != nil {
		return nil, false
	}
	samples := make([]driveSensorSample, 0)
	scanned := 0
	used := 0
	for rows.Next() {
		scanned++
		if scanned > driveSensorMaxSamples {
			rows.Close()
			return nil, false
		}
		var stored time.Time
		var p driveSensorSample
		if rows.Scan(&stored, &p.ObservedAt, &p.Field, &p.Value, &p.Unit, &p.Source, &p.TimeBasis, &p.Quality) != nil {
			rows.Close()
			return nil, false
		}
		at, e := time.Parse(time.RFC3339Nano, p.ObservedAt)
		if e != nil || !at.UTC().Truncate(time.Microsecond).Equal(stored.UTC()) {
			rows.Close()
			return nil, false
		}
		// PostgreSQL stores microseconds. Exclude a nanosecond tail outside the
		// exact returned drive window instead of relabelling it as an endpoint.
		if at.Before(session.StartAt) || at.After(*session.EndAt) {
			continue
		}
		encoded, _ := json.Marshal(p)
		used += len(encoded)
		if len(samples) >= driveSensorMaxSamples || used > driveSensorMaxBytes {
			rows.Close()
			return nil, false
		}
		samples = append(samples, p)
	}
	err = rows.Err()
	rows.Close()
	if err != nil || tx.Commit(ctx) != nil {
		return nil, false
	}
	return samples, true
}

// Same owner/car/source/window guards and observation limits as the sensor API.
// No source rows or raw Power are modified, and an explicit revocation is never replaced.
func (s *telemetryService) attachDrivePackEnergyContracts(ctx context.Context, userID string, vehicleID int, items []map[string]any, sessions []telemetrySession) {
	if s == nil || s.store == nil || s.store.pool == nil || len(items) == 0 || len(items) != len(sessions) {
		return
	}
	if s.historicalPackEnabled(userID, vehicleID) {
		s.attachDrivePackHistoricalEnergyContracts(ctx, userID, vehicleID, items, sessions)
		return
	}
	needed := false
	for i, session := range sessions {
		if drivePackCandidate(items[i], session) {
			needed = true
			break
		}
	}
	if !needed {
		return
	}
	cal, ok := s.drivePackCalibrationContext(ctx, userID, vehicleID)
	if !ok {
		return
	}
	for i, session := range sessions {
		if i >= 100 || ctx.Err() != nil {
			return
		}
		item := items[i]
		if !drivePackCandidate(item, session) {
			continue
		}
		if cal.End.Before(session.StartAt.Add(-drivePackCalibrationAge)) || cal.Start.After(session.EndAt.Add(drivePackCalibrationAge)) {
			continue
		}
		samples, valid := s.readDrivePackObservations(ctx, userID, vehicleID, session)
		if !valid || drivePackObservationsHaveConflict(samples) {
			continue
		}
		points := drivePackPowerSamples(samples)
		integral, valid := drivePackIntegralWithGapFill(session.StartAt, *session.EndAt, points, cal.ChargeSign)
		if !valid {
			continue
		}
		if integral.GapFillSeconds == 0 && integral.CoverageSeconds/integral.WindowSeconds < drivePowerMinCoverageRatio {
			if _, present := historyItemFloat(item, "energy_consumed_net"); present {
				continue
			}
			if covered := driveCoveredEnergy(item, session, integral, "pack_power_integral", "battery_terminal"); covered != nil {
				item["covered_net_energy"] = covered
			}
			continue
		}
		contract := drivePackContract(item, session, integral, cal)
		if contract == nil {
			continue
		}
		item["energy_contract"] = contract
		delete(item, "covered_net_energy")
		if len(session.Route) > 0 {
			item["battery_power_samples"] = drivePackCurveSamples(session.Route, points, cal)
		}
	}
}
