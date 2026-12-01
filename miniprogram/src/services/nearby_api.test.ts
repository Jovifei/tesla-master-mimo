import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ request: vi.fn(), values: new Map<string, unknown>() }))
vi.mock('@tarojs/taro', () => ({ default: { request: mocks.request, getStorageSync: (key: string) => mocks.values.get(key),
  setStorageSync: (key: string, value: unknown) => { mocks.values.set(key, value) }, removeStorageSync: (key: string) => { mocks.values.delete(key) }, getStorageInfoSync: () => ({ keys: [...mocks.values.keys()] }) } }))
const origin = 'https://api.example.test'
const site = { name: '真实站点', type: 'supercharger', latitude: 30, longitude: 120, distance_km: 1, available_stalls: 2, total_stalls: 8, site_closed: false, price_text: null, parking_policy: null }
const response = (data: unknown, statusCode = 200) => ({ statusCode, data: { data }, header: {} })
const storage = { getStorageSync: (key: string) => mocks.values.get(key), setStorageSync: (key: string, value: unknown) => { mocks.values.set(key, value) }, removeStorageSync: (key: string) => { mocks.values.delete(key) } }
const reference = (scope: { origin: string; userId: string; carId: number; stableId: string }) => ({ kind: 'last_observed_location' as const, scope, latitude: 30, longitude: 120, unit: 'WGS84' as const,
  observed_at: new Date(Date.now() - 3600000).toISOString(), source: 'telemetry_mqtt' as const, time_basis: 'collector_received_at' as const, quality: 'last_observed' as const })
