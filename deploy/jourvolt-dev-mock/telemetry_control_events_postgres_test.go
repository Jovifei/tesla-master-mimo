package main

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func TestControlPostgresIsolationDedupRetentionAndFailure(t *testing.T) {
	dsn := os.Getenv("JOURVOLT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("JOURVOLT_TEST_DATABASE_URL is not set: PostgreSQL NOT_RUN")
	}
	ctx := context.Background()
	db, err := openStore(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.close)
	s := newTelemetryServiceForTest("partner.example.com")
	s.memory = nil
	s.store = db
	vin := "SYNTHETICVIN"
	hash := keyedVINHash(s.vinHashKey, vin)
	var refs []telemetryVehicleRef
	for i := 0; i < 2; i++ {
		user := "control-" + mustRandomToken(t)
		if err := db.ensureUser(ctx, user); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = db.deleteUser(context.Background(), user) })
		var id int
		err = db.pool.QueryRow(ctx, `INSERT INTO jourvolt_vehicles(user_id,provider_vehicle_id,vin_ciphertext,display_name,state,updated_at) VALUES($1,$2,'synthetic','Synthetic','online',now()) RETURNING id`, user, "synthetic-"+mustRandomToken(t)).Scan(&id)
		if err != nil {
			t.Fatal(err)
		}
		ref := telemetryVehicleRef{UserID: user, VehicleID: id, VINHash: hash}
		if err = s.registerVehicle(ctx, ref); err != nil {
			t.Fatal(err)
		}
		refs = append(refs, ref)
		if err = s.setPairingConfigTruth(ctx, user, id, "collecting", true); err != nil {
			t.Fatal(err)
		}
		if _, err = db.pool.Exec(ctx, `UPDATE jourvolt_telemetry_pairing SET updated_at='2026-11-28T09:00:00Z' WHERE user_id=$1 AND vehicle_id=$2`, user, id); err != nil {
			t.Fatal(err)
		}
	}
	alertTopic := "jourvolt/telemetry/" + vin + "/alerts/test_alert/history"
	alert := []byte(`{"Name":"test_alert","StartedAt":"2026-11-28T10:00:00Z","EndedAt":"2026-11-28T10:30:00Z","Audiences":["private-audience"]}`)
	first := s.consumeMQTTMessage(ctx, alertTopic, alert, time.Now())
	if first.Classification != telemetryMQTTDurable {
		t.Fatalf("alert=%+v", first)
	}
	duplicate := s.consumeMQTTMessage(ctx, alertTopic, alert, time.Now())
	if duplicate.Classification != telemetryMQTTDurableDuplicate {
		t.Fatalf("alert duplicate=%+v", duplicate)
	}
	for _, ref := range refs {
		var count int
		var status, encoded string
		if err = db.pool.QueryRow(ctx, `SELECT count(*),coalesce(max(row_to_json(e)::text),'') FROM jourvolt_telemetry_control_events e WHERE user_id=$1 AND vehicle_id=$2`, ref.UserID, ref.VehicleID).Scan(&count, &encoded); err != nil || count != 1 {
			t.Fatalf("owner events=%d %v", count, err)
		}
		if strings.Contains(encoded, "private-audience") || strings.Contains(encoded, vin) {
			t.Fatal("raw alert fields persisted")
		}
		if err = db.pool.QueryRow(ctx, `SELECT status FROM jourvolt_telemetry_pairing WHERE user_id=$1 AND vehicle_id=$2`, ref.UserID, ref.VehicleID).Scan(&status); err != nil || status != "collecting" {
			t.Fatalf("alert changed pairing=%s %v", status, err)
		}
	}
	errorTopic := "jourvolt/telemetry/" + vin + "/errors/sample_error"
	errorPayload := []byte(`{"Name":"sample_error","CreatedAt":"2026-11-28T10:31:00Z","Body":"private-body","Tags":{"token":"private-token"}}`)
	if got := s.consumeMQTTMessage(ctx, errorTopic, errorPayload, time.Now()); got.Classification != telemetryMQTTDurable {
		t.Fatalf("error=%+v", got)
	}
	for _, ref := range refs {
		var status, class, encoded string
		if err = db.pool.QueryRow(ctx, `SELECT status,error_class FROM jourvolt_telemetry_pairing WHERE user_id=$1 AND vehicle_id=$2`, ref.UserID, ref.VehicleID).Scan(&status, &class); err != nil || status != "telemetry_error" || class != "mqtt_vehicle_error" {
			t.Fatalf("pairing=%s/%s %v", status, class, err)
		}
		if err = db.pool.QueryRow(ctx, `SELECT row_to_json(e)::text FROM jourvolt_telemetry_control_events e WHERE user_id=$1 AND vehicle_id=$2 AND kind='errors'`, ref.UserID, ref.VehicleID).Scan(&encoded); err != nil {
			t.Fatal(err)
		}
		for _, secret := range []string{"private-body", "private-token", vin} {
			if strings.Contains(encoded, secret) {
				t.Fatalf("raw sensitive field persisted: %s", secret)
			}
		}
	}
	if got := s.consumeMQTTMessage(ctx, "jourvolt/telemetry/"+vin+"/connectivity", []byte(`{"Status":"online"}`), time.Now()); got.Classification != telemetryMQTTDurable {
		t.Fatalf("connectivity=%+v", got)
	}
	var status string
	if err = db.pool.QueryRow(ctx, `SELECT status FROM jourvolt_telemetry_pairing WHERE user_id=$1 AND vehicle_id=$2`, refs[0].UserID, refs[0].VehicleID).Scan(&status); err != nil || status != "telemetry_error" {
		t.Fatalf("connectivity hid error %s %v", status, err)
	}
	if err = s.setPairingConfigTruth(ctx, refs[0].UserID, refs[0].VehicleID, "collecting", true); err != nil {
		t.Fatal(err)
	}
	if got := s.consumeMQTTMessage(ctx, errorTopic, errorPayload, time.Now()); got.Classification != telemetryMQTTDurableDuplicate {
		t.Fatalf("error duplicate=%+v", got)
	}
	if err = db.pool.QueryRow(ctx, `SELECT status FROM jourvolt_telemetry_pairing WHERE user_id=$1 AND vehicle_id=$2`, refs[0].UserID, refs[0].VehicleID).Scan(&status); err != nil || status != "collecting" {
		t.Fatalf("replay changed recovered status %s %v", status, err)
	}
	staleError := []byte(`{"Name":"sample_error","CreatedAt":"2026-11-28T09:01:00Z"}`)
	if got := s.consumeMQTTMessage(ctx, errorTopic, staleError, time.Now()); got.Classification != telemetryMQTTDurable {
		t.Fatalf("old error=%+v", got)
	}
	if err = db.pool.QueryRow(ctx, `SELECT status FROM jourvolt_telemetry_pairing WHERE user_id=$1 AND vehicle_id=$2`, refs[0].UserID, refs[0].VehicleID).Scan(&status); err != nil || status != "collecting" {
		t.Fatalf("old error changed newer status %s %v", status, err)
	}
	_, err = db.pool.Exec(ctx, `INSERT INTO jourvolt_telemetry_control_events(user_id,vehicle_id,event_id,kind,event_name,topic_state,event_at,received_at) SELECT $1,$2,'old-'||i,'alerts','test_alert','history',now()-interval '91 days',now()-interval '91 days' FROM generate_series(1,120) i`, refs[0].UserID, refs[0].VehicleID)
	if err != nil {
		t.Fatal(err)
	}
	newAlert := []byte(`{"Name":"test_alert","StartedAt":"2026-11-28T12:00:00Z"}`)
	if got := s.consumeMQTTMessage(ctx, alertTopic, newAlert, time.Now()); got.Classification != telemetryMQTTDurable {
		t.Fatalf("cleanup insert=%+v", got)
	}
	var expired int
	if err = db.pool.QueryRow(ctx, `SELECT count(*) FROM jourvolt_telemetry_control_events WHERE user_id=$1 AND received_at < now()-interval '90 days'`, refs[0].UserID).Scan(&expired); err != nil || expired != 20 {
		t.Fatalf("expired remaining=%d %v", expired, err)
	}
	badPool, err := pgxpool.NewWithConfig(ctx, db.pool.Config().Copy())
	if err != nil {
		t.Fatal(err)
	}
	badPool.Close()
	bad := newTelemetryServiceForTest("partner.example.com")
	bad.memory = nil
	bad.store = &store{pool: badPool}
	sub := newTelemetrySubscriber(bad)
	configureConnectedTelemetryACKGate(sub)
	result := make(chan telemetryMQTTConsumeResult, 1)
	sub.consume = func(ctx context.Context, topic string, payload []byte, at time.Time) telemetryMQTTConsumeResult {
		r := bad.consumeMQTTMessage(ctx, topic, payload, at)
		result <- r
		return r
	}
	msg := &ackCountingMQTTMessage{topic: alertTopic, payload: newAlert}
	workerCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer sub.stop()
	sub.startWorker(workerCtx)
	sub.message(nil, msg)
	select {
	case got := <-result:
		if got.Classification != telemetryMQTTPersistenceError {
			t.Fatalf("closed DB=%+v", got)
		}
	case <-time.After(time.Second):
		t.Fatal("closed DB worker timed out")
	}
	if n := msg.ackCount.Load(); n != 0 {
		t.Fatal(fmt.Sprintf("closed DB unexpectedly ACKed %d", n))
	}
}
