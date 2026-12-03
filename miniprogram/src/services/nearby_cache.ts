import { cacheBytes, canStoreCache } from './cache_budget'
import { MOCK_FIXTURE_ENABLED } from './mock_fixture'
import type { WechatStorage } from './session'
import type { ChargingSite, NearbyChargingData, NearbyLocationReference } from './types'
import { compareEnergyInstants } from '../domain/drive_energy'

export const NEARBY_CACHE_TTL_MS = 24 * 60 * 60 * 1000
// R14 policy: reference position age is independently bounded, never renewed by a station refresh.
export const NEARBY_REFERENCE_TTL_MS = 24 * 60 * 60 * 1000
const MAX_SITES = 50, MAX_BYTES = 32 * 1024
export type NearbyCacheScope = { origin: string; userId: string; carId: number; stableId: string }
type CacheStorage = Pick<WechatStorage, 'getStorageSync' | 'getStorageInfoSync' | 'setStorageSync' | 'removeStorageSync'>
const encode = (value: string) => encodeURIComponent(value).replace(/\./g, '%2E')
const row = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const owns = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key)
const identity = (value: string) => value.length > 0 && value.length <= 256 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
const source = (value: unknown): value is string => ['fleet_api', 'amap', 'cache'].includes(value as string)
const safeErrors = new Set(['network_error', 'tesla_temporarily_unavailable', 'upstream_unavailable', 'tesla_rate_limited', 'provider_not_configured', 'billing_blocked', 'invalid_api_response', 'nearby_requires_fleet_or_amap_key', 'nearby_requires_vehicle_location', 'amap_query_failed', 'nearby_refresh_failed'])
export function nearbyRefreshError(value: unknown): string { return typeof value === 'string' && safeErrors.has(value) ? value : 'nearby_refresh_failed' }

export function nearbyCacheKey(scope: NearbyCacheScope): string | null {
  try {
    if (!/^https:\/\/[a-z0-9.-]+(?::443)?$/i.test(scope.origin) || !identity(scope.userId) || !identity(scope.stableId) || !Number.isSafeInteger(scope.carId) || scope.carId <= 0) return null
    return `matelink.nearby.v1.${encode(scope.origin)}.${encode(scope.userId)}.${encode(scope.stableId)}`
  } catch { return null }
}
export function qualifyNearbyReference(value: unknown, scope: NearbyCacheScope, now = Date.now()): NearbyLocationReference | null {
  const r = row(value), owner = row(r?.scope)
  if (!r || !owner || !nearbyCacheKey(scope) || !Number.isSafeInteger(now) || now <= 0 ||
    Object.keys(r).some(key => !['kind', 'scope', 'latitude', 'longitude', 'unit', 'observed_at', 'source', 'time_basis', 'quality'].includes(key)) ||
    Object.keys(owner).some(key => !['origin', 'userId', 'carId', 'stableId'].includes(key)) ||
    r.kind !== 'last_observed_location' || r.unit !== 'WGS84' || r.source !== 'telemetry_mqtt' || r.time_basis !== 'collector_received_at' || r.quality !== 'last_observed' ||
    owner.origin !== scope.origin || owner.userId !== scope.userId || owner.carId !== scope.carId || owner.stableId !== scope.stableId ||
    typeof r.latitude !== 'number' || !Number.isFinite(r.latitude) || Math.abs(r.latitude) > 90 ||
    typeof r.longitude !== 'number' || !Number.isFinite(r.longitude) || Math.abs(r.longitude) > 180 || r.latitude === 0 && r.longitude === 0 ||
    typeof r.observed_at !== 'string' || r.observed_at.length > 40 || !r.observed_at.endsWith('Z')) return null
  const upper = new Date(now), lower = new Date(now - NEARBY_REFERENCE_TTL_MS)
  if (!Number.isFinite(upper.getTime()) || !Number.isFinite(lower.getTime())) return null
  const future = compareEnergyInstants(r.observed_at, upper.toISOString())
  const age = compareEnergyInstants(r.observed_at, lower.toISOString())
  if (future === null || future > 0 || age === null || age <= 0) return null
  return { kind: 'last_observed_location', scope: { ...scope }, latitude: r.latitude, longitude: r.longitude, unit: 'WGS84',
    observed_at: r.observed_at, source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality: 'last_observed' }
}

/** Both HTTP and storage pass the same bounds; malformed stations never become a genuine empty result. */
export function decodeNearbySites(value: unknown): ChargingSite[] | null {
  if (!Array.isArray(value) || value.length > MAX_SITES) return null
  const sites: ChargingSite[] = []
  for (const candidate of value) {
    const item = row(candidate)
    if (!item) return null
    const string = (key: string, max: number) => item[key] == null || typeof item[key] === 'string' && (item[key] as string).length <= max && !/[\u0000-\u001f\u007f]/.test(item[key] as string)
    const number = (key: string, min: number, max: number, integer = false) => item[key] == null || typeof item[key] === 'number' && Number.isFinite(item[key]) && (item[key] as number) >= min && (item[key] as number) <= max && (!integer || Number.isInteger(item[key]))
    if (!string('name', 160) || !string('type', 32) || !string('price_text', 160) || !string('parking_policy', 256) ||
      !number('latitude', -90, 90) || !number('longitude', -180, 180) || !number('distance_km', 0, 40075) ||
      !number('available_stalls', 0, 10000, true) || !number('total_stalls', 0, 10000, true) || (item.site_closed != null && typeof item.site_closed !== 'boolean')) return null
    const site: ChargingSite = { name: typeof item.name === 'string' ? item.name.trim() || null : null, type: item.type as string ?? null,
      latitude: item.latitude as number ?? null, longitude: item.longitude as number ?? null, distance_km: item.distance_km as number ?? null,
      available_stalls: item.available_stalls as number ?? null, total_stalls: item.total_stalls as number ?? null, site_closed: item.site_closed as boolean ?? null,
      price_text: item.price_text as string ?? null, parking_policy: item.parking_policy as string ?? null }
    if (!site.name && (site.latitude == null || site.longitude == null || site.latitude === 0 && site.longitude === 0)) return null
    sites.push(site)
  }
  try { return cacheBytes(sites) <= MAX_BYTES ? sites : null } catch { return null }
}

