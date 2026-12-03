package main

import (
	"math"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestChargeQueryJoinsOnlyLinkedSameCarPosition(t *testing.T) {
	for _, clause := range []string{
		"LEFT JOIN positions AS linked_position ON linked_position.id = process.position_id AND linked_position.car_id = process.car_id",
		"process.car_id = $1", "process.end_date IS NOT NULL", "linked_position.date", "LIMIT $3",
	} {
		if !strings.Contains(chargesQuery, clause) {
			t.Fatalf("missing scope or source constraint %q", clause)
		}
	}
}

func TestAttachLinkedChargePositionRequiresUniqueActualSameInstant(t *testing.T) {
	start := time.Date(2026, 12, 1, 12, 0, 0, 123000000, time.UTC)
	end := start.Add(time.Hour)
	later := start.Add(time.Second)
	sameOffset := start.In(time.FixedZone("fixture", 8*60*60))
	lat, lon := 30.5, 120.5
	oldLat, oldLon, badLat, zero, nan := 31.1, 121.2, 91.0, 0.0, math.NaN()
	power, energy, battery := 7.2, 0.0, 48
	tests := []struct {
		name                     string
		dates                    []*time.Time
		at                       *time.Time
		lat, lon                 *float64
		existingLat, existingLon *float64
		want                     bool
	}{
		{"match exact instant across timezones", []*time.Time{&sameOffset, &later}, &start, &lat, &lon, nil, nil, true},
		{"partial existing pair replaced as pair", []*time.Time{&start}, &start, &lat, &lon, &oldLat, nil, true},
		{"existing verified pair retained", []*time.Time{&start}, &start, &lat, &lon, &oldLat, &oldLon, false},
		{"duplicate timestamp rejects", []*time.Time{&start, &sameOffset}, &start, &lat, &lon, nil, nil, false},
		{"nonmatching timestamp rejects", []*time.Time{&later}, &start, &lat, &lon, nil, nil, false},
		{"missing timestamp rejects", []*time.Time{nil}, &start, &lat, &lon, nil, nil, false},
		{"absent linked timestamp rejects", []*time.Time{&start}, nil, &lat, &lon, nil, nil, false},
		{"incomplete coordinates reject", []*time.Time{&start}, &start, &lat, nil, nil, nil, false},
		{"out of range rejects", []*time.Time{&start}, &start, &badLat, &lon, nil, nil, false},
		{"null island rejects", []*time.Time{&start}, &start, &zero, &zero, nil, nil, false},
		{"nonfinite rejects", []*time.Time{&start}, &start, &nan, &lon, nil, nil, false},
		{"equator is valid", []*time.Time{&start}, &start, &zero, &lon, nil, nil, true},
		{"outside charge window rejects", []*time.Time{&later}, &later, &lat, &lon, nil, nil, true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			record := ChargeRecord{StartedAt: &start, EndedAt: &end, EnergyAdded: &energy, Cost: &zero}
			if tc.name == "outside charge window rejects" {
				record.EndedAt = &start
				tc.want = false
			}
			for _, date := range tc.dates {
				record.ChargePoints = append(record.ChargePoints, ChargePoint{Date: date, BatteryLevel: &battery, EnergyAdded: &energy, ChargerPower: &power, Latitude: tc.existingLat, Longitude: tc.existingLon})
			}
			before := append([]ChargePoint(nil), record.ChargePoints...)
			attachLinkedChargePosition(&record, tc.at, tc.lat, tc.lon)
			if len(record.ChargePoints) != len(before) {
				t.Fatal("sample count changed")
			}
			changed := false
			for i := range before {
				old, got := before[i], record.ChargePoints[i]
				if got.Date != old.Date || got.BatteryLevel != old.BatteryLevel || got.EnergyAdded != old.EnergyAdded || got.ChargerPower != old.ChargerPower {
					t.Fatal("sample fields changed")
				}
				if !reflect.DeepEqual(got.Latitude, old.Latitude) || !reflect.DeepEqual(got.Longitude, old.Longitude) {
					changed = true
					if got.Latitude != tc.lat || got.Longitude != tc.lon {
						t.Fatal("coordinates were mixed")
					}
				}
			}
			if changed != tc.want {
				t.Fatalf("coordinates changed=%v want=%v", changed, tc.want)
			}
			if record.EnergyAdded != &energy || record.Cost != &zero {
				t.Fatal("charge totals changed")
			}
		})
	}
}
