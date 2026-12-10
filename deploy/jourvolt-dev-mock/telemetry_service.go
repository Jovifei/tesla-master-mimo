package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
)

var (
	errTelemetryPermission       = errors.New("telemetry_permission_required")
	errTelemetryPairing          = errors.New("telemetry_pairing_required")
	errTelemetryBilling          = errors.New("telemetry_billing_blocked")
	errTelemetryCommand          = errors.New("telemetry_command_failed")
	errTelemetryConfigInProgress = errors.New("telemetry_config_in_progress")
)

type telemetryService struct {
	historyPlaceResolver     *historyPlaceNameResolver
	keyChecks                sync.Map
	batteryHealthCache       sync.Map
	historyPlaceCache        sync.Map
	recoveryStarted          atomic.Bool
	store                    *store
	config                   *telemetryConfig
	memory                   *telemetryMemoryStore
	vinHashKey               []byte
	cipher                   *tokenCipher
	tokens                   fleetAccessTokens
	caPEM                    string
	commandProxyURL          string
	fleetAPIBase             string
	httpClient               *http.Client
	started                  atomic.Bool
	mqttConnected            atomic.Bool
	mqttSubscribed           atomic.Bool
	mqttPersistence          atomic.Bool
	mqttHealthy              atomic.Bool
	awaitingFirstEvent       atomic.Bool
	persistenceReady         func(context.Context) bool
	pairingConfigTruthWriter func(context.Context, string, int, string, bool) error
	mqttInvalid              atomic.Uint64
	receiveSequence          atomic.Uint64
	autoConfigure            sync.Map
	configureRequests        sync.Map
	finalizerMu              sync.Mutex
	finalizerCancel          context.CancelFunc
	finalizerDone            chan struct{}
	grayMu                   sync.Mutex
	grayCounts               map[string]map[string]*telemetryFieldAvailability
	authorizationFollowup    sync.Map
}

func newTelemetryService(config *telemetryConfig, database *store) *telemetryService {
	if config == nil {
		return nil
	}
	return &telemetryService{
		store: database, config: config, vinHashKey: telemetryVINHashKeyFromConfig(config),
		commandProxyURL: config.CommandProxyURL, httpClient: credentialHTTPClient(&http.Client{Timeout: config.CommandTimeout}),
	}
}

func (s *telemetryService) registerVehicle(ctx context.Context, ref telemetryVehicleRef) error {
	if s == nil {
		return nil
	}
	if s.memory != nil {
		s.memory.registerVehicle(ref)
	}
	if s.store == nil || s.store.pool == nil {
		return nil
	}
	_, err := s.store.pool.Exec(ctx, `
INSERT INTO jourvolt_telemetry_vehicle_keys(user_id, vehicle_id, vin_hash)
VALUES ($1, $2, $3)
ON CONFLICT (user_id, vehicle_id) DO UPDATE SET vin_hash=EXCLUDED.vin_hash`, ref.UserID, ref.VehicleID, ref.VINHash)
	return err
}

type telemetryAutoConfigureKey struct {
	userID    string
	vehicleID int
}

const telemetryAutoRetryDelay = 60 * time.Second

func shouldAutoConfigurePairing(pairing telemetryPairingResponse) bool {
	return shouldAutoConfigurePairingAt(pairing, time.Now().UTC())
}

func isStaleConfiguringAt(pairing telemetryPairing, now time.Time, timeout time.Duration) bool {
	return pairing.Status == "configuring" && !pairing.UpdatedAt.IsZero() && timeout > 0 && now.Sub(pairing.UpdatedAt) > timeout
}

// Recovery is operator-owned: no repeated OAuth and no missing-key bypass.
// The stored attempt time bounds retries across reads and API restarts.
func shouldAutoConfigurePairingAt(pairing telemetryPairingResponse, now time.Time) bool {
	if pairing.ConfigSynced != nil && *pairing.ConfigSynced {
		return false
	}
	status := strings.ToLower(strings.TrimSpace(pairing.Status))
	if status == "key_confirmed" {
		return true
	}
	if status == "telemetry_not_configured" {
		updated, err := time.Parse(time.RFC3339, pairing.UpdatedAt)
		return pairing.UpdatedAt == "" || (err == nil && now.Sub(updated) >= telemetryAutoRetryDelay)
	}
	if status == "pairing_required" {
		return strings.TrimSpace(pairing.UpdatedAt) == ""
	}
	if status != "telemetry_error" {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(pairing.ErrorClass)) {
	case "", "telemetry_error", "command_transport", "ca_unavailable", "rate_limited":
	default:
		return false
	}
	updated, err := time.Parse(time.RFC3339, pairing.UpdatedAt)
	return err == nil && now.Sub(updated) >= telemetryAutoRetryDelay
}

func shouldRetryAfterAuthorization(pairing telemetryPairingResponse) bool {
	if pairing.ConfigSynced != nil && *pairing.ConfigSynced {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(pairing.Status)) {
	case "pairing_required", "telemetry_error", "permission_required":
		return true
	default:
		return false
	}
}

func (s *telemetryService) maybeAutoConfigure(userID string, vehicleID int) {
	s.maybeAutoConfigureWithPolicy(userID, vehicleID, shouldAutoConfigurePairing, false)
}

func (s *telemetryService) maybeAutoConfigureAfterAuthorization(userID string, vehicleID int) {
	s.maybeAutoConfigureWithPolicy(userID, vehicleID, shouldRetryAfterAuthorization, true)
}

