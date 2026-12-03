package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const telemetrySchema = `
CREATE SEQUENCE IF NOT EXISTS jourvolt_telemetry_session_public_id_seq AS integer START WITH 1;
CREATE TABLE IF NOT EXISTS jourvolt_telemetry_vehicle_keys (
    user_id TEXT NOT NULL REFERENCES jourvolt_users(id) ON DELETE CASCADE,
    vehicle_id INTEGER NOT NULL REFERENCES jourvolt_vehicles(id) ON DELETE CASCADE,
    vin_hash TEXT NOT NULL,
    PRIMARY KEY (user_id, vehicle_id),
    UNIQUE (vin_hash, user_id, vehicle_id)
);
CREATE INDEX IF NOT EXISTS jourvolt_telemetry_vehicle_keys_vin_hash_idx ON jourvolt_telemetry_vehicle_keys(vin_hash);
CREATE TABLE IF NOT EXISTS jourvolt_telemetry_latest (
    user_id TEXT NOT NULL REFERENCES jourvolt_users(id) ON DELETE CASCADE,
    vehicle_id INTEGER NOT NULL REFERENCES jourvolt_vehicles(id) ON DELETE CASCADE,
    field_name TEXT NOT NULL,
    value_json JSONB NOT NULL,
    observed_at TIMESTAMPTZ NOT NULL,
    source TEXT NOT NULL,
    value_hash TEXT NOT NULL,
    receive_sequence BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, vehicle_id, field_name)
);
CREATE TABLE IF NOT EXISTS jourvolt_telemetry_event_buffer (
    event_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES jourvolt_users(id) ON DELETE CASCADE,
    vehicle_id INTEGER NOT NULL REFERENCES jourvolt_vehicles(id) ON DELETE CASCADE,
    field_name TEXT NOT NULL,
    observed_at TIMESTAMPTZ NOT NULL,
    receive_sequence BIGINT NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (event_id, user_id, vehicle_id)
);
CREATE TABLE IF NOT EXISTS jourvolt_soc_observations (
    user_id TEXT NOT NULL REFERENCES jourvolt_users(id) ON DELETE CASCADE,
    vehicle_id INTEGER NOT NULL REFERENCES jourvolt_vehicles(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    observed_at TIMESTAMPTZ NOT NULL,
    soc_percent DOUBLE PRECISION NOT NULL CHECK (soc_percent >= 0 AND soc_percent <= 100),
    source TEXT NOT NULL,
    time_basis TEXT NOT NULL,
    PRIMARY KEY (user_id, vehicle_id, event_id)
);
CREATE INDEX IF NOT EXISTS jourvolt_soc_observations_lookup_idx
    ON jourvolt_soc_observations(user_id, vehicle_id, observed_at DESC);
CREATE TABLE IF NOT EXISTS jourvolt_drive_sensor_samples (
    user_id TEXT NOT NULL REFERENCES jourvolt_users(id) ON DELETE CASCADE,
    vehicle_id INTEGER NOT NULL REFERENCES jourvolt_vehicles(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    field_name TEXT NOT NULL CHECK (field_name IN ('Soc','PackVoltage','PackCurrent')),
    observed_at TIMESTAMPTZ NOT NULL,
    observed_at_text TEXT NOT NULL,
    value DOUBLE PRECISION,
    unit TEXT NOT NULL,
    source TEXT NOT NULL,
    time_basis TEXT NOT NULL,
    quality TEXT NOT NULL CHECK (quality IN ('observed','invalid')),
    reason TEXT NOT NULL DEFAULT '',
    value_hash TEXT NOT NULL,
    PRIMARY KEY(user_id,vehicle_id,event_id)
);
CREATE INDEX IF NOT EXISTS jourvolt_drive_sensor_samples_lookup_idx
    ON jourvolt_drive_sensor_samples(user_id,vehicle_id,source,observed_at,field_name,event_id);
-- TeslaMate archives carry per-drive outside temperature only; live MQTT
-- InsideTemp/OutsideTemp observations are the only cabin-temperature history.
-- Each accepted observation is recorded once, so the series is bounded by the
-- collector interval rather than by client polling.
CREATE TABLE IF NOT EXISTS jourvolt_climate_samples (
    user_id TEXT NOT NULL REFERENCES jourvolt_users(id) ON DELETE CASCADE,
    vehicle_id INTEGER NOT NULL REFERENCES jourvolt_vehicles(id) ON DELETE CASCADE,
    observed_at TIMESTAMPTZ NOT NULL,
    inside_temp_c DOUBLE PRECISION,
    outside_temp_c DOUBLE PRECISION,
    PRIMARY KEY (user_id, vehicle_id, observed_at)
);
CREATE INDEX IF NOT EXISTS jourvolt_climate_samples_lookup_idx
    ON jourvolt_climate_samples(user_id, vehicle_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS jourvolt_telemetry_event_buffer_expiry_idx ON jourvolt_telemetry_event_buffer(expires_at);
CREATE TABLE IF NOT EXISTS jourvolt_telemetry_route_points (
    id BIGSERIAL PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES jourvolt_users(id) ON DELETE CASCADE,
    vehicle_id INTEGER NOT NULL REFERENCES jourvolt_vehicles(id) ON DELETE CASCADE,
    observed_at TIMESTAMPTZ NOT NULL,
    latitude DOUBLE PRECISION NOT NULL,
    longitude DOUBLE PRECISION NOT NULL,
    speed DOUBLE PRECISION,
    power DOUBLE PRECISION,
    heading DOUBLE PRECISION,
    UNIQUE (user_id, vehicle_id, observed_at)
);
CREATE INDEX IF NOT EXISTS jourvolt_telemetry_route_points_lookup_idx ON jourvolt_telemetry_route_points(user_id, vehicle_id, observed_at);
CREATE TABLE IF NOT EXISTS jourvolt_telemetry_pairing (
    user_id TEXT NOT NULL REFERENCES jourvolt_users(id) ON DELETE CASCADE,
    vehicle_id INTEGER NOT NULL REFERENCES jourvolt_vehicles(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    error_class TEXT NOT NULL DEFAULT '',
	failure_stage TEXT NOT NULL DEFAULT '',
	upstream_status INTEGER,
	correlation_id TEXT NOT NULL DEFAULT '',
	config_synced BOOLEAN,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, vehicle_id)
);
CREATE TABLE IF NOT EXISTS jourvolt_telemetry_control_events (
    user_id TEXT NOT NULL REFERENCES jourvolt_users(id) ON DELETE CASCADE,
    vehicle_id INTEGER NOT NULL REFERENCES jourvolt_vehicles(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    event_name TEXT NOT NULL,
    topic_state TEXT NOT NULL,
    event_at TIMESTAMPTZ NOT NULL,
    ended_at TIMESTAMPTZ,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, vehicle_id, event_id)
);
CREATE INDEX IF NOT EXISTS jourvolt_telemetry_control_events_received_idx ON jourvolt_telemetry_control_events(received_at);
CREATE TABLE IF NOT EXISTS jourvolt_telemetry_sessions (
    id TEXT PRIMARY KEY,
	public_id INTEGER NOT NULL DEFAULT nextval('jourvolt_telemetry_session_public_id_seq') UNIQUE,
    user_id TEXT NOT NULL REFERENCES jourvolt_users(id) ON DELETE CASCADE,
    vehicle_id INTEGER NOT NULL REFERENCES jourvolt_vehicles(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('drive', 'charge')),
    started_at TIMESTAMPTZ NOT NULL,
    ended_at TIMESTAMPTZ,
    stop_candidate_at TIMESTAMPTZ,
    odometer_start DOUBLE PRECISION,
    odometer_end DOUBLE PRECISION,
    energy_added DOUBLE PRECISION,
    completion_key TEXT UNIQUE,
    route_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    charge_points_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    charge_energy_start DOUBLE PRECISION,
    charge_energy_field TEXT,
    source TEXT NOT NULL DEFAULT 'telemetry_mqtt',
    quality_state TEXT NOT NULL DEFAULT 'incomplete',
    quality_reason TEXT NOT NULL DEFAULT 'missing_evidence',
    source_instance_id TEXT,
    source_vehicle_id TEXT,
    source_record_id TEXT,
    start_address TEXT,
    end_address TEXT,
    address TEXT,
    cost DOUBLE PRECISION,
    UNIQUE (user_id, vehicle_id, kind, started_at)
);
CREATE TABLE IF NOT EXISTS jourvolt_history_archive_bindings (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES jourvolt_users(id) ON DELETE CASCADE,
    vehicle_id INTEGER NOT NULL REFERENCES jourvolt_vehicles(id) ON DELETE CASCADE,
    source_instance_id TEXT NOT NULL,
    source_vehicle_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    UNIQUE (user_id, vehicle_id, source_instance_id, source_vehicle_id)
);
CREATE TABLE IF NOT EXISTS jourvolt_battery_trend_evidence (
    ingest_seq BIGSERIAL PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES jourvolt_users(id) ON DELETE CASCADE,
    vehicle_id INTEGER NOT NULL REFERENCES jourvolt_vehicles(id) ON DELETE CASCADE,
    source_instance_id TEXT NOT NULL,
    source_vehicle_id TEXT NOT NULL,
    source_record_id TEXT NOT NULL,
    started_at TIMESTAMPTZ NOT NULL,
    ended_at TIMESTAMPTZ NOT NULL,
    payload_json TEXT NOT NULL,
    payload_sha256 TEXT NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, vehicle_id, source_instance_id, source_vehicle_id, source_record_id)
);
CREATE INDEX IF NOT EXISTS jourvolt_battery_trend_evidence_scope_seq_idx
    ON jourvolt_battery_trend_evidence(user_id, vehicle_id, ingest_seq);
CREATE TABLE IF NOT EXISTS jourvolt_battery_trend_batches (
    user_id TEXT NOT NULL REFERENCES jourvolt_users(id) ON DELETE CASCADE,
    vehicle_id INTEGER NOT NULL REFERENCES jourvolt_vehicles(id) ON DELETE CASCADE,
    source_instance_id TEXT NOT NULL,
    source_vehicle_id TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    payload_sha256 TEXT NOT NULL,
    inserted_count INTEGER NOT NULL,
    unchanged_count INTEGER NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, vehicle_id, source_instance_id, source_vehicle_id, batch_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS jourvolt_telemetry_open_session_idx ON jourvolt_telemetry_sessions(user_id, vehicle_id, kind) WHERE ended_at IS NULL;
ALTER TABLE jourvolt_telemetry_event_buffer ADD COLUMN IF NOT EXISTS receive_sequence BIGINT NOT NULL DEFAULT 0;
ALTER TABLE jourvolt_telemetry_latest ADD COLUMN IF NOT EXISTS receive_sequence BIGINT NOT NULL DEFAULT 0;
ALTER TABLE jourvolt_telemetry_sessions ADD COLUMN IF NOT EXISTS completion_key TEXT;
ALTER TABLE jourvolt_telemetry_sessions ADD COLUMN IF NOT EXISTS public_id INTEGER;
ALTER TABLE jourvolt_telemetry_sessions ADD COLUMN IF NOT EXISTS charge_energy_start DOUBLE PRECISION;
ALTER TABLE jourvolt_telemetry_sessions ADD COLUMN IF NOT EXISTS charge_energy_field TEXT;
ALTER TABLE jourvolt_telemetry_sessions ADD COLUMN IF NOT EXISTS charge_points_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE jourvolt_telemetry_sessions ADD COLUMN IF NOT EXISTS quality_state TEXT NOT NULL DEFAULT 'incomplete';
ALTER TABLE jourvolt_telemetry_sessions ADD COLUMN IF NOT EXISTS quality_reason TEXT NOT NULL DEFAULT 'missing_evidence';
ALTER TABLE jourvolt_telemetry_sessions ADD COLUMN IF NOT EXISTS source_instance_id TEXT;
ALTER TABLE jourvolt_telemetry_sessions ADD COLUMN IF NOT EXISTS source_vehicle_id TEXT;
ALTER TABLE jourvolt_telemetry_sessions ADD COLUMN IF NOT EXISTS source_record_id TEXT;
ALTER TABLE jourvolt_telemetry_sessions ADD COLUMN IF NOT EXISTS start_address TEXT;
ALTER TABLE jourvolt_telemetry_sessions ADD COLUMN IF NOT EXISTS end_address TEXT;
ALTER TABLE jourvolt_telemetry_sessions ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE jourvolt_telemetry_sessions ADD COLUMN IF NOT EXISTS cost DOUBLE PRECISION;
ALTER TABLE jourvolt_telemetry_sessions DROP CONSTRAINT IF EXISTS jourvolt_telemetry_sessions_user_id_vehicle_id_kind_started_at_key;
ALTER TABLE jourvolt_telemetry_sessions DROP CONSTRAINT IF EXISTS jourvolt_telemetry_sessions_user_id_vehicle_id_kind_started_key;
CREATE UNIQUE INDEX IF NOT EXISTS jourvolt_telemetry_sessions_native_identity_idx
  ON jourvolt_telemetry_sessions(user_id, vehicle_id, kind, started_at)
  WHERE source <> 'teslamate_archive';
CREATE UNIQUE INDEX IF NOT EXISTS jourvolt_telemetry_sessions_archive_identity_idx
  ON jourvolt_telemetry_sessions(user_id, vehicle_id, kind, source_instance_id, source_vehicle_id, source_record_id)
  WHERE source = 'teslamate_archive';
ALTER TABLE jourvolt_telemetry_route_points ADD COLUMN IF NOT EXISTS speed DOUBLE PRECISION;
ALTER TABLE jourvolt_telemetry_route_points ADD COLUMN IF NOT EXISTS power DOUBLE PRECISION;
ALTER TABLE jourvolt_telemetry_route_points ADD COLUMN IF NOT EXISTS heading DOUBLE PRECISION;
ALTER TABLE jourvolt_telemetry_pairing ADD COLUMN IF NOT EXISTS config_synced BOOLEAN;
ALTER TABLE jourvolt_telemetry_pairing ADD COLUMN IF NOT EXISTS failure_stage TEXT NOT NULL DEFAULT '';
ALTER TABLE jourvolt_telemetry_pairing ADD COLUMN IF NOT EXISTS upstream_status INTEGER;
ALTER TABLE jourvolt_telemetry_pairing ADD COLUMN IF NOT EXISTS correlation_id TEXT NOT NULL DEFAULT '';
ALTER TABLE jourvolt_telemetry_sessions ALTER COLUMN public_id SET DEFAULT nextval('jourvolt_telemetry_session_public_id_seq');
UPDATE jourvolt_telemetry_sessions SET public_id=nextval('jourvolt_telemetry_session_public_id_seq') WHERE public_id IS NULL;
ALTER TABLE jourvolt_telemetry_sessions ALTER COLUMN public_id SET NOT NULL;
-- Startup establishes structure only. Existing record grades are immutable here;
-- any historical reclassification needs a separately authorized migration.
CREATE UNIQUE INDEX IF NOT EXISTS jourvolt_telemetry_sessions_completion_key_idx ON jourvolt_telemetry_sessions(completion_key) WHERE completion_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS jourvolt_telemetry_sessions_public_id_idx ON jourvolt_telemetry_sessions(public_id);
`

