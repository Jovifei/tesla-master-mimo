package main

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// socObservation records a single collector receipt, independent of trips and charging sessions.
type socObservation struct {
	EventID    string
	ObservedAt time.Time
	Percent    float64
	Source     string
	TimeBasis  string
}

func socObservationFromRecord(record telemetryRecord) (socObservation, bool) {
	if record.FieldName != "Soc" || record.EventID == "" || record.ObservedAt.IsZero() {
		return socObservation{}, false
	}
	value, ok := numberFromJSONValue(record.Value)
	if !ok || value < 0 || value > 100 {
		return socObservation{}, false
	}
	source := strings.TrimSpace(record.Source)
	if source == "" {
		source = "unknown"
	}
	basis := "unknown"
	if source == "telemetry_mqtt" {
		basis = "collector_received_at"
	}
	return socObservation{EventID: record.EventID, ObservedAt: record.ObservedAt.UTC().Truncate(time.Microsecond), Percent: value, Source: source, TimeBasis: basis}, true
}

// recordSOCObservation is called in the event transaction before latest-value suppression.
func recordSOCObservation(ctx context.Context, tx pgx.Tx, ref telemetryVehicleRef, record telemetryRecord) (bool, error) {
	sample, ok := socObservationFromRecord(record)
	if !ok {
		return false, nil
	}
	tag, err := tx.Exec(ctx, `INSERT INTO jourvolt_soc_observations(user_id,vehicle_id,event_id,observed_at,soc_percent,source,time_basis)
VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (user_id,vehicle_id,event_id) DO NOTHING`,
		ref.UserID, ref.VehicleID, sample.EventID, sample.ObservedAt, sample.Percent, sample.Source, sample.TimeBasis)
	if err != nil {
		return false, err
	}
	if tag.RowsAffected() == 1 {
		return true, nil
	}
	var recorded socObservation
	err = tx.QueryRow(ctx, `SELECT observed_at,soc_percent,source,time_basis FROM jourvolt_soc_observations
WHERE user_id=$1 AND vehicle_id=$2 AND event_id=$3`, ref.UserID, ref.VehicleID, sample.EventID).Scan(&recorded.ObservedAt, &recorded.Percent, &recorded.Source, &recorded.TimeBasis)
	if err != nil {
		return false, err
	}
	if !recorded.ObservedAt.Equal(sample.ObservedAt) || recorded.Percent != sample.Percent || recorded.Source != sample.Source || recorded.TimeBasis != sample.TimeBasis {
		return false, errors.New("conflicting SOC event identity")
	}
	return false, nil
}

func socHistoryDays(query url.Values) (int, bool) {
	for key := range query {
		if key != "days" {
			return 0, false
		}
	}
	values, present := query["days"]
	if !present {
		return 7, true
	}
	if len(values) != 1 {
		return 0, false
	}
	switch values[0] {
	case "7":
		return 7, true
	case "30":
		return 30, true
	default:
		return 0, false
	}
}

type socHistorySample struct {
	ObservedAt string   `json:"observed_at"`
	Percent    *float64 `json:"soc_percent"`
	Source     string   `json:"source"`
	TimeBasis  string   `json:"time_basis"`
	Quality    string   `json:"quality"`
	Origin     string   `json:"origin"`
	Precision  string   `json:"precision"`
}

// socHistory reads only stored evidence and never contacts a vehicle provider.
func (a *app) socHistory(w http.ResponseWriter, r *http.Request, userID string, carID int) {
	query, queryErr := url.ParseQuery(r.URL.RawQuery)
	days, valid := socHistoryDays(query)
	if queryErr != nil || !valid {
		a.json(w, http.StatusBadRequest, map[string]string{"error": "soc_history_invalid_days"})
		return
	}
	if a.store == nil || a.store.pool == nil {
		a.json(w, http.StatusServiceUnavailable, map[string]string{"error": "soc_history_unavailable"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	tx, err := a.store.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		a.json(w, http.StatusServiceUnavailable, map[string]string{"error": "soc_history_unavailable"})
		return
	}
	defer tx.Rollback(ctx)
	var owned int
	err = tx.QueryRow(ctx, `SELECT 1 FROM jourvolt_vehicles WHERE id=$1 AND user_id=$2`, carID, userID).Scan(&owned)
	if errors.Is(err, pgx.ErrNoRows) {
		a.json(w, http.StatusNotFound, map[string]string{"error": "vehicle_not_found"})
		return
	}
	if err != nil {
		a.json(w, http.StatusServiceUnavailable, map[string]string{"error": "soc_history_unavailable"})
		return
	}
	end := time.Now().UTC().Truncate(time.Microsecond)
	start := end.Add(-time.Duration(days) * 24 * time.Hour)
	candidates, err := readStoredSOCObservations(ctx, tx, userID, carID, start, end)
	if err != nil {
		a.socHistoryReadError(w, err)
		return
	}
	chargePoints, rejectedPoints, rejectedSessions, err := readChargeSOCObservations(ctx, tx, userID, carID, start, end)
	if err != nil {
		a.socHistoryReadError(w, err)
		return
	}
	candidates = append(candidates, chargePoints...)
	samples, conflicts := mergeSOCHistory(candidates)
	if err := ctx.Err(); err != nil {
		a.socHistoryReadError(w, err)
		return
	}
	if err = tx.Commit(ctx); err != nil {
		a.json(w, http.StatusServiceUnavailable, map[string]string{"error": "soc_history_unavailable"})
		return
	}
	partial := rejectedPoints > 0 || rejectedSessions > 0
	var reason any
	if partial {
		reason = "invalid_charge_observations"
	} else if len(samples) == 0 {
		reason = "no_recorded_soc_samples"
	}
	a.json(w, http.StatusOK, map[string]any{"data": map[string]any{
		"car_id": carID, "samples": samples,
		"meta": map[string]any{"days": days, "unit": "percent", "aggregation": "last_observation_per_utc_hour",
			"window_start": start.Format(time.RFC3339Nano), "window_end": end.Format(time.RFC3339Nano), "conflict_hours": conflicts, "conflict_policy": "exclude_hour_on_same_timestamp_disagreement", "partial": partial, "rejected_charge_points": rejectedPoints, "rejected_charge_sessions": rejectedSessions, "reason": reason},
	}})
}

func (a *app) socHistoryReadError(w http.ResponseWriter, err error) {
	code := "soc_history_unavailable"
	if errors.Is(err, errSOCHistoryOverLimit) {
		code = "soc_history_over_limit"
	}
	a.json(w, http.StatusServiceUnavailable, map[string]string{"error": code})
}
