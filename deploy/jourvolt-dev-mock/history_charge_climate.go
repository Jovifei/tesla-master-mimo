package main

import (
	"context"
	"math"
	"time"

	"github.com/jackc/pgx/v5"
)

const maxChargeClimateSamples = 3000
const maxChargeDetailCombinedSamples = 20000

type chargeClimatePoint struct {
	at    time.Time
	value float64
}

// Only persisted observations within one unambiguous session are eligible.
// The climate table can overwrite same-time events, so it cannot establish that
// no earlier conflict existed; the response describes this limitation explicitly.
func (s *telemetryService) attachChargeClimateHistory(ctx context.Context, userID string, vehicleID int, session telemetrySession, item map[string]any) error {
	if s == nil || s.store == nil || s.store.pool == nil || session.EndAt == nil || !session.EndAt.After(session.StartAt) {
		return nil
	}
	meta := map[string]any{"source": "climate_samples", "quality": "stored_observation", "time_basis": "stored_observed_at", "conflict_check": "stored_values_only", "status": "unavailable"}
	item["outside_temp_history"] = meta
	tx, err := s.store.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return nil
	}
	defer tx.Rollback(ctx)
	var valid, overlap bool
	err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM jourvolt_telemetry_sessions WHERE id=$1 AND user_id=$2 AND vehicle_id=$3 AND kind='charge' AND quality_state <> 'quarantined' AND started_at=$4 AND ended_at=$5),
EXISTS(SELECT 1 FROM jourvolt_telemetry_sessions WHERE id<>$1 AND user_id=$2 AND vehicle_id=$3 AND kind='charge' AND quality_state <> 'quarantined' AND started_at <= $5 AND (ended_at IS NULL OR ended_at >= $4))`, session.ID, userID, vehicleID, session.StartAt, *session.EndAt).Scan(&valid, &overlap)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return nil
	}
	if !valid {
		meta["status"] = "session_changed"
		return nil
	}
	if overlap {
		meta["status"] = "overlapping_session"
		return nil
	}
	rows, err := tx.Query(ctx, `SELECT observed_at,outside_temp_c FROM jourvolt_climate_samples WHERE user_id=$1 AND vehicle_id=$2 AND observed_at >= $3 AND observed_at <= $4 AND outside_temp_c IS NOT NULL ORDER BY observed_at LIMIT $5`, userID, vehicleID, session.StartAt, *session.EndAt, maxChargeClimateSamples+1)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return nil
	}
	var samples []chargeClimatePoint
	scanned := 0
	for rows.Next() {
		scanned++
		if scanned > maxChargeClimateSamples {
			break
		}
		var p chargeClimatePoint
		if err = rows.Scan(&p.at, &p.value); err != nil {
			break
		}
		if math.IsNaN(p.value) || math.IsInf(p.value, 0) || p.value < -60 || p.value > 80 {
			continue
		}
		samples = append(samples, p)
	}
	if err == nil {
		err = rows.Err()
	}
	rows.Close()
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return nil
	}
	if scanned > maxChargeClimateSamples {
		meta["status"] = "sample_limit_exceeded"
		return nil
	}
	if err = tx.Commit(ctx); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return nil
	}
	details, ok := item["charge_details"].([]map[string]any)
	if !ok {
		return nil
	}
	if len(details)+len(samples) > maxChargeDetailCombinedSamples {
		meta["status"] = "sample_limit_exceeded"
		return nil
	}
	byTime := make(map[time.Time][]int, len(details))
	for i, p := range details {
		date, ok := p["date"].(string)
		if !ok {
			continue
		}
		at, parseErr := time.Parse(time.RFC3339Nano, date)
		if parseErr == nil {
			// PostgreSQL stores the climate timestamp at microsecond precision.
			// A sub-microsecond collision is ambiguous and must not choose a value.
			at = at.UTC().Truncate(time.Microsecond)
			byTime[at] = append(byTime[at], i)
		}
	}
	conflicts, added := 0, 0
	for _, sample := range samples {
		matching := byTime[sample.at.UTC().Truncate(time.Microsecond)]
		conflict := false
		sameValue := false
		for _, i := range matching {
			p := details[i]
			if existing, ok := p["outside_temp"].(float64); ok {
				if existing != sample.value {
					conflict = true
				} else {
					sameValue = true
				}
			}
		}
		if conflict {
			for _, i := range matching {
				delete(details[i], "outside_temp")
				details[i]["outside_temp_conflict"] = true
			}
			conflicts++
			continue
		}
		if sameValue {
			continue
		}
		point := map[string]any{"date": sample.at.UTC().Format(time.RFC3339Nano), "outside_temp": sample.value, "outside_temp_unit": "C", "outside_temp_source": "climate_samples", "outside_temp_quality": "stored_observation", "outside_temp_time_basis": "stored_observed_at"}
		details = append(details, point)
		added++
	}
	item["charge_details"] = details
	meta["samples_added"], meta["conflicting_instants"] = added, conflicts
	if conflicts > 0 {
		meta["status"] = "partial_conflict"
	} else if len(samples) == 0 {
		meta["status"] = "no_samples"
	} else {
		meta["status"] = "available"
	}
	return ctx.Err()
}
