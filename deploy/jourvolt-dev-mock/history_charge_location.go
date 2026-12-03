package main

import (
	"context"
	"encoding/json"
	"strings"
	"time"
)

// An inferred location exists only inside this one scoped history read.
type historyChargeLocation struct {
	latitude, longitude float64
	address             string
}
type historyChargeDriveCandidate struct {
	before           bool
	start, end       time.Time
	quality, address string
	point            json.RawMessage
}

func historyChargeHasLocation(item map[string]any, session telemetrySession) bool {
	for _, point := range session.ChargePoints {
		if chargeLocationWithinSession(session, point) {
			return true
		}
	}
	coord := func(key string) (*float64, bool) {
		if value, ok := item[key].(*float64); ok {
			return value, value != nil
		}
		if value, ok := historyItemFloat(item, key); ok {
			return &value, true
		}
		return nil, false
	}
	lat, latOK := coord("latitude")
	lon, lonOK := coord("longitude")
	return latOK && lonOK && validFleetCoordinates(lat, lon)
}

func historyChargeLocationEligible(charge telemetrySession) bool {
	if charge.QualityState == "quarantined" || charge.StartAt.IsZero() || charge.EndAt == nil || !charge.EndAt.After(charge.StartAt) {
		return false
	}
	if charge.Source == "telemetry_mqtt" {
		return true
	}
	return charge.Source == "teslamate_archive" && strings.TrimSpace(charge.SourceInstanceID) != "" &&
		strings.TrimSpace(charge.SourceVehicleID) != "" && strings.TrimSpace(charge.SourceRecordID) != ""
}

// Pick first by boundary time before validating it: an invalid nearest drive
// must not be silently replaced by an older, apparently convenient location.
func historyChargeLocationFromCandidates(charge telemetrySession, candidates []historyChargeDriveCandidate) (historyChargeLocation, bool) {
	if !historyChargeLocationEligible(charge) {
		return historyChargeLocation{}, false
	}
	var before, after []historyChargeDriveCandidate
	for _, candidate := range candidates {
		if candidate.before {
			before = append(before, candidate)
		} else {
			after = append(after, candidate)
		}
	}
	if len(before) > 1 && before[0].end.Equal(before[1].end) || len(after) > 1 && after[0].start.Equal(after[1].start) {
		return historyChargeLocation{}, false
	}
	decode := func(c historyChargeDriveCandidate) (historyChargeLocation, time.Duration, bool) {
		if c.quality == "quarantined" || c.start.IsZero() || !c.end.After(c.start) {
			return historyChargeLocation{}, 0, false
		}
		var point telemetryRoutePoint
		if json.Unmarshal(c.point, &point) != nil || !validFleetCoordinates(&point.Latitude, &point.Longitude) || point.ObservedAt.IsZero() || point.ObservedAt.Before(c.start) || point.ObservedAt.After(c.end) {
			return historyChargeLocation{}, 0, false
		}
		var gap time.Duration
		if c.before {
			gap = charge.StartAt.Sub(c.end)
			if c.end.Sub(point.ObservedAt) > 90*time.Second {
				return historyChargeLocation{}, 0, false
			}
		} else {
			gap = c.start.Sub(*charge.EndAt)
			if point.ObservedAt.Sub(c.start) > 90*time.Second {
				return historyChargeLocation{}, 0, false
			}
		}
		if gap < 0 || gap > 15*time.Minute {
			return historyChargeLocation{}, 0, false
		}
		address := strings.TrimSpace(c.address)
		if historyNeedsPlaceName(address) {
			address = ""
		}
		return historyChargeLocation{latitude: point.Latitude, longitude: point.Longitude, address: address}, gap, true
	}
	var left, right historyChargeLocation
	var leftGap, rightGap time.Duration
	var ok bool
	if len(before) > 0 {
		left, leftGap, ok = decode(before[0])
		if !ok {
			return historyChargeLocation{}, false
		}
	}
	if len(after) > 0 {
		right, rightGap, ok = decode(after[0])
		if !ok {
			return historyChargeLocation{}, false
		}
	}
	if len(before) > 0 && len(after) > 0 {
		if haversineMeters(left.latitude, left.longitude, right.latitude, right.longitude) > 75 {
			return historyChargeLocation{}, false
		}
		if left.address == "" {
			left.address = right.address
		} else if right.address != "" && left.address != right.address {
			left.address = ""
		}
		return left, true
	}
	if len(before) > 0 && leftGap <= 5*time.Minute {
		return left, true
	}
	if len(after) > 0 && rightGap <= 5*time.Minute {
		return right, true
	}
	return historyChargeLocation{}, false
}

