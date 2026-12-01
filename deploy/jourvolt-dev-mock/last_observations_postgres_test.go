package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

type noLastObservationProvider struct{}

func (noLastObservationProvider) Vehicles(context.Context, string) ([]vehicle, error) {
	panic("last observations must not call provider")
}
func (noLastObservationProvider) Status(context.Context, string, int) (vehicleStatus, error) {
	panic("last observations must not call provider")
}

func TestLastObservationsPostgresOwnerScopeValidationAndNoProvider(t *testing.T) {
	db := boundedHistoryTestStore(t)
	user, car := boundedHistoryTestTenant(t, db, "last-observations")
	other, otherCar := boundedHistoryTestTenant(t, db, "last-observations-other")
	now := time.Now().UTC().Truncate(time.Microsecond)
	write := func(owner string, vehicleID int, field string, value string, at time.Time, source string) {
		t.Helper()
		_, err := db.pool.Exec(context.Background(), `INSERT INTO jourvolt_telemetry_latest(user_id,vehicle_id,field_name,value_json,observed_at,source,value_hash) VALUES($1,$2,$3,$4::jsonb,$5,$6,'synthetic')`, owner, vehicleID, field, value, at, source)
		if err != nil {
			t.Fatal(err)
		}
	}
	write(user, car, "Soc", "0", now.Add(-time.Hour), "telemetry_mqtt")
	write(user, car, "RatedRange", "320.5", now.Add(-2*time.Hour), "telemetry_mqtt")
	write(user, car, "Location", `{"latitude":30.2,"longitude":120.1}`, now.Add(-3*time.Hour), "telemetry_mqtt")
	write(user, car, "InsideTemp", "21", now.Add(time.Minute), "telemetry_mqtt")
	write(user, car, "OutsideTemp", "22", now.Add(-time.Hour), "import")
	write(user, car, "TpmsPressureFl", "1000", now.Add(-time.Hour), "telemetry_mqtt")
	write(user, car, "Locked", "true", now.Add(-time.Hour), "telemetry_mqtt")
	write(other, otherCar, "Soc", "90", now.Add(-time.Hour), "telemetry_mqtt")
	a := &app{store: db, provider: noLastObservationProvider{}}
	path := "/api/v1/cars/" + strconv.Itoa(car) + "/last-observations"
	request := httptest.NewRequest(http.MethodGet, path, nil)
	out := httptest.NewRecorder()
	a.carResource(out, request, user, request.URL.Path)
	if out.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", out.Code, out.Body.String())
	}
	var result struct {
		Data struct {
			CarID  int `json:"car_id"`
			Fields map[string]struct {
				Value      any    `json:"value"`
				Unit       string `json:"unit"`
				ObservedAt string `json:"observed_at"`
				Source     string `json:"source"`
				TimeBasis  string `json:"time_basis"`
				Quality    string `json:"quality"`
			} `json:"fields"`
		} `json:"data"`
	}
	if err := json.Unmarshal(out.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Data.CarID != car || len(result.Data.Fields) != 3 {
		t.Fatalf("scope/fields: %s", out.Body.String())
	}
	soc := result.Data.Fields["battery_level"]
	if soc.Value != float64(0) || soc.Unit != "%" || soc.ObservedAt != now.Add(-time.Hour).Format(time.RFC3339Nano) || soc.Source != "telemetry_mqtt" || soc.TimeBasis != "collector_received_at" || soc.Quality != "last_observed" {
		t.Fatalf("SOC: %+v", soc)
	}
	if result.Data.Fields["rated_range_km"].Value != 320.5 {
		t.Fatalf("range converted twice: %+v", result.Data.Fields)
	}
	loc, ok := result.Data.Fields["location"].Value.(map[string]any)
	if !ok || loc["latitude"] != 30.2 || loc["longitude"] != 120.1 || result.Data.Fields["location"].Unit != "WGS84" {
		t.Fatalf("location: %+v", result.Data.Fields["location"])
	}
	wrong := httptest.NewRecorder()
	a.carResource(wrong, request, other, request.URL.Path)
	if wrong.Code != http.StatusNotFound {
		t.Fatalf("cross-owner status=%d body=%s", wrong.Code, wrong.Body.String())
	}
}

func TestLastObservationsUnavailableAndStrictRoute(t *testing.T) {
	a := &app{provider: noLastObservationProvider{}}
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{http.MethodGet, "/api/v1/cars/1/last-observations", http.StatusServiceUnavailable},
		{http.MethodPost, "/api/v1/cars/1/last-observations", http.StatusNotFound},
		{http.MethodGet, "/api/v1/cars/1/last-observations/extra", http.StatusNotFound},
		{http.MethodGet, "/api/v1/cars/1/last-observations?other=1", http.StatusNotFound},
	} {
		r := httptest.NewRequest(tc.method, tc.path, nil)
		out := httptest.NewRecorder()
		a.carResource(out, r, "u", r.URL.Path)
		if out.Code != tc.status {
			t.Errorf("%s %s: status=%d body=%s", tc.method, tc.path, out.Code, out.Body.String())
		}
	}
}