func (s *telemetryService) maybeAutoConfigureWithPolicy(
	userID string,
	vehicleID int,
	shouldConfigure func(telemetryPairingResponse) bool,
	retryAfterGate bool,
) {
	if s == nil || s.config == nil {
		return
	}
	key := telemetryAutoConfigureKey{userID: userID, vehicleID: vehicleID}
	if _, loaded := s.autoConfigure.LoadOrStore(key, struct{}{}); loaded {
		if retryAfterGate {
			s.scheduleAuthorizationFollowup(key, userID, vehicleID)
		}
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	pairing, err := s.pairing(ctx, userID, vehicleID)
	cancel()
	if err != nil || !shouldConfigure(pairing) {
		s.autoConfigure.Delete(key)
		return
	}
	go func() {
		defer s.autoConfigure.Delete(key)
		configureCtx, configureCancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer configureCancel()
		// configure() persists typed pairing/error state. No provider response body,
		// VIN, token or precise location is logged here.
		_ = s.configure(configureCtx, userID, vehicleID)
	}()
}

func (s *telemetryService) scheduleAuthorizationFollowup(key telemetryAutoConfigureKey, userID string, vehicleID int) {
	if _, loaded := s.authorizationFollowup.LoadOrStore(key, struct{}{}); loaded {
		return
	}
	go func() {
		ticker := time.NewTicker(25 * time.Millisecond)
		defer ticker.Stop()
		timeout := time.NewTimer(35 * time.Second)
		defer timeout.Stop()
		for {
			select {
			case <-ticker.C:
				if _, active := s.autoConfigure.Load(key); !active {
					// Release the follow-up marker before re-acquiring the configure
					// gate. A concurrent authorization event can then register its
					// own follow-up instead of being lost in this handoff window.
					s.authorizationFollowup.Delete(key)
					s.maybeAutoConfigureAfterAuthorization(userID, vehicleID)
					return
				}
			case <-timeout.C:
				s.authorizationFollowup.Delete(key)
				return
			}
		}
	}()
}

func (s *telemetryService) retryAfterAuthorization(userID string) {
	if s == nil || strings.TrimSpace(userID) == "" {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		vehicleIDs := make([]int, 0)
		if s.memory != nil {
			s.memory.mu.Lock()
			seen := make(map[int]struct{})
			for _, refs := range s.memory.vehicles {
				for _, ref := range refs {
					if ref.UserID == userID {
						if _, exists := seen[ref.VehicleID]; !exists {
							seen[ref.VehicleID] = struct{}{}
							vehicleIDs = append(vehicleIDs, ref.VehicleID)
						}
					}
				}
			}
			s.memory.mu.Unlock()
		} else if s.store != nil && s.store.pool != nil {
			rows, err := s.store.pool.Query(ctx, `SELECT vehicle_id FROM jourvolt_telemetry_vehicle_keys WHERE user_id=$1`, userID)
			if err != nil {
				return
			}
			defer rows.Close()
			for rows.Next() {
				var vehicleID int
				if rows.Scan(&vehicleID) == nil {
					vehicleIDs = append(vehicleIDs, vehicleID)
				}
			}
			if err := rows.Err(); err != nil {
				return
			}
		}
		for _, vehicleID := range vehicleIDs {
			s.maybeAutoConfigureAfterAuthorization(userID, vehicleID)
		}
	}()
}

func (s *telemetryService) ingest(ctx context.Context, record telemetryRecord) (int, error) {
	if s == nil {
		return 0, nil
	}
	var accepted int
	var err error
	if s.memory != nil {
		accepted, err = s.memory.ingest(record, s.stopDebounceOrDefault())
	} else {
		accepted, err = s.ingestPostgres(ctx, record)
	}
	if err == nil && accepted > 0 {
		s.countGrayDelivery(record)
	}
	return accepted, err
}

func (s *telemetryService) stopDebounceOrDefault() time.Duration {
	if s == nil || s.config == nil || s.config.StopDebounce <= 0 {
		return defaultDriveStopDebounce
	}
	return s.config.StopDebounce
}

func (s *telemetryService) finalizeDue(ctx context.Context, now time.Time) (int, error) {
	if s == nil {
		return 0, nil
	}
	if s.memory != nil {
		return s.memory.finalizeDue(now), nil
	}
	return s.finalizeDuePostgres(ctx, now)
}

func (s *telemetryService) startFinalizer(ctx context.Context) {
	if s == nil || s.config == nil {
		return
	}
	s.finalizerMu.Lock()
	defer s.finalizerMu.Unlock()
	if s.finalizerCancel != nil {
		return
	}
	workerCtx, cancel := context.WithCancel(ctx)
	s.finalizerCancel = cancel
	s.finalizerDone = make(chan struct{})
	interval := s.config.StopDebounce / 2
	if interval < time.Second {
		interval = time.Second
	}
	go func() {
		defer close(s.finalizerDone)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			if _, err := s.finalizeDue(workerCtx, time.Now().UTC()); err != nil {
				s.mqttHealthy.Store(false)
			}
			select {
			case <-workerCtx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
}

func (s *telemetryService) stopFinalizer() {
	if s == nil {
		return
	}
	s.finalizerMu.Lock()
	cancel, done := s.finalizerCancel, s.finalizerDone
	s.finalizerCancel, s.finalizerDone = nil, nil
	s.finalizerMu.Unlock()
	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
}

func (s *telemetryService) latest(ctx context.Context, userID string, vehicleID int) (telemetrySnapshot, bool, error) {
	if s == nil {
		return telemetrySnapshot{}, false, nil
	}
	if s.memory != nil {
		snapshot, ok := s.memory.latestSnapshot(userID, vehicleID)
		return snapshot, ok, nil
	}
	return s.latestPostgres(ctx, userID, vehicleID)
}

func (snapshot telemetrySnapshot) latestMQTTObservation(now time.Time) time.Time {
	var latest time.Time
	for field, observedAt := range snapshot.FieldObservedAt {
		if snapshot.FieldSources[field] != "telemetry_mqtt" || snapshot.Fields[field] == nil || observedAt.After(now) {
			continue
		}
		if observedAt.After(latest) {
			latest = observedAt
		}
	}
	return latest
}

func (s *telemetryService) mergeOrFallback(ctx context.Context, ref telemetryVehicleRef, base vehicleStatus, now time.Time) (vehicleStatus, bool) {
	snapshot, ok, err := s.latest(ctx, ref.UserID, ref.VehicleID)
	if err != nil || !ok {
		return base, true
	}
	merged, fresh := mergeFreshTelemetryStatus(base, snapshot, now), false
	for field, observedAt := range snapshot.FieldObservedAt {
		if !observedAt.Before(now.Add(-telemetryStaleAfter)) && !observedAt.After(now.Add(time.Minute)) {
			if _, exists := snapshot.Fields[field]; exists {
				fresh = true
				break
			}
		}
	}
	return merged, !fresh
}

func mergeFreshTelemetryStatus(base vehicleStatus, snapshot telemetrySnapshot, now time.Time) vehicleStatus {
	fresh := telemetrySnapshot{Fields: make(map[string]any), FieldObservedAt: make(map[string]time.Time), FieldSources: make(map[string]string), Source: snapshot.Source}
	for field, value := range snapshot.Fields {
		observedAt, hasFieldClock := snapshot.FieldObservedAt[field]
		isPressure := field == "TpmsPressureFl" || field == "TpmsPressureFr" ||
			field == "TpmsPressureRl" || field == "TpmsPressureRr"
		isWarning := field == "TpmsSoftWarnings"
		// TPMS needs its own persisted collector receipt time and source.
		// Never fall back to the global mixed-field snapshot timestamp or
		// source: those may belong to SOC, location or an old imported value.
		if (isPressure || isWarning) && (!hasFieldClock || snapshot.FieldSources[field] != "telemetry_mqtt") {
			continue
		}
		if isWarning && observedAt.After(now) {
			continue
		}
		if !hasFieldClock {
			observedAt = snapshot.ObservedAt // legacy non-pressure compatibility only
		}
		if observedAt.IsZero() || observedAt.Before(now.Add(-telemetryStaleAfter)) || observedAt.After(now.Add(time.Minute)) {
			continue
		}
		fresh.Fields[field] = value
		fresh.FieldObservedAt[field] = observedAt
		if source := snapshot.FieldSources[field]; source != "" {
			fresh.FieldSources[field] = source
		} else if !isPressure && !isWarning {
			fresh.FieldSources[field] = snapshot.Source
		}
		if observedAt.After(fresh.ObservedAt) {
			fresh.ObservedAt = observedAt
		}
	}
	if len(fresh.Fields) == 0 {
		return base
	}
	return mergeTelemetryStatus(base, fresh)
}

func mergeTelemetryStatus(base vehicleStatus, snapshot telemetrySnapshot) vehicleStatus {
	merged := base
	// Projected receipts are value state: mutating a newer projection must
	// never rewrite the provenance maps of an earlier provider/status value.
	if base.TPMSFieldObservedAt != nil {
		merged.TPMSFieldObservedAt = make(map[string]time.Time, len(base.TPMSFieldObservedAt))
		for field, at := range base.TPMSFieldObservedAt {
			merged.TPMSFieldObservedAt[field] = at
		}
	}
	if base.TPMSFieldSources != nil {
		merged.TPMSFieldSources = make(map[string]string, len(base.TPMSFieldSources))
		for field, source := range base.TPMSFieldSources {
			merged.TPMSFieldSources[field] = source
		}
	}
	if !snapshot.ObservedAt.IsZero() {
		merged.ObservedAt = snapshot.ObservedAt
	}
	if snapshot.Source != "" {
		merged.Source = snapshot.Source
	}
	for field, value := range snapshot.Fields {
		if field == "TpmsSoftWarnings" {
			at := snapshot.FieldObservedAt[field]
			if at.IsZero() || snapshot.FieldSources[field] != "telemetry_mqtt" {
				continue
			}
			if wheels, ok := value.(map[string]any); ok {
				for _, wheel := range []struct {
					member, camel, key string
					target             **bool
				}{
					{"front_left", "frontLeft", "TpmsSoftWarningFl", &merged.TPMSSoftWarningFL},
					{"front_right", "frontRight", "TpmsSoftWarningFr", &merged.TPMSSoftWarningFR},
					{"rear_left", "rearLeft", "TpmsSoftWarningRl", &merged.TPMSSoftWarningRL},
					{"rear_right", "rearRight", "TpmsSoftWarningRr", &merged.TPMSSoftWarningRR},
				} {
					candidate, exists := wheels[wheel.member]
					if !exists {
						candidate = wheels[wheel.camel]
					}
					warning, valid := candidate.(bool)
					if !valid {
						continue
					}
					// Do not let a late older aggregate overwrite a newer wheel.
					if previous := merged.TPMSFieldObservedAt[wheel.key]; !previous.IsZero() && !at.After(previous) {
						continue
					}
					*wheel.target = &warning
					if merged.TPMSFieldObservedAt == nil {
						merged.TPMSFieldObservedAt = make(map[string]time.Time)
					}
					if merged.TPMSFieldSources == nil {
						merged.TPMSFieldSources = make(map[string]string)
					}
					merged.TPMSFieldObservedAt[wheel.key] = at
					merged.TPMSFieldSources[wheel.key] = "telemetry_mqtt"
				}
			}
			continue
		}
		setTelemetryStatusField(&merged, field, value)
		switch field {
		case "TpmsPressureFl", "TpmsPressureFr", "TpmsPressureRl", "TpmsPressureRr":
			if snapshot.FieldSources[field] == "telemetry_mqtt" && !snapshot.FieldObservedAt[field].IsZero() {
				if merged.TPMSFieldObservedAt == nil {
					merged.TPMSFieldObservedAt = make(map[string]time.Time)
					merged.TPMSFieldSources = make(map[string]string)
				}
				merged.TPMSFieldObservedAt[field] = snapshot.FieldObservedAt[field]
				merged.TPMSFieldSources[field] = "telemetry_mqtt"
			}
		}
	}
	return merged
}

func setTelemetryStatusField(status *vehicleStatus, field string, value any) {
	switch field {
	case "Locked":
		status.Locked = boolPointerFromAny(value)
	case "DetailedChargeState":
		if text, ok := value.(string); ok {
			if canonical := canonicalDetailedChargeState(text); canonical != "" {
				status.ChargingState = &canonical
			}
		}
	case "Gear":
		if text, ok := value.(string); ok {
			if canonical, valid := canonicalGear(text); valid {
				status.ShiftState = &canonical
			}
		}
	case "VehicleSpeed":
		status.Speed = intPointerFromNumber(value)
	case "GpsHeading":
		status.Heading = intPointerFromNumber(value)
	case "Soc":
		status.BatteryLevel = intPointerFromNumber(value)
	case "EstBatteryRange":
		status.EstimatedBatteryRange = floatPointerFromNumber(value)
	case "RatedRange":
		status.RatedBatteryRange = floatPointerFromNumber(value)
	case "ACChargingEnergyIn":
		status.ACChargingEnergyIn = floatPointerFromNumber(value)
	case "DCChargingEnergyIn":
		status.DCChargingEnergyIn = floatPointerFromNumber(value)
	case "ACChargingPower":
		status.ACChargingPower = floatPointerFromNumber(value)
		status.ChargerPower = intPointerFromNumber(value)
	case "DCChargingPower":
		status.DCChargingPower = floatPointerFromNumber(value)
		status.ChargerPower = intPointerFromNumber(value)
	case "ChargeAmps":
		status.ChargeAmps = floatPointerFromNumber(value)
		status.ChargerActualCurrent = intPointerFromNumber(value)
	case "ChargerPhases":
		status.ChargerPhases = intPointerFromNumber(value)
	case "ChargeCurrentRequest":
		status.ChargeCurrentRequest = intPointerFromNumber(value)
	case "ChargeCurrentRequestMax":
		status.ChargeCurrentRequestMax = intPointerFromNumber(value)
	case "TimeToFullCharge":
		status.TimeToFullCharge = floatPointerFromNumber(value)
	case "FastChargerPresent":
		status.FastChargerPresent = boolPointerFromAny(value)
	case "PackVoltage":
		status.PackVoltage = floatPointerFromNumber(value)
	case "PackCurrent":
		status.PackCurrent = floatPointerFromNumber(value)
	case "Odometer":
		status.Odometer = floatPointerFromNumber(value)
	case "InsideTemp":
		status.InsideTemp = floatPointerFromNumber(value)
	case "OutsideTemp":
		status.OutsideTemp = floatPointerFromNumber(value)
	case "Latitude":
		status.Latitude = floatPointerFromNumber(value)
	case "Longitude":
		status.Longitude = floatPointerFromNumber(value)
	case "Location":
		if location, ok := value.(map[string]any); ok {
			if latitude, valid := numberFromJSONValue(location["latitude"]); valid {
				status.Latitude = &latitude
			}
			if longitude, valid := numberFromJSONValue(location["longitude"]); valid {
				status.Longitude = &longitude
			}
		}
	case "TpmsPressureFl":
		status.TPMSPressureFL = floatPointerFromNumber(value)
	case "TpmsPressureFr":
		status.TPMSPressureFR = floatPointerFromNumber(value)
	case "TpmsPressureRl":
		status.TPMSPressureRL = floatPointerFromNumber(value)
	case "TpmsPressureRr":
		status.TPMSPressureRR = floatPointerFromNumber(value)
	}
}

func boolPointerFromAny(value any) *bool {
	if parsed, ok := value.(bool); ok {
		return &parsed
	}
	return nil
}

func floatPointerFromNumber(value any) *float64 {
	parsed, ok := numberFromJSONValue(value)
	if !ok {
		return nil
	}
	return &parsed
}

func intPointerFromNumber(value any) *int {
	parsed, ok := numberFromJSONValue(value)
	if !ok {
		return nil
	}
	rounded := int(parsed)
	return &rounded
}

type telemetryPairing struct {
	Status         string
	UpdatedAt      time.Time
	ErrorClass     string
	FailureStage   string
	UpstreamStatus int
	CorrelationID  string
	VirtualKeyURL  string
	ConfigSynced   *bool
}

type telemetryPairingResponse struct {
	Status         string `json:"status"`
	Phase          string `json:"phase,omitempty"`
	VirtualKeyURL  string `json:"virtual_key_url"`
	UpdatedAt      string `json:"updated_at,omitempty"`
	ConfigSynced   *bool  `json:"config_synced"`
	ErrorClass     string `json:"error_class,omitempty"`
	FailureStage   string `json:"failure_stage,omitempty"`
	UpstreamStatus int    `json:"upstream_status,omitempty"`
	CorrelationID  string `json:"correlation_id,omitempty"`
}

func (s *telemetryService) pairing(ctx context.Context, userID string, vehicleID int) (telemetryPairingResponse, error) {
	if s == nil || s.config == nil {
		return telemetryPairingResponse{Status: "pairing_required"}, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	status := telemetryPairing{Status: "pairing_required"}
	if s.memory != nil {
		if value, ok := s.memory.pairing(userID, vehicleID); ok {
			status = value
		}
	} else if s.store != nil && s.store.pool != nil {
		var updatedAt time.Time
		var errorClass string
		var configSynced *bool
		err := s.store.pool.QueryRow(ctx, `SELECT status, updated_at, error_class, failure_stage, COALESCE(upstream_status,0), correlation_id, config_synced FROM jourvolt_telemetry_pairing WHERE user_id=$1 AND vehicle_id=$2`, userID, vehicleID).Scan(&status.Status, &updatedAt, &errorClass, &status.FailureStage, &status.UpstreamStatus, &status.CorrelationID, &configSynced)
		if err == nil {
			status.UpdatedAt, status.ErrorClass, status.ConfigSynced = updatedAt, errorClass, configSynced
		} else if !isVehicleLookupMiss(err) {
			return telemetryPairingResponse{}, err
		}
	}
	if status.Status == "" {
		status.Status = "pairing_required"
	}
	timeout := s.config.CommandTimeout
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	if isStaleConfiguringAt(status, time.Now().UTC(), timeout) {
		correlationID, _ := randomToken()
		_ = s.setPairingDiagnostic(ctx, userID, vehicleID, "telemetry_error", "command_transport", "configuration_interrupted", 0, correlationID)
		status.Status = "telemetry_error"
		status.ErrorClass = "command_transport"
		status.FailureStage = "configuration_interrupted"
		status.UpstreamStatus = 0
		status.CorrelationID = correlationID
		status.UpdatedAt = time.Now().UTC()
	}
	if pairingNeedsOfficialRefresh(status) {
		if refreshed, ok := s.refreshPairingConfigTruth(ctx, userID, vehicleID, status); ok {
			status = refreshed
		}
	}
	status = s.refreshConfirmedVehicleKey(ctx, userID, vehicleID, status)
	hasData := false
	legacyError := status.Status == "telemetry_error" && status.ConfigSynced != nil && *status.ConfigSynced &&
		!status.UpdatedAt.IsZero() && status.ErrorClass == "" && status.FailureStage == "" && status.UpstreamStatus == 0 && status.CorrelationID == ""
	if legacyError || onboardingPhaseNeedsData(status.Status) {
		if snapshot, ok, err := s.latest(ctx, userID, vehicleID); err == nil && ok {
			hasData = true
			if legacyError {
				now := time.Now().UTC()
				observedAt := snapshot.latestMQTTObservation(now)
				if observedAt.After(status.UpdatedAt) {
					// Keep the original diagnosis for audit; later same-vehicle data proves recovery.
					status.Status = "collecting"
					if !observedAt.Before(now.Add(-telemetryStaleAfter)) {
						status.Status = "available"
					}
				}
			}
		}
	}
	response := telemetryPairingResponse{
		Status:         status.Status,
		Phase:          onboardingPhase(status.Status, status.ConfigSynced, hasData),
		VirtualKeyURL:  "https://tesla.com/_ak/" + s.config.PartnerDomain,
		ConfigSynced:   status.ConfigSynced,
		ErrorClass:     status.ErrorClass,
		FailureStage:   status.FailureStage,
		UpstreamStatus: status.UpstreamStatus,
		CorrelationID:  status.CorrelationID,
	}
	if !status.UpdatedAt.IsZero() {
		response.UpdatedAt = status.UpdatedAt.UTC().Format(time.RFC3339)
	}
	return response, nil
}

func pairingNeedsOfficialRefresh(status telemetryPairing) bool {
	if status.ConfigSynced != nil && *status.ConfigSynced {
		return false
	}
	if !status.UpdatedAt.IsZero() && time.Since(status.UpdatedAt) < 5*time.Second {
		return false
	}
	switch status.Status {
	case "waiting_vehicle", "collecting", "configuring":
		return true
	default:
		return false
	}
}

func (s *telemetryService) refreshPairingConfigTruth(ctx context.Context, userID string, vehicleID int, current telemetryPairing) (telemetryPairing, bool) {
	vin, err := s.vinForVehicle(ctx, userID, vehicleID)
	if err != nil || vin == "" {
		return current, false
	}
	configResponse, err := s.getFleetTelemetryConfig(ctx, userID, vin)
	if err != nil || configResponse.Response.Synced == nil {
		return current, false
	}
	if *configResponse.Response.Synced && s.matchesDesiredTelemetryConfig(configResponse.Response.Config, s.telemetryConfigurationForVehicle(userID, vehicleID).Fields["Odometer"]) {
		if err := s.setPairingConfigTruth(ctx, userID, vehicleID, "available", true); err != nil {
			return current, false
		}
		current.Status = "available"
		current.ConfigSynced = boolPointer(true)
		current.ErrorClass = ""
		current.UpdatedAt = time.Now().UTC()
		return current, true
	}
	pendingStatus := "waiting_vehicle"
	if *configResponse.Response.Synced {
		pendingStatus = "telemetry_not_configured"
	}
	if err := s.setPairingConfigTruth(ctx, userID, vehicleID, pendingStatus, false); err != nil {
		return current, false
	}
	current.Status = pendingStatus
	current.ConfigSynced = boolPointer(false)
	current.ErrorClass = "sync_pending"
	current.UpdatedAt = time.Now().UTC()
	return current, true
}

type telemetryDesiredConfiguration struct {
	Fields                      map[string]telemetryFieldConfiguration `json:"fields"`
	VehicleSpeedIntervalSeconds int                                    `json:"vehicle_speed_interval_seconds"`
	LocationIntervalSeconds     int                                    `json:"location_interval_seconds"`
	SocIntervalSeconds          int                                    `json:"soc_interval_seconds"`
	RangeIntervalSeconds        int                                    `json:"range_interval_seconds"`
	OdometerIntervalSeconds     int                                    `json:"odometer_interval_seconds"`
	TemperatureIntervalSeconds  int                                    `json:"temperature_interval_seconds"`
	TPMSIntervalSeconds         int                                    `json:"tpms_interval_seconds"`
}

type telemetryFieldConfiguration struct {
	IntervalSeconds       int      `json:"interval_seconds"`
	MinimumDelta          *float64 `json:"minimum_delta,omitempty"`
	ResendIntervalSeconds int      `json:"resend_interval_seconds,omitempty"`
}

// desiredTelemetryConfiguration is the production desired set. Gray
// candidate fields are never part of it (design 2026-11-05 §7).
func desiredTelemetryConfiguration() telemetryDesiredConfiguration {
	return desiredTelemetryConfigurationFor(false)
}

func (s *telemetryService) telemetryConfigurationForVehicle(userID string, vehicleID int) telemetryDesiredConfiguration {
	desired := desiredTelemetryConfigurationFor(s.grayVehicle(vehicleID))
	if s.historicalPackEnabled(userID, vehicleID) && s.config.ShortTripOdometer {
		minimumDelta := 0.01 // The Fleet provider's odometer uses miles.
		desired.Fields["Odometer"] = telemetryFieldConfiguration{IntervalSeconds: 5, MinimumDelta: &minimumDelta, ResendIntervalSeconds: 10}
		desired.OdometerIntervalSeconds = desired.Fields["Odometer"].IntervalSeconds
	}
	return desired
}

// desiredTelemetryConfigurationFor builds the desired set, optionally
// including gray-release candidate fields for allowlisted vehicles.
func desiredTelemetryConfigurationFor(includeGray bool) telemetryDesiredConfiguration {
	fields := make(map[string]telemetryFieldConfiguration, len(telemetryFieldSpecs))
	for name := range telemetryFieldSpecs {
		spec := telemetryFieldSpecs[name]
		field := telemetryFieldConfiguration{IntervalSeconds: int(spec.Interval.Seconds())}
		if spec.Kind == "number" || spec.Name == "Location" {
			delta := 0.1
			if spec.Name == "Location" {
				delta = 10
			}
			field.MinimumDelta = &delta
		}
		fields[name] = field
	}
	if includeGray {
		for name := range grayTelemetryFieldSpecs {
			spec := grayTelemetryFieldSpecs[name]
			field := telemetryFieldConfiguration{IntervalSeconds: int(spec.Interval.Seconds())}
			if spec.Kind == "number" {
				delta := 0.1
				field.MinimumDelta = &delta
			}
			fields[name] = field
		}
	}
	return telemetryDesiredConfiguration{
		Fields: fields, VehicleSpeedIntervalSeconds: 10, LocationIntervalSeconds: 10,
		SocIntervalSeconds: 60, RangeIntervalSeconds: 60, OdometerIntervalSeconds: 60,
		TemperatureIntervalSeconds: 60, TPMSIntervalSeconds: 60,
	}
}

type officialFleetTelemetryConfiguration struct {
	Hostname   string                                 `json:"hostname"`
	Port       int                                    `json:"port"`
	CA         string                                 `json:"ca"`
	Fields     map[string]telemetryFieldConfiguration `json:"fields"`
	AlertTypes []string                               `json:"alert_types,omitempty"`
}

func (s *telemetryService) matchesDesiredTelemetryConfig(value any, expectedOdometer telemetryFieldConfiguration) bool {
	if s.config == nil || value == nil {
		return false
	}
	data, err := json.Marshal(value)
	if err != nil {
		return false
	}
	var config officialFleetTelemetryConfiguration
	if json.Unmarshal(data, &config) != nil || config.Hostname != s.config.PublicHost || config.Port != s.config.PublicPort {
		return false
	}
	fields := desiredTelemetryConfiguration().Fields
	fields["Odometer"] = expectedOdometer
	for name, desired := range fields {
		field, ok := config.Fields[name]
		if !ok || field.IntervalSeconds != desired.IntervalSeconds {
			return false
		}
	}
	if expectedOdometer.ResendIntervalSeconds > 0 {
		actual := config.Fields["Odometer"]
		return actual.ResendIntervalSeconds == expectedOdometer.ResendIntervalSeconds &&
			actual.MinimumDelta != nil && expectedOdometer.MinimumDelta != nil && *actual.MinimumDelta == *expectedOdometer.MinimumDelta
	}
	return true
}

type officialFleetTelemetryConfigureRequest struct {
	VINs   []string                            `json:"vins"`
	Config officialFleetTelemetryConfiguration `json:"config"`
}

type officialFleetTelemetryResponse struct {
	Response struct {
		Synced          *bool `json:"synced"`
		UpdatedVehicles int   `json:"updated_vehicles"`
		Config          any   `json:"config"`
		SkippedVehicles struct {
			MissingKey          []string `json:"missing_key"`
			UnsupportedHardware []string `json:"unsupported_hardware"`
			UnsupportedFirmware []string `json:"unsupported_firmware"`
			MaxConfigs          []string `json:"max_configs"`
		} `json:"skipped_vehicles"`
		LimitReached bool `json:"limit_reached"`
	} `json:"response"`
}

func (s *telemetryService) configure(ctx context.Context, userID string, vehicleID int) error {
	if s == nil || s.config == nil || s.commandProxyURL == "" {
		return errNotConfigured
	}
	if ctx == nil {
		ctx = context.Background()
	}
	key := telemetryAutoConfigureKey{userID: userID, vehicleID: vehicleID}
	if _, loaded := s.configureRequests.LoadOrStore(key, struct{}{}); loaded {
		return errTelemetryConfigInProgress
	}
	defer s.configureRequests.Delete(key)
	correlationID, _ := randomToken()
	s.setPairingStatus(ctx, userID, vehicleID, "configuring")
	vin, err := s.vinForVehicle(ctx, userID, vehicleID)
	if err != nil {
		_ = s.setPairingDiagnostic(ctx, userID, vehicleID, "telemetry_error", "vehicle_identity_unavailable", "vehicle_identity", 0, correlationID)
		return errTelemetryCommand
	}
	ca, err := s.telemetryCA()
	if err != nil {
		_ = s.setPairingDiagnostic(ctx, userID, vehicleID, "telemetry_error", "ca_unavailable", "telemetry_ca", 0, correlationID)
		return errTelemetryCommand
	}
	desired := s.telemetryConfigurationForVehicle(userID, vehicleID)
	official := officialFleetTelemetryConfiguration{
		Hostname: s.config.PublicHost, Port: s.config.PublicPort, CA: string(ca),
		Fields: desired.Fields, AlertTypes: []string{"service"},
	}
	body, err := json.Marshal(officialFleetTelemetryConfigureRequest{VINs: []string{vin}, Config: official})
	if err != nil {
		return errTelemetryCommand
	}
	requestURL := strings.TrimRight(s.commandProxyURL, "/") + "/api/1/vehicles/fleet_telemetry_config"
	response, err := s.commandProxyRequest(ctx, userID, http.MethodPost, requestURL, body)
	if err != nil {
		if errors.Is(err, errTeslaReauthorization) {
			_ = s.setPairingDiagnostic(ctx, userID, vehicleID, "permission_required", "permission_required", "command_proxy", 0, correlationID)
			return errTelemetryPermission
		}
		_ = s.setPairingDiagnostic(ctx, userID, vehicleID, "telemetry_error", "command_transport", "command_proxy", 0, correlationID)
		return errTelemetryCommand
	}
	defer response.Body.Close()
	responseBody, readErr := io.ReadAll(io.LimitReader(response.Body, 4096))
	if readErr != nil {
		_ = s.setPairingDiagnostic(ctx, userID, vehicleID, "telemetry_error", "command_transport", "response_read", response.StatusCode, correlationID)
		return errTelemetryCommand
	}
	classification := telemetryCommandErrorClass(response.StatusCode, responseBody)
	if classification != "" {
		status := classification
		if status != "permission_required" && status != "pairing_required" && status != "billing_blocked" {
			status = "telemetry_error"
		}
		_ = s.setPairingDiagnostic(ctx, userID, vehicleID, status, classification, "configure_post", response.StatusCode, correlationID)
		switch classification {
		case "permission_required":
			return errTelemetryPermission
		case "pairing_required":
			return errTelemetryPairing
		case "billing_blocked":
			return errTelemetryBilling
		default:
			return errTelemetryCommand
		}
	}
	var configureResponse officialFleetTelemetryResponse
	if json.Unmarshal(responseBody, &configureResponse) == nil {
		skipped := configureResponse.Response.SkippedVehicles
		if len(skipped.MissingKey) > 0 || len(skipped.UnsupportedHardware) > 0 || len(skipped.UnsupportedFirmware) > 0 || len(skipped.MaxConfigs) > 0 {
			status := "pairing_required"
			if len(skipped.MissingKey) == 0 {
				status = "telemetry_error"
			}
			if err := s.setPairingConfigTruth(ctx, userID, vehicleID, status, false); err != nil {
				return errTelemetryCommand
			}
			if status == "pairing_required" {
				return errTelemetryPairing
			}
			errorClass := "max_configs"
			if len(skipped.UnsupportedHardware) > 0 {
				errorClass = "unsupported_hardware"
			} else if len(skipped.UnsupportedFirmware) > 0 {
				errorClass = "unsupported_firmware"
			}
			if err := s.setPairingDiagnostic(ctx, userID, vehicleID, status, errorClass, "configure_response", response.StatusCode, correlationID); err != nil {
				return errTelemetryCommand
			}
			return errTelemetryCommand
		}
	}
	s.setPairingStatus(ctx, userID, vehicleID, "waiting_vehicle")
	for attempt, delay := range []time.Duration{0, 100 * time.Millisecond, 250 * time.Millisecond, 500 * time.Millisecond} {
		if attempt > 0 {
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return errTelemetryCommand
			case <-timer.C:
			}
		}
		configResponse, err := s.getFleetTelemetryConfig(ctx, userID, vin)
		if err != nil {
			continue
		}
		if configResponse.Response.Synced == nil {
			continue
		}
		if *configResponse.Response.Synced && s.matchesDesiredTelemetryConfig(configResponse.Response.Config, desired.Fields["Odometer"]) {
			if err := s.setPairingConfigTruth(ctx, userID, vehicleID, "available", true); err != nil {
				return errTelemetryCommand
			}
			return nil
		}
		if err := s.setPairingConfigTruth(ctx, userID, vehicleID, "waiting_vehicle", false); err != nil {
			return errTelemetryCommand
		}
	}
	// The vehicle may be asleep; expose a pending state and let the next GET
	// refresh observe synced=true without blocking the API request indefinitely.
	_ = s.setPairingError(ctx, userID, vehicleID, "waiting_vehicle", "sync_pending")
	return nil
}

func (s *telemetryService) commandProxyRequest(ctx context.Context, userID, method, requestURL string, body []byte) (*http.Response, error) {
	if s == nil || s.tokens == nil {
		return nil, errTeslaReauthorization
	}
	accessToken, err := s.tokens.accessToken(ctx, userID, "")
	if err != nil {
		return nil, err
	}
	response, err := s.commandProxyRequestWithToken(ctx, method, requestURL, body, accessToken)
	if err != nil || response.StatusCode != http.StatusUnauthorized {
		return response, err
	}
	response.Body.Close()
	accessToken, err = s.tokens.accessToken(ctx, userID, accessToken)
	if err != nil {
		return nil, err
	}
	return s.commandProxyRequestWithToken(ctx, method, requestURL, body, accessToken)
}

func (s *telemetryService) commandProxyRequestWithToken(ctx context.Context, method, requestURL string, body []byte, accessToken string) (*http.Response, error) {
	timeout := 5 * time.Second
	if s != nil && s.config != nil && s.config.CommandTimeout > 0 {
		timeout = s.config.CommandTimeout
	}
	requestContext, cancel := context.WithTimeout(ctx, timeout)
	req, err := http.NewRequestWithContext(requestContext, method, requestURL, strings.NewReader(string(body)))
	if err != nil {
		cancel()
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	client, err := s.commandProxyHTTPClient(requestURL, timeout)
	if err != nil {
		cancel()
		return nil, err
	}
	response, err := client.Do(req)
	if err != nil {
		cancel()
		return nil, err
	}
	response.Body = &telemetryResponseBody{ReadCloser: response.Body, cancel: cancel}
	return response, nil
}

type telemetryResponseBody struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (b *telemetryResponseBody) Close() error {
	defer b.cancel()
	return b.ReadCloser.Close()
}

func (s *telemetryService) commandProxyHTTPClient(requestURL string, timeout time.Duration) (*http.Client, error) {
	client := credentialHTTPClient(s.httpClient)
	if s.httpClient == nil {
		client.Timeout = timeout
	}
	parsed, err := url.Parse(requestURL)
	if err != nil || parsed.Scheme != "https" {
		return client, err
	}
	ca, err := s.telemetryCA()
	if err != nil {
		return nil, err
	}
	roots, err := x509.SystemCertPool()
	if err != nil || roots == nil {
		roots = x509.NewCertPool()
	}
	if !roots.AppendCertsFromPEM(ca) {
		return nil, errors.New("telemetry CA is not a certificate bundle")
	}
	transport, ok := client.Transport.(*http.Transport)
	if !ok || transport == nil {
		transport = http.DefaultTransport.(*http.Transport)
	}
	transport = transport.Clone()
	tlsConfig := &tls.Config{MinVersion: tls.VersionTLS12}
	if transport.TLSClientConfig != nil {
		tlsConfig = transport.TLSClientConfig.Clone()
		tlsConfig.MinVersion = tls.VersionTLS12
	}
	tlsConfig.RootCAs = roots
	transport.TLSClientConfig = tlsConfig
	configuredClient := *client
	configuredClient.Transport = transport
	if configuredClient.Timeout <= 0 {
		configuredClient.Timeout = timeout
	}
	return &configuredClient, nil
}

func (s *telemetryService) telemetryCA() ([]byte, error) {
	if s.caPEM != "" {
		return []byte(s.caPEM), nil
	}
	if s.config == nil || s.config.CACertPath == "" {
		return nil, errors.New("telemetry CA path is not configured")
	}
	ca, err := os.ReadFile(s.config.CACertPath)
	if err != nil || len(ca) == 0 {
		return nil, errors.New("telemetry CA is unavailable")
	}
	return ca, nil
}

func (s *telemetryService) openSession(ctx context.Context, userID string, vehicleID int, kind string) (telemetrySession, bool, error) {
	if s == nil {
		return telemetrySession{}, false, nil
	}
	if s.memory != nil {
		session, ok := s.memory.openSession(userID, vehicleID, kind)
		return session, ok, nil
	}
	return s.openSessionPostgres(ctx, userID, vehicleID, kind)
}

func (s *telemetryService) vinForVehicle(ctx context.Context, userID string, vehicleID int) (string, error) {
	var encrypted string
	if s.memory != nil {
		s.memory.mu.Lock()
		defer s.memory.mu.Unlock()
		for _, refs := range s.memory.vehicles {
			for _, ref := range refs {
				if ref.UserID == userID && ref.VehicleID == vehicleID {
					encrypted = ref.VINCiphertext
					break
				}
			}
		}
	} else if s.store != nil && s.store.pool != nil {
		if err := s.store.pool.QueryRow(ctx, `SELECT vin_ciphertext FROM jourvolt_vehicles WHERE id=$1 AND user_id=$2`, vehicleID, userID).Scan(&encrypted); err != nil {
			return "", err
		}
	}
	if encrypted == "" || s.cipher == nil {
		return "", errors.New("vehicle VIN unavailable")
	}
	return s.cipher.decrypt(encrypted)
}

func (s *telemetryService) getFleetTelemetryConfig(ctx context.Context, userID, vin string) (officialFleetTelemetryResponse, error) {
	var result officialFleetTelemetryResponse
	base := s.commandProxyURL
	if s.fleetAPIBase != "" {
		base = s.fleetAPIBase
	}
	requestURL := strings.TrimRight(base, "/") + "/api/1/vehicles/" + url.PathEscape(vin) + "/fleet_telemetry_config"
	response, err := s.commandProxyRequest(ctx, userID, http.MethodGet, requestURL, nil)
	if err != nil {
		return result, err
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return result, errors.New("telemetry config query failed")
	}
	if err := json.Unmarshal(body, &result); err != nil {
		return result, err
	}
	return result, nil
}

func telemetryCommandErrorClass(status int, body []byte) string {
	if errors.Is(teslaTokenFailure(status, body), errTeslaConfiguration) {
		return "configuration_invalid"
	}
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return "permission_required"
	}
	if status == http.StatusPaymentRequired || bodyHasExactCode(body, "billing_blocked", "payment_required", "billing_required") {
		return "billing_blocked"
	}
	if status == http.StatusNotFound || status == http.StatusConflict || bodyHasExactCode(body, "pairing_required", "vehicle_not_paired", "virtual_key_required") {
		return "pairing_required"
	}
	if status == http.StatusTooManyRequests {
		return "rate_limited"
	}
	if class := safeTelemetryProxyBodyClass(body); class != "" {
		return class
	}
	if status >= 400 && status < 500 {
		return "configuration_invalid"
	}
	if status < 200 || status >= 300 {
		return "telemetry_error"
	}
	return ""
}

func safeTelemetryProxyBodyClass(body []byte) string {
	text := strings.ToLower(string(body))
	var payload map[string]any
	if json.Unmarshal(body, &payload) == nil {
		parts := make([]string, 0, 3)
		for _, key := range []string{"error", "error_description", "message"} {
			if value, ok := payload[key].(string); ok {
				parts = append(parts, strings.ToLower(value))
			}
		}
		text = strings.Join(parts, " ")
	}
	switch {
	case strings.Contains(text, "public key") && strings.Contains(text, "not been paired"),
		strings.Contains(text, "virtual key") && strings.Contains(text, "required"):
		return "pairing_required"
	case strings.Contains(text, "vehicle unavailable"), strings.Contains(text, "request timeout"), strings.Contains(text, "timed out"):
		return "vehicle_unavailable"
	case strings.Contains(text, "rate limit"):
		return "rate_limited"
	default:
		return ""
	}
}

func bodyHasExactCode(body []byte, expected ...string) bool {
	var payload map[string]any
	if json.Unmarshal(body, &payload) != nil {
		return false
	}
	for _, key := range []string{"error", "code", "error_code", "class", "type"} {
		if value, ok := payload[key].(string); ok {
			for _, candidate := range expected {
				if strings.EqualFold(strings.TrimSpace(value), candidate) {
					return true
				}
			}
		}
	}
	return false
}

func (s *telemetryService) setPairingStatus(ctx context.Context, userID string, vehicleID int, status string) {
	if s.memory != nil {
		s.memory.mu.Lock()
		defer s.memory.mu.Unlock()
		key := telemetryKey{UserID: userID, VehicleID: vehicleID}
		pairing := s.memory.pairings[key]
		pairing.Status, pairing.ErrorClass, pairing.FailureStage, pairing.UpstreamStatus, pairing.CorrelationID, pairing.UpdatedAt = status, "", "", 0, "", time.Now().UTC()
		s.memory.pairings[key] = pairing
		return
	}
	if s.store == nil || s.store.pool == nil {
		return
	}
	_, _ = s.store.pool.Exec(ctx, `
INSERT INTO jourvolt_telemetry_pairing(user_id, vehicle_id, status, error_class, updated_at)
VALUES ($1, $2, $3, '', now())
ON CONFLICT (user_id, vehicle_id) DO UPDATE SET status=EXCLUDED.status, error_class='', failure_stage='', upstream_status=NULL, correlation_id='', updated_at=EXCLUDED.updated_at`, userID, vehicleID, status)
}

func (s *telemetryService) setPairingError(ctx context.Context, userID string, vehicleID int, status, errorClass string) error {
	return s.setPairingDiagnostic(ctx, userID, vehicleID, status, errorClass, "", 0, "")
}

func (s *telemetryService) setPairingDiagnostic(ctx context.Context, userID string, vehicleID int, status, errorClass, failureStage string, upstreamStatus int, correlationID string) error {
	if s.memory != nil {
		s.memory.mu.Lock()
		defer s.memory.mu.Unlock()
		key := telemetryKey{UserID: userID, VehicleID: vehicleID}
		pairing := s.memory.pairings[key]
		pairing.Status, pairing.ErrorClass, pairing.FailureStage, pairing.UpstreamStatus, pairing.CorrelationID, pairing.UpdatedAt = status, errorClass, failureStage, upstreamStatus, correlationID, time.Now().UTC()
		s.memory.pairings[key] = pairing
		return nil
	}
	if s.store == nil || s.store.pool == nil {
		return nil
	}
	_, err := s.store.pool.Exec(ctx, `
INSERT INTO jourvolt_telemetry_pairing(user_id, vehicle_id, status, error_class, failure_stage, upstream_status, correlation_id, updated_at)
VALUES ($1, $2, $3, $4, $5, NULLIF($6,0), $7, now())
ON CONFLICT (user_id, vehicle_id) DO UPDATE SET status=EXCLUDED.status, error_class=EXCLUDED.error_class, failure_stage=EXCLUDED.failure_stage, upstream_status=EXCLUDED.upstream_status, correlation_id=EXCLUDED.correlation_id, updated_at=EXCLUDED.updated_at`, userID, vehicleID, status, errorClass, failureStage, upstreamStatus, correlationID)
	return err
}

func (s *telemetryService) setPairingConfigTruth(ctx context.Context, userID string, vehicleID int, status string, configSynced bool) error {
	if s.pairingConfigTruthWriter != nil {
		return s.pairingConfigTruthWriter(ctx, userID, vehicleID, status, configSynced)
	}
	if s.memory != nil {
		s.memory.setPairing(telemetryVehicleRef{UserID: userID, VehicleID: vehicleID}, telemetryPairing{Status: status, ConfigSynced: boolPointer(configSynced), UpdatedAt: time.Now().UTC()})
		return nil
	}
	if s.store == nil || s.store.pool == nil {
		return nil
	}
	_, err := s.store.pool.Exec(ctx, `
INSERT INTO jourvolt_telemetry_pairing(user_id, vehicle_id, status, config_synced, updated_at)
VALUES ($1, $2, $3, $4, now())
ON CONFLICT (user_id, vehicle_id) DO UPDATE SET status=EXCLUDED.status, error_class='', failure_stage='', upstream_status=NULL, correlation_id='', config_synced=EXCLUDED.config_synced, updated_at=EXCLUDED.updated_at`, userID, vehicleID, status, configSynced)
	return err
}

func (s *telemetryService) providerVehicleID(ctx context.Context, userID string, vehicleID int) (string, error) {
	if s.memory != nil {
		s.memory.mu.Lock()
		defer s.memory.mu.Unlock()
		for _, refs := range s.memory.vehicles {
			for _, ref := range refs {
				if ref.UserID == userID && ref.VehicleID == vehicleID {
					return ref.ProviderVehicleID, nil
				}
			}
		}
		return "", errVehicleNotFound
	}
	if s.store == nil || s.store.pool == nil {
		return "", errVehicleNotFound
	}
	var providerID string
	err := s.store.pool.QueryRow(ctx, `SELECT provider_vehicle_id FROM jourvolt_vehicles WHERE id=$1 AND user_id=$2`, vehicleID, userID).Scan(&providerID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errVehicleNotFound
	}
	return providerID, err
}

func telemetryReadinessItem(status string) dataReadinessItem {
	item := dataReadinessItem{Key: "telemetry", Status: status, Source: "telemetry_mqtt"}
	switch status {
	case "pairing_required":
		item.MessageKey, item.Action = "tesla_pairing_required", "pair_tesla"
	case "waiting_vehicle":
		item.MessageKey, item.Action = "telemetry_waiting_vehicle", "wake_vehicle"
	case "collecting":
		item.MessageKey, item.Action = "telemetry_collecting", "keep_vehicle_connected"
	case "available":
	case "billing_blocked":
		item.MessageKey, item.Action = "billing_blocked", "resolve_billing"
	default:
		item.Status, item.MessageKey, item.Action = "telemetry_error", "telemetry_error", "retry_later"
	}
	return item
}

func chargeLocationWithinSession(session telemetrySession, point telemetryChargePoint) bool {
	if !validFleetCoordinates(point.Latitude, point.Longitude) {
		return false
	}
	if session.Source != "telemetry_mqtt" {
		return true
	}
	return !session.StartAt.IsZero() && !point.ObservedAt.IsZero() && !point.ObservedAt.Before(session.StartAt) &&
		(session.EndAt == nil || (!session.EndAt.Before(session.StartAt) && !point.ObservedAt.After(*session.EndAt)))
}

func historySessionMap(session telemetrySession, kind string, index int) map[string]any {
	end := session.EndAt
	source := session.Source
	if source == "" {
		source = "telemetry_mqtt"
	}
	qualityState, qualityReason := session.QualityState, session.QualityReason
	if qualityState == "" {
		qualityState, qualityReason = classifyTelemetrySession(session)
	}
	if qualityReason == "" {
		qualityReason = source
	}
	result := map[string]any{
		"start_date": session.StartAt.UTC().Format(time.RFC3339Nano), "end_date": nil,
		"source": source, "quality_state": qualityState, "quality_reason": qualityReason, "session_id": session.ID,
		"source_instance_id": session.SourceInstanceID, "source_vehicle_id": session.SourceVehicleID, "source_record_id": session.SourceRecordID,
	}
	if end != nil {
		result["end_date"] = end.UTC().Format(time.RFC3339Nano)
		result["duration_min"] = int(end.Sub(session.StartAt).Minutes())
	}
	if kind == "drive" {
		result["drive_id"] = session.PublicID
		result["start_address"], result["end_address"] = session.StartAddress, session.EndAddress
		result["duration_str"], result["speed_max"], result["speed_avg"] = nil, nil, nil
		result["power_max"], result["power_min"] = nil, nil
		startBatteryLevel, endBatteryLevel := driveBatteryBounds(session)
		result["battery_details"] = driveBatteryDetails(startBatteryLevel, endBatteryLevel)
		result["range_ideal"], result["range_rated"] = nil, nil
		result["outside_temp_avg"], result["inside_temp_avg"] = nil, nil
		// Fleet Telemetry currently provides no dedicated driving-energy field in
		// this configuration. Never reuse charging energy as drive consumption.
		if session.Source == "local_import" {
			// Keep the original archival scalar for older clients and backups.
			// Its source field was ambiguously called EnergyAdded, so new apps
			// must not promote it into an observed driving-net measurement.
			result["energy_consumed_net"] = session.EnergyAdded
			result["energy_contract"] = map[string]any{
				"version": 1, "net_energy": map[string]any{
					"value_kwh": nil, "unit": "kWh", "source": "local_import",
					"quality": "unknown", "reason": "unverified_import_energy_purpose",
				},
			}
		} else {
			result["energy_consumed_net"] = nil
		}
		result["consumption_net"] = nil
		if source == "telemetry_mqtt" {
			result["energy_contract"] = completedSessionEnergyContract(session)
		}
		result["odometer_details"] = map[string]any{"odometer_start": session.OdometerStart, "odometer_end": session.OdometerEnd, "odometer_distance": odometerDistance(session.OdometerStart, session.OdometerEnd)}
		route := make([]map[string]any, 0, len(session.Route))
		if session.Source == "teslamate_archive" && session.ArchiveRoute != nil {
			for _, point := range session.ArchiveRoute {
				item := map[string]any{"date": nil, "latitude": nullableFloat(point.Latitude), "longitude": nullableFloat(point.Longitude), "speed": nullableFloat(point.Speed), "power": nullableFloat(point.Power), "heading": nullableFloat(point.Heading)}
				if point.Date != "" {
					item["date"] = point.Date
				}
				if level := observedRouteBatteryLevel(point.BatteryLevel); level != nil {
					item["battery_level"] = *level
				}
				inside, outside := importedObservedClimate(point)
				addObservedClimate(item, inside, outside)
				route = append(route, item)
			}
		} else {
			for _, point := range session.Route {
				item := map[string]any{
					"date": point.ObservedAt.UTC().Format(time.RFC3339Nano), "latitude": point.Latitude, "longitude": point.Longitude,
					"speed": point.Speed, "power": point.Power, "heading": point.Heading,
				}
				if level := observedRouteBatteryLevel(point.BatteryLevel); level != nil {
					item["battery_level"] = *level
				}
				addObservedClimate(item, point.InsideTemp, point.OutsideTemp)
				route = append(route, item)
			}
		}
		result["drive_details"] = route
		if len(session.Route) > 0 {
			first, last := session.Route[0], session.Route[len(session.Route)-1]
			result["start_latitude"], result["start_longitude"] = first.Latitude, first.Longitude
			result["end_latitude"], result["end_longitude"] = last.Latitude, last.Longitude
		} else {
			result["start_latitude"], result["start_longitude"] = nil, nil
			result["end_latitude"], result["end_longitude"] = nil, nil
		}
	} else {
		result["charge_id"] = session.PublicID
		result["address"], result["charge_energy_used"], result["cost"] = session.Address, nil, session.Cost
		result["duration_str"], result["battery_details"], result["range_ideal"] = nil, nil, nil
		result["range_rated"], result["outside_temp_avg"], result["odometer"] = nil, nil, nil
		result["latitude"], result["longitude"] = nil, nil
		result["charge_energy_added"] = session.EnergyAdded
		chargeDetails := make([]map[string]any, 0, len(session.ChargePoints))
		var firstBattery, lastBattery *int
		var lastPower *float64
		var firstLatitude, firstLongitude *float64
		for _, point := range session.ChargePoints {
			var date any = point.ObservedAt.UTC().Format(time.RFC3339Nano)
			if session.Source == "telemetry_mqtt" && point.ObservedAt.IsZero() {
				date = nil
			}
			item := map[string]any{"date": date}
			if level := observedRouteBatteryLevel(point.BatteryLevel); level != nil {
				item["battery_level"] = *level
				if firstBattery == nil {
					firstBattery = cloneInt(level)
				}
				lastBattery = cloneInt(level)
			}
			if value := finiteHistorySample(point.OutsideTemp); value != nil {
				item["outside_temp"] = *value
			}
			if value := finiteHistorySample(point.ACInputCurrent); value != nil {
				item["ac_input_current"] = *value
			}
			if value := finiteHistorySample(point.PackVoltage); value != nil {
				item["pack_voltage"] = *value
			}
			if value := finiteHistorySample(point.PackCurrent); value != nil {
				item["pack_current"] = *value
			}
			if point.SampleField != "" {
				item["sample_provenance"] = map[string]any{"field": point.SampleField, "unit": point.SampleUnit, "source": point.SampleSource, "time_basis": point.SampleTimeBasis}
				if point.SampleConflict {
					item["sample_conflict"] = true
				}
			}
			if point.EnergyAdded != nil {
				item["charge_energy_added"] = point.EnergyAdded
			}
			if point.ChargerPower != nil {
				item["charger_details"] = map[string]any{"charger_power": point.ChargerPower}
				lastPower = cloneFloat(point.ChargerPower)
			}
			if chargeLocationWithinSession(session, point) {
				item["latitude"], item["longitude"] = point.Latitude, point.Longitude
				if firstLatitude == nil {
					firstLatitude, firstLongitude = cloneFloat(point.Latitude), cloneFloat(point.Longitude)
				}
			}
			if len(item) > 1 {
				chargeDetails = append(chargeDetails, item)
			}
		}
		if len(chargeDetails) == 0 && session.EnergyAdded != nil {
			chargeDetail := map[string]any{"date": session.StartAt.UTC().Format(time.RFC3339Nano), "charge_energy_added": session.EnergyAdded}
			if session.EndAt != nil {
				chargeDetail["date"] = session.EndAt.UTC().Format(time.RFC3339Nano)
			}
			chargeDetails = append(chargeDetails, chargeDetail)
		}
		if firstBattery != nil || lastBattery != nil {
			result["battery_details"] = driveBatteryDetails(firstBattery, lastBattery)
		}
		if lastPower != nil {
			result["charger_power"] = lastPower
		}
		if firstLatitude != nil && firstLongitude != nil {
			result["latitude"], result["longitude"] = firstLatitude, firstLongitude
		}
		result["charge_details"] = chargeDetails
		if source == "telemetry_mqtt" {
			publishChargeEnergyContract(result, completedSessionEnergyContract(session))
		}
	}
	applyHistorySampleMetrics(result, sessionSampleMetrics(session, kind), kind)
	result["sequence"] = index
	return result
}

func driveBatteryBounds(session telemetrySession) (*int, *int) {
	var first, last *int
	record := func(raw *int) {
		level := observedRouteBatteryLevel(raw)
		if level == nil {
			return
		}
		if first == nil {
			first = cloneInt(level)
		}
		last = cloneInt(level)
	}
	if session.Source == "teslamate_archive" && session.ArchiveRoute != nil {
		var firstConflict, lastConflict bool
		for _, point := range session.ArchiveRoute {
			at, err := time.Parse(time.RFC3339Nano, point.Date)
			level := observedRouteBatteryLevel(point.BatteryLevel)
			if err != nil || level == nil {
				continue
			}
			at = at.UTC().Truncate(time.Microsecond)
			if at.Equal(session.StartAt.UTC().Truncate(time.Microsecond)) {
				if first != nil && *first != *level {
					firstConflict = true
				}
				first = cloneInt(level)
			}
			if session.EndAt != nil && at.Equal(session.EndAt.UTC().Truncate(time.Microsecond)) {
				if last != nil && *last != *level {
					lastConflict = true
				}
				last = cloneInt(level)
			}
		}
		if firstConflict {
			first = nil
		}
		if lastConflict {
			last = nil
		}
	} else {
		for _, point := range session.Route {
			record(point.BatteryLevel)
		}
	}
	return first, last
}

func driveBatteryDetails(start, end *int) any {
	if start == nil && end == nil {
		return nil
	}
	details := map[string]any{
		"start_battery_level": nil,
		"end_battery_level":   nil,
	}
	if start != nil {
		details["start_battery_level"] = *start
	}
	if end != nil {
		details["end_battery_level"] = *end
	}
	return details
}

func nullableFloat(value *float64) any {
	if value == nil {
		return nil
	}
	return *value
}

func odometerDistance(start, end *float64) *float64 {
	if start == nil || end == nil {
		return nil
	}
	distance := *end - *start
	return &distance
}

func (s *telemetryService) history(userID string, vehicleID int, kind string) ([]map[string]any, map[string]any, error) {
	if s == nil {
		return nil, nil, nil
	}
	var sessions []telemetrySession
	var startedAt time.Time
	quarantinedCount := 0
	if s.memory != nil {
		sessions = s.memory.sessions(userID, vehicleID, kind)
		startedAt = s.memory.historyStartedAt(userID, vehicleID)
		for _, session := range sessions {
			if session.QualityState == "quarantined" {
				quarantinedCount++
			}
		}
		filtered := sessions[:0]
		for _, session := range sessions {
			if session.QualityState != "quarantined" {
				filtered = append(filtered, session)
			}
		}
		sessions = filtered
	} else {
		var err error
		sessions, startedAt, err = s.historyPostgres(context.Background(), userID, vehicleID, kind)
		if err != nil {
			return nil, nil, err
		}
		quarantinedCount, err = s.quarantinedSessionCount(context.Background(), userID, vehicleID, kind)
		if err != nil {
			return nil, nil, err
		}
	}
	items, meta := historyResponse(sessions, startedAt, quarantinedCount, kind)
	return items, meta, nil
}

func (s *telemetryService) historySummaries(userID string, vehicleID int, kind string) ([]map[string]any, map[string]any, error) {
	if s == nil || s.memory != nil {
		return s.history(userID, vehicleID, kind)
	}
	sessions, startedAt, err := s.historySummariesPostgres(context.Background(), userID, vehicleID, kind)
	if err != nil {
		return nil, nil, err
	}
	quarantinedCount, err := s.quarantinedSessionCount(context.Background(), userID, vehicleID, kind)
	if err != nil {
		return nil, nil, err
	}
	items, meta := historyResponse(sessions, startedAt, quarantinedCount, kind)
	return items, meta, nil
}

func (s *telemetryService) historyDetail(userID string, vehicleID int, kind string, publicID int) (map[string]any, bool, error) {
	if s == nil {
		return nil, false, nil
	}
	if s.memory != nil {
		for _, session := range s.memory.sessions(userID, vehicleID, kind) {
			if session.PublicID == publicID && session.QualityState != "quarantined" {
				return historySessionMap(session, kind, 0), true, nil
			}
		}
		return nil, false, nil
	}
	session, ok, err := s.historyDetailPostgres(context.Background(), userID, vehicleID, kind, publicID)
	if err != nil || !ok {
		return nil, ok, err
	}
	return historySessionMap(session, kind, 0), true, nil
}

func historyResponse(sessions []telemetrySession, startedAt time.Time, quarantinedCount int, kind string) ([]map[string]any, map[string]any) {
	items := make([]map[string]any, 0, len(sessions))
	for index, session := range sessions {
		items = append(items, historySessionMap(session, kind, index))
	}
	meta := map[string]any{"availability": "collecting", "source": historySource(sessions), "quarantined_count": quarantinedCount}
	if startedAt.IsZero() && len(items) > 0 {
		startedAt = sessions[0].StartAt
	}
	if len(items) > 0 {
		meta["availability"] = "available"
		meta["coverage_percent"] = historyCoveragePercent(sessions)
		meta["collection_started_at"] = startedAt.UTC().Format(time.RFC3339)
	}
	return items, meta
}

func historySource(sessions []telemetrySession) string {
	for _, session := range sessions {
		if session.Source != "" {
			return session.Source
		}
	}
	return "telemetry_mqtt"
}

func historyCoveragePercent(sessions []telemetrySession) float64 {
	if len(sessions) == 0 {
		return 0
	}
	qualified := 0
	for _, session := range sessions {
		if session.QualityState == "observed" || session.QualityState == "derived" {
			qualified++
		}
	}
	return float64(qualified) * 100 / float64(len(sessions))
}

func (s *telemetryService) hasHistory(ctx context.Context, userID string, vehicleID int, kind string) bool {
	exists, err := s.historyExistsContext(ctx, userID, vehicleID, kind)
	return err == nil && exists
}