export function historicalSites(sites: ChargingSite[]): ChargingSite[] {
  return sites.map(site => ({ ...site, distance_km: null, available_stalls: null, total_stalls: null, site_closed: null, price_text: null, parking_policy: null }))
}

function envelope(value: unknown, key: string): { carId: number; fetchedAt: number; originalSource: string; sites: ChargingSite[]; reference: NearbyLocationReference | null } | null {
  try {
    if (cacheBytes(value) > MAX_BYTES) return null
    const saved = row(value), sites = decodeNearbySites(saved?.sites)
    if (!saved || ![1, 2].includes(saved.schema as number) || saved.scope !== key || !Number.isSafeInteger(saved.car_id) || (saved.car_id as number) <= 0 ||
      typeof saved.fetched_at !== 'number' || !Number.isSafeInteger(saved.fetched_at) || saved.fetched_at <= 0 || !source(saved.original_source) || !sites) return null
    let reference: NearbyLocationReference | null = null
    if (saved.schema === 2) {
      const candidate = row(saved.location_reference), referenceScope = row(candidate?.scope)
      if (!referenceScope || saved.original_source !== 'amap') return null
      reference = qualifyNearbyReference(candidate, referenceScope as NearbyCacheScope, saved.fetched_at)
      if (!reference || nearbyCacheKey(reference.scope) !== key || reference.scope.carId !== saved.car_id) return null
    } else if (owns(saved, 'location_reference')) return null
    return { carId: saved.car_id as number, fetchedAt: saved.fetched_at, originalSource: saved.original_source, sites, reference }
  } catch { return null }
}

export function readNearbyCache(storage: Pick<CacheStorage, 'getStorageSync'>, scope: NearbyCacheScope, refreshError: string, now = Date.now()): NearbyChargingData | null {
  if (MOCK_FIXTURE_ENABLED || !Number.isSafeInteger(now)) return null
  const key = nearbyCacheKey(scope)
  if (!key) return null
  try {
    const saved = envelope(storage.getStorageSync(key), key)
    if (!saved || saved.carId !== scope.carId || saved.fetchedAt > now || now - saved.fetchedAt >= NEARBY_CACHE_TTL_MS) return null
    const reference = saved.reference ? qualifyNearbyReference(saved.reference, scope, now) : null
    if (saved.reference && !reference) return null
    return { sites: historicalSites(saved.sites), meta: { source: 'cache', original_source: saved.originalSource,
      fetched_at: new Date(saved.fetchedAt).toISOString(), refresh_error: nearbyRefreshError(refreshError), ...(reference ? { location_reference: reference } : {}) } }
  } catch { return null }
}

export function writeNearbyCache(storage: CacheStorage, scope: NearbyCacheScope, data: NearbyChargingData, now = Date.now()): boolean {
  if (MOCK_FIXTURE_ENABLED || !Number.isSafeInteger(now) || now <= 0 || !['fleet_api', 'amap'].includes(data.meta?.source ?? '') || data.meta?.reason || data.meta?.refresh_error || data.meta?.cache_kind === 'cloud') return false
  const key = nearbyCacheKey(scope), sites = decodeNearbySites(data.sites)
  if (!key || !sites) return false
  const hasReference = owns(data.meta!, 'location_reference')
  const reference = hasReference ? qualifyNearbyReference(data.meta!.location_reference, scope, now) : null
  if (hasReference && (!reference || data.meta!.source !== 'amap')) return false
  try {
    const value = { schema: reference ? 2 : 1, scope: key, car_id: scope.carId, fetched_at: now, original_source: data.meta!.source,
      sites: historicalSites(sites), ...(reference ? { location_reference: reference } : {}) }
    if (cacheBytes(value) > MAX_BYTES || !canStoreCache(storage, key, value)) return false
    storage.setStorageSync(key, value)
    return true
  } catch { return false }
}

/** Cleanup does not require freshness, but only deletes an exact known owned envelope. */
export function clearNearbyCachesForAccount(storage: Pick<CacheStorage, 'getStorageSync' | 'getStorageInfoSync' | 'removeStorageSync'>, userId: string, origin: string): void {
  if (MOCK_FIXTURE_ENABLED) return
  const probe = nearbyCacheKey({ origin, userId, carId: 1, stableId: 'probe' })
  if (!probe) return
  const prefix = probe.slice(0, -'probe'.length)
  let keys: string[]
  try { keys = storage.getStorageInfoSync?.().keys ?? [] } catch { return }
  for (const key of keys) try {
    if (!key.startsWith(prefix)) continue
    const suffix = key.slice(prefix.length), stableId = decodeURIComponent(suffix)
    const saved = envelope(storage.getStorageSync(key), key)
    if (!suffix || suffix.includes('.') || !identity(stableId) || encode(stableId) !== suffix || !saved || saved.fetchedAt > Date.now()) continue
    storage.removeStorageSync(key)
  } catch { /* Preserve malformed, future-schema and unreadable entries. */ }
}
