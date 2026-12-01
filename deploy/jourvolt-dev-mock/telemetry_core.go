package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxTelemetryPayloadBytes = 64 << 10
	telemetryStaleAfter      = 2 * time.Minute
	telemetryEventTTL        = 24 * time.Hour
	defaultDriveStopDebounce = 20 * time.Second
)

type telemetryFieldDefinition struct {
	Name     string
	Interval time.Duration
	Kind     string
}

var telemetryFieldSpecs = map[string]telemetryFieldDefinition{
	"VehicleSpeed":            {Name: "VehicleSpeed", Interval: 10 * time.Second, Kind: "number"},
	"Location":                {Name: "Location", Interval: 10 * time.Second, Kind: "json"},
	"GpsHeading":              {Name: "GpsHeading", Interval: 10 * time.Second, Kind: "number"},
	"Soc":                     {Name: "Soc", Interval: 60 * time.Second, Kind: "number"},
	"Odometer":                {Name: "Odometer", Interval: 60 * time.Second, Kind: "number"},
	"EstBatteryRange":         {Name: "EstBatteryRange", Interval: 60 * time.Second, Kind: "number"},
	"RatedRange":              {Name: "RatedRange", Interval: 60 * time.Second, Kind: "number"},
	"ACChargingEnergyIn":      {Name: "ACChargingEnergyIn", Interval: time.Second, Kind: "number"},
	"DCChargingEnergyIn":      {Name: "DCChargingEnergyIn", Interval: time.Second, Kind: "number"},
	"ACChargingPower":         {Name: "ACChargingPower", Interval: time.Second, Kind: "number"},
	"DCChargingPower":         {Name: "DCChargingPower", Interval: time.Second, Kind: "number"},
	"ChargeAmps":              {Name: "ChargeAmps", Interval: time.Second, Kind: "number"},
	"ChargerPhases":           {Name: "ChargerPhases", Interval: time.Second, Kind: "number"},
	"ChargeCurrentRequest":    {Name: "ChargeCurrentRequest", Interval: time.Second, Kind: "number"},
	"ChargeCurrentRequestMax": {Name: "ChargeCurrentRequestMax", Interval: time.Second, Kind: "number"},
	"TimeToFullCharge":        {Name: "TimeToFullCharge", Interval: time.Second, Kind: "number"},
	"FastChargerPresent":      {Name: "FastChargerPresent", Interval: time.Second, Kind: "bool"},
	"PackVoltage":             {Name: "PackVoltage", Interval: time.Second, Kind: "number"},
	"PackCurrent":             {Name: "PackCurrent", Interval: time.Second, Kind: "number"},
	"DoorState":               {Name: "DoorState", Interval: time.Second, Kind: "string"},
	"Locked":                  {Name: "Locked", Interval: time.Second, Kind: "bool"},
	"DetailedChargeState":     {Name: "DetailedChargeState", Interval: time.Second, Kind: "string"},
	"Gear":                    {Name: "Gear", Interval: time.Second, Kind: "string"},
	"InsideTemp":              {Name: "InsideTemp", Interval: 60 * time.Second, Kind: "number"},
	"OutsideTemp":             {Name: "OutsideTemp", Interval: 60 * time.Second, Kind: "number"},
	"TpmsPressureFl":          {Name: "TpmsPressureFl", Interval: time.Second, Kind: "number"},
	"TpmsPressureFr":          {Name: "TpmsPressureFr", Interval: time.Second, Kind: "number"},
	"TpmsPressureRl":          {Name: "TpmsPressureRl", Interval: time.Second, Kind: "number"},
	"TpmsPressureRr":          {Name: "TpmsPressureRr", Interval: time.Second, Kind: "number"},
	"TpmsHardWarnings":        {Name: "TpmsHardWarnings", Interval: time.Second, Kind: "json"},
	"TpmsSoftWarnings":        {Name: "TpmsSoftWarnings", Interval: time.Second, Kind: "json"},
}

func telemetryFieldSpec(name string) (telemetryFieldDefinition, bool) {
	name = strings.TrimSpace(name)
	if spec, ok := telemetryFieldSpecs[name]; ok {
		return spec, true
	}
	// Gray-release candidates (telemetry_gray.go) are parseable but are
	// never part of the production desired configuration.
	spec, ok := grayTelemetryFieldSpecs[name]
	return spec, ok
}

type telemetryRecord struct {
	VINHash         string
	FieldName       string
	Value           any
	ObservedAt      time.Time
	EventID         string
	Source          string
	ReceiveSequence uint64
}

func (r telemetryRecord) debugString() string {
	return fmt.Sprintf("telemetry field=%s vin_hash=%s observed_at=%s event_id=%s", r.FieldName, r.VINHash, r.ObservedAt.UTC().Format(time.RFC3339), r.EventID)
}

func keyedVINHash(key []byte, vin string) string {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(strings.TrimSpace(vin)))
	return hex.EncodeToString(mac.Sum(nil))
}

func telemetryEventIdentity(key []byte, topic string, observedAt time.Time, value any) string {
	encoded, _ := json.Marshal(value)
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(topic))
	_, _ = mac.Write([]byte{0})
	_, _ = mac.Write([]byte(observedAt.UTC().Format(time.RFC3339Nano)))
	_, _ = mac.Write([]byte{0})
	_, _ = mac.Write(encoded)
	return hex.EncodeToString(mac.Sum(nil))
}

func hashTelemetryValue(value any) string {
	encoded, _ := json.Marshal(value)
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:])
}

func parseTelemetryPayload(topicBase, topic string, payload []byte, observedAt time.Time) (telemetryRecord, error) {
	return parseTelemetryPayloadWithKey(nil, topicBase, topic, payload, observedAt)
}

func parseTelemetryPayloadWithKey(key []byte, topicBase, topic string, payload []byte, observedAt time.Time) (telemetryRecord, error) {
	if len(payload) == 0 || len(payload) > maxTelemetryPayloadBytes {
		return telemetryRecord{}, errors.New("telemetry payload size is invalid")
	}
	base := strings.Trim(topicBase, "/")
	parts := strings.Split(strings.Trim(topic, "/"), "/")
	baseParts := strings.Split(base, "/")
	if base == "" || len(parts) != len(baseParts)+3 || strings.Join(parts[:len(baseParts)], "/") != base || parts[len(baseParts)+1] != "v" || parts[len(baseParts)] == "" {
		return telemetryRecord{}, errors.New("telemetry topic is invalid")
	}
	fieldName := parts[len(baseParts)+2]
	spec, ok := telemetryFieldSpec(fieldName)
	if !ok {
		return telemetryRecord{}, fmt.Errorf("telemetry field %q is not allowed", fieldName)
	}
	value, err := normalizeTelemetryValue(spec.Name, json.RawMessage(payload))
	if err != nil {
		return telemetryRecord{}, err
	}
	if observedAt.IsZero() || observedAt.Location() == nil {
		return telemetryRecord{}, errors.New("telemetry observed_at is invalid")
	}
	vinHash := keyedVINHash(key, parts[len(baseParts)])
	return telemetryRecord{
		VINHash: vinHash, FieldName: spec.Name, Value: value,
		ObservedAt: observedAt.UTC(), EventID: telemetryEventIdentity(key, topic, observedAt, value), Source: "telemetry_mqtt",
	}, nil
}

