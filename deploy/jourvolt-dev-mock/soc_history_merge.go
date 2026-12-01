package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	maxSOCEvents             = 100000
	maxSOCChargeSessions     = 200
	maxSOCChargeSessionBytes = 2 << 20
	maxSOCChargeTotalBytes   = 8 << 20
	maxSOCChargePoints       = 25000
)

var errSOCHistoryOverLimit = errors.New("soc history exceeds bounded read")

type socHistoryCandidate struct {
	ObservedAt                           time.Time
	Percent                              float64
	Source, TimeBasis, Origin, Precision string
}

// decodeChargeSOCPoints accepts only explicit numeric SOC points and explicit timestamps.
func decodeChargeSOCPoints(ctx context.Context, data []byte, sessionStart time.Time, sessionEnd *time.Time, windowStart, windowEnd time.Time) ([]socHistoryCandidate, int, int, error) {
	var rawPoints []json.RawMessage
	if err := json.Unmarshal(data, &rawPoints); err != nil || string(data) == "null" {
		return nil, 0, 0, errors.New("invalid charge point array")
	}
	if len(rawPoints) > maxSOCChargePoints {
		return nil, 0, len(rawPoints), errSOCHistoryOverLimit
	}
	points := make([]socHistoryCandidate, 0)
	rejected := 0
	for i, raw := range rawPoints {
		if i%128 == 0 {
			if err := ctx.Err(); err != nil {
				return nil, rejected, len(rawPoints), err
			}
		}
		var item map[string]json.RawMessage
		if err := json.Unmarshal(raw, &item); err != nil || item == nil {
			rejected++
			continue
		}
		value, hasValue := item["BatteryLevel"]
		if !hasValue || string(value) == "null" {
			continue
		}
		var level int
		if err := json.Unmarshal(value, &level); err != nil || level < 0 || level > 100 {
			rejected++
			continue
		}
		var encodedTime string
		if err := json.Unmarshal(item["ObservedAt"], &encodedTime); err != nil {
			rejected++
			continue
		}
		observed, err := time.Parse(time.RFC3339Nano, encodedTime)
		if err != nil || observed.IsZero() {
			rejected++
			continue
		}
		observed = observed.UTC()
		// Session bounds are stored by PostgreSQL at microsecond precision.
		boundTime := observed.Truncate(time.Microsecond)
		if boundTime.Before(sessionStart.UTC().Truncate(time.Microsecond)) || (sessionEnd != nil && boundTime.After(sessionEnd.UTC().Truncate(time.Microsecond))) {
			rejected++
			continue
		}
		if observed.Before(windowStart) || observed.After(windowEnd) {
			continue
		}
		points = append(points, socHistoryCandidate{ObservedAt: observed, Percent: float64(level), Source: "telemetry_mqtt", TimeBasis: "collector_received_at", Origin: "charge_session_point", Precision: "rounded_percent"})
	}
	return points, rejected, len(rawPoints), nil
}

type socTimeGroup struct {
	source, basis         string
	rawValue, legacyValue *float64
	rawAt, legacyAt       time.Time
	conflict              bool
}

