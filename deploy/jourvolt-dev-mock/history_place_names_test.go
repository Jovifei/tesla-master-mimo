package main

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestHistoryPlaceResponseSelection(t *testing.T) {
	cases := []struct {
		name, body, want string
		valid            bool
	}{
		{"area precedes nearby", `{"status":"1","regeocode":{"aois":[{"name":"小区","distance":"0"}],"pois":[{"name":"店","distance":"1"}]}}`, "小区", true},
		{"nearest poi only", `{"status":"1","regeocode":{"aois":[],"pois":[{"name":"较远店","distance":"59"},{"name":"最近店","distance":"20"}]}}`, "附近最近店", true},
		{"outside rejected", `{"status":"1","regeocode":{"aois":[{"name":"小区","distance":"2"}],"pois":[{"name":"远店","distance":"60.1"}]}}`, "", true},
		{"mixed fields skipped", `{"status":"1","regeocode":{"aois":[{"name":[],"distance":"0"},{"name":"错误距离","distance":[]}],"pois":[{"name":[],"distance":"1"},{"name":"真实店","distance":"60"}]}}`, "附近真实店", true},
		{"bad aoi list does not mask poi", `{"status":"1","regeocode":{"aois":"","pois":[{"name":"真实店","distance":"2"}]}}`, "附近真实店", true},
		{"empty names and roads", `{"status":"1","regeocode":{"aois":[{"name":"  ","distance":"0"}],"pois":[{"name":"人民路","distance":"1"}]}}`, "", true},
		{"provider failure", `{"status":"0"}`, "", false},
		{"malformed", `garbage`, "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, valid := chooseHistoryPlace([]byte(tc.body))
			if got != tc.want || valid != tc.valid {
				t.Fatalf("got %q %v, want %q %v", got, valid, tc.want, tc.valid)
			}
		})
	}
}

func TestHistoryPlaceCoordinateAndAddressQualification(t *testing.T) {
	lat, lon := historyPlaceGCJ(39.9, 116.4)
	if math.Abs(lat-39.901403529849404) > 1e-8 || math.Abs(lon-116.40624278491117) > 1e-8 {
		t.Fatal("GCJ conversion mismatch")
	}
	lat, lon = historyPlaceGCJ(48.8566, 2.3522)
	if lat != 48.8566 || lon != 2.3522 {
		t.Fatal("foreign coordinate changed")
	}
	for _, address := range []string{"", "人民路", "人民路12号"} {
		if !historyNeedsPlaceName(address) {
			t.Fatalf("generic address not eligible: %s", address)
		}
	}
	for _, address := range []string{"星巴克", "万达广场", "幸福小区12号"} {
		if historyNeedsPlaceName(address) {
			t.Fatalf("named place should stay: %s", address)
		}
	}
}

func TestHistoryPlaceResolverCacheIsolationAndBudget(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.URL.Query().Get("extensions") != "all" || r.URL.Query().Get("radius") != "1000" || r.URL.Query().Get("location") == "116.400000,39.900000" {
			t.Error("provider query or GCJ conversion invalid")
		}
		fmt.Fprint(w, `{"status":"1","regeocode":{"aois":[{"name":"测试小区","distance":"0"}],"pois":[]}}`)
	}))
	defer server.Close()
	resolver := newHistoryPlaceNameResolver("test-key")
	resolver.endpoint = server.URL
	budget := 4
	if got := resolver.resolve(context.Background(), "owner-a", 1, 39.9, 116.4, &budget); got != "测试小区" {
		t.Fatal("missing area")
	}
	if got := resolver.resolve(context.Background(), "owner-a", 1, 39.9, 116.4, &budget); got != "测试小区" {
		t.Fatal("cache miss")
	}
	resolver.resolve(context.Background(), "owner-b", 1, 39.9, 116.4, &budget)
	resolver.resolve(context.Background(), "owner-a", 2, 39.9, 116.4, &budget)
	resolver.resolve(context.Background(), "owner-a", 1, 39.91, 116.4, &budget)
	resolver.resolve(context.Background(), "owner-a", 1, 39.92, 116.4, &budget)
	if requests.Load() != 4 || budget != 0 {
		t.Fatal("scope, coordinate, or query budget incorrect")
	}
	resolver.mu.Lock()
	key := historyPlaceNameKey{owner: "owner-a", vehicle: 1, lat: 39.9, lon: 116.4}
	resolver.cache[key] = historyPlaceNameEntry{name: "过期地点", expires: time.Now().Add(-time.Second)}
	resolver.mu.Unlock()
	budget = 1
	if resolver.resolve(context.Background(), "owner-a", 1, 39.9, 116.4, &budget) != "测试小区" || requests.Load() != 5 {
		t.Fatal("expired cache must be refreshed")
	}
	if newHistoryPlaceNameResolver(" ") != nil {
		t.Fatal("empty key should disable lookups")
	}
}