func normalizeTelemetryValue(fieldName string, raw json.RawMessage) (any, error) {
	spec, ok := telemetryFieldSpec(fieldName)
	if !ok {
		return nil, fmt.Errorf("telemetry field %q is not allowed", fieldName)
	}
	raw = json.RawMessage(strings.TrimSpace(string(raw)))
	if len(raw) == 0 || len(raw) > maxTelemetryPayloadBytes {
		return nil, errors.New("telemetry value is empty or oversized")
	}
	if spec.Name == "Gear" && raw[0] != '"' {
		canonical, ok := canonicalGear(string(raw))
		if !ok {
			return nil, errors.New("telemetry gear is invalid")
		}
		return canonical, nil
	}
	if spec.Name == "DetailedChargeState" && raw[0] != '"' {
		canonical := canonicalDetailedChargeState(string(raw))
		if canonical == "" {
			return nil, errors.New("telemetry charge state is invalid")
		}
		return canonical, nil
	}
	switch spec.Kind {
	case "number":
		if raw[0] == '"' {
			var text string
			if err := json.Unmarshal(raw, &text); err != nil {
				return nil, errors.New("telemetry number string is invalid")
			}
			if len(text) > 128 {
				return nil, errors.New("telemetry number string is oversized")
			}
			parsed, err := parseFiniteNumber(text)
			if err != nil {
				return nil, err
			}
			return normalizeTelemetryNumber(spec.Name, parsed), nil
		}
		var number json.Number
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		if err := decodeJSONExactly(decoder, &number); err != nil || number.String() == "" {
			return nil, errors.New("telemetry number is invalid")
		}
		parsed, err := parseFiniteNumber(number.String())
		if err != nil {
			return nil, err
		}
		return normalizeTelemetryNumber(spec.Name, parsed), nil
	case "bool":
		var value bool
		if json.Unmarshal(raw, &value) == nil {
			return value, nil
		}
		var text string
		if json.Unmarshal(raw, &text) == nil {
			switch strings.ToLower(strings.TrimSpace(text)) {
			case "true":
				return true, nil
			case "false":
				return false, nil
			}
		}
		return nil, errors.New("telemetry boolean is invalid")
	case "string":
		var value string
		if err := json.Unmarshal(raw, &value); err != nil || len(value) > 512 {
			return nil, errors.New("telemetry string is invalid")
		}
		if spec.Name == "Gear" {
			canonical, ok := canonicalGear(value)
			if !ok {
				return nil, errors.New("telemetry gear is invalid")
			}
			return canonical, nil
		}
		if spec.Name == "DetailedChargeState" {
			canonical := canonicalDetailedChargeState(value)
			if canonical == "" {
				return nil, errors.New("telemetry charge state is invalid")
			}
			return canonical, nil
		}
		return value, nil
	case "json":
		var value any
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		if err := decodeJSONExactly(decoder, &value); err != nil || !finiteJSON(value) {
			return nil, errors.New("telemetry JSON value is invalid")
		}
		if spec.Name == "TpmsSoftWarnings" {
			// Tesla TireLocation is a message of wheel booleans. Missing
			// members remain unknown; numeric/string false is never evidence.
			wheels, ok := value.(map[string]any)
			if !ok {
				return nil, errors.New("telemetry TPMS soft warnings must be wheel booleans")
			}
			for _, member := range []string{"front_left", "front_right", "rear_left", "rear_right", "frontLeft", "frontRight", "rearLeft", "rearRight"} {
				if candidate, exists := wheels[member]; exists {
					if _, valid := candidate.(bool); !valid {
						return nil, errors.New("telemetry TPMS soft warning wheel is invalid")
					}
				}
			}
			for _, aliases := range [][2]string{{"front_left", "frontLeft"}, {"front_right", "frontRight"}, {"rear_left", "rearLeft"}, {"rear_right", "rearRight"}} {
				snake, hasSnake := wheels[aliases[0]]
				camel, hasCamel := wheels[aliases[1]]
				if hasSnake && hasCamel && snake != camel {
					return nil, errors.New("telemetry TPMS soft warning aliases conflict")
				}
			}
		}
		return value, nil
	default:
		return nil, errors.New("telemetry field kind is unsupported")
	}
}

func decodeJSONExactly(decoder *json.Decoder, target any) error {
	if err := decoder.Decode(target); err != nil {
		return err
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		if err == nil {
			return errors.New("trailing JSON content")
		}
		return err
	}
	return nil
}

func parseFiniteNumber(value string) (float64, error) {
	parsed, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
	if err != nil || math.IsNaN(parsed) || math.IsInf(parsed, 0) {
		return 0, errors.New("telemetry number is not finite")
	}
	return parsed, nil
}

func finiteJSON(value any) bool {
	switch value := value.(type) {
	case json.Number:
		_, err := parseFiniteNumber(value.String())
		return err == nil
	case float64:
		return !math.IsNaN(value) && !math.IsInf(value, 0)
	case []any:
		for _, item := range value {
			if !finiteJSON(item) {
				return false
			}
		}
	case map[string]any:
		for _, item := range value {
			if !finiteJSON(item) {
				return false
			}
		}
	}
	return true
}

type telemetryVehicleRef struct {
	UserID            string
	VehicleID         int
	VINHash           string
	VINCiphertext     string
	ProviderVehicleID string
	DisplayName       string
}

type telemetryLatestValue struct {
	FieldName  string
	Value      any
	ValueHash  string
	ObservedAt time.Time
	Source     string
	EventID    string
}

type telemetrySnapshot struct {
	Fields          map[string]any
	FieldObservedAt map[string]time.Time
	FieldSources    map[string]string
	ObservedAt      time.Time
	Source          string
	EventCount      int
}