// mergeSOCHistory avoids choosing a value for an hour containing conflicting same-time evidence.
// A rounded session value compatible with a collector value proves agreement, not event identity.
func mergeSOCHistory(candidates []socHistoryCandidate) ([]socHistorySample, int) {
	groups := make(map[int64]*socTimeGroup)
	for _, c := range candidates {
		key := c.ObservedAt.UTC().UnixMicro()
		g := groups[key]
		if g == nil {
			g = &socTimeGroup{source: c.Source, basis: c.TimeBasis}
			groups[key] = g
		} else {
			if g.source != c.Source {
				g.source = "multiple"
			}
			if g.basis != c.TimeBasis {
				g.basis = "multiple"
			}
		}
		if c.Origin == "charge_session_point" {
			if g.legacyValue != nil && *g.legacyValue != c.Percent {
				g.conflict = true
			} else {
				v := c.Percent
				g.legacyValue = &v
				g.legacyAt = c.ObservedAt.UTC()
			}
		} else {
			if g.rawValue != nil && *g.rawValue != c.Percent {
				g.conflict = true
			} else {
				v := c.Percent
				g.rawValue = &v
				g.rawAt = c.ObservedAt.UTC()
			}
		}
	}
	times := make([]int64, 0, len(groups))
	for key := range groups {
		times = append(times, key)
	}
	sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
	type hourChoice struct {
		sample   socHistorySample
		conflict bool
	}
	hours := make(map[int64]hourChoice)
	for _, key := range times {
		g := groups[key]
		if g.rawValue != nil && g.legacyValue != nil && math.Round(*g.rawValue) != *g.legacyValue {
			g.conflict = true
		}
		value := g.legacyValue
		observed := g.legacyAt
		origin := "charge_session_point"
		precision := "rounded_percent"
		if g.rawValue != nil {
			value = g.rawValue
			observed = g.rawAt
			origin = "telemetry_observation"
			precision = "reported_percent"
		}
		if g.rawValue != nil && g.legacyValue != nil {
			origin = "telemetry_and_charge_session"
		}
		quality := "observed"
		if g.conflict {
			value = nil
			quality = "conflict"
			if g.rawValue != nil && g.legacyValue != nil {
				precision = "mixed"
			}
		}
		sample := socHistorySample{ObservedAt: observed.Format(time.RFC3339Nano), Percent: value, Source: g.source, TimeBasis: g.basis, Quality: quality, Origin: origin, Precision: precision}
		hour := observed.UTC().Truncate(time.Hour).Unix()
		prior, exists := hours[hour]
		if !exists || g.conflict || !prior.conflict {
			hours[hour] = hourChoice{sample: sample, conflict: g.conflict}
		}
	}
	keys := make([]int64, 0, len(hours))
	for key := range hours {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	result := make([]socHistorySample, 0, len(keys))
	conflicts := 0
	for _, key := range keys {
		choice := hours[key]
		result = append(result, choice.sample)
		if choice.conflict {
			conflicts++
		}
	}
	return result, conflicts
}

// Unknown persisted sources remain intact in storage but are not mislabeled as collector evidence.
func publicSOCSource(source, basis string) (string, string) {
	if source != "telemetry_mqtt" {
		return "unknown", "unknown"
	}
	if basis != "collector_received_at" {
		return "telemetry_mqtt", "unknown"
	}
	return source, basis
}

// readStoredSOCObservations does not silently truncate high-rate telemetry.
func readStoredSOCObservations(ctx context.Context, tx pgx.Tx, userID string, carID int, start, end time.Time) ([]socHistoryCandidate, error) {
	rows, err := tx.Query(ctx, `SELECT observed_at,soc_percent,source,time_basis FROM jourvolt_soc_observations
WHERE user_id=$1 AND vehicle_id=$2 AND observed_at >= $3 AND observed_at <= $4
ORDER BY observed_at,event_id LIMIT $5`, userID, carID, start, end, maxSOCEvents+1)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := make([]socHistoryCandidate, 0)
	for rows.Next() {
		if len(result) == maxSOCEvents {
			return nil, errSOCHistoryOverLimit
		}
		var c socHistoryCandidate
		if err := rows.Scan(&c.ObservedAt, &c.Percent, &c.Source, &c.TimeBasis); err != nil {
			return nil, err
		}
		c.Source, c.TimeBasis = publicSOCSource(c.Source, c.TimeBasis)
		c.Origin = "telemetry_observation"
		c.Precision = "reported_percent"
		result = append(result, c)
	}
	return result, rows.Err()
}

// readChargeSOCObservations reads only already recorded collector points; it never backfills a session.
func readChargeSOCObservations(ctx context.Context, tx pgx.Tx, userID string, carID int, start, end time.Time) ([]socHistoryCandidate, int, int, error) {
	rows, err := tx.Query(ctx, `WITH bounded AS (
SELECT started_at,ended_at,public_id,charge_points_json,octet_length(charge_points_json::text) AS size
FROM jourvolt_telemetry_sessions
WHERE user_id=$1 AND vehicle_id=$2 AND kind='charge' AND source='telemetry_mqtt'
  AND quality_state<>'quarantined' AND started_at <= $4 AND (ended_at IS NULL OR ended_at >= $3)
ORDER BY started_at DESC,public_id DESC LIMIT $6
), budgeted AS (
SELECT *,sum(CASE WHEN size <= $5 THEN size ELSE 0 END)
  OVER (ORDER BY started_at DESC,public_id DESC ROWS UNBOUNDED PRECEDING) AS bytes_total
FROM bounded
)
SELECT started_at,ended_at,size,
CASE WHEN size <= $5 AND bytes_total <= $7 THEN charge_points_json END
FROM budgeted ORDER BY started_at DESC,public_id DESC`, userID, carID, start, end, maxSOCChargeSessionBytes, maxSOCChargeSessions+1, maxSOCChargeTotalBytes)
	if err != nil {
		return nil, 0, 0, err
	}
	defer rows.Close()
	var result []socHistoryCandidate
	sessions, pointsRead, rejectedPoints, rejectedSessions := 0, 0, 0, 0
	for rows.Next() {
		sessions++
		if sessions > maxSOCChargeSessions {
			return nil, 0, 0, errSOCHistoryOverLimit
		}
		var sessionStart time.Time
		var sessionEnd *time.Time
		var size *int
		var data []byte
		if err := rows.Scan(&sessionStart, &sessionEnd, &size, &data); err != nil {
			return nil, 0, 0, err
		}
		// Reject a bounded session, not the independent SOC observations. Missing
		// sessions are reported as partial; no unexamined charge points are used.
		if size == nil || *size > maxSOCChargeSessionBytes || data == nil {
			rejectedSessions++
			continue
		}
		if sessionStart.IsZero() || (sessionEnd != nil && sessionEnd.Before(sessionStart)) {
			rejectedSessions++
			continue
		}
		points, rejected, total, decodeErr := decodeChargeSOCPoints(ctx, data, sessionStart, sessionEnd, start, end)
		if decodeErr != nil {
			if ctx.Err() != nil {
				return nil, 0, 0, ctx.Err()
			}
			rejectedSessions++
			continue
		}
		if pointsRead+total > maxSOCChargePoints {
			rejectedSessions++
			continue
		}
		pointsRead += total
		rejectedPoints += rejected
		result = append(result, points...)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, 0, err
	}
	return result, rejectedPoints, rejectedSessions, nil
}
