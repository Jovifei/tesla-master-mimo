import { afterEach, expect, it, vi } from 'vitest'
import { CACHE_BUDGET_BYTES } from './cache_budget'
import { clearNearbyCachesForAccount, readNearbyCache, writeNearbyCache, nearbyCacheKey, NEARBY_CACHE_TTL_MS } from './nearby_cache'
import type { NearbyChargingData } from './types'

const now = Date.parse('2026-11-28T15:00:00Z')
const scope = { origin: 'https://api.example.test', userId: 'a.b', carId: 7, stableId: 'uid.a' }
const reference = () => ({ kind: 'last_observed_location' as const, scope: { ...scope }, latitude: 30, longitude: 120, unit: 'WGS84' as const,
  observed_at: new Date(now - 3600000).toISOString(), source: 'telemetry_mqtt' as const, time_basis: 'collector_received_at' as const, quality: 'last_observed' as const })
const data: NearbyChargingData = { sites: [{ name: '实际取得站点', type: 'supercharger', latitude: 30, longitude: 120,
  distance_km: 1, available_stalls: 2, total_stalls: 8, site_closed: false, price_text: '实际价格', parking_policy: '实际停车规则' }], meta: { source: 'fleet_api' } }
const storage = () => {
  const values = new Map<string, unknown>()
  return { values, getStorageSync: (key: string) => values.get(key), setStorageSync: (key: string, value: unknown) => { values.set(key, value) }, removeStorageSync: (key: string) => { values.delete(key) }, getStorageInfoSync: () => ({ keys: [...values.keys()] }) }
}
afterEach(() => vi.unstubAllEnvs())

it('stores historical-position provenance and expires on either station or independent reference age without renewal', () => {
  const s = storage(), ref = reference()
  expect(writeNearbyCache(s, scope, { ...data, meta: { source: 'amap', location_reference: ref } }, now)).toBe(true)
  const key = nearbyCacheKey(scope)!, saved = structuredClone(s.values.get(key))
  expect(readNearbyCache(s, scope, 'network_error', now + 1)?.meta?.location_reference).toEqual(ref)
  expect(readNearbyCache(s, scope, 'network_error', now + 23 * 3600000)).toBeNull()
  expect(s.values.get(key)).toEqual(saved)
  const bad = { ...(saved as object) } as any; delete bad.location_reference
  s.values.set(key, bad)
  expect(readNearbyCache(s, scope, 'network_error', now + 1)).toBeNull()
})
it.each([
  (r: any) => { r.scope.userId = 'other' }, (r: any) => { r.scope.carId = 8 },
  (r: any) => { r.scope.stableId = 'other' }, (r: any) => { r.scope.origin = 'https://other.test' },
  (r: any) => { r.observed_at = new Date(now + 1).toISOString() },
  (r: any) => { r.observed_at = new Date(now - 24 * 3600000).toISOString() },
  (r: any) => { r.latitude = 0; r.longitude = 0 }, (r: any) => { r.latitude = 91 },
  (r: any) => { r.quality = 'observed' }, (r: any) => { r.unit = 'GCJ02' },
  (r: any) => { r.conflict = true }, (r: any) => { r.scope.owner_id = 'other' },
  (r: any) => { r.observed_at = '2026-11-28T15:00:00.000000001Z' },
])('rejects invalid historical-position cache metadata without replacing good stations', mutate => {
  const s = storage(), key = nearbyCacheKey(scope)!, ref = reference()
  writeNearbyCache(s, scope, data, now)
  const saved = structuredClone(s.values.get(key)); mutate(ref)
  expect(writeNearbyCache(s, scope, { ...data, meta: { source: 'amap', location_reference: ref } }, now)).toBe(false)
  expect(s.values.get(key)).toEqual(saved)
})

it('reopens only the exact owner/origin/car envelope and strips all current-only fields', () => {
  const s = storage()
  expect(writeNearbyCache(s, scope, data, now)).toBe(true)
  const cached = readNearbyCache(s, scope, 'network_error', now + 1)!
  expect(cached.meta).toMatchObject({ source: 'cache', original_source: 'fleet_api', fetched_at: new Date(now).toISOString(), refresh_error: 'network_error' })
  expect(cached.sites[0]).toEqual({ ...data.sites[0], distance_km: null, available_stalls: null, total_stalls: null, site_closed: null, price_text: null, parking_policy: null })
  for (const other of [{ ...scope, userId: 'a' }, { ...scope, origin: 'https://other.test' }, { ...scope, stableId: 'uid.b' }, { ...scope, carId: 8 }]) expect(readNearbyCache(s, other, 'network_error', now + 1)).toBeNull()
  expect(data.sites[0].available_stalls).toBe(2)
})

