import { describe, expect, it } from 'vitest'
import type { Drive } from '../services/types'
import { locationDisplayText, recentDriveCardModel } from './recent_drive'

function drive(partial: Partial<Drive>): Drive {
  return {
    id: 'd1',
    sessionId: null,
    startDate: '2026-11-07T08:00:00+08:00',
    endDate: '2026-11-07T08:42:00+08:00',
    startAddress: null,
    endAddress: null,
    durationMinutes: null,
    distanceKm: null,
    energyConsumedKwh: null,
    startBatteryLevel: null,
    endBatteryLevel: null,
    startLatitude: null,
    startLongitude: null,
    endLatitude: null,
    endLongitude: null,
    source: null,
    qualityState: null,
    qualityReason: null,
    ...partial,
  }
}

describe('recentDriveCardModel (App DashboardRecentDriveCard parity)', () => {
  it('builds route, distance, soc range and the four capsules', () => {
    const model = recentDriveCardModel(
      drive({
        startAddress: '杭州市余杭区文一西路',
        endAddress: '杭州市西湖区西溪路',
        distanceKm: 20,
        durationMinutes: 42,
        efficiencyWhKm: 152.4,
        energy: { energyKwh: 3.6, efficiencyWhKm: 999, source: 'api', quality: 'reported', reason: null,
          coverageRatio: 1, coverageSeconds: 600, observedEnergyKwh: null, evidence: null },
        speedMaxKmh: 87.6,
        startBatteryLevel: 78,
        endBatteryLevel: 71,
      })
    )
    expect(model.routeText).toContain('→')
    expect(model.distanceText).toBe('20.0 km')
    expect(model.socRangeText).toBe('78% → 71%')
    const localEnd = new Date('2026-11-07T08:42:00+08:00')
    expect(model.endTimeText).toBe(`11-07 ${String(localEnd.getHours()).padStart(2, '0')}:42`)
    expect(model.capsules.map(c => c.label)).toEqual(['能耗', '极速', '里程', '时长'])
    expect(model.capsules.map(c => c.value)).toEqual(['18.0 kWh/100km', '88 km/h', '20.0 km', '42 min'])
    expect(model.energyNote).toContain('3.60 kWh')
  })

  it('marks an estimated energy value instead of presenting it as reported', () => {
    const model = recentDriveCardModel(drive({
      efficiencyWhKm: 152.4,
      distanceKm: 12,
      energy: { energyKwh: 1.8, efficiencyWhKm: 152.4, source: 'power_samples', quality: 'estimated', reason: null,
        coverageRatio: 1, coverageSeconds: 600, observedEnergyKwh: null, evidence: null },
    }))
    expect(model.capsules[0].value).toBe('≈15.0 kWh/100km')
  })

  it('does not substitute a total kWh value or unqualified scalar for average consumption', () => {
    const model = recentDriveCardModel(drive({ energyConsumedKwh: 2.34 }))
    expect(model.capsules[0].value).toBe('--')
    expect(model.energyNote).toContain('缺少合格整程净电耗')
    expect(model.capsules[1].value).toBe('--')
    expect(model.routeText).toBe('未知')
    expect(model.socRangeText).toBeNull()
  })

  it.each([0, -3.6])('retains qualified zero and regeneration energy %s with a genuine 0%% SOC boundary', energyKwh => {
    const model = recentDriveCardModel(drive({ distanceKm: 20, startBatteryLevel: 1, endBatteryLevel: 0,
      energy: { energyKwh, efficiencyWhKm: null, source: 'api', quality: 'reported', reason: null,
        coverageRatio: 1, coverageSeconds: 600, observedEnergyKwh: null, evidence: null } }))
    expect(model.capsules[0].value).toBe(`${(energyKwh * 5).toFixed(1)} kWh/100km`)
    expect(model.socRangeText).toBe('1% → 0%')
  })

  it.each([{ startBatteryLevel: 0, endBatteryLevel: null, expected: '0% → —' },
    { startBatteryLevel: null, endBatteryLevel: 0, expected: '— → 0%' },
    { startBatteryLevel: -1, endBatteryLevel: 101, expected: null },
    { startBatteryLevel: NaN, endBatteryLevel: Infinity, expected: null }])('keeps one-sided zero SOC and rejects out-of-range values %j', input => {
    expect(recentDriveCardModel(drive(input)).socRangeText).toBe(input.expected)
  })

  it('collapses the route to the single known endpoint', () => {
    const model = recentDriveCardModel(drive({ endAddress: '杭州市余杭区文一西路 969 号' }))
    expect(model.routeText).not.toContain('→')
    expect(model.routeText).not.toContain('未知')
    expect(model.routeText.length).toBeGreaterThan(0)
  })
})

describe('locationDisplayText (App locationDisplay chain)', () => {
  it('prefers the geofence name', () => {
    expect(
      locationDisplayText({ geofence: '家', location: { latitude: 30.27, longitude: 120.15 }, recentDrive: null })
    ).toBe('家')
  })

  it('uses the last drive end address only while the car is still there', () => {
    const parked = drive({ endAddress: '杭州市余杭区文一西路', endLatitude: 30.2701, endLongitude: 120.1501 })
    expect(
      locationDisplayText({ geofence: null, location: { latitude: 30.27, longitude: 120.15 }, recentDrive: parked })
    ).toContain('文一西路')
    const moved = locationDisplayText({
      geofence: null,
      location: { latitude: 30.35, longitude: 120.25 },
      recentDrive: parked,
    })
    // App locationDisplay: without a geofence or cached address the card
    // renders raw coordinates — "%.4f, %.4f".
    expect(moved).toBe('30.3500, 120.2500')
  })

  it('falls back to raw coordinates, then to null without a location', () => {
    expect(locationDisplayText({ geofence: null, location: { latitude: 30.27, longitude: 120.15 } })).toBe(
      '30.2700, 120.1500'
    )
    expect(locationDisplayText({ geofence: null, location: null })).toBeNull()
  })

  it('treats the (0, 0) sentinel as no GPS fix and lets the page show 等待车端 GPS', () => {
    expect(locationDisplayText({ geofence: null, location: { latitude: 0, longitude: 0 } })).toBeNull()
  })
})
