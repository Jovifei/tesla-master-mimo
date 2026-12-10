package main

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

const drivePackHistoricalPreviousAge = 72 * time.Hour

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

func (cal drivePackCalibration) matchesDriveWindow(start, end time.Time) bool {
	nearStart := start.Add(-drivePackCalibrationAge)
	if cal.historicalPrevious {
		return cal.End.Before(nearStart) && !cal.End.Before(start.Add(-drivePackHistoricalPreviousAge))
	}
	return !cal.End.Before(nearStart) && !cal.Start.After(end.Add(drivePackCalibrationAge))
}

func (s *telemetryService) drivePackHistoricalCalibrationContext(ctx context.Context, userID string, vehicleID int, driveStart, driveEnd time.Time, cache map[string]drivePackHistoricalCacheEntry) (drivePackCalibration, bool) {
	if driveStart.IsZero() || !driveEnd.After(driveStart) {
		return drivePackCalibration{}, false
	}
	if cache == nil {
		cache = make(map[string]drivePackHistoricalCacheEntry)
	}
	cal, err := s.readDrivePackHistoricalCalibration(ctx, userID, vehicleID, driveStart, driveEnd, cache, false)
	if err != nil || cal.SampleCount > 0 || !s.historicalPackEnabled(userID, vehicleID) {
		return cal, err == nil && cal.SampleCount > 0
	}
	cal, err = s.readDrivePackHistoricalCalibration(ctx, userID, vehicleID, driveStart, driveEnd, cache, true)
	return cal, err == nil && cal.SampleCount > 0
}

func (s *telemetryService) readDrivePackHistoricalCalibration(ctx context.Context, userID string, vehicleID int, driveStart, driveEnd time.Time, cache map[string]drivePackHistoricalCacheEntry, historicalPrevious bool) (drivePackCalibration, error) {
	var result drivePackCalibration
	cachedIDs := make([]string, 0, len(cache))
	for id := range cache {
		cachedIDs = append(cachedIDs, id)
	}
	pending := make(map[string]drivePackHistoricalCacheEntry)
	interpolateVoltage := s.historicalPackEnabled(userID, vehicleID)
	earliestEnd := driveStart.Add(-drivePackCalibrationAge)
	var endBefore *time.Time
	if historicalPrevious {
		cutoff := earliestEnd
		endBefore = &cutoff
		earliestEnd = driveStart.Add(-drivePackHistoricalPreviousAge)
	}
	rows, err := s.store.pool.Query(ctx, `
SELECT id,started_at,ended_at,CASE WHEN id=ANY($5::text[]) THEN NULL ELSE charge_points_json END
FROM jourvolt_telemetry_sessions s
WHERE user_id=$1 AND vehicle_id=$2 AND kind='charge' AND source='telemetry_mqtt' AND quality_state<>'quarantined'
  AND ended_at>started_at AND ended_at<=now() AND ended_at >= $3 AND started_at <= $4
  AND ($6::timestamptz IS NULL OR ended_at < $6)
  AND (id=ANY($5::text[]) OR (CASE WHEN jsonb_typeof(charge_points_json)='array' THEN jsonb_array_length(charge_points_json)<=20000 ELSE false END AND octet_length(charge_points_json::text)<=2097152))
  AND NOT EXISTS(SELECT 1 FROM jourvolt_telemetry_sessions other WHERE other.id<>s.id AND other.user_id=s.user_id AND other.vehicle_id=s.vehicle_id AND other.kind='charge' AND other.source=s.source AND other.quality_state<>'quarantined' AND other.started_at<s.ended_at AND (other.ended_at IS NULL OR other.ended_at>s.started_at))
ORDER BY started_at DESC LIMIT 3`, userID, vehicleID, earliestEnd, driveEnd.Add(drivePackCalibrationAge), cachedIDs, endBefore)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	for rows.Next() {
		var session telemetrySession
		var id string
		var raw []byte
		if err := rows.Scan(&id, &session.StartAt, &session.EndAt, &raw); err != nil {
			return drivePackCalibration{}, err
		}
		if session.EndAt == nil {
			return drivePackCalibration{}, errors.New("charge calibration is missing its end time")
		}
		entry, cached := cache[id]
		if cached {
			if !entry.start.Equal(session.StartAt) || !entry.end.Equal(*session.EndAt) {
				return drivePackCalibration{}, errors.New("charge calibration window changed during history read")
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
		cal.historicalPrevious = historicalPrevious
		if !entry.valid || !cal.matchesDriveWindow(driveStart, driveEnd) {
			continue
		}
		if result.SampleCount > 0 && cal.ChargeSign != result.ChargeSign {
			return drivePackCalibration{}, errors.New("conflicting charge calibration polarities")
		}
		if result.SampleCount == 0 || (result.interpolatedVoltage && !cal.interpolatedVoltage) {
			result = cal
		}
	}
	if err := rows.Err(); err != nil {
		return drivePackCalibration{}, err
	}
	for id, entry := range pending {
		cache[id] = entry
	}
	return result, nil
}

// Read only the electrical channels: an invalid/unavailable SOC observation
// cannot revoke otherwise measured electrical intervals. Bad V/I remain gaps.
func (s *telemetryService) attachDrivePackHistoricalEnergyContracts(ctx context.Context, userID string, vehicleID int, items []map[string]any, sessions []telemetrySession) {
	if s == nil || s.store == nil || s.store.pool == nil || len(items) == 0 || len(items) != len(sessions) || !s.historicalPackEnabled(userID, vehicleID) {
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
		if !ok {
			continue
		}
		samples, valid := s.readDrivePackObservations(ctx, userID, vehicleID, session)
		if !valid {
			continue
		}
		points := drivePackPowerSamples(samples)
		integral, measured := drivePackIntegralCovered(session.StartAt, *session.EndAt, points, cal.ChargeSign)
		if !measured || integral.CoverageSeconds/integral.WindowSeconds < drivePowerMinCoverageRatio {
			distance := finiteHistorySample(odometerDistance(session.OdometerStart, session.OdometerEnd))
			if distance != nil && *distance > 0 && !drivePackObservationsHaveConflict(samples) {
				filled, ok := drivePackIntegralWithGapFill(session.StartAt, *session.EndAt, points, cal.ChargeSign)
				if ok && filled.GapFillSeconds > 0 {
					integral, measured = filled, true
				}
			}
		}
		if !measured {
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
