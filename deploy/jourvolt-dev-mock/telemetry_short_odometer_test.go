package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
)

func TestScopedOdometerConfigAndOfficialReadback(t *testing.T) {
	for _, tc := range []struct {
		name, user, edit                  string
		car                               int
		enabled, expectFast, expectSynced bool
	}{
		{"scoped", "owner", "", 17, true, true, true},
		{"resend ignored", "owner", "remove resend", 17, true, true, false},
		{"delta ignored", "owner", "default delta", 17, true, true, false},
		{"still waiting", "owner", "not synced", 17, true, true, false},
		{"other owner", "other", "", 17, true, false, true},
		{"other car", "owner", "", 18, true, false, true},
		{"disabled rollback profile", "owner", "", 17, false, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := telemetryTestEnv()
			env["TELEMETRY_PACK_HISTORY_USER_ID"] = "owner"
			env["TELEMETRY_PACK_HISTORY_VEHICLE_ID"] = "17"
			if tc.enabled {
				env["TELEMETRY_SHORT_TRIP_ODOMETER"] = "true"
			}
			cfg, err := loadTelemetryConfig(func(k string) string { return env[k] })
			if err != nil {
				t.Fatal(err)
			}
			var posted struct {
				VINs   []string `json:"vins"`
				Config struct {
					Hostname string                        `json:"hostname"`
					Port     int                           `json:"port"`
					Fields   map[string]map[string]float64 `json:"fields"`
				} `json:"config"`
			}
			proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.Method {
				case http.MethodPost:
					if err := json.NewDecoder(r.Body).Decode(&posted); err != nil {
						t.Errorf("configure body: %v", err)
						http.Error(w, "invalid", 400)
						return
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"response": map[string]any{"updated_vehicles": 1}})
				case http.MethodGet:
					fields := make(map[string]map[string]float64, len(posted.Config.Fields))
					for name, field := range posted.Config.Fields {
						copy := make(map[string]float64, len(field))
						for k, v := range field {
							copy[k] = v
						}
						fields[name] = copy
					}
					switch tc.edit {
					case "remove resend":
						delete(fields["Odometer"], "resend_interval_seconds")
					case "default delta":
						fields["Odometer"]["minimum_delta"] = 0.1
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"response": map[string]any{
						"synced": tc.edit != "not synced", "config": map[string]any{"hostname": posted.Config.Hostname, "port": posted.Config.Port, "fields": fields}}})
				default:
					http.Error(w, "unsupported", 405)
				}
			}))
			defer proxy.Close()
			service := newTelemetryServiceForTest("partner.example.com")
			service.config = cfg
			service.commandProxyURL = proxy.URL
			service.tokens = &staticFleetAccessTokens{token: "sample-token"}
			const vin = "5YJ3E1EA7KF123456"
			ref := telemetryRefWithVIN(service, tc.user, tc.car, vin)
			service.memory.registerVehicle(ref)
			if err := service.configure(context.Background(), tc.user, tc.car); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(posted.VINs, []string{vin}) {
				t.Fatal("scope escaped a single vehicle")
			}
			want := map[string]float64{"interval_seconds": 60, "minimum_delta": 0.1}
			if tc.expectFast {
				want = map[string]float64{"interval_seconds": 5, "minimum_delta": 0.01, "resend_interval_seconds": 10}
			}
			if !reflect.DeepEqual(posted.Config.Fields["Odometer"], want) {
				t.Fatalf("posted odometer %+v want %+v", posted.Config.Fields["Odometer"], want)
			}
			baseRaw, _ := json.Marshal(desiredTelemetryConfiguration().Fields)
			var baseline map[string]map[string]float64
			if err := json.Unmarshal(baseRaw, &baseline); err != nil {
				t.Fatal(err)
			}
			delete(baseline, "Odometer")
			delete(posted.Config.Fields, "Odometer")
			if !reflect.DeepEqual(posted.Config.Fields, baseline) {
				t.Fatal("non-odometer fields were changed")
			}
			state, ok := service.memory.pairing(tc.user, tc.car)
			if !ok || state.ConfigSynced == nil || *state.ConfigSynced != tc.expectSynced {
				t.Fatalf("unexpected provider readback: %v", state.Status)
			}
		})
	}
}

func TestScopedOdometerRejectsEnabledWithoutBoundVehicle(t *testing.T) {
	env := telemetryTestEnv()
	env["TELEMETRY_SHORT_TRIP_ODOMETER"] = "true"
	if _, err := loadTelemetryConfig(func(k string) string { return env[k] }); err == nil {
		t.Fatal("an unbound enabled configuration must be rejected")
	}
}