type telemetryRoutePoint struct {
	ObservedAt   time.Time
	Latitude     float64
	Longitude    float64
	Speed        *float64
	Power        *float64
	Heading      *float64
	BatteryLevel *int     `json:",omitempty"`
	InsideTemp   *float64 `json:",omitempty"`
	OutsideTemp  *float64 `json:",omitempty"`
}

func downsampleRoutePoints(points []telemetryRoutePoint, minInterval time.Duration) []telemetryRoutePoint {
	if len(points) == 0 {
		return nil
	}
	ordered := append([]telemetryRoutePoint(nil), points...)
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].ObservedAt.Before(ordered[j].ObservedAt) })
	result := make([]telemetryRoutePoint, 0, len(ordered))
	for _, point := range ordered {
		if !point.ObservedAt.IsZero() && (len(result) == 0 || point.ObservedAt.Sub(result[len(result)-1].ObservedAt) >= minInterval) {
			result = append(result, point)
		}
	}
	return result
}

type telemetrySessionEvent struct {
	FieldName      string
	Value          any
	ObservedAt     time.Time
	EventID        string
	SampleConflict bool
}

type telemetrySession struct {
	ID               string
	PublicID         int
	Kind             string
	StartAt          time.Time
	EndAt            *time.Time
	OdometerStart    *float64
	OdometerEnd      *float64
	EnergyAdded      *float64
	CompletionKey    string
	Route            []telemetryRoutePoint
	ArchiveRoute     []historyImportRoutePoint
	ChargePoints     []telemetryChargePoint
	Source           string
	QualityState     string
	QualityReason    string
	SourceInstanceID string
	SourceVehicleID  string
	SourceRecordID   string
	StartAddress     *string
	EndAddress       *string
	Address          *string
	Cost             *float64
}

type telemetryChargePoint struct {
	ObservedAt   time.Time
	BatteryLevel *int
	EnergyAdded  *float64
	// Persisted inside existing charge_points_json: no production DDL required.
	// DCChargingEnergyIn measures battery input; ACChargingEnergyIn measures charger input.
	BatteryCounter *float64 `json:",omitempty"`
	ACInputCounter *float64 `json:",omitempty"`
	// Mode classification is from actual FastChargerPresent/ChargerPhases events.
	ChargeMode      string `json:",omitempty"`
	ChargeModeField string `json:",omitempty"`
	// Small verified completion metadata, persisted in the existing charge JSON.
	EnergyContract  map[string]any `json:",omitempty"`
	ChargerPower    *float64
	Latitude        *float64
	Longitude       *float64
	OutsideTemp     *float64 `json:",omitempty"`
	ACInputCurrent  *float64 `json:",omitempty"`
	PackVoltage     *float64 `json:",omitempty"`
	PackCurrent     *float64 `json:",omitempty"`
	SampleField     string   `json:",omitempty"`
	SampleUnit      string   `json:",omitempty"`
	SampleSource    string   `json:",omitempty"`
	SampleTimeBasis string   `json:",omitempty"`
	SampleConflict  bool     `json:",omitempty"`
}

func classifyTelemetrySession(session telemetrySession) (string, string) {
	if session.Source == "local_import" {
		return "incomplete", "local_import_unverified"
	}
	hasOdometer := session.OdometerStart != nil && session.OdometerEnd != nil && *session.OdometerEnd >= *session.OdometerStart
	if session.Kind == "drive" {
		if hasOdometer || len(session.Route) >= 2 {
			return "observed", "telemetry_evidence"
		}
		return "incomplete", "missing_route_or_odometer"
	}
	if session.Source == "telemetry_mqtt" {
		contract := completedSessionEnergyContract(session)
		if battery, ok := contract["battery_input"].(map[string]any); ok && battery["quality"] == "reported" {
			return "observed", "complete_battery_input_counter"
		}
		return "incomplete", "partial_or_missing_charge_counter"
	}
	if session.EnergyAdded != nil && *session.EnergyAdded >= 0 && !math.IsNaN(*session.EnergyAdded) && !math.IsInf(*session.EnergyAdded, 0) {
		return "observed", "legacy_charge_energy_delta"
	}
	if len(session.Route) >= 2 {
		return "observed", "telemetry_evidence"
	}
	return "incomplete", "missing_charge_measurement"
}

type telemetrySessionMachineSnapshot struct {
	Drive             *telemetrySession
	Charge            *telemetrySession
	StopCandidate     *time.Time
	Seen              map[string]bool
	LastByField       map[string]time.Time
	LastSpeed         *float64
	LastSpeedAt       time.Time
	LastPower         *float64
	LastPowerAt       time.Time
	LastHeading       *float64
	LastHeadingAt     time.Time
	CurrentGear       string
	CurrentGearAt     time.Time
	ChargeEnergyStart *float64
	ChargeEnergyField string
	Completed         []telemetrySession
}

type telemetrySessionMachine struct {
	stopDebounce      time.Duration
	drive             *telemetrySession
	charge            *telemetrySession
	stopCandidate     *time.Time
	seen              map[string]bool
	lastByField       map[string]time.Time
	lastSpeed         *float64
	lastSpeedAt       time.Time
	lastPower         *float64
	lastPowerAt       time.Time
	lastHeading       *float64
	lastHeadingAt     time.Time
	currentGear       string
	currentGearAt     time.Time
	chargeEnergyStart *float64
	chargeEnergyField string
	completed         []telemetrySession
}

func newTelemetrySessionMachine(stopDebounce time.Duration) *telemetrySessionMachine {
	if stopDebounce <= 0 {
		stopDebounce = defaultDriveStopDebounce
	}
	return &telemetrySessionMachine{stopDebounce: stopDebounce, seen: map[string]bool{}, lastByField: map[string]time.Time{}}
}

func newTelemetrySessionMachineFromSnapshot(debounce time.Duration, snapshot telemetrySessionMachineSnapshot) *telemetrySessionMachine {
	machine := newTelemetrySessionMachine(debounce)
	machine.drive, machine.charge = cloneTelemetrySession(snapshot.Drive), cloneTelemetrySession(snapshot.Charge)
	if snapshot.StopCandidate != nil {
		candidate := *snapshot.StopCandidate
		machine.stopCandidate = &candidate
	}
	for key, value := range snapshot.Seen {
		machine.seen[key] = value
	}
	for key, value := range snapshot.LastByField {
		machine.lastByField[key] = value
	}
	machine.lastSpeed = cloneFloat(snapshot.LastSpeed)
	machine.lastSpeedAt = snapshot.LastSpeedAt
	machine.lastPower = cloneFloat(snapshot.LastPower)
	machine.lastPowerAt = snapshot.LastPowerAt
	machine.lastHeading = cloneFloat(snapshot.LastHeading)
	machine.lastHeadingAt = snapshot.LastHeadingAt
	machine.currentGear = snapshot.CurrentGear
	machine.currentGearAt = snapshot.CurrentGearAt
	machine.chargeEnergyStart = cloneFloat(snapshot.ChargeEnergyStart)
	machine.chargeEnergyField = snapshot.ChargeEnergyField
	machine.completed = append(machine.completed, cloneTelemetrySessions(snapshot.Completed)...)
	return machine
}