it('replaces previous sites with a genuine latest empty result and never extends cache age on fallback', () => {
  const s = storage(), key = nearbyCacheKey(scope)!
  writeNearbyCache(s, scope, data, now)
  expect(writeNearbyCache(s, scope, { sites: [], meta: { source: 'amap' } }, now + 1)).toBe(true)
  const before = structuredClone(s.values.get(key))
  expect(readNearbyCache(s, scope, 'upstream_unavailable', now + 2)).toMatchObject({ sites: [], meta: { original_source: 'amap', fetched_at: new Date(now + 1).toISOString() } })
  expect(s.values.get(key)).toEqual(before)
})

it('preserves the last good envelope on unsupported/malformed/oversize/future writes and exhausted storage', () => {
  const s = storage(), key = nearbyCacheKey(scope)!
  writeNearbyCache(s, scope, data, now)
  const before = structuredClone(s.values.get(key))
  for (const invalid of [{ sites: [], meta: { source: 'unsupported' } }, { sites: [], meta: {} }, { sites: [], meta: { source: 'fleet_api', reason: 'upstream_unavailable' } }, { sites: data.sites, meta: { source: 'mock_fixture' } },
    { ...data, sites: Array(51).fill(data.sites[0]) }, { ...data, sites: [{ ...data.sites[0], latitude: NaN }] }, { ...data, sites: [{ ...data.sites[0], name: 'x'.repeat(170) }] }]) {
    expect(writeNearbyCache(s, scope, invalid as NearbyChargingData, now + 1)).toBe(false)
    expect(s.values.get(key)).toEqual(before)
  }
  s.values.set('matelink.charge-cost.keep', 'x'.repeat(CACHE_BUDGET_BYTES))
  expect(writeNearbyCache(s, scope, { ...data, sites: [...data.sites, ...data.sites] }, now + 1)).toBe(false)
  expect(s.values.get(key)).toEqual(before)
  expect(writeNearbyCache(s, scope, { ...data, sites: Array(50).fill({ ...data.sites[0], name: '站'.repeat(160), parking_policy: '位'.repeat(256) }) }, now + 1)).toBe(false)
  expect(s.values.get(key)).toEqual(before)
  expect(writeNearbyCache({ ...s, setStorageSync: () => { throw Error('quota') } }, scope, { sites: [], meta: { source: 'fleet_api' } }, now + 1)).toBe(false)
  expect(s.values.get(key)).toEqual(before)
})

it('rejects expired/future/corrupt envelopes without deleting them and validates safe refresh codes', () => {
  const s = storage(), key = nearbyCacheKey(scope)!
  writeNearbyCache(s, scope, data, now)
  expect(readNearbyCache(s, scope, 'network_error', now + NEARBY_CACHE_TTL_MS)).toBeNull()
  expect(readNearbyCache(s, scope, 'network_error', now - 1)).toBeNull()
  const before = structuredClone(s.values.get(key))
  expect(readNearbyCache(s, scope, 'token=secret', now + 1)?.meta?.refresh_error).toBe('nearby_refresh_failed')
  expect(s.values.get(key)).toEqual(before)
  const bad = { ...(before as object), schema: 2 }
  s.values.set(key, bad)
  expect(readNearbyCache(s, scope, 'network_error', now + 1)).toBeNull()
  expect(s.values.get(key)).toBe(bad)
})

it('removes only canonical exact account envelopes, including expired ones, and retains foreign/future/bad keys', () => {
  const s = storage(), key = nearbyCacheKey(scope)!
  writeNearbyCache(s, scope, data, now)
  const other = { ...scope, userId: 'other' }, unknown = { ...scope, stableId: 'future' }
  writeNearbyCache(s, other, data, now); writeNearbyCache(s, unknown, data, now)
  const future = nearbyCacheKey(unknown)!, valid = s.values.get(future) as object
  s.values.set(future, { ...valid, schema: 2 })
  const malformed = key + '.extra'
  s.values.set(malformed, { ...(s.values.get(key) as object), scope: malformed })
  clearNearbyCachesForAccount(s, scope.userId, scope.origin)
  expect(s.values.has(key)).toBe(false)
  expect(s.values.has(nearbyCacheKey(other)!)).toBe(true)
  expect(s.values.has(future)).toBe(true)
  expect(s.values.has(malformed)).toBe(true)
})

it('does not read or persist real caches in fixture mode', async () => {
  const s = storage(); writeNearbyCache(s, scope, data, now)
  vi.stubEnv('TARO_APP_MOCK_FIXTURE', 'true'); vi.resetModules()
  const fixture = await import('./nearby_cache')
  expect(fixture.readNearbyCache(s, scope, 'network_error', now + 1)).toBeNull()
  expect(fixture.writeNearbyCache(s, scope, data, now + 1)).toBe(false)
  fixture.clearNearbyCachesForAccount(s, scope.userId, scope.origin)
  expect(s.values.has(nearbyCacheKey(scope)!)).toBe(true)
})
