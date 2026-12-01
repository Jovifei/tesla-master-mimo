package main

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

const historyPlaceNameEndpoint = "https://restapi.amap.com/v3/geocode/regeo"
const historyPlaceNameTTL = 10 * time.Minute

type historyPlaceNameKey struct {
	owner    string
	vehicle  int
	lat, lon float64
}
type historyPlaceNameEntry struct {
	name    string
	expires time.Time
}
type historyPlaceNameResolver struct {
	key, endpoint string
	client        *http.Client
	mu            sync.Mutex
	cache         map[historyPlaceNameKey]historyPlaceNameEntry
}

func newHistoryPlaceNameResolver(key string) *historyPlaceNameResolver {
	if strings.TrimSpace(key) == "" {
		return nil
	}
	return &historyPlaceNameResolver{key: key, endpoint: historyPlaceNameEndpoint,
		client: &http.Client{Timeout: 700 * time.Millisecond, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		cache:  make(map[historyPlaceNameKey]historyPlaceNameEntry)}
}

// Same single WGS84-to-GCJ-02 conversion used by miniprogram/domain/map_coordinate.ts.
func historyPlaceGCJ(lat, lon float64) (float64, float64) {
	if lat < .8293 || lat > 55.8271 || lon < 72.004 || lon > 137.8347 {
		return lat, lon
	}
	x, y, pi := lon-105, lat-35, math.Pi
	a := -100 + 2*x + 3*y + .2*y*y + .1*x*y + .2*math.Sqrt(math.Abs(x))
	a += (20*math.Sin(6*x*pi) + 20*math.Sin(2*x*pi)) * 2 / 3
	a += (20*math.Sin(y*pi) + 40*math.Sin(y/3*pi)) * 2 / 3
	a += (160*math.Sin(y/12*pi) + 320*math.Sin(y*pi/30)) * 2 / 3
	b := 300 + x + 2*y + .1*x*x + .1*x*y + .1*math.Sqrt(math.Abs(x))
	b += (20*math.Sin(6*x*pi) + 20*math.Sin(2*x*pi)) * 2 / 3
	b += (20*math.Sin(x*pi) + 40*math.Sin(x/3*pi)) * 2 / 3
	b += (150*math.Sin(x/12*pi) + 300*math.Sin(x/30*pi)) * 2 / 3
	radians, eccentricity := lat/180*pi, .00669342162296594323
	magic := 1 - eccentricity*math.Pow(math.Sin(radians), 2)
	root := math.Sqrt(magic)
	return lat + a*180/((6378245*(1-eccentricity))/(magic*root)*pi), lon + b*180/(6378245/root*math.Cos(radians)*pi)
}

// Existing named places stay intact; only empty or plainly road-level addresses qualify.
func historyNeedsPlaceName(address string) bool {
	address = strings.TrimSpace(address)
	if address == "" {
		return true
	}
	street := address
	if strings.HasSuffix(street, "号") {
		street = strings.TrimSuffix(street, "号")
		street = strings.TrimRight(street, "0123456789０１２３４５６７８９-")
	}
	for _, suffix := range []string{"路", "街", "大道", "公路", "高速", "巷", "弄"} {
		if strings.HasSuffix(street, suffix) {
			return true
		}
	}
	return false
}

func historyPlaceString(raw json.RawMessage) string {
	var value string
	if json.Unmarshal(raw, &value) != nil {
		return ""
	}
	return strings.TrimSpace(value)
}
func historyPlaceCandidate(raw json.RawMessage) (string, float64, bool) {
	var item struct{ Name, Distance json.RawMessage }
	if json.Unmarshal(raw, &item) != nil {
		return "", 0, false
	}
	name := historyPlaceString(item.Name)
	if name == "" || len([]rune(name)) > 120 || historyNeedsPlaceName(name) || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return "", 0, false
	}
	distance, err := strconv.ParseFloat(historyPlaceString(item.Distance), 64)
	if err != nil || math.IsNaN(distance) || math.IsInf(distance, 0) || distance < 0 {
		return "", 0, false
	}
	return name, distance, true
}