// Only the first or last JSON element is read, never a full route into Go.
func (s *telemetryService) historyAdjacentDriveCandidates(ctx context.Context, owner string, vehicle int, charge telemetrySession) ([]historyChargeDriveCandidate, error) {
	rows, err := s.store.pool.Query(ctx, `
SELECT * FROM ((SELECT true AS is_before, s.started_at AS start_at, s.ended_at AS end_at, COALESCE(s.quality_state,''), COALESCE(s.end_address,''),
 CASE WHEN jsonb_typeof(s.route_json)='array' THEN s.route_json->(jsonb_array_length(s.route_json)-1) ELSE NULL END
 FROM jourvolt_telemetry_sessions s WHERE s.user_id=$1 AND s.vehicle_id=$2 AND s.kind='drive' AND s.source='telemetry_mqtt'
 AND s.ended_at IS NOT NULL AND s.ended_at <= $3 AND s.ended_at >= $3::timestamptz - interval '15 minutes'
 ORDER BY s.ended_at DESC LIMIT 2)
UNION ALL
(SELECT false, s.started_at, s.ended_at, COALESCE(s.quality_state,''), COALESCE(s.start_address,''),
 CASE WHEN jsonb_typeof(s.route_json)='array' THEN s.route_json->0 ELSE NULL END
 FROM jourvolt_telemetry_sessions s WHERE s.user_id=$1 AND s.vehicle_id=$2 AND s.kind='drive' AND s.source='telemetry_mqtt'
 AND s.started_at >= $4 AND s.started_at <= $4::timestamptz + interval '15 minutes'
 ORDER BY s.started_at ASC LIMIT 2)) candidates
ORDER BY is_before DESC, CASE WHEN is_before THEN end_at END DESC, CASE WHEN NOT is_before THEN start_at END ASC`, owner, vehicle, charge.StartAt, *charge.EndAt)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	candidates := make([]historyChargeDriveCandidate, 0, 4)
	for rows.Next() {
		var c historyChargeDriveCandidate
		var end *time.Time
		var raw []byte
		if err := rows.Scan(&c.before, &c.start, &end, &c.quality, &c.address, &raw); err != nil {
			return nil, err
		}
		if end != nil {
			c.end = *end
		}
		c.point = json.RawMessage(raw)
		candidates = append(candidates, c)
	}
	return candidates, rows.Err()
}

func (s *telemetryService) enrichHistoryChargeLocations(ctx context.Context, owner string, vehicle int, kind string, items []map[string]any, sessions []telemetrySession) map[int]historyChargeLocation {
	trusted := make(map[int]historyChargeLocation)
	if s == nil || s.store == nil || s.store.pool == nil || ctx == nil || kind != "charge" || strings.TrimSpace(owner) == "" || vehicle <= 0 || len(items) != len(sessions) {
		return trusted
	}
	attempted := 0
	for i, session := range sessions {
		if ctx.Err() != nil || attempted >= 20 {
			break
		}
		if !historyChargeLocationEligible(session) || historyChargeHasLocation(items[i], session) {
			continue
		}
		attempted++
		candidates, err := s.historyAdjacentDriveCandidates(ctx, owner, vehicle, session)
		if err != nil {
			continue
		}
		loc, ok := historyChargeLocationFromCandidates(session, candidates)
		if !ok {
			continue
		}
		items[i]["latitude"], items[i]["longitude"] = loc.latitude, loc.longitude
		items[i]["location_source"], items[i]["location_inferred"] = "adjacent_drive_endpoint", true
		if historyItemText(items[i], "address") == "" && loc.address != "" {
			items[i]["address"], items[i]["address_inferred"] = loc.address, true
		}
		trusted[i] = loc
	}
	return trusted
}