func (m *telemetrySessionMachine) snapshot() telemetrySessionMachineSnapshot {
	seen := make(map[string]bool, len(m.seen))
	for key, value := range m.seen {
		seen[key] = value
	}
	lastByField := make(map[string]time.Time, len(m.lastByField))
	for key, value := range m.lastByField {
		lastByField[key] = value
	}
	var candidate *time.Time
	if m.stopCandidate != nil {
		value := *m.stopCandidate
		candidate = &value
	}
	return telemetrySessionMachineSnapshot{
		Drive: cloneTelemetrySession(m.drive), Charge: cloneTelemetrySession(m.charge), StopCandidate: candidate,
		Seen: seen, LastByField: lastByField, LastSpeed: cloneFloat(m.lastSpeed), LastSpeedAt: m.lastSpeedAt,
		LastPower: cloneFloat(m.lastPower), LastPowerAt: m.lastPowerAt, LastHeading: cloneFloat(m.lastHeading), LastHeadingAt: m.lastHeadingAt,
		CurrentGear: m.currentGear, CurrentGearAt: m.currentGearAt,
		ChargeEnergyStart: cloneFloat(m.chargeEnergyStart),
		ChargeEnergyField: m.chargeEnergyField, Completed: cloneTelemetrySessions(m.completed),
	}
}

func (m *telemetrySessionMachine) apply(event telemetrySessionEvent) {
	if event.EventID == "" || event.ObservedAt.IsZero() || m.seen[event.EventID] {
		return
	}
	if previous, ok := m.lastByField[event.FieldName]; ok && event.ObservedAt.Before(previous) {
		m.seen[event.EventID] = true
		return
	}
	m.seen[event.EventID] = true
	m.lastByField[event.FieldName] = event.ObservedAt
	switch event.FieldName {
	case "Gear", "VehicleSpeed":
		m.updateDrivingObservation(event)
		m.applyDrive(event)
	case "DetailedChargeState":
		m.applyCharge(event)
	case "ACChargingEnergyIn", "DCChargingEnergyIn":
		m.applyChargingEnergy(event)
	case "ChargerPhases", "FastChargerPresent":
		m.applyChargeModeEvidence(event)
	case "Soc":
		m.applyChargeBatteryLevel(event)
	case "OutsideTemp", "ChargeAmps", "PackVoltage", "PackCurrent":
		m.applyChargeSensorObservation(event)
	case "GpsHeading":
		if heading, ok := numberFromJSONValue(event.Value); ok {
			m.lastHeading = &heading
			m.lastHeadingAt = event.ObservedAt
		}
	case "ACChargingPower", "DCChargingPower":
		if power, ok := numberFromJSONValue(event.Value); ok {
			m.appendChargePoint(telemetryChargePoint{ObservedAt: event.ObservedAt, ChargerPower: &power})
		}
	case "Odometer":
		if m.drive != nil {
			if number, ok := event.Value.(float64); ok {
				if m.drive.OdometerStart == nil {
					m.drive.OdometerStart = &number
				} else {
					m.drive.OdometerEnd = &number
				}
			}
		}
	case "Location":
		point, ok := routePointFromLocationWithDefaults(event,
			m.recentObservation(m.lastSpeed, m.lastSpeedAt, event.ObservedAt),
			nil,
			m.recentObservation(m.lastHeading, m.lastHeadingAt, event.ObservedAt))
		if ok && m.drive != nil {
			m.drive.Route = append(m.drive.Route, point)
		}
		if ok && m.charge != nil && !event.ObservedAt.Before(m.charge.StartAt) {
			latitude, longitude := point.Latitude, point.Longitude
			m.appendChargePoint(telemetryChargePoint{ObservedAt: event.ObservedAt, Latitude: &latitude, Longitude: &longitude})
		}
	}
	if m.drive != nil && m.drive.EndAt == nil && m.stopCandidate != nil && event.ObservedAt.Sub(*m.stopCandidate) >= m.stopDebounce {
		end := event.ObservedAt
		m.drive.EndAt = &end
		m.complete(m.drive)
		m.drive = nil
		m.stopCandidate = nil
	}
}

func (m *telemetrySessionMachine) recentObservation(value *float64, observedAt, eventAt time.Time) *float64 {
	if value == nil || observedAt.IsZero() || eventAt.Before(observedAt) || eventAt.Sub(observedAt) > telemetryStaleAfter {
		return nil
	}
	return value
}

func (m *telemetrySessionMachine) updateDrivingObservation(event telemetrySessionEvent) {
	if event.FieldName == "Gear" {
		if gear, ok := canonicalGear(event.Value); ok {
			m.currentGear = gear
			m.currentGearAt = event.ObservedAt
		}
		return
	}
	if event.FieldName == "VehicleSpeed" {
		if speed, ok := numberFromJSONValue(event.Value); ok {
			m.lastSpeed = &speed
			m.lastSpeedAt = event.ObservedAt
		}
	}
}

// Only explicit provider mode fields are observations of charging type.
// Positive ACChargingEnergyIn is not evidence of a whole-session AC mode.
func (m *telemetrySessionMachine) applyChargeModeEvidence(event telemetrySessionEvent) {
	if m.charge == nil {
		return
	}
	mode := ""
	switch event.FieldName {
	case "FastChargerPresent":
		explicit, ok := event.Value.(bool)
		if !ok {
			return
		}
		if explicit {
			mode = "dc"
		} else {
			mode = "ac"
		}
	case "ChargerPhases":
		phases, ok := numberFromJSONValue(event.Value)
		if !ok || math.IsNaN(phases) || math.IsInf(phases, 0) || math.Trunc(phases) != phases {
			return
		}
		if phases == 0 {
			mode = "dc"
		} else if phases >= 1 && phases <= 3 {
			mode = "ac"
		} else {
			return
		}
	}
	if mode != "" {
		m.appendChargePoint(telemetryChargePoint{
			ObservedAt: event.ObservedAt, ChargeMode: mode, ChargeModeField: event.FieldName,
		})
	}
}

