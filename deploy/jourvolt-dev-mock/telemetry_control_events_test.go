package main

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestControlAlertsDoNotChangePairingAndAreDeduplicated(t *testing.T) {
	s := newTelemetryServiceForTest("partner.example.com")
	hash := keyedVINHash(s.vinHashKey, "SYNTHETICVIN")
	for _, ref := range []telemetryVehicleRef{{UserID: "control-a", VehicleID: 1, VINHash: hash}, {UserID: "control-b", VehicleID: 2, VINHash: hash}} {
		if err := s.memory.registerVehicle(ref); err != nil {
			t.Fatal(err)
		}
		s.memory.setPairing(ref, telemetryPairing{Status: "collecting"})
	}
	topic := "jourvolt/telemetry/SYNTHETICVIN/alerts/test_alert/current"
	payload := []byte(`{"Name":"test_alert","StartedAt":"2026-11-28T10:00:00Z","EndedAt":null,"Audiences":["synthetic"]}`)
	first := s.consumeMQTTMessage(context.Background(), topic, payload, time.Now())
	if first.Classification != telemetryMQTTDurable {
		t.Fatalf("first=%+v", first)
	}
	for _, id := range []struct {
		user    string
		vehicle int
	}{{"control-a", 1}, {"control-b", 2}} {
		got, _ := s.memory.pairing(id.user, id.vehicle)
		if got.Status != "collecting" {
			t.Fatalf("alert changed pairing for %s: %+v", id.user, got)
		}
	}
	if len(s.memory.controlEvents) != 2 {
		t.Fatalf("control events=%d want one per owner", len(s.memory.controlEvents))
	}
	if got := s.consumeMQTTMessage(context.Background(), topic, payload, time.Now()); got.Classification != telemetryMQTTDurableDuplicate {
		t.Fatalf("duplicate=%+v", got)
	}
}

func TestControlErrorsAreSanitizedAndDoNotEraseRealDiagnostics(t *testing.T) {
	s := newTelemetryServiceForTest("partner.example.com")
	hash := keyedVINHash(s.vinHashKey, "SYNTHETICVIN")
	for _, r := range []telemetryVehicleRef{{UserID: "a", VehicleID: 1, VINHash: hash}, {UserID: "b", VehicleID: 2, VINHash: hash}} {
		if err := s.memory.registerVehicle(r); err != nil {
			t.Fatal(err)
		}
	}
	s.memory.setPairing(telemetryVehicleRef{UserID: "a", VehicleID: 1}, telemetryPairing{Status: "collecting", ConfigSynced: boolPointer(true)})
	s.memory.setPairing(telemetryVehicleRef{UserID: "b", VehicleID: 2}, telemetryPairing{Status: "telemetry_error", ErrorClass: "command_transport", FailureStage: "configuration_interrupted"})
	topic := "jourvolt/telemetry/SYNTHETICVIN/errors/sample_error"
	payload := []byte(`{"Name":"sample_error","CreatedAt":"2026-11-28T10:00:00Z","Body":"private-body","Tags":{"token":"private-token"}}`)
	if got := s.consumeMQTTMessage(context.Background(), topic, payload, time.Now()); got.Classification != telemetryMQTTDurable {
		t.Fatalf("error event=%+v", got)
	}
	a, _ := s.memory.pairing("a", 1)
	b, _ := s.memory.pairing("b", 2)
	if a.Status != "telemetry_error" || a.ErrorClass != "mqtt_vehicle_error" || a.ConfigSynced == nil || !*a.ConfigSynced {
		t.Fatalf("mqtt diagnostic=%+v", a)
	}
	if b.ErrorClass != "command_transport" || b.FailureStage != "configuration_interrupted" {
		t.Fatalf("configuration evidence lost=%+v", b)
	}
	bytes, _ := json.Marshal(s.memory.controlEvents)
	for _, secret := range []string{"private-body", "private-token", "SYNTHETICVIN"} {
		if strings.Contains(string(bytes), secret) {
			t.Fatalf("private content persisted: %s", secret)
		}
	}
	for _, row := range s.memory.controlEvents {
		if row.Name != "sample_error" || row.Kind != "errors" || row.EventAt.IsZero() {
			t.Fatalf("event=%+v", row)
		}
	}
	if got := s.consumeMQTTMessage(context.Background(), "jourvolt/telemetry/SYNTHETICVIN/connectivity", []byte(`{"Status":"online"}`), time.Now()); got.Classification != telemetryMQTTDurable {
		t.Fatalf("connectivity=%+v", got)
	}
	a, _ = s.memory.pairing("a", 1)
	if a.Status != "telemetry_error" || a.ErrorClass != "mqtt_vehicle_error" {
		t.Fatalf("connectivity hid error %+v", a)
	}
}

