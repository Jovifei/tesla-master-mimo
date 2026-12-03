package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
)

type lastObservationSpec struct {
	key, unit string
	min, max  float64
}

// Values are normalized to kilometres at telemetry ingestion, before storage.
var lastObservationFields = map[string]lastObservationSpec{
	"Soc":             {"battery_level", "%", 0, 100},
	"EstBatteryRange": {"estimated_range_km", "km", 0, 5000},
	"RatedRange":      {"rated_range_km", "km", 0, 5000},
	"Odometer":        {"odometer_km", "km", 0, 10000000},
	"InsideTemp":      {"inside_temp_c", "C", -60, 80},
	"OutsideTemp":     {"outside_temp_c", "C", -60, 80},
	"TpmsPressureFl":  {"tpms_pressure_fl", "bar", 0, 10},
	"TpmsPressureFr":  {"tpms_pressure_fr", "bar", 0, 10},
	"TpmsPressureRl":  {"tpms_pressure_rl", "bar", 0, 10},
	"TpmsPressureRr":  {"tpms_pressure_rr", "bar", 0, 10},
	"Location":        {"location", "WGS84", 0, 0},
}

func lastObservationValue(field string, raw []byte) (any, bool) {
	spec, ok := lastObservationFields[field]
	if !ok {
		return nil, false
	}
	var value any
	if json.Unmarshal(raw, &value) != nil {
		return nil, false
	}
	if field == "Location" {
		location, ok := value.(map[string]any)
		if !ok {
			return nil, false
		}
		lat, latOK := numberFromJSONValue(location["latitude"])
		lng, lngOK := numberFromJSONValue(location["longitude"])
		if !latOK || !lngOK || math.IsNaN(lat) || math.IsNaN(lng) || math.IsInf(lat, 0) || math.IsInf(lng, 0) || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (lat == 0 && lng == 0) {
			return nil, false
		}
		return map[string]float64{"latitude": lat, "longitude": lng}, true
	}
	n, ok := numberFromJSONValue(value)
	if !ok || math.IsNaN(n) || math.IsInf(n, 0) || n < spec.min || n > spec.max {
		return nil, false
	}
	return n, true
}

// Reads stored collector observations only; it never contacts the vehicle provider.
func (a *app) lastObservations(w http.ResponseWriter, r *http.Request, userID string, carID int) {
	w.Header().Set("Cache-Control", "no-store")
	unavailable := func() {
		a.json(w, http.StatusServiceUnavailable, map[string]string{"error": "last_observations_unavailable"})
	}
	if a.store == nil || a.store.pool == nil {
		unavailable()
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	tx, err := a.store.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		unavailable()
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
		unavailable()
		return
	}
	allowed := make([]string, 0, len(lastObservationFields))
	for name := range lastObservationFields {
		allowed = append(allowed, name)
	}
	rows, err := tx.Query(ctx, `SELECT field_name,value_json,observed_at FROM jourvolt_telemetry_latest WHERE user_id=$1 AND vehicle_id=$2 AND source='telemetry_mqtt' AND field_name=ANY($3)`, userID, carID, allowed)
	if err != nil {
		unavailable()
		return
	}
	fields := make(map[string]any)
	now := time.Now().UTC()
	for rows.Next() {
		var field string
		var raw []byte
		var at time.Time
		if err = rows.Scan(&field, &raw, &at); err != nil {
			break
		}
		spec, exists := lastObservationFields[field]
		if !exists || at.IsZero() || at.After(now) {
			continue
		}
		value, valid := lastObservationValue(field, raw)
		if !valid {
			continue
		}
		fields[spec.key] = map[string]any{"value": value, "unit": spec.unit, "observed_at": at.UTC().Format(time.RFC3339Nano), "source": "telemetry_mqtt", "time_basis": "collector_received_at", "quality": "last_observed"}
	}
	if err == nil {
		err = rows.Err()
	}
	rows.Close()
	if err != nil || ctx.Err() != nil {
		unavailable()
		return
	}
	if err = tx.Commit(ctx); err != nil {
		unavailable()
		return
	}
	a.json(w, http.StatusOK, map[string]any{"data": map[string]any{"car_id": carID, "fields": fields}})
}