func TestHistoryPlaceFailureTimeoutRedirectAndLimit(t *testing.T) {
	var landed atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { landed.Add(1) }))
	defer target.Close()
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, target.URL, http.StatusFound) }))
	defer redirect.Close()
	r := newHistoryPlaceNameResolver("test-key")
	r.endpoint = redirect.URL
	budget := 4
	if got := r.resolve(context.Background(), "owner", 1, 39.9, 116.4, &budget); got != "" || landed.Load() != 0 {
		t.Fatal("redirect must not be followed")
	}
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { time.Sleep(60 * time.Millisecond) }))
	defer slow.Close()
	r.endpoint = slow.URL
	r.client.Timeout = 10 * time.Millisecond
	if got := r.resolve(context.Background(), "owner", 1, 39.9, 116.4, &budget); got != "" {
		t.Fatal("timeout must preserve fallback")
	}
	large := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, strings.Repeat("a", (64<<10)+1)) }))
	defer large.Close()
	r.endpoint = large.URL
	r.client.Timeout = time.Second
	if got := r.resolve(context.Background(), "owner", 1, 39.9, 116.4, &budget); got != "" {
		t.Fatal("oversize must preserve fallback")
	}
}

func TestHistoryPlaceSessionScope(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		fmt.Fprint(w, `{"status":"1","regeocode":{"aois":[{"name":"测试小区","distance":"0"}]}}`)
	}))
	defer server.Close()
	resolver := newHistoryPlaceNameResolver("test-key")
	resolver.endpoint = server.URL
	service := &telemetryService{historyPlaceResolver: resolver}
	start := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	end := start.Add(time.Hour)
	lat, lon := 39.9, 116.4
	charge := telemetrySession{Source: "telemetry_mqtt", StartAt: start, EndAt: &end, ChargePoints: []telemetryChargePoint{{ObservedAt: start.Add(-time.Minute), Latitude: &lat, Longitude: &lon}}}
	item := map[string]any{"address": "人民路"}
	service.enrichHistoryPlaceNames(context.Background(), "owner", 1, "charge", []map[string]any{item}, []telemetrySession{charge})
	if item["address"] != "人民路" || requests.Load() != 0 {
		t.Fatal("out of window charge point must not be used")
	}
	charge.ChargePoints[0].ObservedAt = start
	service.enrichHistoryPlaceNames(context.Background(), "owner", 1, "charge", []map[string]any{item}, []telemetrySession{charge})
	if item["address"] != "测试小区" || requests.Load() != 1 {
		t.Fatal("valid same-session point not used")
	}
	item["address"] = "已有商场"
	service.enrichHistoryPlaceNames(context.Background(), "owner", 1, "charge", []map[string]any{item}, []telemetrySession{charge})
	if item["address"] != "已有商场" || requests.Load() != 1 {
		t.Fatal("specific existing place changed")
	}
}

func TestHistoryPlaceDriveEndpointFallbackAndCacheBound(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.URL.Query().Get("location") == "" {
			t.Error("missing coordinate")
		}
		fmt.Fprint(w, `{"status":"1","regeocode":{"aois":[],"pois":[{"name":"示例商场","distance":"20"}]}}`)
	}))
	defer server.Close()
	resolver := newHistoryPlaceNameResolver("test-key")
	resolver.endpoint = server.URL
	service := &telemetryService{historyPlaceResolver: resolver}
	session := telemetrySession{Route: []telemetryRoutePoint{{Latitude: 39.9, Longitude: 116.4}, {Latitude: 39.91, Longitude: 116.41}}}
	item := map[string]any{"start_address": "已知小区", "end_address": "人民路"}
	service.enrichHistoryPlaceNames(context.Background(), "owner", 1, "drive", []map[string]any{item}, []telemetrySession{session})
	if item["start_address"] != "已知小区" || item["end_address"] != "附近示例商场" || requests.Load() != 1 {
		t.Fatal("drive endpoint or existing address not preserved")
	}
	for i := 0; i < 260; i++ {
		budget := 1
		resolver.resolve(context.Background(), "owner", 1, 39.0+float64(i)*.001, 116.4, &budget)
	}
	resolver.mu.Lock()
	n := len(resolver.cache)
	resolver.mu.Unlock()
	if n > 256 {
		t.Fatalf("cache exceeded bound: %d", n)
	}
}