func TestControlMemoryRetentionBoundedAndCapacityDoesNotAcknowledge(t *testing.T) {
	s := newTelemetryServiceForTest("partner.example.com")
	ref := telemetryVehicleRef{UserID: "a", VehicleID: 1, VINHash: keyedVINHash(s.vinHashKey, "SYNTHETICVIN")}
	_ = s.memory.registerVehicle(ref)
	s.memory.controlEvents = map[string]telemetryControlEvent{}
	for i := 0; i < 150; i++ {
		s.memory.controlEvents[fmt.Sprintf("old%d", i)] = telemetryControlEvent{ReceivedAt: time.Now().Add(-91 * 24 * time.Hour)}
	}
	s.memory.controlEvents["fresh"] = telemetryControlEvent{ReceivedAt: time.Now()}
	topic := "jourvolt/telemetry/SYNTHETICVIN/alerts/test_alert/history"
	payload := []byte(`{"Name":"test_alert","StartedAt":"2026-11-28T10:00:00Z","EndedAt":"2026-11-28T10:30:00Z"}`)
	if got := s.consumeMQTTMessage(context.Background(), topic, payload, time.Now()); got.Classification != telemetryMQTTDurable {
		t.Fatalf("event=%+v", got)
	}
	if len(s.memory.controlEvents) != 52 {
		t.Fatalf("cleanup must remove at most 100 old rows, got %d", len(s.memory.controlEvents))
	}
	if _, ok := s.memory.controlEvents["fresh"]; !ok {
		t.Fatal("removed nonexpired event")
	}
	for i := 0; i < telemetryControlMemoryLimit; i++ {
		s.memory.controlEvents[fmt.Sprintf("new%d", i)] = telemetryControlEvent{ReceivedAt: time.Now()}
	}
	payload = []byte(`{"Name":"test_alert","StartedAt":"2026-11-28T11:00:00Z"}`)
	if got := s.consumeMQTTMessage(context.Background(), topic, payload, time.Now()); got.Classification != telemetryMQTTPersistenceError {
		t.Fatalf("full store must be retryable: %+v", got)
	}
}

func TestControlUnmappedAndFullStoreRemainUnacknowledged(t *testing.T) {
	for _, full := range []bool{false, true} {
		s := newTelemetryServiceForTest("partner.example.com")
		if full {
			ref := telemetryVehicleRef{UserID: "a", VehicleID: 1, VINHash: keyedVINHash(s.vinHashKey, "SYNTHETICVIN")}
			_ = s.memory.registerVehicle(ref)
			s.memory.controlEvents = map[string]telemetryControlEvent{}
			for i := 0; i < telemetryControlMemoryLimit; i++ {
				s.memory.controlEvents[fmt.Sprint(i)] = telemetryControlEvent{ReceivedAt: time.Now()}
			}
		}
		subscriber := newTelemetrySubscriber(s)
		configureConnectedTelemetryACKGate(subscriber)
		result := make(chan telemetryMQTTConsumeResult, 1)
		subscriber.consume = func(ctx context.Context, topic string, payload []byte, at time.Time) telemetryMQTTConsumeResult {
			r := s.consumeMQTTMessage(ctx, topic, payload, at)
			result <- r
			return r
		}
		message := &ackCountingMQTTMessage{topic: "jourvolt/telemetry/SYNTHETICVIN/alerts/test_alert/current", payload: []byte(`{"Name":"test_alert","StartedAt":"2026-11-28T10:00:00Z"}`)}
		ctx, cancel := context.WithCancel(context.Background())
		subscriber.startWorker(ctx)
		subscriber.message(nil, message)
		select {
		case got := <-result:
			want := telemetryMQTTUnknownMapping
			if full {
				want = telemetryMQTTPersistenceError
			}
			if got.Classification != want {
				t.Errorf("full=%v result=%+v", full, got)
			}
		case <-time.After(time.Second):
			t.Fatal("control worker timed out")
		}
		if message.ackCount.Load() != 0 {
			t.Errorf("full=%v acked retryable control event", full)
		}
		cancel()
		subscriber.stop()
	}
}