func (m *telemetrySessionMachine) applyChargingEnergy(event telemetrySessionEvent) {
	if m.charge == nil {
		return
	}
	value, ok := numberFromJSONValue(event.Value)
	if !ok {
		return
	}
	if math.IsNaN(value) || math.IsInf(value, 0) || value < 0 {
		return
	}
	if event.FieldName == "ACChargingEnergyIn" {
		m.appendChargePoint(telemetryChargePoint{ObservedAt: event.ObservedAt, ACInputCounter: &value})
		return
	}
	if event.FieldName != "DCChargingEnergyIn" || m.chargeEnergyField == "invalid_dc" {
		return
	}
	if m.chargeEnergyField != "DCChargingEnergyIn" || m.chargeEnergyStart == nil {
		// Existing persisted AC baselines are never reinterpreted as battery input.
		m.chargeEnergyStart = &value
		m.chargeEnergyField = "DCChargingEnergyIn"
		m.charge.EnergyAdded = nil
		m.appendChargePoint(telemetryChargePoint{ObservedAt: event.ObservedAt, BatteryCounter: &value})
		return
	}
	delta := value - *m.chargeEnergyStart
	if !isFiniteChargeCounterDelta(delta) {
		// Persist the reset sample itself, including a same-timestamp reset.
		// Recomputing after completion or database restart must see this evidence.
		m.appendChargePoint(telemetryChargePoint{ObservedAt: event.ObservedAt, BatteryCounter: &value})
		m.charge.EnergyAdded = nil
		m.chargeEnergyField = "invalid_dc"
		m.chargeEnergyStart = nil
		return
	}
	m.charge.EnergyAdded = &delta
	m.appendChargePoint(telemetryChargePoint{ObservedAt: event.ObservedAt, BatteryCounter: &value, EnergyAdded: &delta})
}

func (m *telemetrySessionMachine) applyChargeBatteryLevel(event telemetrySessionEvent) {
	if m.charge == nil {
		return
	}
	value, ok := numberFromJSONValue(event.Value)
	if !ok || value < 0 || value > 100 {
		return
	}
	level := int(math.Round(value))
	m.appendChargePoint(telemetryChargePoint{ObservedAt: event.ObservedAt, BatteryLevel: &level})
}

func isChargeSensorField(field string) bool {
	switch field {
	case "OutsideTemp", "ChargeAmps", "PackVoltage", "PackCurrent":
		return true
	}
	return false
}

func (m *telemetrySessionMachine) applyChargeSensorObservation(event telemetrySessionEvent) {
	if m.charge == nil || event.ObservedAt.Before(m.charge.StartAt) {
		return
	}
	if event.SampleConflict {
		for i := range m.charge.ChargePoints {
			prior := &m.charge.ChargePoints[i]
			if prior.SampleField == event.FieldName && prior.ObservedAt.UTC().Truncate(time.Microsecond).Equal(event.ObservedAt.UTC().Truncate(time.Microsecond)) {
				prior.SampleConflict = true
			}
		}
	}
	value, ok := numberFromJSONValue(event.Value)
	if !ok || math.IsNaN(value) || math.IsInf(value, 0) {
		return
	}
	point := telemetryChargePoint{ObservedAt: event.ObservedAt, SampleField: event.FieldName, SampleSource: "telemetry_mqtt", SampleTimeBasis: "collector_received_at", SampleConflict: event.SampleConflict}
	switch event.FieldName {
	case "OutsideTemp":
		if value < -60 || value > 80 {
			return
		}
		point.OutsideTemp = &value
		point.SampleUnit = "C"
	case "ChargeAmps":
		if value < 0 || value > 1000 {
			return
		}
		point.ACInputCurrent = &value
		point.SampleUnit = "A"
	case "PackVoltage":
		if value < 0 || value > 1500 {
			return
		}
		point.PackVoltage = &value
		point.SampleUnit = "V"
	case "PackCurrent":
		if value < -3000 || value > 3000 {
			return
		}
		point.PackCurrent = &value
		point.SampleUnit = "A"
	default:
		return
	}
	m.appendChargePoint(point)
}

func (m *telemetrySessionMachine) appendChargePoint(point telemetryChargePoint) {
	if m.charge == nil || point.ObservedAt.IsZero() {
		return
	}
	if point.BatteryLevel == nil && point.EnergyAdded == nil && point.BatteryCounter == nil && point.ACInputCounter == nil && point.ChargeMode == "" && point.ChargerPower == nil && point.Latitude == nil && point.OutsideTemp == nil && point.ACInputCurrent == nil && point.PackVoltage == nil && point.PackCurrent == nil {
		return
	}
	m.charge.ChargePoints = append(m.charge.ChargePoints, point)
}

func (m *telemetrySessionMachine) finalizeDue(now time.Time) bool {
	if m == nil || m.drive == nil || m.drive.EndAt != nil || m.stopCandidate == nil || now.Before(m.stopCandidate.Add(m.stopDebounce)) {
		return false
	}
	end := m.stopCandidate.Add(m.stopDebounce)
	m.drive.EndAt = &end
	m.complete(m.drive)
	m.drive = nil
	m.stopCandidate = nil
	return true
}

func (m *telemetrySessionMachine) applyDrive(event telemetrySessionEvent) {
	if m.drive == nil && isDriveEvidence(event) {
		m.drive = &telemetrySession{ID: sessionID("drive", event.ObservedAt), Kind: "drive", StartAt: event.ObservedAt, Source: "telemetry_mqtt"}
		m.stopCandidate = nil
		return
	}
	if m.drive == nil {
		return
	}
	if event.FieldName == "Gear" {
		gear, _ := canonicalGear(event.Value)
		if gear == "P" || gear == "N" {
			if m.stopCandidate == nil {
				candidate := event.ObservedAt
				m.stopCandidate = &candidate
			}
			return
		}
		m.stopCandidate = nil
		return
	}
	if event.FieldName == "VehicleSpeed" {
		value, ok := numberFromJSONValue(event.Value)
		if ok && value > 0 {
			m.stopCandidate = nil
		}
	}
}

func (m *telemetrySessionMachine) applyCharge(event telemetrySessionEvent) {
	state := strings.ToLower(strings.TrimSpace(fmt.Sprint(event.Value)))
	if m.charge == nil && event.FieldName == "DetailedChargeState" && (state == "charging" || state == "starting") {
		m.charge = &telemetrySession{ID: sessionID("charge", event.ObservedAt), Kind: "charge", StartAt: event.ObservedAt, Source: "telemetry_mqtt"}
		m.chargeEnergyStart = nil
		m.chargeEnergyField = ""
		return
	}
	if m.charge == nil {
		return
	}
	terminal := event.FieldName == "DetailedChargeState" && (state == "disconnected" || state == "complete" || state == "completed" || state == "stopped")
	if terminal {
		end := event.ObservedAt
		m.charge.EndAt = &end
		m.complete(m.charge)
		m.charge = nil
		m.chargeEnergyStart = nil
		m.chargeEnergyField = ""
	}
}

