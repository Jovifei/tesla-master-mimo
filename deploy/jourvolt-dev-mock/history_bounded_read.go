package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const boundedHistoryReadTimeout = 5 * time.Second

type boundedHistoryMetadata struct {
	Total       int
	Qualified   int
	Quarantined int
	StartedAt   *time.Time
	Source      string
}

type boundedHistoryPageRow struct {
	Session           telemetrySession
	StartBatteryLevel *int
	EndBatteryLevel   *int
	Metrics           historySampleMetrics
	ChargeLatitude    *float64
	ChargeLongitude   *float64
	DriveStartPoint   *telemetryRoutePoint
	DriveEndPoint     *telemetryRoutePoint
	EnergyContract    map[string]any
	Sequence          int
}

type historyContextReader struct {
	ctx context.Context
	r   *bytes.Reader
}

func (r *historyContextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

func decodeHistoryJSONContext(ctx context.Context, data []byte, target any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	decoder := json.NewDecoder(&historyContextReader{ctx: ctx, r: bytes.NewReader(data)})
	if err := decoder.Decode(target); err != nil {
		return err
	}
	return ctx.Err()
}

func decodeFleetChargePoints(ctx context.Context, data []byte) ([]telemetryChargePoint, error) {
	var points []struct {
		telemetryChargePoint
		ObservedAt json.RawMessage
	}
	if err := decodeHistoryJSONContext(ctx, data, &points); err != nil {
		return nil, err
	}
	result := make([]telemetryChargePoint, 0, len(points))
	for index, point := range points {
		if index%256 == 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		var observedAt time.Time
		if len(point.ObservedAt) != 0 {
			_ = json.Unmarshal(point.ObservedAt, &observedAt)
		}
		point.telemetryChargePoint.ObservedAt = observedAt
		result = append(result, point.telemetryChargePoint)
	}
	return result, nil
}

func boundedHistoryContext(ctx context.Context) (context.Context, context.CancelFunc) {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithTimeout(ctx, boundedHistoryReadTimeout)
}

func boundedHistoryBoundary(value time.Time) any {
	if value.IsZero() {
		return nil
	}
	return value
}

func (s *telemetryService) historyMetadataBoundedPostgres(ctx context.Context, userID string, vehicleID int, kind string) (boundedHistoryMetadata, error) {
	var meta boundedHistoryMetadata
	if s == nil || s.store == nil || s.store.pool == nil {
		meta.Source = "telemetry_mqtt"
		return meta, nil
	}
	err := s.store.pool.QueryRow(ctx, `
SELECT COUNT(*) FILTER (WHERE quality_state <> 'quarantined'),
       COUNT(*) FILTER (WHERE quality_state IN ('observed','derived')),
       COUNT(*) FILTER (WHERE quality_state = 'quarantined'),
       MIN(started_at) FILTER (WHERE quality_state <> 'quarantined'),
       COALESCE((
           SELECT source FROM jourvolt_telemetry_sessions
           WHERE user_id=$1 AND vehicle_id=$2 AND kind=$3
             AND ended_at IS NOT NULL AND quality_state <> 'quarantined'
             AND source <> ''
           ORDER BY started_at DESC, public_id DESC
           LIMIT 1
       ), 'telemetry_mqtt')
FROM jourvolt_telemetry_sessions
WHERE user_id=$1 AND vehicle_id=$2 AND kind=$3 AND ended_at IS NOT NULL
`, userID, vehicleID, kind).Scan(
		&meta.Total, &meta.Qualified, &meta.Quarantined, &meta.StartedAt, &meta.Source,
	)
	return meta, err
}

func (s *telemetryService) historyFilteredCountPostgres(ctx context.Context, userID string, vehicleID int, kind string, start, end time.Time) (int, error) {
	if s == nil || s.store == nil || s.store.pool == nil {
		return 0, nil
	}
	var count int
	err := s.store.pool.QueryRow(ctx, `
SELECT COUNT(*) FROM jourvolt_telemetry_sessions
WHERE user_id=$1 AND vehicle_id=$2 AND kind=$3
  AND ended_at IS NOT NULL AND quality_state <> 'quarantined'
  AND ($4::timestamptz IS NULL OR started_at >= $4)
  AND ($5::timestamptz IS NULL OR started_at < $5)
`, userID, vehicleID, kind, boundedHistoryBoundary(start), boundedHistoryBoundary(end)).Scan(&count)
	return count, err
}

// position is a fixed internal SQL column, never request input. Only the two
// selected SOC scalars cross the DB connection; no array_agg of all SOC values.
func historySOCAtPosition(position string) string {
	point := "(CASE WHEN s.kind='charge' THEN s.charge_points_json ELSE s.route_json END)->((" + position + "-1)::integer)"
	return "(CASE WHEN s.kind='charge' THEN COALESCE(NULLIF((" + point + ")->'BatteryLevel','null'::jsonb),(" + point + ")->'battery_level') WHEN s.source='teslamate_archive' THEN (" + point + ")->'battery_level' ELSE (" + point + ")->'BatteryLevel' END #>> '{}')::integer"
}

// position is an internal SQL expression, never request input.
func historyFleetDriveEndpoint(position string) string {
	point := "(s.route_json->(" + position + "))"
	timestamp := "COALESCE(" + point + "->>'ObservedAt'," + point + "->>'observedAt'," + point + "->>'observedat')"
	coordinate := func(key, bound string) string {
		value := "(" + point + "->'" + key + "')"
		number := "(" + value + "::text)::numeric"
		return "CASE WHEN jsonb_typeof(" + value + ")='number' THEN CASE WHEN " + number + " BETWEEN -" + bound + " AND " + bound + " AND (" + number + "=0 OR abs(" + number + ")>=1e-308) THEN (" + value + "::text)::double precision END END"
	}
	return "CASE WHEN s.kind='drive' AND s.source='telemetry_mqtt' THEN jsonb_build_object(" +
		"'time',CASE WHEN length(" + timestamp + ")<=40 THEN " + timestamp + " END," +
		"'upper_lat'," + coordinate("Latitude", "90") + ",'upper_lon'," + coordinate("Longitude", "180") + "," +
		"'lower_lat'," + coordinate("latitude", "90") + ",'lower_lon'," + coordinate("longitude", "180") + ") END"
}

func decodeFleetDriveEndpoint(data []byte, session telemetrySession) *telemetryRoutePoint {
	var value struct {
		Time     string   `json:"time"`
		UpperLat *float64 `json:"upper_lat"`
		UpperLon *float64 `json:"upper_lon"`
		LowerLat *float64 `json:"lower_lat"`
		LowerLon *float64 `json:"lower_lon"`
	}
	if len(data) == 0 || json.Unmarshal(data, &value) != nil || session.StartAt.IsZero() || session.EndAt == nil {
		return nil
	}
	observedAt, err := time.Parse(time.RFC3339Nano, value.Time)
	if err != nil || observedAt.IsZero() || observedAt.Before(session.StartAt) || observedAt.After(*session.EndAt) || session.EndAt.Before(session.StartAt) {
		return nil
	}
	latitude, longitude := value.UpperLat, value.UpperLon
	if !validFleetCoordinates(latitude, longitude) {
		latitude, longitude = value.LowerLat, value.LowerLon
	}
	if !validFleetCoordinates(latitude, longitude) {
		return nil
	}
	return &telemetryRoutePoint{ObservedAt: observedAt, Latitude: *latitude, Longitude: *longitude}
}

func (s *telemetryService) historyPagePostgresBounded(ctx context.Context, userID string, vehicleID int, kind string, start, end time.Time, limit, offset int) ([]boundedHistoryPageRow, error) {
	if s == nil || s.store == nil || s.store.pool == nil || limit <= 0 {
		return []boundedHistoryPageRow{}, nil
	}
	rows, err := s.store.pool.Query(ctx, `
WITH ranked AS (
    SELECT id, started_at, public_id,
           ROW_NUMBER() OVER (ORDER BY started_at DESC, public_id DESC) - 1 AS sequence
    FROM jourvolt_telemetry_sessions
    WHERE user_id=$1 AND vehicle_id=$2 AND kind=$3
      AND ended_at IS NOT NULL AND quality_state <> 'quarantined'
), page_ids AS MATERIALIZED (
    SELECT id, started_at, public_id, sequence
    FROM ranked
    WHERE ($4::timestamptz IS NULL OR started_at >= $4)
      AND ($5::timestamptz IS NULL OR started_at < $5)
    ORDER BY started_at DESC, public_id DESC
    LIMIT $6 OFFSET $7
)
SELECT s.id, s.public_id, s.started_at, s.ended_at, s.odometer_start, s.odometer_end, s.energy_added,
       s.source, s.quality_state, s.quality_reason,
       COALESCE(s.source_instance_id,''), COALESCE(s.source_vehicle_id,''), COALESCE(s.source_record_id,''),
       s.start_address, s.end_address, s.address, s.cost,
CASE WHEN s.kind='drive' AND s.source='telemetry_mqtt' THEN NULL ELSE `+historyRoutePointLatitude(historyRouteFirstPointExpr)+` END,
       CASE WHEN s.kind='drive' AND s.source='telemetry_mqtt' THEN NULL ELSE `+historyRoutePointLongitude(historyRouteFirstPointExpr)+` END,
       CASE WHEN s.kind='drive' AND s.source='telemetry_mqtt' THEN NULL ELSE `+historyRoutePointLatitude(historyRouteLastPointExpr)+` END,
       CASE WHEN s.kind='drive' AND s.source='telemetry_mqtt' THEN NULL ELSE `+historyRoutePointLongitude(historyRouteLastPointExpr)+` END,
       `+historyFleetDriveEndpoint("0")+`,
       `+historyFleetDriveEndpoint("jsonb_array_length(CASE WHEN jsonb_typeof(s.route_json)='array' THEN s.route_json ELSE '[]'::jsonb END)-1")+`,
       `+historySOCAtPosition("observed.first_position")+`,
       `+historySOCAtPosition("observed.last_position")+`,
       observed.speed_max, observed.speed_avg, observed.speed_count,
       observed.inside_temp_avg, observed.outside_temp_avg,
       (COALESCE(NULLIF(s.charge_points_json->((observed.charge_location_position-1)::integer)->'Latitude','null'::jsonb),
                 s.charge_points_json->((observed.charge_location_position-1)::integer)->'latitude') #>> '{}')::double precision,
       (COALESCE(NULLIF(s.charge_points_json->((observed.charge_location_position-1)::integer)->'Longitude','null'::jsonb),
                 s.charge_points_json->((observed.charge_location_position-1)::integer)->'longitude') #>> '{}')::double precision,
       CASE WHEN s.kind='charge' AND s.source='telemetry_mqtt' AND jsonb_array_length(CASE WHEN jsonb_typeof(s.charge_points_json)='array' THEN s.charge_points_json ELSE '[]'::jsonb END)>0
            THEN s.charge_points_json->-1->'EnergyContract' ELSE NULL END,
       p.sequence
FROM page_ids p
JOIN jourvolt_telemetry_sessions s ON s.id=p.id
LEFT JOIN LATERAL (
    SELECT to_char(s.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS') AS start_second,
           to_char(s.started_at AT TIME ZONE 'UTC','US') AS start_micro,
           to_char(s.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS') AS end_second,
           to_char(s.ended_at AT TIME ZONE 'UTC','US') AS end_micro
    OFFSET 0
) history_bound ON true
LEFT JOIN LATERAL (
    SELECT CASE WHEN COUNT(DISTINCT level) FILTER (WHERE level BETWEEN 0 AND 100 AND archive_start_match AND s.kind='drive' AND s.source='teslamate_archive') > 1 THEN NULL ELSE
             MIN(ordinality) FILTER (WHERE level BETWEEN 0 AND 100 AND (s.kind<>'drive' OR s.source<>'teslamate_archive' OR archive_start_match)) END AS first_position,
           CASE WHEN COUNT(DISTINCT level) FILTER (WHERE level BETWEEN 0 AND 100 AND archive_end_match AND s.kind='drive' AND s.source='teslamate_archive') > 1 THEN NULL ELSE
             MAX(ordinality) FILTER (WHERE level BETWEEN 0 AND 100 AND (s.kind<>'drive' OR s.source<>'teslamate_archive' OR archive_end_match)) END AS last_position,
           MAX(speed) AS speed_max, AVG(speed) AS speed_avg, COUNT(speed) AS speed_count,
           AVG(inside_temp) AS inside_temp_avg, AVG(outside_temp) AS outside_temp_avg,
		   MIN(ordinality) FILTER (WHERE latitude IS NOT NULL AND longitude IS NOT NULL AND location_time_valid
                                    AND (latitude <> 0 OR longitude <> 0)) AS charge_location_position
    FROM (
        SELECT ordinality,
          CASE WHEN jsonb_typeof(soc)='number' AND soc::text ~ '^[0-9]{1,3}$' THEN (soc::text)::integer END AS level,
          CASE WHEN s.kind='drive' AND s.source='teslamate_archive' THEN
            CASE WHEN right(archive_date,1)='Z' THEN
              CASE WHEN archive_date = history_bound.start_second || 'Z' THEN history_bound.start_micro='000000'
                   WHEN left(archive_date,19) <> history_bound.start_second THEN false
                   ELSE archive_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{1,9}Z$' AND rpad(left(substring(archive_date from 21 for length(archive_date)-21),6),6,'0') = history_bound.start_micro END
            ELSE jsonb_path_match_tz(to_jsonb(archive_time[1] || '.' || rpad(left(COALESCE(substring(archive_time[2] from 2),''),6),6,'0') || archive_time[3]), '$.datetime() == $bound.datetime()', jsonb_build_object('bound',s.started_at), true) END END AS archive_start_match,
          CASE WHEN s.kind='drive' AND s.source='teslamate_archive' THEN
            CASE WHEN right(archive_date,1)='Z' THEN
              CASE WHEN archive_date = history_bound.end_second || 'Z' THEN history_bound.end_micro='000000'
                   WHEN left(archive_date,19) <> history_bound.end_second THEN false
                   ELSE archive_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{1,9}Z$' AND rpad(left(substring(archive_date from 21 for length(archive_date)-21),6),6,'0') = history_bound.end_micro END
            ELSE jsonb_path_match_tz(to_jsonb(archive_time[1] || '.' || rpad(left(COALESCE(substring(archive_time[2] from 2),''),6),6,'0') || archive_time[3]), '$.datetime() == $bound.datetime()', jsonb_build_object('bound',s.ended_at), true) END END AS archive_end_match,
          CASE WHEN jsonb_typeof(speed)='number' THEN CASE WHEN (speed::text)::numeric BETWEEN 0 AND 2147483647 THEN (speed::text)::double precision END END AS speed,
          CASE WHEN jsonb_typeof(inside_temp)='number' THEN CASE WHEN (inside_temp::text)::numeric BETWEEN -1e308 AND 1e308 THEN (inside_temp::text)::double precision END END AS inside_temp,
          CASE WHEN jsonb_typeof(outside_temp)='number' THEN CASE WHEN (outside_temp::text)::numeric BETWEEN -1e308 AND 1e308 THEN (outside_temp::text)::double precision END END AS outside_temp,
          CASE WHEN jsonb_typeof(latitude)='number' THEN CASE WHEN (latitude::text)::numeric BETWEEN -90 AND 90 THEN (latitude::text)::double precision END END AS latitude,
		  CASE WHEN jsonb_typeof(longitude)='number' THEN CASE WHEN (longitude::text)::numeric BETWEEN -180 AND 180 THEN (longitude::text)::double precision END END AS longitude,
		  -- PostgreSQL timestamps have microsecond precision; retain the remaining nanoseconds for the end boundary.
		  CASE WHEN s.kind <> 'charge' OR s.source <> 'telemetry_mqtt' THEN true ELSE
		    jsonb_path_match_tz(
		      to_jsonb(point_time[1] || '.' || rpad(left(COALESCE(substring(point_time[2] from 2),''),6),6,'0') ||
		        CASE WHEN point_time[3]='Z' THEN '+00:00' ELSE point_time[3] END),
		      '$.datetime() >= $start.datetime() && ($.datetime() < $end.datetime() || ($.datetime() == $end.datetime() && $remainder == 0))',
		      jsonb_build_object('start',s.started_at,'end',s.ended_at,
		        'remainder',substring(rpad(COALESCE(substring(point_time[2] from 2),''),9,'0') from 7 for 3)::integer), true)
		  END AS location_time_valid
        FROM (
          SELECT point.ordinality,
            CASE WHEN s.kind='drive' AND s.source='teslamate_archive' THEN point.value->>'date' END AS archive_date,
            CASE WHEN s.kind='drive' AND s.source='teslamate_archive' AND right(point.value->>'date',1)<>'Z' THEN regexp_match(point.value->>'date', '^([0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9])([.][0-9]{1,9})?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$') END AS archive_time,
            CASE WHEN s.kind='charge' THEN COALESCE(NULLIF(point.value->'BatteryLevel','null'::jsonb),point.value->'battery_level')
                 WHEN s.source='teslamate_archive' THEN point.value->'battery_level' ELSE point.value->'BatteryLevel' END AS soc,
            CASE WHEN s.kind='drive' THEN CASE WHEN s.source='teslamate_archive' THEN point.value->'speed' ELSE point.value->'Speed' END END AS speed,
            CASE WHEN s.kind='drive' THEN COALESCE(NULLIF(point.value->'climate_info'->'inside_temp','null'::jsonb),NULLIF(point.value->'inside_temp','null'::jsonb),point.value->'InsideTemp') END AS inside_temp,
            COALESCE(NULLIF(point.value->'climate_info'->'outside_temp','null'::jsonb),NULLIF(point.value->'outside_temp','null'::jsonb),point.value->'OutsideTemp') AS outside_temp,
            CASE WHEN s.kind='charge' THEN COALESCE(NULLIF(point.value->'Latitude','null'::jsonb),point.value->'latitude') END AS latitude,
			CASE WHEN s.kind='charge' THEN COALESCE(NULLIF(point.value->'Longitude','null'::jsonb),point.value->'longitude') END AS longitude,
			CASE WHEN s.kind='charge' AND s.source='telemetry_mqtt' THEN
			  regexp_match(COALESCE(point.value->>'ObservedAt',point.value->>'observedAt',point.value->>'observedat'),
			    '^([0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9])([.][0-9]{1,9})?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$') END AS point_time
          FROM jsonb_array_elements(CASE WHEN s.kind='charge' AND jsonb_typeof(s.charge_points_json)='array' THEN s.charge_points_json WHEN s.kind<>'charge' AND jsonb_typeof(s.route_json)='array' THEN s.route_json ELSE '[]'::jsonb END)
            WITH ORDINALITY AS point(value, ordinality)
        ) raw
    ) normalized
) observed ON true
ORDER BY p.started_at DESC, p.public_id DESC
`, userID, vehicleID, kind, boundedHistoryBoundary(start), boundedHistoryBoundary(end), limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	result := make([]boundedHistoryPageRow, 0, limit)
	for rows.Next() {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		var row boundedHistoryPageRow
		var contractJSON []byte
		var driveStartJSON, driveEndJSON []byte
		var startLatitude, startLongitude, endLatitude, endLongitude *float64
		if err := rows.Scan(
			&row.Session.ID, &row.Session.PublicID, &row.Session.StartAt, &row.Session.EndAt,
			&row.Session.OdometerStart, &row.Session.OdometerEnd, &row.Session.EnergyAdded,
			&row.Session.Source, &row.Session.QualityState, &row.Session.QualityReason,
			&row.Session.SourceInstanceID, &row.Session.SourceVehicleID, &row.Session.SourceRecordID,
			&row.Session.StartAddress, &row.Session.EndAddress, &row.Session.Address, &row.Session.Cost,
			&startLatitude, &startLongitude, &endLatitude, &endLongitude,
			&driveStartJSON, &driveEndJSON,
			&row.StartBatteryLevel, &row.EndBatteryLevel,
			&row.Metrics.SpeedMax, &row.Metrics.SpeedAvg, &row.Metrics.SpeedCount,
			&row.Metrics.InsideTempAvg, &row.Metrics.OutsideTempAvg,
			&row.ChargeLatitude, &row.ChargeLongitude, &contractJSON, &row.Sequence,
		); err != nil {
			return nil, err
		}
		row.Session.Kind = kind
		if len(contractJSON) > 0 && string(contractJSON) != "null" {
			if err := json.Unmarshal(contractJSON, &row.EnergyContract); err != nil {
				return nil, err
			}
		}
		if kind == "drive" && row.Session.Source == "telemetry_mqtt" {
			row.DriveStartPoint = decodeFleetDriveEndpoint(driveStartJSON, row.Session)
			row.DriveEndPoint = decodeFleetDriveEndpoint(driveEndJSON, row.Session)
			if row.DriveStartPoint != nil && row.DriveEndPoint != nil &&
				(row.DriveStartPoint.ObservedAt.After(row.DriveEndPoint.ObservedAt) ||
					(row.DriveStartPoint.ObservedAt.Equal(row.DriveEndPoint.ObservedAt) &&
						(row.DriveStartPoint.Latitude != row.DriveEndPoint.Latitude || row.DriveStartPoint.Longitude != row.DriveEndPoint.Longitude))) {
				row.DriveStartPoint, row.DriveEndPoint = nil, nil
			}
			if row.DriveStartPoint != nil {
				row.Session.Route = append(row.Session.Route, *row.DriveStartPoint)
			}
			if row.DriveEndPoint != nil {
				row.Session.Route = append(row.Session.Route, *row.DriveEndPoint)
			}
		} else if startLatitude != nil && startLongitude != nil {
			row.Session.Route = append(row.Session.Route, telemetryRoutePoint{
				ObservedAt: row.Session.StartAt, Latitude: *startLatitude, Longitude: *startLongitude,
			})
		}
		if !(kind == "drive" && row.Session.Source == "telemetry_mqtt") && endLatitude != nil && endLongitude != nil {
			observedAt := row.Session.StartAt
			if row.Session.EndAt != nil {
				observedAt = *row.Session.EndAt
			}
			row.Session.Route = append(row.Session.Route, telemetryRoutePoint{
				ObservedAt: observedAt, Latitude: *endLatitude, Longitude: *endLongitude,
			})
		}
		result = append(result, row)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return result, ctx.Err()
}

func (s *telemetryService) historyExistsPostgresBounded(ctx context.Context, userID string, vehicleID int, kind string) (bool, error) {
	if s == nil || s.store == nil || s.store.pool == nil {
		return false, nil
	}
	var exists bool
	err := s.store.pool.QueryRow(ctx, `
SELECT EXISTS (
    SELECT 1 FROM jourvolt_telemetry_sessions
    WHERE user_id=$1 AND vehicle_id=$2 AND kind=$3
      AND ended_at IS NOT NULL AND quality_state <> 'quarantined'
)
`, userID, vehicleID, kind).Scan(&exists)
	return exists, err
}

func (s *telemetryService) historySourceForReadinessPostgres(ctx context.Context, userID string, vehicleID int, kind string) (string, bool, error) {
	if s == nil || s.store == nil || s.store.pool == nil {
		return "", false, nil
	}
	var source string
	err := s.store.pool.QueryRow(ctx, `
SELECT CASE
         WHEN source = '' THEN 'telemetry_mqtt'
         WHEN lower(btrim(source)) = 'local_import' THEN 'local_history'
         WHEN lower(btrim(source)) = 'local_history' THEN 'local_history'
         WHEN lower(btrim(source)) = 'telemetry_mqtt' THEN 'telemetry_mqtt'
         WHEN lower(btrim(source)) = 'fleet_api' THEN 'fleet_api'
       END
FROM jourvolt_telemetry_sessions
WHERE user_id=$1 AND vehicle_id=$2 AND kind=$3
  AND ended_at IS NOT NULL AND quality_state <> 'quarantined'
  AND (source = '' OR lower(btrim(source)) IN ('local_import','local_history','telemetry_mqtt','fleet_api'))
ORDER BY started_at DESC, public_id DESC
LIMIT 1
`, userID, vehicleID, kind).Scan(&source)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return source, source != "", nil
}

func (s *telemetryService) historyDetailPostgresBounded(ctx context.Context, userID string, vehicleID int, kind string, publicID int) (telemetrySession, bool, error) {
	if s == nil || s.store == nil || s.store.pool == nil {
		return telemetrySession{}, false, nil
	}
	var session telemetrySession
	var routeJSON, chargePointsJSON []byte
	err := s.store.pool.QueryRow(ctx, `
SELECT id, public_id, started_at, ended_at, odometer_start, odometer_end, energy_added,
       route_json, charge_points_json, source, quality_state, quality_reason,
       COALESCE(source_instance_id,''), COALESCE(source_vehicle_id,''), COALESCE(source_record_id,''),
       start_address, end_address, address, cost
FROM jourvolt_telemetry_sessions
WHERE user_id=$1 AND vehicle_id=$2 AND kind=$3 AND public_id=$4
  AND ended_at IS NOT NULL AND quality_state <> 'quarantined'
`, userID, vehicleID, kind, publicID).Scan(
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
	session.Kind = kind
	if session.Source == "teslamate_archive" {
		if err := decodeHistoryJSONContext(ctx, routeJSON, &session.ArchiveRoute); err != nil {
			return telemetrySession{}, false, err
		}
		for index, point := range session.ArchiveRoute {
			if index%256 == 0 {
				if err := ctx.Err(); err != nil {
					return telemetrySession{}, false, err
				}
			}
			if point.Latitude == nil || point.Longitude == nil {
				continue
			}
			observedAt, parseErr := time.Parse(time.RFC3339, point.Date)
			if parseErr != nil {
				continue
			}
			session.Route = append(session.Route, telemetryRoutePoint{
				ObservedAt: observedAt, Latitude: *point.Latitude, Longitude: *point.Longitude,
				Speed: point.Speed, Power: point.Power, Heading: point.Heading,
				BatteryLevel: cloneInt(observedRouteBatteryLevel(point.BatteryLevel)),
			})
		}
	} else if err := decodeHistoryJSONContext(ctx, routeJSON, &session.Route); err != nil {
		return telemetrySession{}, false, err
	}
	if session.Source == "telemetry_mqtt" && kind == "charge" {
		session.ChargePoints, err = decodeFleetChargePoints(ctx, chargePointsJSON)
	} else {
		err = decodeHistoryJSONContext(ctx, chargePointsJSON, &session.ChargePoints)
	}
	if err != nil {
		return telemetrySession{}, false, err
	}
	return session, true, ctx.Err()
}

func historyReadMeta(meta boundedHistoryMetadata) map[string]any {
	result := map[string]any{
		"availability":      "collecting",
		"source":            meta.Source,
		"quarantined_count": meta.Quarantined,
	}
	if result["source"] == "" {
		result["source"] = "telemetry_mqtt"
	}
	if meta.Total > 0 {
		result["availability"] = "available"
		result["coverage_percent"] = float64(meta.Qualified) * 100 / float64(meta.Total)
		if meta.StartedAt != nil {
			result["collection_started_at"] = meta.StartedAt.UTC().Format(time.RFC3339)
		}
	}
	return result
}

func filterHistoryMapsByBoundary(items []map[string]any, start, end time.Time) []map[string]any {
	if start.IsZero() && end.IsZero() {
		return items
	}
	filtered := make([]map[string]any, 0, len(items))
	for _, item := range items {
		value, ok := item["start_date"].(string)
		if !ok {
			continue
		}
		observed, err := time.Parse(time.RFC3339, value)
		if err != nil || (!start.IsZero() && observed.Before(start)) || (!end.IsZero() && !observed.Before(end)) {
			continue
		}
		filtered = append(filtered, item)
	}
	return filtered
}

func historySlicePage(items []map[string]any, page, show int) []map[string]any {
	if len(items) == 0 || show <= 0 || page <= 0 {
		return []map[string]any{}
	}
	if page-1 > (len(items)-1)/show {
		return []map[string]any{}
	}
	start := (page - 1) * show
	end := start + show
	if end > len(items) {
		end = len(items)
	}
	return items[start:end]
}

func (s *telemetryService) historyPageContext(ctx context.Context, userID string, vehicleID int, kind string, start, end time.Time, page, show int) ([]map[string]any, map[string]any, int, int, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, 0, show, err
	}
	if s == nil {
		return []map[string]any{}, historyReadMeta(boundedHistoryMetadata{Source: "telemetry_mqtt"}), 0, show, nil
	}
	if s.memory != nil {
		items, meta, err := s.history(userID, vehicleID, kind)
		if err != nil {
			return nil, nil, 0, show, err
		}
		if err := ctx.Err(); err != nil {
			return nil, nil, 0, show, err
		}
		filtered := filterHistoryMapsByBoundary(items, start, end)
		total := len(filtered)
		resolvedShow := show
		if resolvedShow <= 0 {
			resolvedShow = total
		}
		return historySlicePage(filtered, page, resolvedShow), meta, total, resolvedShow, nil
	}

	readCtx, cancel := boundedHistoryContext(ctx)
	defer cancel()
	meta, err := s.historyMetadataBoundedPostgres(readCtx, userID, vehicleID, kind)
	if err != nil {
		return nil, nil, 0, show, err
	}
	total, err := s.historyFilteredCountPostgres(readCtx, userID, vehicleID, kind, start, end)
	if err != nil {
		return nil, nil, 0, show, err
	}
	resolvedShow := show
	if resolvedShow <= 0 {
		resolvedShow = total
	}
	resultMeta := historyReadMeta(meta)
	if total == 0 || resolvedShow <= 0 || page <= 0 || page-1 > (total-1)/resolvedShow {
		return []map[string]any{}, resultMeta, total, resolvedShow, readCtx.Err()
	}
	offset := (page - 1) * resolvedShow
	rows, err := s.historyPagePostgresBounded(readCtx, userID, vehicleID, kind, start, end, resolvedShow, offset)
	if err != nil {
		return nil, nil, 0, resolvedShow, err
	}
	items := make([]map[string]any, 0, len(rows))
	sessions := make([]telemetrySession, 0, len(rows))
	for _, row := range rows {
		if err := readCtx.Err(); err != nil {
			return nil, nil, 0, resolvedShow, err
		}
		item := historySessionMap(row.Session, kind, row.Sequence)
		if kind == "drive" && row.Session.Source == "telemetry_mqtt" {
			item["start_latitude"], item["start_longitude"], item["end_latitude"], item["end_longitude"] = nil, nil, nil, nil
			if row.DriveStartPoint != nil {
				item["start_latitude"], item["start_longitude"] = row.DriveStartPoint.Latitude, row.DriveStartPoint.Longitude
			}
			if row.DriveEndPoint != nil {
				item["end_latitude"], item["end_longitude"] = row.DriveEndPoint.Latitude, row.DriveEndPoint.Longitude
			}
		}
		if kind == "charge" && validFleetCoordinates(row.ChargeLatitude, row.ChargeLongitude) {
			item["latitude"], item["longitude"] = *row.ChargeLatitude, *row.ChargeLongitude
		}
		if kind == "charge" && row.Session.Source == "telemetry_mqtt" && row.EnergyContract != nil {
			publishChargeEnergyContract(item, row.EnergyContract)
		}
		item["battery_details"] = driveBatteryDetails(row.StartBatteryLevel, row.EndBatteryLevel)
		applyHistorySampleMetrics(item, row.Metrics, kind)
		items = append(items, item)
		sessions = append(sessions, row.Session)
	}
	// List rows omit drive_details, so a bounded server-side power integral is
	// the only way the client can show energy for drives without SOC endpoints
	// or a reported contract. It is published as a qualified estimate.
	if kind == "drive" {
		s.attachDrivePowerEnergyContracts(readCtx, userID, vehicleID, items, sessions)
		s.attachDrivePackEnergyContracts(readCtx, userID, vehicleID, items, sessions)
	}
	// Archive drives can carry rated-range endpoints and counter-based charge
	// windows; live drives and charges with missing addresses can borrow a
	// labelled archive place. Enrichment never fails the read.
	s.enrichHistorySessions(ctx, userID, vehicleID, kind, items, sessions)
	if kind == "drive" {
		for _, item := range items {
			if historyHasNumericEnergy(item) {
				delete(item, "covered_net_energy")
			}
		}
	}
	return items, resultMeta, total, resolvedShow, readCtx.Err()
}

func (s *telemetryService) historyCountContext(ctx context.Context, userID string, vehicleID int, kind string) (int, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if s == nil {
		return 0, nil
	}
	if s.memory != nil {
		count := 0
		for _, session := range s.memory.sessions(userID, vehicleID, kind) {
			if session.QualityState != "quarantined" {
				count++
			}
		}
		return count, ctx.Err()
	}
	readCtx, cancel := boundedHistoryContext(ctx)
	defer cancel()
	return s.historyFilteredCountPostgres(readCtx, userID, vehicleID, kind, time.Time{}, time.Time{})
}

func (s *telemetryService) historyExistsContext(ctx context.Context, userID string, vehicleID int, kind string) (bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if s == nil {
		return false, nil
	}
	if s.memory != nil {
		for _, session := range s.memory.sessions(userID, vehicleID, kind) {
			if session.QualityState != "quarantined" {
				return true, nil
			}
		}
		return false, ctx.Err()
	}
	readCtx, cancel := boundedHistoryContext(ctx)
	defer cancel()
	return s.historyExistsPostgresBounded(readCtx, userID, vehicleID, kind)
}

func normalizeReadinessHistorySource(raw string) string {
	// Legacy historySessionMap maps only an exact empty source to telemetry_mqtt.
	// Whitespace-only values remain unrecognized after trimming.
	if raw == "" {
		return "telemetry_mqtt"
	}
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "local_import", "local_history":
		return "local_history"
	case "telemetry_mqtt":
		return "telemetry_mqtt"
	case "fleet_api":
		return "fleet_api"
	default:
		return ""
	}
}

func (s *telemetryService) historySourceForReadinessContext(ctx context.Context, userID string, vehicleID int, kind string) (string, bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return "", false, err
	}
	if s == nil {
		return "", false, nil
	}
	if s.memory != nil {
		sessions := s.memory.sessions(userID, vehicleID, kind)
		for _, session := range sessions {
			if session.QualityState == "quarantined" {
				continue
			}
			if source := normalizeReadinessHistorySource(session.Source); source != "" {
				return source, true, nil
			}
		}
		return "", false, ctx.Err()
	}
	readCtx, cancel := boundedHistoryContext(ctx)
	defer cancel()
	return s.historySourceForReadinessPostgres(readCtx, userID, vehicleID, kind)
}

func (s *telemetryService) historyDetailContext(ctx context.Context, userID string, vehicleID int, kind string, publicID int) (map[string]any, bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	if s == nil {
		return nil, false, nil
	}
	if s.memory != nil {
		for _, session := range s.memory.sessions(userID, vehicleID, kind) {
			if err := ctx.Err(); err != nil {
				return nil, false, err
			}
			if session.PublicID == publicID && session.QualityState != "quarantined" {
				item := historySessionMap(session, kind, 0)
				if kind == "drive" {
					attachDrivePowerEnergyContractFromSession(item, session)
				}
				return item, true, ctx.Err()
			}
		}
		return nil, false, nil
	}
	readCtx, cancel := boundedHistoryContext(ctx)
	defer cancel()
	session, ok, err := s.historyDetailPostgresBounded(readCtx, userID, vehicleID, kind, publicID)
	if err != nil || !ok {
		return nil, ok, err
	}
	item := historySessionMap(session, kind, 0)
	if kind == "charge" {
		if err := s.attachChargeClimateHistory(readCtx, userID, vehicleID, session, item); err != nil {
			return nil, false, err
		}
	}
	if err := readCtx.Err(); err != nil {
		return nil, false, err
	}
	// Detail rows carry the full route, so address inference and endpoint
	// evidence apply here exactly as they do for list rows.
	if kind == "drive" {
		attachDrivePowerEnergyContractFromSession(item, session)
	}
	if kind == "drive" {
		s.attachDriveSensorSamples(readCtx, userID, vehicleID, session, item)
		s.attachDrivePackEnergyContracts(readCtx, userID, vehicleID, []map[string]any{item}, []telemetrySession{session})
	}
	s.enrichHistorySessions(readCtx, userID, vehicleID, kind, []map[string]any{item}, []telemetrySession{session})
	if kind == "drive" && historyHasNumericEnergy(item) {
		delete(item, "covered_net_energy")
	}
	if kind == "drive" {
		finalizeDriveSensorSamplesBudget(item)
	}
	return item, true, nil
}