func TestControlOldErrorIsStoredWithoutOverwritingNewerPairing(t *testing.T) {
	s := newTelemetryServiceForTest("partner.example.com")
	ref := telemetryVehicleRef{UserID: "a", VehicleID: 1, VINHash: keyedVINHash(s.vinHashKey, "SYNTHETICVIN")}
	_ = s.memory.registerVehicle(ref)
	now := time.Now().UTC()
	s.memory.setPairing(ref, telemetryPairing{Status: "collecting", UpdatedAt: now})
	topic := "jourvolt/telemetry/SYNTHETICVIN/errors/sample_error"
	payload := []byte(fmt.Sprintf(`{"Name":"sample_error","CreatedAt":%q}`, now.Add(-time.Hour).Format(time.RFC3339Nano)))
	if got := s.consumeMQTTMessage(context.Background(), topic, payload, now); got.Classification != telemetryMQTTDurable {
		t.Fatalf("old error=%+v", got)
	}
	pairing, _ := s.memory.pairing("a", 1)
	if pairing.Status != "collecting" || !pairing.UpdatedAt.Equal(now) {
		t.Fatalf("old error changed newer pairing %+v", pairing)
	}
	if len(s.memory.controlEvents) != 1 {
		t.Fatal("old error was not retained")
	}
}

func TestControlConnectivityRecognizesOnlyDocumentedAndExistingAliases(t *testing.T) {
	for _, tc := range []struct {
		input, want string
		valid       bool
	}{{"CONNECTED", "collecting", true}, {"DISCONNECTED", "waiting_vehicle", true}, {"online", "collecting", true}, {"offline", "waiting_vehicle", true}, {"UNKNOWN", "", false}, {"unexpected", "", false}} {
		s := newTelemetryServiceForTest("partner.example.com")
		ref := telemetryVehicleRef{UserID: "a", VehicleID: 1, VINHash: keyedVINHash(s.vinHashKey, "SYNTHETICVIN")}
		_ = s.memory.registerVehicle(ref)
		got := s.consumeMQTTMessage(context.Background(), "jourvolt/telemetry/SYNTHETICVIN/connectivity", []byte(fmt.Sprintf(`{"Status":%q}`, tc.input)), time.Now())
		if !tc.valid {
			if got.Classification != telemetryMQTTPermanentInvalid {
				t.Errorf("%s=%+v", tc.input, got)
			}
			continue
		}
		pairing, _ := s.memory.pairing("a", 1)
		if got.Classification != telemetryMQTTDurable || pairing.Status != tc.want {
			t.Errorf("%s=%+v %+v", tc.input, got, pairing)
		}
	}
}

func TestControlTopicsRequireValidMappedEvent(t *testing.T) {
	s := newTelemetryServiceForTest("partner.example.com")
	ref := telemetryVehicleRef{UserID: "control-a", VehicleID: 1, VINHash: keyedVINHash(s.vinHashKey, "SYNTHETICVIN")}
	if err := s.memory.registerVehicle(ref); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		topic, payload string
		want           telemetryMQTTConsumeClassification
	}{
		{"jourvolt/telemetry/SYNTHETICVIN/alerts/test_alert", `{"Name":"test_alert","StartedAt":"2026-11-28T10:00:00Z"}`, telemetryMQTTPermanentInvalid},
		{"jourvolt/telemetry/SYNTHETICVIN/alerts/test_alert/current", `{"Name":"other","StartedAt":"2026-11-28T10:00:00Z"}`, telemetryMQTTPermanentInvalid},
		{"jourvolt/telemetry/SYNTHETICVIN/errors/bad", `not-json`, telemetryMQTTPermanentInvalid},
		{"jourvolt/telemetry/UNKNOWNVIN/alerts/test_alert/current", `{"Name":"test_alert","StartedAt":"2026-11-28T10:00:00Z"}`, telemetryMQTTUnknownMapping},
	} {
		if got := s.consumeMQTTMessage(context.Background(), tc.topic, []byte(tc.payload), time.Now()); got.Classification != tc.want {
			t.Errorf("%s=%+v want %s", tc.topic, got, tc.want)
		}
	}
}