beforeEach(() => { mocks.values.clear(); mocks.request.mockReset(); vi.resetModules(); vi.stubEnv('TARO_APP_API_BASE_URL', origin); vi.stubEnv('TARO_APP_MOCK_FIXTURE', 'false') })
afterEach(() => { vi.unstubAllEnvs() })
async function setup() {
  const api = await import('./api'), session = await import('./session'), cache = await import('./nearby_cache')
  session.writeAppSession(storage, { apiOrigin: origin, userId: 'a', accessToken: 'synthetic-access', refreshToken: null, expiresAt: null, linkRequired: false })
  mocks.request.mockResolvedValueOnce(response({ cars: [{ car_id: 7, vehicle_uid: 'uid.a', display_name: '合成账户车' }] }))
  const car = (await api.matelinkApi.getCars())[0]
  return { api, session, cache, car, scope: { origin, userId: 'a', carId: car.id, stableId: car.stableId } }
}
it('labels only actual Amap reference results, strips current-only facts and preserves provenance through cache fallback', async () => {
  const { api, car, scope } = await setup(), ref = reference(scope)
  const location = (await import('../domain/map_coordinate')).mapCoordinate(ref.latitude, ref.longitude)!
  mocks.request.mockResolvedValueOnce(response({ sites: [site], meta: { source: 'amap' } }))
  const result = await api.matelinkApi.getNearbyChargingSites(7, car, location, { reference: ref })
  expect(result.meta?.location_reference).toEqual(ref)
  expect(result.sites[0]).toMatchObject({ distance_km: null, available_stalls: null, total_stalls: null, site_closed: null, price_text: null, parking_policy: null })
  mocks.request.mockResolvedValueOnce({ statusCode: 503, data: { error: 'tesla_temporarily_unavailable' }, header: {} })
  const fallback = await api.matelinkApi.getNearbyChargingSites(7, car, location, { reference: ref })
  expect(fallback.meta).toMatchObject({ source: 'cache', original_source: 'amap', location_reference: ref, fetched_at: result.meta?.fetched_at })
})
it('never marks an independent successful Fleet result with the requested historical position', async () => {
  const { api, car, scope } = await setup(), ref = reference(scope)
  const location = (await import('../domain/map_coordinate')).mapCoordinate(ref.latitude, ref.longitude)!
  mocks.request.mockResolvedValueOnce(response({ sites: [site], meta: { source: 'fleet_api' } }))
  const result = await api.matelinkApi.getNearbyChargingSites(7, car, location, { reference: ref })
  expect(result.meta?.location_reference).toBeUndefined()
  expect(result.sites[0].available_stalls).toBe(2)
})
it('retains legitimate cloud-cache stations without inventing provider time, reference provenance or a fresh local cache', async () => {
  const { api, car, scope, cache } = await setup(), ref = reference(scope)
  const location = (await import('../domain/map_coordinate')).mapCoordinate(ref.latitude, ref.longitude)!
  mocks.request.mockResolvedValueOnce(response({ sites: [site], meta: { source: 'cache' } }))
  const result = await api.matelinkApi.getNearbyChargingSites(7, car, location, { reference: ref })
  expect(result.sites[0].name).toBe(site.name)
  expect(result.sites[0].distance_km).toBeNull()
  expect(result.meta).toEqual({ source: 'cache', cache_kind: 'cloud', reason: null, fetched_at: null })
  expect(cache.readNearbyCache(storage, scope, 'network_error')).toBeNull()
  expect(cache.writeNearbyCache(storage, scope, result)).toBe(false)
})
it.each(['missing', 'unconverted', 'twice_converted'])('rejects %s query coordinates paired with historical WGS84 provenance', async mode => {
  const { api, car, scope } = await setup(), ref = reference(scope), { mapCoordinate } = await import('../domain/map_coordinate')
  const once = mapCoordinate(ref.latitude, ref.longitude)!
  const location = mode === 'missing' ? null : mode === 'unconverted' ? { latitude: ref.latitude, longitude: ref.longitude } : mapCoordinate(once.latitude, once.longitude)!
  await expect(api.matelinkApi.getNearbyChargingSites(7, car, location, { reference: ref })).rejects.toMatchObject({ code: 'invalid_nearby_location_reference' })
  expect(mocks.request).toHaveBeenCalledTimes(1)
})
it('rejects an invalid or mismatched reference before issuing a coordinate request', async () => {
  const { api, car, scope } = await setup(), ref = reference({ ...scope, userId: 'other' })
  mocks.request.mockResolvedValue(response({ sites: [site], meta: { source: 'amap' } }))
  await expect(api.matelinkApi.getNearbyChargingSites(7, car, { latitude: 30, longitude: 120 }, { reference: ref })).rejects.toMatchObject({ code: 'invalid_nearby_location_reference' })
  expect(mocks.request).toHaveBeenCalledTimes(1)
})
it('rejects reference provenance that expires during the provider request without storing a fresh result', async () => {
  let clock = Date.now(), finish!: (value: unknown) => void
  const clockSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
  try {
    const { api, car, scope, cache } = await setup(), ref = reference(scope)
    const location = (await import('../domain/map_coordinate')).mapCoordinate(ref.latitude, ref.longitude)!
    mocks.request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = api.matelinkApi.getNearbyChargingSites(7, car, location, { reference: ref })
    clock += 24 * 3600000
    finish(response({ sites: [site], meta: { source: 'amap' } }))
    await expect(pending).rejects.toMatchObject({ code: 'invalid_api_response' })
    expect(cache.readNearbyCache(storage, scope, 'network_error')).toBeNull()
  } finally { clockSpy.mockRestore() }
})
it.each([401, 403, 404])('never reopens reference station cache after access rejection %s', async status => {
  const { api, car, scope } = await setup(), ref = reference(scope)
  const location = (await import('../domain/map_coordinate')).mapCoordinate(ref.latitude, ref.longitude)!
  mocks.request.mockResolvedValueOnce(response({ sites: [site], meta: { source: 'amap' } }))
  await api.matelinkApi.getNearbyChargingSites(7, car, location, { reference: ref })
  mocks.request.mockResolvedValueOnce({ statusCode: status, data: { error: status === 404 ? 'vehicle_not_found' : 'unauthorized' }, header: {} })
  await expect(api.matelinkApi.getNearbyChargingSites(7, car, location, { reference: ref })).rejects.toBeDefined()
})
it.each([401, 403, 404].flatMap(status => ['upstream_unavailable', 'tesla_temporarily_unavailable', 'provider_not_configured'].map(code => ({ status, code }))))(
  'rejects HTTP $status with cache-eligible code $code instead of reopening stations', async ({ status, code }) => {
    const { api, car } = await setup()
    mocks.request.mockResolvedValueOnce(response({ sites: [site], meta: { source: 'fleet_api' } }))
    await api.matelinkApi.getNearbyChargingSites(7, car)
    mocks.request.mockResolvedValueOnce({ statusCode: status, data: { error: code }, header: {} })
    await expect(api.matelinkApi.getNearbyChargingSites(7, car)).rejects.toMatchObject({ status, code })
  },
)

