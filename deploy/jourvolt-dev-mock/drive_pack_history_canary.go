package main

import (
	"context"
	"encoding/json"
	"time"
)

func (s *telemetryService) historicalPackEnabled(userID string, vehicleID int) bool {
	if s == nil || s.config == nil || s.config.HistoricalPackScope == nil || userID == "" || vehicleID <= 0 {
		return false
	}
	scope := s.config.HistoricalPackScope
	return scope.UserID == userID && scope.VehicleID == vehicleID
}

type drivePackHistoricalCacheEntry struct {
	start, end  time.Time
	calibration drivePackCalibration
	valid       bool
}

func (s *telemetryService) drivePackHistoricalCalibrationContext(ctx context.Context, userID string, vehicleID int, driveStart, driveEnd time.Time, cache map[string]drivePackHistoricalCacheEntry) (drivePackCalibration, bool) {
	return s.drivePackHistoricalCalibrationWithin(ctx, userID, vehicleID, driveStart, driveEnd, cache, drivePackCalibrationAge, false)
}

func (s *telemetryService) drivePackHistoricalCalibrationWithin(ctx context.Context, userID string, vehicleID int, driveStart, driveEnd time.Time, cache map[string]drivePackHistoricalCacheEntry, age time.Duration, previousOnly bool) (drivePackCalibration, bool) {
	var result drivePackCalibration
	if driveStart.IsZero() || !driveEnd.After(driveStart) {
		return result, false
	}
	if cache == nil {
		cache = make(map[string]drivePackHistoricalCacheEntry)
	}
	cachedIDs := make([]string, 0, len(cache))
	for id := range cache {
		cachedIDs = append(cachedIDs, id)
	}
	pending := make(map[string]drivePackHistoricalCacheEntry)
	interpolateVoltage := s.historicalPackEnabled(userID, vehicleID)
	found := false
	rows, err := s.store.pool.Query(ctx, `SELECT id,started_at,ended_at,CASE WHEN id=ANY($5::text[]) THEN NULL ELSE charge_points_json END FROM jourvolt_telemetry_sessions s WHERE user_id=$1 AND vehicle_id=$2 AND kind='charge' AND source='telemetry_mqtt' AND quality_state<>'quarantined' AND ended_at>started_at AND ended_at<=now() AND ended_at >= $3 AND started_at <= $4 AND (NOT $6::boolean OR ended_at <= $7) AND (id=ANY($5::text[]) OR (CASE WHEN jsonb_typeof(charge_points_json)='array' THEN jsonb_array_length(charge_points_json)<=20000 ELSE false END AND octet_length(charge_points_json::text)<=2097152)) AND NOT EXISTS(SELECT 1 FROM jourvolt_telemetry_sessions other WHERE other.id<>s.id AND other.user_id=s.user_id AND other.vehicle_id=s.vehicle_id AND other.kind='charge' AND other.source=s.source AND other.quality_state<>'quarantined' AND other.started_at<s.ended_at AND (other.ended_at IS NULL OR other.ended_at>s.started_at)) ORDER BY started_at DESC LIMIT 3`, userID, vehicleID, driveStart.Add(-age), driveEnd.Add(age), cachedIDs, previousOnly, driveStart)
	if err != nil {
		return result, false
	}
	defer rows.Close()
	for rows.Next() {
		var session telemetrySession
		var id string
		var raw []byte
		if rows.Scan(&id, &session.StartAt, &session.EndAt, &raw) != nil || session.EndAt == nil {
			return result, false
		}
		entry, cached := cache[id]
		if cached {
			if !entry.start.Equal(session.StartAt) || !entry.end.Equal(*session.EndAt) {
				return drivePackCalibration{}, false
			}
		} else {
			session.Kind = "charge"
			session.Source = "telemetry_mqtt"
			entry.start, entry.end = session.StartAt, *session.EndAt
			if len(raw) <= 2<<20 && json.Unmarshal(raw, &session.ChargePoints) == nil {
				entry.calibration, entry.valid = drivePackCalibrationFromCharge(session)
				if !entry.valid && interpolateVoltage {
					entry.calibration, entry.valid = drivePackCalibrationFromChargeWithVoltage(session, true)
				}
			}
			pending[id] = entry
		}
		cal := entry.calibration
		if !entry.valid || cal.End.Before(driveStart.Add(-age)) || cal.Start.After(driveEnd.Add(age)) || (previousOnly && cal.End.After(driveStart)) {
			continue
		}
		if found && cal.ChargeSign != result.ChargeSign {
			return drivePackCalibration{}, false
		}
		if !found || (result.interpolatedVoltage && !cal.interpolatedVoltage) {
			result = cal
			found = true
		}
	}
	if rows.Err() != nil {
		return drivePackCalibration{}, false
	}
	for id, entry := range pending {
		cache[id] = entry
	}
	return result, found
}