// chooseHistoryPlace follows the provider's AOI-inside and POI centre-distance semantics.
func chooseHistoryPlace(body []byte) (string, bool) {
	var response struct {
		Status    string `json:"status"`
		Regeocode struct {
			AOIs json.RawMessage `json:"aois"`
			POIs json.RawMessage `json:"pois"`
		} `json:"regeocode"`
	}
	if json.Unmarshal(body, &response) != nil || response.Status != "1" {
		return "", false
	}
	var aois, pois []json.RawMessage
	_ = json.Unmarshal(response.Regeocode.AOIs, &aois)
	_ = json.Unmarshal(response.Regeocode.POIs, &pois)
	for _, raw := range aois {
		if name, distance, ok := historyPlaceCandidate(raw); ok && distance == 0 {
			return name, true
		}
	}
	best, min := "", 61.0
	for _, raw := range pois {
		if name, distance, ok := historyPlaceCandidate(raw); ok && distance <= 60 && distance < min {
			best, min = name, distance
		}
	}
	if best != "" {
		return "附近" + best, true
	}
	return "", true
}

func (r *historyPlaceNameResolver) resolve(ctx context.Context, owner string, vehicle int, lat, lon float64, budget *int) string {
	if r == nil || strings.TrimSpace(owner) == "" || vehicle <= 0 || !validFleetCoordinates(&lat, &lon) || ctx.Err() != nil {
		return ""
	}
	cacheKey := historyPlaceNameKey{owner: owner, vehicle: vehicle, lat: lat, lon: lon}
	now := time.Now()
	r.mu.Lock()
	if entry, ok := r.cache[cacheKey]; ok && now.Before(entry.expires) {
		r.mu.Unlock()
		return entry.name
	}
	r.mu.Unlock()
	if budget == nil || *budget <= 0 {
		return ""
	}
	*budget--
	lat, lon = historyPlaceGCJ(lat, lon)
	values := url.Values{"key": {r.key}, "location": {strconv.FormatFloat(lon, 'f', 6, 64) + "," + strconv.FormatFloat(lat, 'f', 6, 64)}, "radius": {"1000"}, "extensions": {"all"}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, r.endpoint+"?"+values.Encode(), nil)
	if err != nil {
		return ""
	}
	resp, err := r.client.Do(req)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return ""
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, (64<<10)+1))
	if err != nil || len(body) > 64<<10 {
		return ""
	}
	name, ok := chooseHistoryPlace(body)
	if !ok {
		return ""
	}
	r.mu.Lock()
	if len(r.cache) >= 256 {
		var oldestKey historyPlaceNameKey
		var oldest time.Time
		for k, entry := range r.cache {
			if oldest.IsZero() || entry.expires.Before(oldest) {
				oldestKey, oldest = k, entry.expires
			}
		}
		delete(r.cache, oldestKey)
	}
	r.cache[cacheKey] = historyPlaceNameEntry{name: name, expires: time.Now().Add(historyPlaceNameTTL)}
	r.mu.Unlock()
	return name
}

func (s *telemetryService) enrichHistoryPlaceNames(ctx context.Context, owner string, vehicle int, kind string, items []map[string]any, sessions []telemetrySession, trusted ...map[int]historyChargeLocation) {
	if s == nil || s.historyPlaceResolver == nil || len(items) != len(sessions) {
		return
	}
	budget := 4
	for i, session := range sessions {
		if ctx.Err() != nil {
			return
		}
		item := items[i]
		update := func(field string, lat, lon float64, valid bool) {
			if !valid || !historyNeedsPlaceName(historyItemText(item, field)) {
				return
			}
			if name := s.historyPlaceResolver.resolve(ctx, owner, vehicle, lat, lon, &budget); name != "" {
				item[field] = name
				item[field+"_inferred"] = true
			}
		}
		if kind == "drive" {
			lat, lon, ok := sessionEndpoint(session, true)
			update("start_address", lat, lon, ok)
			lat, lon, ok = sessionEndpoint(session, false)
			update("end_address", lat, lon, ok)
		} else if kind == "charge" && historyNeedsPlaceName(historyItemText(item, "address")) {
			foundNative := false
			for _, point := range session.ChargePoints {
				if chargeLocationWithinSession(session, point) {
					update("address", *point.Latitude, *point.Longitude, true)
					foundNative = true
					break
				}
			}
			if !foundNative && len(trusted) > 0 {
				if loc, ok := trusted[0][i]; ok {
					update("address", loc.latitude, loc.longitude, true)
				}
			}
		}
	}
}