it('requests latest first, preserves live fields and degrades only to matching historical stations on provider failure', async () => {
  const { api, car } = await setup()
  mocks.request.mockResolvedValueOnce(response({ sites: [site], meta: { source: 'fleet_api' } }))
  expect((await api.matelinkApi.getNearbyChargingSites(7, car)).sites[0].available_stalls).toBe(2)
  mocks.request.mockResolvedValueOnce({ statusCode: 503, data: { error: 'tesla_temporarily_unavailable' }, header: {} })
  const cached = await api.matelinkApi.getNearbyChargingSites(7, car)
  expect(cached.meta).toMatchObject({ source: 'cache', original_source: 'fleet_api', refresh_error: 'tesla_temporarily_unavailable' })
  expect(cached.sites[0]).toMatchObject({ name: '真实站点', available_stalls: null, distance_km: null, site_closed: null })
  expect(mocks.request).toHaveBeenCalledTimes(3)
})

it('a genuine fresh empty result replaces previous stations, while unsupported/no-source results cannot overwrite them', async () => {
  const { api, car, cache, scope } = await setup()
  mocks.request.mockResolvedValueOnce(response({ sites: [site], meta: { source: 'amap' } }))
  await api.matelinkApi.getNearbyChargingSites(7, car)
  for (const invalid of [{ sites: [], meta: { source: 'unsupported', reason: 'nearby_requires_fleet_or_amap_key' } }, { sites: [] }]) {
    mocks.request.mockResolvedValueOnce(response(invalid))
    expect((await api.matelinkApi.getNearbyChargingSites(7, car)).sites[0].name).toBe('真实站点')
  }
  mocks.request.mockResolvedValueOnce(response({ sites: [], meta: { source: 'fleet_api' } }))
  expect((await api.matelinkApi.getNearbyChargingSites(7, car)).sites).toEqual([])
  expect(cache.readNearbyCache(storage, scope, 'network_error')?.sites).toEqual([])
})

it('returns a truthful failure without a cache and never falls back on an account/vehicle access rejection', async () => {
  const { api, car } = await setup()
  mocks.request.mockRejectedValueOnce({ errMsg: 'synthetic network failure' })
  await expect(api.matelinkApi.getNearbyChargingSites(7, car)).rejects.toMatchObject({ code: 'network_error' })
  mocks.request.mockResolvedValueOnce(response({ sites: [site], meta: { source: 'fleet_api' } })); await api.matelinkApi.getNearbyChargingSites(7, car)
  mocks.request.mockResolvedValueOnce({ statusCode: 404, data: { error: 'vehicle_not_found' }, header: {} })
  await expect(api.matelinkApi.getNearbyChargingSites(7, car)).rejects.toMatchObject({ code: 'vehicle_not_found' })
})

