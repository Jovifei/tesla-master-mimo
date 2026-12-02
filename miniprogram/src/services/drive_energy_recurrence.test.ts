import { describe, expect, it, vi } from 'vitest'
import { normalizeDrive } from './api'
import { historyCacheKey, readHistoryCache, writeHistoryCache } from './history_cache'
import type { Drive, EnergyContract, HistoryPage, RawDrive } from './types'
import { acceptHistoryDetail, acceptHistoryPage, emptyHistoryControllerState } from '../domain/history_controller'
import { aggregateDriveHistory } from '../domain/history'

vi.mock('@tarojs/components', () => ({ Text: 'Text', View: 'View' }))
vi.mock('@tarojs/taro', () => ({ default: {} }))

const start = '2026-12-01T00:00:00Z'
const end = '2026-12-01T00:05:00Z'
const neutral: EnergyContract = { version: 1, net_energy: {
  value_kwh: null, unit: 'kWh', source: 'telemetry_mqtt', quality: 'unknown', reason: 'no_verified_driving_net_energy',
} }
const raw = (overrides: Partial<RawDrive> = {}): RawDrive => ({
  drive_id: 64, session_id: 'session-64', source: 'telemetry_mqtt', source_record_id: 'record-64',
  start_date: start, end_date: end, quality_state: 'observed', odometer_details: { odometer_distance: 1.2 },
  energy_contract: neutral, ...overrides,
})
const covered = (value: number, ratio = 0.8) => ({
  value_kwh: value, unit: 'kWh', source: 'telemetry_mqtt', method: 'pack_power_integral',
  measurement_point: 'battery_terminal', start_date: start, end_date: end,
  coverage_seconds: 300 * ratio, coverage_ratio: ratio,
})
const normalized = (input: RawDrive): Drive => {
  const result = normalizeDrive(input, undefined, 'km')
  if (!result) throw new Error('fixture failed to normalize')
  return result
}
const page = (row: Drive): HistoryPage<Drive> => ({
  items: [row], meta: { page: 1, show: 20, total: 1, totalPages: 1, availability: 'available',
    source: 'telemetry_mqtt', qualityState: 'observed', qualityReason: null, hasMore: false },
})
const store = () => {
  const values = new Map<string, string>()
  return {
    getStorageSync: (key: string) => values.has(key) ? JSON.parse(values.get(key)!) : undefined,
    setStorageSync: (key: string, value: unknown) => { values.set(key, JSON.stringify(value)) },
  }
}
const key = historyCacheKey('drives', 'account', 'vehicle', 'https://api.example.test')