func isDriveEvidence(event telemetrySessionEvent) bool {
	if event.FieldName == "VehicleSpeed" {
		value, ok := event.Value.(float64)
		return ok && value > 0
	}
	if event.FieldName == "Gear" {
		gear := strings.ToUpper(strings.TrimSpace(fmt.Sprint(event.Value)))
		return gear == "D" || gear == "R" || gear == "DRIVE" || gear == "REVERSE"
	}
	return false
}

func isDriveStopEvidence(event telemetrySessionEvent) bool {
	if event.FieldName == "VehicleSpeed" {
		value, ok := event.Value.(float64)
		return ok && value <= 0
	}
	if event.FieldName == "Gear" {
		gear := strings.ToUpper(strings.TrimSpace(fmt.Sprint(event.Value)))
		return gear == "P" || gear == "N" || gear == "PARK" || gear == "NEUTRAL"
	}
	return false
}

func (m *telemetrySessionMachine) complete(session *telemetrySession) {
	if session == nil || session.EndAt == nil {
		return
	}
	if session.Source == "" {
		session.Source = "telemetry_mqtt"
	}
	if session.Kind == "charge" && session.Source == "telemetry_mqtt" {
		// The old non-null session scalar must never retain a pre-reset or
		// partial-window delta after completion. It is a projection of the
		// qualified whole-session battery-side counter, including valid zero.
		contract := completedSessionEnergyContract(*session)
		battery, _ := contract["battery_input"].(map[string]any)
		if battery != nil && battery["quality"] == "reported" {
			if value, ok := battery["value_kwh"].(float64); ok && isFiniteChargeCounterDelta(value) {
				session.EnergyAdded = &value
			} else {
				session.EnergyAdded = nil
			}
		} else {
			session.EnergyAdded = nil
		}
	}
	session.QualityState, session.QualityReason = classifyTelemetrySession(*session)
	session.CompletionKey = sessionCompletionKey(*session)
	m.completed = append(m.completed, *cloneTelemetrySession(session))
}

func sessionCompletionKey(session telemetrySession) string {
	if session.EndAt == nil {
		return ""
	}
	sum := sha256.Sum256([]byte(session.Kind + "\x00" + session.ID + "\x00" + session.EndAt.UTC().Format(time.RFC3339Nano)))
	return hex.EncodeToString(sum[:])
}

func (m *telemetrySessionMachine) completedSessions() []telemetrySession {
	return cloneTelemetrySessions(m.completed)
}

func sessionID(kind string, start time.Time) string {
	sum := sha256.Sum256([]byte(kind + "\x00" + start.UTC().Format(time.RFC3339Nano)))
	return hex.EncodeToString(sum[:])
}

func cloneTelemetrySession(value *telemetrySession) *telemetrySession {
	if value == nil {
		return nil
	}
	copyValue := *value
	copyValue.Route = append([]telemetryRoutePoint(nil), value.Route...)
	for index := range copyValue.Route {
		copyValue.Route[index].BatteryLevel = cloneInt(value.Route[index].BatteryLevel)
		copyValue.Route[index].InsideTemp = cloneFloat(value.Route[index].InsideTemp)
		copyValue.Route[index].OutsideTemp = cloneFloat(value.Route[index].OutsideTemp)
	}
	copyValue.ArchiveRoute = append([]historyImportRoutePoint(nil), value.ArchiveRoute...)
	for index := range copyValue.ArchiveRoute {
		copyValue.ArchiveRoute[index].BatteryLevel = cloneInt(value.ArchiveRoute[index].BatteryLevel)
		copyValue.ArchiveRoute[index].InsideTemp = cloneFloat(value.ArchiveRoute[index].InsideTemp)
		copyValue.ArchiveRoute[index].OutsideTemp = cloneFloat(value.ArchiveRoute[index].OutsideTemp)
		if value.ArchiveRoute[index].ClimateInfo != nil {
			copyValue.ArchiveRoute[index].ClimateInfo = &historyImportClimateInfo{
				InsideTemp:  cloneFloat(value.ArchiveRoute[index].ClimateInfo.InsideTemp),
				OutsideTemp: cloneFloat(value.ArchiveRoute[index].ClimateInfo.OutsideTemp),
			}
		}
	}
	copyValue.ChargePoints = cloneTelemetryChargePoints(value.ChargePoints)
	return &copyValue
}

func cloneTelemetryChargePoints(values []telemetryChargePoint) []telemetryChargePoint {
	result := make([]telemetryChargePoint, 0, len(values))
	for _, value := range values {
		copyValue := value
		copyValue.BatteryLevel = cloneInt(value.BatteryLevel)
		copyValue.EnergyAdded = cloneFloat(value.EnergyAdded)
		copyValue.BatteryCounter = cloneFloat(value.BatteryCounter)
		copyValue.ACInputCounter = cloneFloat(value.ACInputCounter)
		if value.EnergyContract != nil {
			copyValue.EnergyContract = make(map[string]any, len(value.EnergyContract))
			for key, metric := range value.EnergyContract {
				copyValue.EnergyContract[key] = metric
			}
		}
		copyValue.ChargerPower = cloneFloat(value.ChargerPower)
		copyValue.OutsideTemp = cloneFloat(value.OutsideTemp)
		copyValue.ACInputCurrent = cloneFloat(value.ACInputCurrent)
		copyValue.PackVoltage = cloneFloat(value.PackVoltage)
		copyValue.PackCurrent = cloneFloat(value.PackCurrent)
		copyValue.Latitude = cloneFloat(value.Latitude)
		copyValue.Longitude = cloneFloat(value.Longitude)
		result = append(result, copyValue)
	}
	return result
}

func cloneTelemetrySessions(values []telemetrySession) []telemetrySession {
	result := make([]telemetrySession, 0, len(values))
	for index := range values {
		result = append(result, *cloneTelemetrySession(&values[index]))
	}
	return result
}

func routePointFromLocation(event telemetrySessionEvent) (telemetryRoutePoint, bool) {
	return routePointFromLocationWithDefaults(event, nil, nil, nil)
}