func ensureTelemetrySchema(ctx context.Context, pool *pgxpool.Pool) error {
	if pool == nil {
		return errors.New("telemetry schema requires postgres")
	}
	_, err := pool.Exec(ctx, telemetrySchema)
	return err
}

type telemetryPostgresIngestResult struct {
	Accepted int
	Mapped   bool
}

func (s *telemetryService) ingestPostgres(ctx context.Context, record telemetryRecord) (int, error) {
	result, err := s.ingestPostgresWithMapping(ctx, record)
	return result.Accepted, err
}

func (s *telemetryService) ingestPostgresWithMapping(ctx context.Context, record telemetryRecord) (telemetryPostgresIngestResult, error) {
	if s.store == nil || s.store.pool == nil {
		return telemetryPostgresIngestResult{}, nil
	}
	tx, err := s.store.pool.Begin(ctx)
	if err != nil {
		return telemetryPostgresIngestResult{}, err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, `SELECT user_id, vehicle_id FROM jourvolt_telemetry_vehicle_keys WHERE vin_hash=$1 FOR KEY SHARE`, record.VINHash)
	if err != nil {
		return telemetryPostgresIngestResult{}, err
	}
	refs := make([]telemetryVehicleRef, 0)
	for rows.Next() {
		var ref telemetryVehicleRef
		if err := rows.Scan(&ref.UserID, &ref.VehicleID); err != nil {
			rows.Close()
			return telemetryPostgresIngestResult{}, err
		}
		refs = append(refs, ref)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return telemetryPostgresIngestResult{}, err
	}
	rows.Close()
	if len(refs) == 0 {
		if err := tx.Commit(ctx); err != nil {
			return telemetryPostgresIngestResult{}, err
		}
		return telemetryPostgresIngestResult{Mapped: false}, nil
	}
	accepted := 0
	for _, ref := range refs {
		recordedSensor, err := recordDriveSensorObservation(ctx, tx, ref, record)
		if err != nil {
			return telemetryPostgresIngestResult{}, err
		}
		recordedSOC, err := recordSOCObservation(ctx, tx, ref, record)
		if err != nil {
			return telemetryPostgresIngestResult{}, err
		}
		recordedObservation := recordedSOC || recordedSensor
		if recordedObservation {
			accepted++
		}
		valueHash := hashTelemetryValue(record.Value)
		var previousHash string
		var previousObservedAt time.Time
		previousErr := tx.QueryRow(ctx, `SELECT value_hash, observed_at FROM jourvolt_telemetry_latest WHERE user_id=$1 AND vehicle_id=$2 AND field_name=$3 FOR UPDATE`, ref.UserID, ref.VehicleID, record.FieldName).Scan(&previousHash, &previousObservedAt)
		if previousErr != nil && !errors.Is(previousErr, pgx.ErrNoRows) {
			return telemetryPostgresIngestResult{}, previousErr
		}
		// Equal-time, different-value counter/mode messages are conflicting
		// observations, not harmless duplicates. Do not replace latest with
		// an arbitrarily ordered value; retain the event in the open session
		// so a reset or AC/DC contradiction invalidates its completion metric.
		// Earlier timestamps and equal-time identical values remain no-ops.
		safetyField := record.FieldName == "DCChargingEnergyIn" ||
			record.FieldName == "ACChargingEnergyIn" ||
			record.FieldName == "ChargerPhases" ||
			record.FieldName == "FastChargerPresent" || isChargeSensorField(record.FieldName)
		sameTimeSafetyConflict := safetyField && previousErr == nil &&
			record.ObservedAt.UTC().Truncate(time.Microsecond).Equal(previousObservedAt.UTC().Truncate(time.Microsecond)) && previousHash != valueHash
		if previousErr == nil && !record.ObservedAt.After(previousObservedAt) && !sameTimeSafetyConflict {
			continue
		}
		var inserted bool
		err = tx.QueryRow(ctx, `
INSERT INTO jourvolt_telemetry_event_buffer(event_id, user_id, vehicle_id, field_name, observed_at, receive_sequence, expires_at)
VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $5::timestamptz + interval '24 hours')
ON CONFLICT (event_id, user_id, vehicle_id) DO NOTHING
RETURNING true`, record.EventID, ref.UserID, ref.VehicleID, record.FieldName, record.ObservedAt, record.ReceiveSequence).Scan(&inserted)
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return telemetryPostgresIngestResult{}, err
		}
		if sameTimeSafetyConflict {
			// The event-buffer insert above is the idempotence fence. The
			// observation is persisted as a session point, while latest stays
			// at its original ambiguous timestamp and value.
			if !recordedObservation {
				accepted++
			}
			if err := applyPostgresSessionEvent(ctx, tx, ref, record, s.config.StopDebounce, isChargeSensorField(record.FieldName)); err != nil {
				return telemetryPostgresIngestResult{}, err
			}
			continue
		}
		encoded, err := json.Marshal(record.Value)
		if err != nil {
			return telemetryPostgresIngestResult{}, err
		}
		commandTag, err := tx.Exec(ctx, `
INSERT INTO jourvolt_telemetry_latest(user_id, vehicle_id, field_name, value_json, observed_at, source, value_hash, receive_sequence)
VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)
ON CONFLICT (user_id, vehicle_id, field_name) DO UPDATE SET value_json=EXCLUDED.value_json, observed_at=EXCLUDED.observed_at, source=EXCLUDED.source, value_hash=EXCLUDED.value_hash, updated_at=now()
WHERE EXCLUDED.observed_at > jourvolt_telemetry_latest.observed_at`, ref.UserID, ref.VehicleID, record.FieldName, encoded, record.ObservedAt, record.Source, valueHash, record.ReceiveSequence)
		if err != nil {
			return telemetryPostgresIngestResult{}, err
		}
		if commandTag.RowsAffected() == 0 {
			continue
		}
		if !recordedObservation {
			accepted++
		}
		if err := recordClimateSample(ctx, tx, ref, record); err != nil {
			return telemetryPostgresIngestResult{}, err
		}
		if err := applyPostgresSessionEvent(ctx, tx, ref, record, s.config.StopDebounce, false); err != nil {
			return telemetryPostgresIngestResult{}, err
		}
	}
	if _, err := tx.Exec(ctx, `DELETE FROM jourvolt_telemetry_event_buffer WHERE expires_at < now()`); err != nil {
		return telemetryPostgresIngestResult{}, err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM jourvolt_climate_samples WHERE observed_at < now() - interval '400 days'`); err != nil {
		return telemetryPostgresIngestResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return telemetryPostgresIngestResult{}, err
	}
	return telemetryPostgresIngestResult{Accepted: accepted, Mapped: true}, nil
}

func insertDownsampledRoutePoint(ctx context.Context, tx pgx.Tx, ref telemetryVehicleRef, point telemetryRoutePoint) error {
	var last time.Time
	err := tx.QueryRow(ctx, `SELECT COALESCE(max(observed_at), 'epoch'::timestamptz) FROM jourvolt_telemetry_route_points WHERE user_id=$1 AND vehicle_id=$2`, ref.UserID, ref.VehicleID).Scan(&last)
	if err != nil {
		return err
	}
	if !last.Equal(time.Unix(0, 0).UTC()) && point.ObservedAt.Sub(last) < 10*time.Second {
		return nil
	}
	_, err = tx.Exec(ctx, `INSERT INTO jourvolt_telemetry_route_points(user_id, vehicle_id, observed_at, latitude, longitude, speed, power, heading) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`, ref.UserID, ref.VehicleID, point.ObservedAt, point.Latitude, point.Longitude, point.Speed, point.Power, point.Heading)
	return err
}

// recordClimateSample stores live cabin/ambient temperature observations.
// TeslaMate's archive only reports one outside average per drive, so this is
// the only source of an inside-temperature history. Implausible values are
// dropped rather than plotted; nil values never erase a recorded column.
func recordClimateSample(ctx context.Context, tx pgx.Tx, ref telemetryVehicleRef, record telemetryRecord) error {
	if record.FieldName != "InsideTemp" && record.FieldName != "OutsideTemp" {
		return nil
	}
	value := floatPointerFromNumber(record.Value)
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) || *value < -60 || *value > 80 {
		return nil
	}
	var inside, outside *float64
	if record.FieldName == "InsideTemp" {
		inside = value
	} else {
		outside = value
	}
	_, err := tx.Exec(ctx, `
INSERT INTO jourvolt_climate_samples(user_id, vehicle_id, observed_at, inside_temp_c, outside_temp_c)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (user_id, vehicle_id, observed_at) DO UPDATE SET
    inside_temp_c = COALESCE(EXCLUDED.inside_temp_c, jourvolt_climate_samples.inside_temp_c),
    outside_temp_c = COALESCE(EXCLUDED.outside_temp_c, jourvolt_climate_samples.outside_temp_c)`,
		ref.UserID, ref.VehicleID, record.ObservedAt, inside, outside)
	return err
}

func applyPostgresSessionEvent(ctx context.Context, tx pgx.Tx, ref telemetryVehicleRef, record telemetryRecord, debounce time.Duration, sampleConflict bool) error {
	rows, err := tx.Query(ctx, `SELECT id, public_id, kind, started_at, ended_at, stop_candidate_at, odometer_start, odometer_end, energy_added, charge_energy_start, charge_energy_field, route_json, charge_points_json, source, quality_state, quality_reason FROM jourvolt_telemetry_sessions WHERE user_id=$1 AND vehicle_id=$2 AND ended_at IS NULL ORDER BY started_at FOR UPDATE`, ref.UserID, ref.VehicleID)
	if err != nil {
		return err
	}
	snapshot := telemetrySessionMachineSnapshot{}
	for rows.Next() {
		var id, kind string
		var publicID int
		var startedAt time.Time
		var endedAt, stopCandidate *time.Time
		var odometerStart, odometerEnd, energyAdded *float64
		var chargeEnergyStart *float64
		var chargeEnergyField *string
		var routeJSON []byte
		var chargePointsJSON []byte
		var source, qualityState, qualityReason string
		if err := rows.Scan(&id, &publicID, &kind, &startedAt, &endedAt, &stopCandidate, &odometerStart, &odometerEnd, &energyAdded, &chargeEnergyStart, &chargeEnergyField, &routeJSON, &chargePointsJSON, &source, &qualityState, &qualityReason); err != nil {
			rows.Close()
			return err
		}
		open := &telemetrySession{ID: id, PublicID: publicID, Kind: kind, StartAt: startedAt, EndAt: endedAt, OdometerStart: odometerStart, OdometerEnd: odometerEnd, EnergyAdded: energyAdded, Source: source, QualityState: qualityState, QualityReason: qualityReason}
		_ = json.Unmarshal(routeJSON, &open.Route)
		_ = json.Unmarshal(chargePointsJSON, &open.ChargePoints)
		if kind == "drive" {
			snapshot.Drive = open
		} else if kind == "charge" {
			snapshot.Charge = open
			snapshot.ChargeEnergyStart = cloneFloat(chargeEnergyStart)
			if chargeEnergyField != nil {
				snapshot.ChargeEnergyField = *chargeEnergyField
			}
		}
		if kind == "drive" {
			snapshot.StopCandidate = stopCandidate
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	if err := loadTelemetryMachineObservations(ctx, tx, ref, &snapshot); err != nil {
		return err
	}
	machine := newTelemetrySessionMachineFromSnapshot(debounce, snapshot)
	machine.apply(telemetrySessionEvent{FieldName: record.FieldName, Value: record.Value, ObservedAt: record.ObservedAt, EventID: record.EventID, SampleConflict: sampleConflict})
	if record.FieldName == "Location" {
		var point *telemetryRoutePoint
		if machine.drive != nil && len(machine.drive.Route) > 0 {
			candidate := machine.drive.Route[len(machine.drive.Route)-1]
			point = &candidate
		} else if completed, ok := lastCompletedSession(machine.completedSessions(), "drive"); ok && len(completed.Route) > 0 {
			candidate := completed.Route[len(completed.Route)-1]
			point = &candidate
		}
		if point != nil && point.ObservedAt.Equal(record.ObservedAt) {
			if err := insertDownsampledRoutePoint(ctx, tx, ref, *point); err != nil {
				return err
			}
		}
	}
	for _, kind := range []string{"drive", "charge"} {
		var previous *telemetrySession
		if kind == "drive" {
			previous = snapshot.Drive
		} else {
			previous = snapshot.Charge
		}
		var open *telemetrySession
		if kind == "drive" {
			open = machine.drive
		} else {
			open = machine.charge
		}
		if previous != nil && open == nil {
			completed, ok := lastCompletedSession(machine.completedSessions(), kind)
			if !ok {
				continue
			}
			route, _ := json.Marshal(completed.Route)
			// Existing JSON records contain a bounded energy contract at the
			// last observation, permitting list reads without full traces.
			if completed.Kind == "charge" && completed.Source == "telemetry_mqtt" && len(completed.ChargePoints) > 0 {
				completed.ChargePoints[len(completed.ChargePoints)-1].EnergyContract = completedSessionEnergyContract(completed)
			}
			chargePoints, _ := json.Marshal(completed.ChargePoints)
			qualityState, qualityReason := classifyTelemetrySession(completed)
			if _, err := tx.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET ended_at=$1, odometer_start=$2, odometer_end=$3, energy_added=$4, route_json=$5::jsonb, charge_points_json=$6::jsonb, stop_candidate_at=NULL, completion_key=$7, source='telemetry_mqtt', quality_state=$8, quality_reason=$9 WHERE id=$10 AND ended_at IS NULL`, completed.EndAt, completed.OdometerStart, completed.OdometerEnd, completed.EnergyAdded, route, chargePoints, completed.CompletionKey, qualityState, qualityReason, completed.ID); err != nil {
				return err
			}
			continue
		}
		if open == nil {
			continue
		}
		route, _ := json.Marshal(open.Route)
		chargePoints, _ := json.Marshal(open.ChargePoints)
		if previous == nil {
			// Only new rows receive scoped IDs; loaded legacy sessions keep their identity.
			open.ID = scopedSessionID("fleet_telemetry", ref.UserID, ref.VehicleID, open.Kind, open.StartAt.UTC().Format(time.RFC3339Nano))
			energyStart := (*float64)(nil)
			energyField := ""
			if kind == "charge" {
				energyStart, energyField = machine.chargeEnergyStart, machine.chargeEnergyField
			}
			qualityState, qualityReason := classifyTelemetrySession(*open)
			// A scoped replay may match a legacy/completed native row. Preserve its
			// identity; a different scope's global ID conflict must fail the transaction.
			if err := tx.QueryRow(ctx, `INSERT INTO jourvolt_telemetry_sessions(id, user_id, vehicle_id, kind, started_at, odometer_start, energy_added, route_json, charge_points_json, charge_energy_start, charge_energy_field, source, quality_state, quality_reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,'telemetry_mqtt',$12,$13) ON CONFLICT (user_id, vehicle_id, kind, started_at) WHERE source <> 'teslamate_archive' DO UPDATE SET id=jourvolt_telemetry_sessions.id WHERE jourvolt_telemetry_sessions.source=EXCLUDED.source RETURNING id, public_id`, open.ID, ref.UserID, ref.VehicleID, open.Kind, open.StartAt, open.OdometerStart, open.EnergyAdded, route, chargePoints, energyStart, energyField, qualityState, qualityReason).Scan(&open.ID, &open.PublicID); err != nil {
				return err
			}
			continue
		}
		candidate := machine.stopCandidate
		if kind == "charge" {
			candidate = nil
		}
		energyStart := (*float64)(nil)
		energyField := ""
		if kind == "charge" {
			energyStart, energyField = machine.chargeEnergyStart, machine.chargeEnergyField
		}
		qualityState, qualityReason := classifyTelemetrySession(*open)
		if _, err := tx.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET stop_candidate_at=$1, odometer_start=$2, odometer_end=$3, energy_added=$4, route_json=$5::jsonb, charge_points_json=$6::jsonb, charge_energy_start=$7, charge_energy_field=$8, source='telemetry_mqtt', quality_state=$9, quality_reason=$10 WHERE id=$11`, candidate, open.OdometerStart, open.OdometerEnd, open.EnergyAdded, route, chargePoints, energyStart, energyField, qualityState, qualityReason, open.ID); err != nil {
			return err
		}
	}
	return nil
}

func lastCompletedSession(sessions []telemetrySession, kind string) (telemetrySession, bool) {
	for index := len(sessions) - 1; index >= 0; index-- {
		if sessions[index].Kind == kind {
			return sessions[index], true
		}
	}
	return telemetrySession{}, false
}

func loadTelemetryMachineObservations(ctx context.Context, tx pgx.Tx, ref telemetryVehicleRef, snapshot *telemetrySessionMachineSnapshot) error {
	rows, err := tx.Query(ctx, `SELECT field_name, value_json, observed_at FROM jourvolt_telemetry_latest WHERE user_id=$1 AND vehicle_id=$2`, ref.UserID, ref.VehicleID)
	if err != nil {
		return err
	}
	defer rows.Close()
	if snapshot.LastByField == nil {
		snapshot.LastByField = make(map[string]time.Time)
	}
	for rows.Next() {
		var field string
		var valueJSON []byte
		var observedAt time.Time
		if err := rows.Scan(&field, &valueJSON, &observedAt); err != nil {
			return err
		}
		snapshot.LastByField[field] = observedAt
		var value any
		if err := json.Unmarshal(valueJSON, &value); err != nil {
			continue
		}
		number, ok := numberFromJSONValue(value)
		if !ok {
			continue
		}
		switch field {
		case "VehicleSpeed":
			snapshot.LastSpeed, snapshot.LastSpeedAt = &number, observedAt
		case "GpsHeading":
			snapshot.LastHeading, snapshot.LastHeadingAt = &number, observedAt
		case "ACChargingPower", "DCChargingPower":
			snapshot.LastPower, snapshot.LastPowerAt = &number, observedAt
		}
	}
	return rows.Err()
}

func (s *telemetryService) latestPostgres(ctx context.Context, userID string, vehicleID int) (telemetrySnapshot, bool, error) {
	if s.store == nil || s.store.pool == nil {
		return telemetrySnapshot{}, false, nil
	}
	rows, err := s.store.pool.Query(ctx, `SELECT field_name, value_json, observed_at, source FROM jourvolt_telemetry_latest WHERE user_id=$1 AND vehicle_id=$2`, userID, vehicleID)
	if err != nil {
		return telemetrySnapshot{}, false, err
	}
	defer rows.Close()
	snapshot := telemetrySnapshot{Fields: map[string]any{}, FieldObservedAt: map[string]time.Time{}, FieldSources: map[string]string{}, Source: "telemetry_mqtt"}
	for rows.Next() {
		var field, source string
		var valueJSON []byte
		var observedAt time.Time
		if err := rows.Scan(&field, &valueJSON, &observedAt, &source); err != nil {
			return telemetrySnapshot{}, false, err
		}
		var value any
		if err := json.Unmarshal(valueJSON, &value); err != nil {
			return telemetrySnapshot{}, false, err
		}
		snapshot.Fields[field] = value
		snapshot.FieldObservedAt[field] = observedAt
		snapshot.FieldSources[field] = source
		if observedAt.After(snapshot.ObservedAt) {
			snapshot.ObservedAt = observedAt
		}
		if source != "" {
			snapshot.Source = source
		}
	}
	if err := rows.Err(); err != nil {
		return telemetrySnapshot{}, false, err
	}
	return snapshot, len(snapshot.Fields) > 0, nil
}

func (s *telemetryService) historyPostgres(ctx context.Context, userID string, vehicleID int, kind string) ([]telemetrySession, time.Time, error) {
	if s.store == nil || s.store.pool == nil {
		return nil, time.Time{}, nil
	}
	rows, err := s.store.pool.Query(ctx, `SELECT id, public_id, started_at, ended_at, odometer_start, odometer_end, energy_added, route_json, charge_points_json, source, quality_state, quality_reason, COALESCE(source_instance_id,''), COALESCE(source_vehicle_id,''), COALESCE(source_record_id,''), start_address, end_address, address, cost FROM jourvolt_telemetry_sessions WHERE user_id=$1 AND vehicle_id=$2 AND kind=$3 AND ended_at IS NOT NULL AND quality_state != 'quarantined' ORDER BY started_at DESC`, userID, vehicleID, kind)
	if err != nil {
		return nil, time.Time{}, err
	}
	defer rows.Close()
	result := make([]telemetrySession, 0)
	var startedAt time.Time
	for rows.Next() {
		var session telemetrySession
		var routeJSON []byte
		var chargePointsJSON []byte
		if err := rows.Scan(&session.ID, &session.PublicID, &session.StartAt, &session.EndAt, &session.OdometerStart, &session.OdometerEnd, &session.EnergyAdded, &routeJSON, &chargePointsJSON, &session.Source, &session.QualityState, &session.QualityReason, &session.SourceInstanceID, &session.SourceVehicleID, &session.SourceRecordID, &session.StartAddress, &session.EndAddress, &session.Address, &session.Cost); err != nil {
			return nil, time.Time{}, err
		}
		if session.Source == "teslamate_archive" {
			_ = json.Unmarshal(routeJSON, &session.ArchiveRoute)
			for _, point := range session.ArchiveRoute {
				if point.Latitude == nil || point.Longitude == nil {
					continue
				}
				observedAt, err := time.Parse(time.RFC3339, point.Date)
				if err != nil {
					continue
				}
				session.Route = append(session.Route, telemetryRoutePoint{ObservedAt: observedAt, Latitude: *point.Latitude, Longitude: *point.Longitude, Speed: point.Speed, Power: point.Power, Heading: point.Heading, BatteryLevel: cloneInt(observedRouteBatteryLevel(point.BatteryLevel))})
			}
		} else {
			_ = json.Unmarshal(routeJSON, &session.Route)
		}
		_ = json.Unmarshal(chargePointsJSON, &session.ChargePoints)
		result = append(result, session)
		if startedAt.IsZero() || session.StartAt.Before(startedAt) {
			startedAt = session.StartAt
		}
	}
	if err := rows.Err(); err != nil {
		return nil, time.Time{}, err
	}
	return result, startedAt, nil
}

func (s *telemetryService) historyDetailPostgres(ctx context.Context, userID string, vehicleID int, kind string, publicID int) (telemetrySession, bool, error) {
	if s.store == nil || s.store.pool == nil {
		return telemetrySession{}, false, nil
	}
	var session telemetrySession
	var routeJSON, chargePointsJSON []byte
	err := s.store.pool.QueryRow(ctx, `SELECT id, public_id, started_at, ended_at, odometer_start, odometer_end, energy_added,
        route_json, charge_points_json, source, quality_state, quality_reason,
        COALESCE(source_instance_id,''), COALESCE(source_vehicle_id,''), COALESCE(source_record_id,''),
        start_address, end_address, address, cost
        FROM jourvolt_telemetry_sessions
        WHERE user_id=$1 AND vehicle_id=$2 AND kind=$3 AND public_id=$4
          AND ended_at IS NOT NULL AND quality_state != 'quarantined'`, userID, vehicleID, kind, publicID).Scan(
		&session.ID, &session.PublicID, &session.StartAt, &session.EndAt,
		&session.OdometerStart, &session.OdometerEnd, &session.EnergyAdded,
		&routeJSON, &chargePointsJSON, &session.Source, &session.QualityState, &session.QualityReason,
		&session.SourceInstanceID, &session.SourceVehicleID, &session.SourceRecordID,
		&session.StartAddress, &session.EndAddress, &session.Address, &session.Cost,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return telemetrySession{}, false, nil
	}
	if err != nil {
		return telemetrySession{}, false, err
	}
	if session.Source == "teslamate_archive" {
		if err := json.Unmarshal(routeJSON, &session.ArchiveRoute); err != nil {
			return telemetrySession{}, false, err
		}
		for _, point := range session.ArchiveRoute {
			if point.Latitude == nil || point.Longitude == nil {
				continue
			}
			observedAt, parseErr := time.Parse(time.RFC3339, point.Date)
			if parseErr != nil {
				continue
			}
			session.Route = append(session.Route, telemetryRoutePoint{ObservedAt: observedAt, Latitude: *point.Latitude, Longitude: *point.Longitude, Speed: point.Speed, Power: point.Power, Heading: point.Heading, BatteryLevel: cloneInt(observedRouteBatteryLevel(point.BatteryLevel))})
		}
	} else if err := json.Unmarshal(routeJSON, &session.Route); err != nil {
		return telemetrySession{}, false, err
	}
	if err := json.Unmarshal(chargePointsJSON, &session.ChargePoints); err != nil {
		return telemetrySession{}, false, err
	}
	return session, true, nil
}

func (s *telemetryService) historySummariesPostgres(ctx context.Context, userID string, vehicleID int, kind string) ([]telemetrySession, time.Time, error) {
	if s.store == nil || s.store.pool == nil {
		return nil, time.Time{}, nil
	}
	rows, err := s.store.pool.Query(ctx, `SELECT id, public_id, started_at, ended_at, odometer_start, odometer_end, energy_added,
        source, quality_state, quality_reason, COALESCE(source_instance_id,''), COALESCE(source_vehicle_id,''), COALESCE(source_record_id,''),
        start_address, end_address, address, cost,
        NULLIF(route_json->0->>'latitude','')::double precision,
        NULLIF(route_json->0->>'longitude','')::double precision,
        NULLIF(route_json->(jsonb_array_length(route_json)-1)->>'latitude','')::double precision,
        NULLIF(route_json->(jsonb_array_length(route_json)-1)->>'longitude','')::double precision
        FROM jourvolt_telemetry_sessions
        WHERE user_id=$1 AND vehicle_id=$2 AND kind=$3 AND ended_at IS NOT NULL AND quality_state != 'quarantined'
        ORDER BY started_at DESC`, userID, vehicleID, kind)
	if err != nil {
		return nil, time.Time{}, err
	}
	defer rows.Close()
	result := make([]telemetrySession, 0)
	var earliest time.Time
	for rows.Next() {
		var session telemetrySession
		var startLatitude, startLongitude, endLatitude, endLongitude *float64
		if err := rows.Scan(
			&session.ID, &session.PublicID, &session.StartAt, &session.EndAt,
			&session.OdometerStart, &session.OdometerEnd, &session.EnergyAdded,
			&session.Source, &session.QualityState, &session.QualityReason,
			&session.SourceInstanceID, &session.SourceVehicleID, &session.SourceRecordID,
			&session.StartAddress, &session.EndAddress, &session.Address, &session.Cost,
			&startLatitude, &startLongitude, &endLatitude, &endLongitude,
		); err != nil {
			return nil, time.Time{}, err
		}
		if startLatitude != nil && startLongitude != nil {
			session.Route = append(session.Route, telemetryRoutePoint{ObservedAt: session.StartAt, Latitude: *startLatitude, Longitude: *startLongitude})
		}
		if endLatitude != nil && endLongitude != nil {
			observedAt := session.StartAt
			if session.EndAt != nil {
				observedAt = *session.EndAt
			}
			session.Route = append(session.Route, telemetryRoutePoint{ObservedAt: observedAt, Latitude: *endLatitude, Longitude: *endLongitude})
		}
		result = append(result, session)
		if earliest.IsZero() || session.StartAt.Before(earliest) {
			earliest = session.StartAt
		}
	}
	if err := rows.Err(); err != nil {
		return nil, time.Time{}, err
	}
	return result, earliest, nil
}

func (s *telemetryService) quarantinedSessionCount(ctx context.Context, userID string, vehicleID int, kind string) (int, error) {
	if s == nil || s.store == nil || s.store.pool == nil {
		return 0, nil
	}
	var count int
	err := s.store.pool.QueryRow(ctx, `