func (s *telemetryService) driveSOCSupportsEnergy(ctx context.Context, userID string, vehicleID int, session telemetrySession, energy float64) bool {
	if session.EndAt == nil || energy == 0 {
		return false
	}
	rows, err := s.store.pool.Query(ctx, `SELECT observed_at,value,unit,time_basis,quality FROM jourvolt_drive_sensor_samples WHERE user_id=$1 AND vehicle_id=$2 AND source='telemetry_mqtt' AND field_name='Soc' AND observed_at >= $3 AND observed_at <= $4 ORDER BY observed_at,event_id LIMIT $5`, userID, vehicleID, session.StartAt, *session.EndAt, driveSensorMaxSamples+1)
	if err != nil {
		return false
	}
	defer rows.Close()
	var first, last float64
	var firstAt, lastAt, seenAt time.Time
	count, scanned := 0, 0
	for rows.Next() {
		var at time.Time
		var value *float64
		var unit, basis, quality string
		if rows.Scan(&at, &value, &unit, &basis, &quality) != nil {
			return false
		}
		scanned++
		if scanned > driveSensorMaxSamples || (scanned > 1 && at.Equal(seenAt)) || quality == "conflict" {
			return false
		}
		seenAt = at
		if quality != "observed" || unit != "%" || basis != "collector_received_at" || value == nil {
			continue
		}
		if _, valid := validDriveSensorValue("Soc", *value); !valid {
			continue
		}
		count++
		if count == 1 {
			first, firstAt = *value, at
		}
		last, lastAt = *value, at
	}
	return rows.Err() == nil && count >= 2 && lastAt.After(firstAt) && (first-last)*energy > 0
}

// Read only the electrical channels: an invalid/unavailable SOC observation
// cannot revoke otherwise measured electrical intervals. Bad V/I remain gaps.
func (s *telemetryService) attachDrivePackHistoricalEnergyContracts(ctx context.Context, userID string, vehicleID int, items []map[string]any, sessions []telemetrySession) {
	if s == nil || s.store == nil || s.store.pool == nil || len(items) == 0 || len(items) != len(sessions) {
		return
	}
	cache := make(map[string]drivePackHistoricalCacheEntry)
	for i, session := range sessions {
		if i >= 100 || ctx.Err() != nil {
			return
		}
		item := items[i]
		if !drivePackCandidate(item, session) {
			continue
		}
		cal, ok := s.drivePackHistoricalCalibrationContext(ctx, userID, vehicleID, session.StartAt, *session.EndAt, cache)
		extended := false
		if !ok {
			cal, ok = s.drivePackHistoricalCalibrationWithin(ctx, userID, vehicleID, session.StartAt, *session.EndAt, cache, 72*time.Hour, true)
			extended = ok
		}
		if !ok {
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
		if extended && (integral.GapFillSeconds <= 0 || !s.driveSOCSupportsEnergy(ctx, userID, vehicleID, session, integral.EnergyKwh)) {
			continue
		}
		cal.extended = extended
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