func routePointFromLocationWithDefaults(event telemetrySessionEvent, defaultSpeed, defaultPower, defaultHeading *float64) (telemetryRoutePoint, bool) {
	value, ok := event.Value.(map[string]any)
	if !ok {
		return telemetryRoutePoint{}, false
	}
	latitude, latOK := numberFromJSONValue(value["latitude"])
	longitude, lonOK := numberFromJSONValue(value["longitude"])
	if !latOK || !lonOK || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 || (latitude == 0 && longitude == 0) {
		return telemetryRoutePoint{}, false
	}
	point := telemetryRoutePoint{
		ObservedAt: event.ObservedAt, Latitude: latitude, Longitude: longitude,
		Speed: cloneFloat(defaultSpeed), Power: cloneFloat(defaultPower), Heading: cloneFloat(defaultHeading),
	}
	if speed, ok := numberFromJSONValue(value["speed"]); ok {
		normalized := normalizeTelemetryNumber("VehicleSpeed", speed)
		point.Speed = &normalized
	} else if speed, ok := numberFromJSONValue(value["vehicle_speed"]); ok {
		normalized := normalizeTelemetryNumber("VehicleSpeed", speed)
		point.Speed = &normalized
	}
	if heading, ok := numberFromJSONValue(value["heading"]); ok {
		point.Heading = &heading
	} else if heading, ok := numberFromJSONValue(value["gps_heading"]); ok {
		point.Heading = &heading
	}
	if power, ok := numberFromJSONValue(value["power"]); ok {
		point.Power = &power
	}
	return point, true
}

func cloneFloat(value *float64) *float64 {
	if value == nil {
		return nil
	}
	copyValue := *value
	return &copyValue
}

func cloneInt(value *int) *int {
	if value == nil {
		return nil
	}
	copyValue := *value
	return &copyValue
}

func numberFromJSONValue(value any) (float64, bool) {
	switch value := value.(type) {
	case float64:
		return value, !math.IsNaN(value) && !math.IsInf(value, 0)
	case json.Number:
		parsed, err := parseFiniteNumber(value.String())
		return parsed, err == nil
	case string:
		parsed, err := parseFiniteNumber(value)
		return parsed, err == nil
	default:
		return 0, false
	}
}

type telemetryKey struct {
	UserID    string
	VehicleID int
}

type telemetryMemoryStore struct {
	mu              sync.Mutex
	vehicles        map[string][]telemetryVehicleRef
	latest          map[telemetryKey]map[string]telemetryLatestValue
	events          map[string]time.Time
	routes          map[telemetryKey][]telemetryRoutePoint
	machines        map[telemetryKey]*telemetrySessionMachine
	completed       map[telemetryKey][]telemetrySession
	pairings        map[telemetryKey]telemetryPairing
	controlEvents   map[string]telemetryControlEvent
	startedAt       map[telemetryKey]time.Time
	archiveBindings map[string]archiveBinding
	nextPublicID    int
}

func newTelemetryMemoryStore() *telemetryMemoryStore {
	return &telemetryMemoryStore{
		vehicles: map[string][]telemetryVehicleRef{}, latest: map[telemetryKey]map[string]telemetryLatestValue{},
		events: map[string]time.Time{}, routes: map[telemetryKey][]telemetryRoutePoint{},
		machines: map[telemetryKey]*telemetrySessionMachine{}, completed: map[telemetryKey][]telemetrySession{},
		pairings: map[telemetryKey]telemetryPairing{}, startedAt: map[telemetryKey]time.Time{},
		archiveBindings: map[string]archiveBinding{}, nextPublicID: 1,
	}
}

func (s *telemetryMemoryStore) registerVehicle(ref telemetryVehicleRef) error {
	if strings.TrimSpace(ref.UserID) == "" || ref.VehicleID <= 0 || strings.TrimSpace(ref.VINHash) == "" {
		return errors.New("telemetry vehicle binding is incomplete")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, current := range s.vehicles[ref.VINHash] {
		if current.UserID == ref.UserID && current.VehicleID == ref.VehicleID {
			return nil
		}
	}
	s.vehicles[ref.VINHash] = append(s.vehicles[ref.VINHash], ref)
	return nil
}

func (s *telemetryMemoryStore) ingest(record telemetryRecord, stopDebounce time.Duration) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ingestLocked(record, stopDebounce)
}

func (s *telemetryMemoryStore) ingestLocked(record telemetryRecord, stopDebounce time.Duration) (int, error) {
	if record.EventID == "" {
		return 0, errors.New("telemetry event identity is empty")
	}
	accepted := 0
	for _, ref := range s.vehicles[record.VINHash] {
		key := telemetryKey{UserID: ref.UserID, VehicleID: ref.VehicleID}
		eventKey := record.EventID + "\x00" + ref.UserID + "\x00" + fmt.Sprint(ref.VehicleID)
		if _, exists := s.events[eventKey]; exists {
			continue
		}
		s.events[eventKey] = record.ObservedAt
		if s.latest[key] == nil {
			s.latest[key] = map[string]telemetryLatestValue{}
		}
		current, exists := s.latest[key][record.FieldName]
		valueHash := hashTelemetryValue(record.Value)
		if exists && !record.ObservedAt.After(current.ObservedAt) {
			if isChargeSensorField(record.FieldName) && record.ObservedAt.Equal(current.ObservedAt) && current.ValueHash != valueHash {
				if machine := s.machines[key]; machine != nil {
					machine.apply(telemetrySessionEvent{FieldName: record.FieldName, Value: record.Value, ObservedAt: record.ObservedAt, EventID: record.EventID, SampleConflict: true})
					accepted++
				}
			}
			continue
		}
		s.latest[key][record.FieldName] = telemetryLatestValue{FieldName: record.FieldName, Value: record.Value, ValueHash: valueHash, ObservedAt: record.ObservedAt, Source: record.Source, EventID: record.EventID}
		machine := s.machines[key]
		if machine == nil {
			machine = newTelemetrySessionMachine(stopDebounce)
			s.machines[key] = machine
		}
		machine.apply(telemetrySessionEvent{FieldName: record.FieldName, Value: record.Value, ObservedAt: record.ObservedAt, EventID: record.EventID})
		s.assignPublicIDsLocked(machine)
		if len(machine.completedSessions()) > len(s.completed[key]) {
			s.completed[key] = machine.completedSessions()
		}
		if record.FieldName == "Location" {
			if machine.drive != nil && len(machine.drive.Route) > 0 {
				point := machine.drive.Route[len(machine.drive.Route)-1]
				if point.ObservedAt.Equal(record.ObservedAt) {
					s.routes[key] = downsampleRoutePoints(append(s.routes[key], point), 10*time.Second)
				}
			} else if point, ok := routePointFromLocation(telemetrySessionEvent{Value: record.Value, ObservedAt: record.ObservedAt}); ok {
				s.routes[key] = downsampleRoutePoints(append(s.routes[key], point), 10*time.Second)
			}
		}
		if s.startedAt[key].IsZero() {
			s.startedAt[key] = record.ObservedAt
		}
		accepted++
	}
	return accepted, nil
}