it('does not save late responses after a vehicle gate or account identity changed', async () => {
  const { api, session, car, cache, scope } = await setup()
  for (const change of ['vehicle', 'account']) {
    let resolve!: (value: unknown) => void, current = true
    mocks.request.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    const pending = api.matelinkApi.getNearbyChargingSites(7, car, null, { isCurrent: () => current })
    if (change === 'vehicle') current = false
    else session.writeAppSession(storage, { apiOrigin: origin, userId: 'b', accessToken: 'synthetic-b', refreshToken: null, expiresAt: null, linkRequired: false })
    resolve(response({ sites: [site], meta: { source: 'fleet_api' } }))
    await expect(pending).rejects.toMatchObject({ code: 'session_changed' })
    expect(cache.readNearbyCache(storage, scope, 'network_error')).toBeNull()
  }
})

it('logout clears only this account nearby cache', async () => {
  const { api, car, cache, scope } = await setup()
  mocks.request.mockResolvedValueOnce(response({ sites: [site], meta: { source: 'fleet_api' } })); await api.matelinkApi.getNearbyChargingSites(7, car)
  const other = { ...scope, userId: 'b' }
  cache.writeNearbyCache({ ...storage, getStorageInfoSync: () => ({ keys: [...mocks.values.keys()] }) }, other, { sites: [site], meta: { source: 'amap' } })
  mocks.request.mockResolvedValueOnce(response({ status: 'ok' }))
  await api.matelinkApi.logout()
  expect(cache.readNearbyCache(storage, scope, 'network_error')).toBeNull()
  expect(cache.readNearbyCache(storage, other, 'network_error')).not.toBeNull()
})
it('logout removes the known owned historical-reference envelope too', async () => {
  const { api, car, scope, cache } = await setup(), ref = reference(scope)
  const location = (await import('../domain/map_coordinate')).mapCoordinate(ref.latitude, ref.longitude)!
  mocks.request.mockResolvedValueOnce(response({ sites: [site], meta: { source: 'amap' } }))
  await api.matelinkApi.getNearbyChargingSites(7, car, location, { reference: ref })
  expect((mocks.values.get(cache.nearbyCacheKey(scope)!) as { schema: number }).schema).toBe(2)
  mocks.request.mockResolvedValueOnce(response({ status: 'ok' }))
  await api.matelinkApi.logout()
  expect(mocks.values.has(cache.nearbyCacheKey(scope)!)).toBe(false)
})

it('does not repopulate the cleared cache when the same account logs in again during an old request', async () => {
  const { api, session, car, cache, scope } = await setup()
  let resolve!: (value: unknown) => void
  mocks.request.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  const pending = api.matelinkApi.getNearbyChargingSites(7, car)
  mocks.request.mockResolvedValueOnce(response({ status: 'ok' })); await api.matelinkApi.logout()
  session.writeAppSession(storage, { apiOrigin: origin, userId: 'a', accessToken: 'synthetic-new', refreshToken: null, expiresAt: null, linkRequired: false })
  resolve(response({ sites: [site], meta: { source: 'fleet_api' } }))
  await expect(pending).rejects.toMatchObject({ code: 'session_changed' })
  expect(cache.readNearbyCache(storage, scope, 'network_error')).toBeNull()
})

it('only clears nearby caches after a confirmed account deletion', async () => {
  const { api, car, cache, scope } = await setup()
  mocks.request.mockResolvedValueOnce(response({ sites: [site], meta: { source: 'fleet_api' } })); await api.matelinkApi.getNearbyChargingSites(7, car)
  mocks.request.mockResolvedValueOnce({ statusCode: 200, data: { status: 'pending' }, header: {} })
  await expect(api.matelinkApi.deleteAccount()).rejects.toMatchObject({ code: 'invalid_account_delete_response' })
  expect(cache.readNearbyCache(storage, scope, 'network_error')).not.toBeNull()
  mocks.request.mockResolvedValueOnce({ statusCode: 200, data: { status: 'deleted' }, header: {} })
  await api.matelinkApi.deleteAccount()
  expect(cache.readNearbyCache(storage, scope, 'network_error')).toBeNull()
})