describe('drive energy evidence across list, detail and cache', () => {
  it.each([0.218495, 0.316296, 0, -0.125])('preserves covered %s through detail, sparse refresh and reopen', value => {
    const cached = store()
    const empty = normalized(raw())
    let state = acceptHistoryPage(emptyHistoryControllerState<Drive>(), page(empty), 1).state
    const detail = normalized(raw({ covered_net_energy: covered(value) }))
    state = acceptHistoryDetail(state, state.items[0], detail)
    expect(state.items[0].coveredEnergy).toEqual({ energyKwh: value, coverageRatio: 0.8 })
    expect(state.items[0].energyConsumedKwh).toBeNull()
    expect(state.items[0].efficiencyWhKm).toBeNull()
    expect(writeHistoryCache(cached, key, state.items)).toBe(true)
    const reopened = readHistoryCache<Drive>(cached, key)
    expect(reopened[0].coveredEnergy).toEqual({ energyKwh: value, coverageRatio: 0.8 })
    state = acceptHistoryPage({ pages: [], items: reopened, page: 0 }, page(empty), 1).state
    expect(state.items[0].coveredEnergy).toEqual({ energyKwh: value, coverageRatio: 0.8 })
    expect(writeHistoryCache(cached, key, state.items)).toBe(true)
    expect(readHistoryCache<Drive>(cached, key)[0].coveredEnergy).toEqual({ energyKwh: value, coverageRatio: 0.8 })
  })

  it('honors an explicit revocation with or without an accompanying covered value', () => {
    const revoked: EnergyContract = { version: 1, net_energy: {
      value_kwh: null, unit: 'kWh', source: 'telemetry_mqtt', quality: 'unknown', reason: 'explicitly_revoked',
    } }
    for (const covered_net_energy of [covered(0.218495), undefined]) {
      const first = normalized(raw({ covered_net_energy: covered(0.218495) }))
      let state = acceptHistoryPage(emptyHistoryControllerState<Drive>(), page(first), 1).state
      const incoming = normalized(raw({ energy_contract: revoked, covered_net_energy }))
      expect(incoming.coveredEnergy).toBeNull()
      state = acceptHistoryPage(state, page(incoming), 1).state
      expect(state.items[0].coveredEnergy).toBeNull()
      const cached = store()
      expect(writeHistoryCache(cached, key, state.items)).toBe(true)
      const reopened = readHistoryCache<Drive>(cached, key)
      expect(reopened[0].coveredEnergy).toBeNull()
      const sparse = normalized(raw())
      const refreshed = acceptHistoryPage({ pages: [], items: reopened, page: 0 }, page(sparse), 1).state
      expect(refreshed.items[0].coveredEnergy).toBeNull()
      expect(refreshed.items[0].energy?.reason).toBe('explicitly_revoked')
      expect(writeHistoryCache(cached, key, refreshed.items)).toBe(true)
      expect(readHistoryCache<Drive>(cached, key)[0].coveredEnergy).toBeNull()
    }
  })

  it('rejects malformed covered evidence and never transfers it between source or window', () => {
    const first = normalized(raw({ covered_net_energy: covered(0.316296) }))
    const invalid = [
      { ...covered(0.316296), unit: 'Wh' },
      { ...covered(0.316296), source: 'teslamate_archive' },
      { ...covered(0.316296), start_date: '2026-12-01T00:00:01Z' },
      { ...covered(0.316296), coverage_seconds: 1 },
      { ...covered(0.316296), source_record_id: 'other-record' },
    ]
    for (const evidence of invalid) {
      const incoming = normalized(raw({ covered_net_energy: evidence }))
      expect(incoming.coveredEnergy).toBeNull()
      const initial = acceptHistoryPage(emptyHistoryControllerState<Drive>(), page(first), 1).state
      const state = acceptHistoryPage(initial, page(incoming), 1).state
      expect(state.items[0].coveredEnergy).toBeNull()
    }
    for (const change of [
      { source: 'teslamate_archive' },
      { end_date: '2026-12-01T00:06:00Z' },
      { source_record_id: 'different-record' },
    ]) {
      const incoming = normalized(raw({ ...change, energy_contract: null }))
      const initial = acceptHistoryPage(emptyHistoryControllerState<Drive>(), page(first), 1).state
      const state = acceptHistoryPage(initial, page(incoming), 1).state
      expect(state.items.find(item => item.source === incoming.source && item.endDate === incoming.endDate && item.sourceRecordId === incoming.sourceRecordId)?.coveredEnergy).toBeNull()
    }
  })

  it('gives a qualified whole trip precedence and isolates account and vehicle caches', () => {
    const whole: EnergyContract = { version: 1, net_energy: {
      value_kwh: 0.247254, unit: 'kWh', source: 'telemetry_mqtt', method: 'api_reported_net',
      measurement_point: 'reported_net', quality: 'reported', start_date: start, end_date: end,
    } }
    const full = normalized(raw({ energy_contract: whole, covered_net_energy: covered(0.218495) }))
    expect(full.energyConsumedKwh).toBe(0.247254)
    expect(full.coveredEnergy).toBeNull()
    const subset = normalized(raw({ drive_id: 65, session_id: 'session-65', source_record_id: 'record-65', covered_net_energy: covered(-0.125) }))
    expect(aggregateDriveHistory([full, subset])).toMatchObject({
      energy: { value: 0.247254, known: 1, total: 2 }, efficiency: { known: 1, total: 2 },
    })
    const cached = store()
    expect(writeHistoryCache(cached, key, [full])).toBe(true)
    expect(readHistoryCache<Drive>(cached, historyCacheKey('drives', 'other-account', 'vehicle', 'https://api.example.test'))).toEqual([])
    expect(readHistoryCache<Drive>(cached, historyCacheKey('drives', 'account', 'other-vehicle', 'https://api.example.test'))).toEqual([])
  })

  it('retains a verified whole value through neutral sparse data and accepts a true whole zero', () => {
    const whole = (value: number): EnergyContract => ({ version: 1, net_energy: {
      value_kwh: value, unit: 'kWh', source: 'telemetry_mqtt', method: 'api_reported_net',
      measurement_point: 'reported_net', quality: 'reported', start_date: start, end_date: end,
    } })
    const first = normalized(raw({ energy_contract: whole(0.247254) }))
    const sparse = normalized(raw())
    let state = acceptHistoryPage(emptyHistoryControllerState<Drive>(), page(first), 1).state
    state = acceptHistoryPage(state, page(sparse), 1).state
    expect(state.items[0].energyConsumedKwh).toBe(0.247254)
    const cached = store()
    expect(writeHistoryCache(cached, key, state.items)).toBe(true)
    const reopened = readHistoryCache<Drive>(cached, key)
    expect(reopened[0].energyConsumedKwh).toBe(0.247254)
    const stored = cached.getStorageSync(key) as { items: Drive[] }
    stored.items[0].energy!.energyKwh = 999
    stored.items[0].energyConsumedKwh = 999
    cached.setStorageSync(key, stored)
    expect(readHistoryCache<Drive>(cached, key)[0].energy?.energyKwh).toBe(0.247254)
    const zero = normalized(raw({ energy_contract: whole(0) }))
    state = acceptHistoryPage({ pages: [], items: reopened, page: 0 }, page(zero), 1).state
    expect(state.items[0].energyConsumedKwh).toBe(0)
    expect(state.items[0].coveredEnergy).toBeNull()
    expect(writeHistoryCache(cached, key, state.items)).toBe(true)
    expect(readHistoryCache<Drive>(cached, key)[0].energyConsumedKwh).toBe(0)
  })

  it('rebuilds a corrupted cached display value from its original verified receipt on first read', () => {
    const cached = store()
    const input = normalized(raw({ covered_net_energy: covered(0.218495) }))
    expect(writeHistoryCache(cached, key, [input])).toBe(true)
    const stored = cached.getStorageSync(key) as { items: Drive[] }
    stored.items[0].coveredEnergy = { energyKwh: 99, coverageRatio: 0.1 }
    cached.setStorageSync(key, stored)
    const reopened = readHistoryCache<Drive>(cached, key)
    expect(reopened[0].coveredEnergy).toEqual({ energyKwh: 0.218495, coverageRatio: 0.8 })
    expect(reopened[0].energyConsumedKwh).toBeNull()
    stored.items[0].sourceRecordId = 'different-record'
    cached.setStorageSync(key, stored)
    expect(readHistoryCache<Drive>(cached, key)[0].coveredEnergy).toBeNull()
    delete stored.items[0].energyReceipt
    cached.setStorageSync(key, stored)
    expect(readHistoryCache<Drive>(cached, key)[0].coveredEnergy).toBeNull()
  })

  it('does not let an older detail replace newer covered evidence', () => {
    const first = normalized(raw({ covered_net_energy: covered(0.218495) }))
    const later = normalized(raw({ covered_net_energy: covered(0.316296) }))
    const initial = acceptHistoryPage(emptyHistoryControllerState<Drive>(), page(first), 1).state
    const refreshed = acceptHistoryPage(initial, page(later), 1).state
    expect(refreshed.items[0].coveredEnergy?.energyKwh).toBe(0.316296)
    const stale = acceptHistoryDetail(refreshed, first, first)
    expect(stale.items[0].coveredEnergy?.energyKwh).toBe(0.316296)
  })
})