func (s *telemetryMemoryStore) latestSnapshot(userID string, vehicleID int) (telemetrySnapshot, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	values, ok := s.latest[telemetryKey{UserID: userID, VehicleID: vehicleID}]
	if !ok || len(values) == 0 {
		return telemetrySnapshot{}, false
	}
	fields := make(map[string]any, len(values))
	fieldObservedAt := make(map[string]time.Time, len(values))
	fieldSources := make(map[string]string, len(values))
	var observedAt time.Time
	source := "telemetry_mqtt"
	for field, value := range values {
		fields[field] = value.Value
		fieldObservedAt[field] = value.ObservedAt
		fieldSources[field] = value.Source
		if value.ObservedAt.After(observedAt) {
			observedAt = value.ObservedAt
		}
		if value.Source != "" {
			source = value.Source
		}
	}
	return telemetrySnapshot{Fields: fields, FieldObservedAt: fieldObservedAt, FieldSources: fieldSources, ObservedAt: observedAt, Source: source, EventCount: len(values)}, true
}

func (s *telemetryMemoryStore) putLatest(ref telemetryVehicleRef, field string, value any, observedAt time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := telemetryKey{UserID: ref.UserID, VehicleID: ref.VehicleID}
	if s.latest[key] == nil {
		s.latest[key] = map[string]telemetryLatestValue{}
	}
	s.latest[key][field] = telemetryLatestValue{FieldName: field, Value: value, ValueHash: hashTelemetryValue(value), ObservedAt: observedAt, Source: "telemetry_mqtt", EventID: "manual-" + field}
}

func (s *telemetryMemoryStore) setPairing(ref telemetryVehicleRef, pairing telemetryPairing) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pairings[telemetryKey{UserID: ref.UserID, VehicleID: ref.VehicleID}] = pairing
}

func (s *telemetryMemoryStore) pairing(userID string, vehicleID int) (telemetryPairing, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	pairing, ok := s.pairings[telemetryKey{UserID: userID, VehicleID: vehicleID}]
	return pairing, ok
}

func (s *telemetryMemoryStore) addCompletedSession(ref telemetryVehicleRef, session telemetrySession) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := telemetryKey{UserID: ref.UserID, VehicleID: ref.VehicleID}
	if session.PublicID <= 0 {
		session.PublicID = s.allocatePublicIDLocked()
	}
	s.completed[key] = append(s.completed[key], session)
	if s.startedAt[key].IsZero() {
		s.startedAt[key] = session.StartAt
	}
}

func (s *telemetryMemoryStore) assignPublicIDsLocked(machine *telemetrySessionMachine) {
	if machine == nil {
		return
	}
	if machine.drive != nil && machine.drive.PublicID <= 0 {
		machine.drive.PublicID = s.allocatePublicIDLocked()
	}
	if machine.charge != nil && machine.charge.PublicID <= 0 {
		machine.charge.PublicID = s.allocatePublicIDLocked()
	}
	for index := range machine.completed {
		if machine.completed[index].PublicID <= 0 {
			machine.completed[index].PublicID = s.allocatePublicIDLocked()
		}
	}
}

func (s *telemetryMemoryStore) allocatePublicIDLocked() int {
	if s.nextPublicID <= 0 {
		s.nextPublicID = 1
	}
	id := s.nextPublicID
	s.nextPublicID++
	return id
}

func (s *telemetryMemoryStore) openSession(userID string, vehicleID int, kind string) (telemetrySession, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	machine := s.machines[telemetryKey{UserID: userID, VehicleID: vehicleID}]
	if machine == nil {
		return telemetrySession{}, false
	}
	var session *telemetrySession
	if kind == "charge" {
		session = machine.charge
	} else if kind == "drive" {
		session = machine.drive
	}
	if session == nil || session.EndAt != nil {
		return telemetrySession{}, false
	}
	return *cloneTelemetrySession(session), true
}

func (s *telemetryMemoryStore) finalizeDue(now time.Time) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	completed := 0
	for key, machine := range s.machines {
		if !machine.finalizeDue(now) {
			continue
		}
		s.assignPublicIDsLocked(machine)
		s.completed[key] = machine.completedSessions()
		completed++
	}
	return completed
}

func (s *telemetryMemoryStore) sessions(userID string, vehicleID int, kind string) []telemetrySession {
	s.mu.Lock()
	defer s.mu.Unlock()
	all := s.completed[telemetryKey{UserID: userID, VehicleID: vehicleID}]
	result := make([]telemetrySession, 0, len(all))
	for _, session := range all {
		if session.Kind == kind && session.EndAt != nil {
			result = append(result, *cloneTelemetrySession(&session))
		}
	}
	return result
}

func (s *telemetryMemoryStore) historyStartedAt(userID string, vehicleID int) time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.startedAt[telemetryKey{UserID: userID, VehicleID: vehicleID}]
}

// importSessions upserts locally-imported completed sessions into the store,
// assigning public ids for new sessions and preserving existing public ids on update.
func (s *telemetryMemoryStore) importSessions(userID string, vehicleID int, drives, charges []telemetrySession) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := telemetryKey{UserID: userID, VehicleID: vehicleID}
	existingSessions := append([]telemetrySession(nil), s.completed[key]...)
	for _, session := range append(append([]telemetrySession(nil), drives...), charges...) {
		imported := cloneTelemetrySession(&session)
		foundIdx := -1
		for i, existing := range existingSessions {
			if existing.ID == imported.ID || (imported.Source != "teslamate_archive" && existing.Kind == imported.Kind && existing.StartAt.Equal(imported.StartAt)) {
				foundIdx = i
				break
			}
		}
		if foundIdx >= 0 {
			existingSessions[foundIdx] = mergeImportedSession(*imported, existingSessions[foundIdx])
		} else {
			if imported.PublicID <= 0 {
				imported.PublicID = s.allocatePublicIDLocked()
			}
			existingSessions = append(existingSessions, *imported)
		}
		if s.startedAt[key].IsZero() || session.StartAt.Before(s.startedAt[key]) {
			s.startedAt[key] = session.StartAt
		}
	}
	s.completed[key] = existingSessions
}
