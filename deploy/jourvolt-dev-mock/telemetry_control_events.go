package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"
)

const telemetryControlRetention = 90 * 24 * time.Hour
const telemetryControlCleanupBatch = 100
const telemetryControlMemoryLimit = 4096
const telemetryControlTimeout = 4 * time.Second

var telemetryControlName = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_.-]{0,95}$`)

type telemetryControlEvent struct {
	UserID                          string
	VehicleID                       int
	EventID, Kind, Name, TopicState string
	EventAt                         time.Time
	EndedAt                         *time.Time
	ReceivedAt                      time.Time
}

func parseTelemetryControlEvent(kind string, suffix []string, vin string, payload []byte) (telemetryControlEvent, bool) {
	if kind == "alerts" && (len(suffix) != 2 || (suffix[1] != "current" && suffix[1] != "history")) || kind == "errors" && len(suffix) != 1 {
		return telemetryControlEvent{}, false
	}
	if len(suffix) == 0 || !telemetryControlName.MatchString(suffix[0]) || len(vin) >= 8 && strings.Contains(strings.ToUpper(suffix[0]), strings.ToUpper(vin)) {
		return telemetryControlEvent{}, false
	}
	var value struct {
		Name      string     `json:"Name"`
		StartedAt *time.Time `json:"StartedAt"`
		EndedAt   *time.Time `json:"EndedAt"`
		CreatedAt *time.Time `json:"CreatedAt"`
	}
	if json.Unmarshal(payload, &value) != nil || value.Name != suffix[0] {
		return telemetryControlEvent{}, false
	}
	event := telemetryControlEvent{Kind: kind, Name: value.Name}
	if kind == "alerts" {
		if value.StartedAt == nil || value.StartedAt.IsZero() || value.EndedAt != nil && (value.EndedAt.IsZero() || value.EndedAt.Before(*value.StartedAt)) {
			return telemetryControlEvent{}, false
		}
		event.EventAt = value.StartedAt.UTC()
		event.TopicState = suffix[1]
		if value.EndedAt != nil {
			ended := value.EndedAt.UTC()
			event.EndedAt = &ended
		}
	} else {
		if value.CreatedAt == nil || value.CreatedAt.IsZero() {
			return telemetryControlEvent{}, false
		}
		event.EventAt = value.CreatedAt.UTC()
	}
	end := ""
	if event.EndedAt != nil {
		end = event.EndedAt.Format(time.RFC3339Nano)
	}
	digest := sha256.Sum256([]byte(strings.Join([]string{event.Kind, event.Name, event.TopicState, event.EventAt.Format(time.RFC3339Nano), end}, "\x00")))
	event.EventID = hex.EncodeToString(digest[:])
	return event, true
}

func controlCanSetError(pairing telemetryPairing) bool {
	switch pairing.Status {
	case "permission_required", "billing_blocked", "configuring":
		return false
	}
	return pairing.Status != "telemetry_error" || pairing.ErrorClass == "" || pairing.ErrorClass == "mqtt_vehicle_error"
}

func (s *telemetryService) persistTelemetryControlEvent(ctx context.Context, vinHash string, event telemetryControlEvent) telemetryPersistenceResult {
	ctx, cancel := context.WithTimeout(ctx, telemetryControlTimeout)
	defer cancel()
	failed := func() telemetryPersistenceResult {
		if ctx.Err() != nil {
			return telemetryPersistenceResult{Classification: telemetryPersistenceError, ErrorClass: "context_cancelled"}
		}
		return telemetryPersistenceResult{Classification: telemetryPersistenceError, ErrorClass: "persistence_error"}
	}
	if ctx.Err() != nil {
		return failed()
	}
	now := time.Now().UTC()
	event.ReceivedAt = now
	if s.memory != nil {
		s.memory.mu.Lock()
		defer s.memory.mu.Unlock()
		if ctx.Err() != nil {
			return failed()
		}
		refs := s.memory.vehicles[vinHash]
		if len(refs) == 0 {
			return telemetryPersistenceResult{Classification: telemetryPersistenceUnknownMapping, ErrorClass: "unknown_mapping"}
		}
		if s.memory.controlEvents == nil {
			s.memory.controlEvents = make(map[string]telemetryControlEvent)
		}
		cleaned := 0
		for key, old := range s.memory.controlEvents {
			if cleaned >= telemetryControlCleanupBatch {
				break
			}
			if old.ReceivedAt.Before(now.Add(-telemetryControlRetention)) {
				delete(s.memory.controlEvents, key)
				cleaned++
			}
		}
		added := 0
		for _, ref := range refs {
			key := fmt.Sprintf("%s\x00%d\x00%s", ref.UserID, ref.VehicleID, event.EventID)
			if _, ok := s.memory.controlEvents[key]; !ok {
				added++
			}
		}
		if len(s.memory.controlEvents)+added > telemetryControlMemoryLimit {
			return failed()
		}
		for _, ref := range refs {
			key := fmt.Sprintf("%s\x00%d\x00%s", ref.UserID, ref.VehicleID, event.EventID)
			if _, ok := s.memory.controlEvents[key]; ok {
				continue
			}
			row := event
			row.UserID = ref.UserID
			row.VehicleID = ref.VehicleID
			s.memory.controlEvents[key] = row
			if event.Kind == "errors" {
				pkey := telemetryKey{UserID: ref.UserID, VehicleID: ref.VehicleID}
				pairing := s.memory.pairings[pkey]
				if controlCanSetError(pairing) && !event.EventAt.Before(pairing.UpdatedAt) {
					pairing.Status = "telemetry_error"
					pairing.ErrorClass = "mqtt_vehicle_error"
					pairing.FailureStage = "mqtt_error_event"
					pairing.UpstreamStatus = 0
					pairing.CorrelationID = ""
					pairing.UpdatedAt = now
					s.memory.pairings[pkey] = pairing
				}
			}
		}
		if added == 0 {
			return telemetryPersistenceResult{Classification: telemetryPersistenceDurableDuplicate, ErrorClass: "durable_duplicate"}
		}
		return telemetryPersistenceResult{Classification: telemetryPersistenceDurable, ErrorClass: "durable"}
	}
	if s.store == nil || s.store.pool == nil {
		return failed()
	}
	tx, err := s.store.pool.Begin(ctx)
	if err != nil {
		return failed()
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, `SELECT user_id,vehicle_id FROM jourvolt_telemetry_vehicle_keys WHERE vin_hash=$1 ORDER BY user_id,vehicle_id FOR KEY SHARE`, vinHash)
	if err != nil {
		return failed()
	}
	var refs []telemetryKey
	for rows.Next() {
		var ref telemetryKey
		if err = rows.Scan(&ref.UserID, &ref.VehicleID); err != nil {
			rows.Close()
			return failed()
		}
		refs = append(refs, ref)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return failed()
	}
	if len(refs) == 0 {
		return telemetryPersistenceResult{Classification: telemetryPersistenceUnknownMapping, ErrorClass: "unknown_mapping"}
	}
	_, err = tx.Exec(ctx, `DELETE FROM jourvolt_telemetry_control_events WHERE ctid IN (SELECT ctid FROM jourvolt_telemetry_control_events WHERE received_at < $1 ORDER BY received_at LIMIT $2)`, now.Add(-telemetryControlRetention), telemetryControlCleanupBatch)
	if err != nil {
		return failed()
	}
	added := 0
	for _, ref := range refs {
		tag, e := tx.Exec(ctx, `INSERT INTO jourvolt_telemetry_control_events(user_id,vehicle_id,event_id,kind,event_name,topic_state,event_at,ended_at,received_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`, ref.UserID, ref.VehicleID, event.EventID, event.Kind, event.Name, event.TopicState, event.EventAt, event.EndedAt, now)
		if e != nil {
			return failed()
		}
		if tag.RowsAffected() == 0 {
			continue
		}
		added++
		if event.Kind == "errors" {
			_, e = tx.Exec(ctx, `INSERT INTO jourvolt_telemetry_pairing(user_id,vehicle_id,status,error_class,failure_stage,updated_at) VALUES($1,$2,'telemetry_error','mqtt_vehicle_error','mqtt_error_event',$3)
ON CONFLICT (user_id,vehicle_id) DO UPDATE SET status=EXCLUDED.status,error_class=EXCLUDED.error_class,failure_stage=EXCLUDED.failure_stage,upstream_status=NULL,correlation_id='',updated_at=EXCLUDED.updated_at
WHERE $4 >= jourvolt_telemetry_pairing.updated_at AND jourvolt_telemetry_pairing.status NOT IN ('permission_required','billing_blocked','configuring') AND (jourvolt_telemetry_pairing.status <> 'telemetry_error' OR jourvolt_telemetry_pairing.error_class IN ('','mqtt_vehicle_error'))`, ref.UserID, ref.VehicleID, now, event.EventAt)
			if e != nil {
				return failed()
			}
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return failed()
	}
	if added == 0 {
		return telemetryPersistenceResult{Classification: telemetryPersistenceDurableDuplicate, ErrorClass: "durable_duplicate"}
	}
	return telemetryPersistenceResult{Classification: telemetryPersistenceDurable, ErrorClass: "durable"}
}