SELECT COUNT(*) FROM jourvolt_telemetry_sessions
WHERE user_id=$1 AND vehicle_id=$2 AND kind=$3 AND ended_at IS NOT NULL AND quality_state='quarantined'`, userID, vehicleID, kind).Scan(&count)
	return count, err
}

func (s *telemetryService) openSessionPostgres(ctx context.Context, userID string, vehicleID int, kind string) (telemetrySession, bool, error) {
	if s.store == nil || s.store.pool == nil {
		return telemetrySession{}, false, nil
	}
	var session telemetrySession
	var routeJSON []byte
	var chargePointsJSON []byte
	err := s.store.pool.QueryRow(ctx, `SELECT id, public_id, started_at, odometer_start, odometer_end, energy_added, route_json, charge_points_json FROM jourvolt_telemetry_sessions WHERE user_id=$1 AND vehicle_id=$2 AND kind=$3 AND ended_at IS NULL`, userID, vehicleID, kind).Scan(&session.ID, &session.PublicID, &session.StartAt, &session.OdometerStart, &session.OdometerEnd, &session.EnergyAdded, &routeJSON, &chargePointsJSON)
	if errors.Is(err, pgx.ErrNoRows) {
		return telemetrySession{}, false, nil
	}
	if err != nil {
		return telemetrySession{}, false, err
	}
	session.Kind = kind
	_ = json.Unmarshal(routeJSON, &session.Route)
	_ = json.Unmarshal(chargePointsJSON, &session.ChargePoints)
	return session, true, nil
}

func (s *telemetryService) finalizeDuePostgres(ctx context.Context, now time.Time) (int, error) {
	if s.store == nil || s.store.pool == nil {
		return 0, nil
	}
	debounce := defaultDriveStopDebounce
	if s.config != nil && s.config.StopDebounce > 0 {
		debounce = s.config.StopDebounce
	}
	tx, err := s.store.pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	return finalizeDuePostgresTx(ctx, tx, now, debounce)
}

func finalizeDuePostgresTx(ctx context.Context, tx pgx.Tx, now time.Time, debounce time.Duration) (int, error) {
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, `SELECT id, public_id, started_at, stop_candidate_at FROM jourvolt_telemetry_sessions WHERE kind='drive' AND ended_at IS NULL AND stop_candidate_at IS NOT NULL FOR UPDATE`)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	due := make([]telemetrySession, 0)
	for rows.Next() {
		var session telemetrySession
		var candidate time.Time
		if err := rows.Scan(&session.ID, &session.PublicID, &session.StartAt, &candidate); err != nil {
			return 0, err
		}
		if now.Before(candidate.Add(debounce)) {
			continue
		}
		end := candidate.Add(debounce)
		session.Kind, session.EndAt = "drive", &end
		due = append(due, session)
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}
	rows.Close()
	completed := 0
	for _, session := range due {
		key := sessionCompletionKey(session)
		tag, err := tx.Exec(ctx, `UPDATE jourvolt_telemetry_sessions SET ended_at=$1, stop_candidate_at=NULL, completion_key=$2 WHERE id=$3 AND ended_at IS NULL`, *session.EndAt, key, session.ID)
		if err != nil {
			return 0, err
		}
		completed += int(tag.RowsAffected())
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return completed, nil
}

func telemetryStoreError(operation string, err error) error {
	if err == nil {
		return nil
	}
	return fmt.Errorf("telemetry %s: %w", operation, err)
}
