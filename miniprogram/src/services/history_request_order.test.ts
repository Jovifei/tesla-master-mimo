import { beforeEach, expect, it, vi } from 'vitest'

const platform = vi.hoisted(() => ({ values: new Map<string, unknown>(), request: vi.fn() }))
vi.mock('@tarojs/components', () => ({ Text: 'Text', View: 'View' }))
vi.mock('@tarojs/taro', () => ({ default: {
  request: platform.request,
  getStorageSync: (key: string) => platform.values.get(key),
  setStorageSync: (key: string, value: unknown) => platform.values.set(key, value),
  removeStorageSync: (key: string) => platform.values.delete(key),
  getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }),
} }))

const response = (data: unknown) => ({ statusCode: 200, data: { data }, header: {} })
const start = '2026-12-01T00:00:00Z', end = '2026-12-01T00:01:00Z'
const rawDrive = (valid: boolean) => ({ drive_id: 1, session_id: 's1', source: 'teslamate_archive',
  source_instance_id: 'a', source_vehicle_id: 'b', source_record_id: 'c', quality_state: 'observed',
  start_date: start, end_date: end, odometer_details: { odometer_distance: 2 },
  covered_net_energy: valid ? { value_kwh: 0.42, unit: 'kWh', method: 'drive_power_integral',
    measurement_point: 'drive_power', source: 'teslamate_archive', coverage_seconds: 42, coverage_ratio: 0.7,
    start_date: start, end_date: end } : { unit: 'invalid' } })

beforeEach(() => {
  vi.resetModules()
  vi.stubEnv('TARO_APP_API_BASE_URL', 'https://api.example.test')
  platform.values.clear()
  platform.request.mockReset()
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', accessToken: 'fixture',
    refreshToken: null, expiresAt: null, userId: 'account', linkRequired: false })
})

it('keeps a newer detail revocation through a late history write and accepts a subsequent valid request', async () => {
  const { matelinkApi } = await import('./api')
  const { analysisApi } = await import('./analysis_api')
  const { historyCacheKey, readHistoryCache, writeHistoryCache } = await import('./history_cache')
  platform.request.mockResolvedValueOnce(response({ cars: [{ car_id: 7, vehicle_uid: 'uid-a', model: 'Y' }] }))
  const [car] = await matelinkApi.getCars()
  let release!: (value: unknown) => void
  platform.request.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const pending = analysisApi.getHistory(car, 'drives')
  platform.request.mockResolvedValueOnce(response({ drive: rawDrive(false) }))
  const detail = await analysisApi.getDriveEvidence(car, '1')
  const storage = { getStorageSync: (key: string) => platform.values.get(key),
    setStorageSync: (key: string, value: unknown) => platform.values.set(key, JSON.parse(JSON.stringify(value))) }
  const key = historyCacheKey('drives', 'account', car.stableId, 'https://api.example.test')
  expect(detail.drive?.coveredEnergy).toBeNull()
  expect(writeHistoryCache(storage, key, [detail.drive!])).toBe(true)
  release(response({ drives: [rawDrive(true)], meta: { page: 1, show: 20, total_pages: 1 } }))
  const older = await pending
  expect(older.items[0].coveredEnergy?.energyKwh).toBe(0.42)
  expect(writeHistoryCache(storage, key, older.items)).toBe(true)
  expect(readHistoryCache<typeof older.items[number]>(storage, key)[0].coveredEnergy).toBeNull()
  platform.request.mockResolvedValueOnce(response({ drive: rawDrive(true) }))
  const newest = await matelinkApi.getDriveDetail(car.id, '1', car)
  expect(writeHistoryCache(storage, key, [newest!])).toBe(true)
  expect(readHistoryCache<typeof older.items[number]>(storage, key)[0].coveredEnergy?.energyKwh).toBe(0.42)
})

it('does not compare order across runtime restarts or invent a request during cache rewrites', async () => {
  const { normalizeDrive } = await import('./api')
  const { beginHistoryRequest } = await import('../domain/history_request_order')
  const { historyCacheKey, readHistoryCache, writeHistoryCache } = await import('./history_cache')
  const key = historyCacheKey('drives', 'account', 'vehicle', 'https://api.example.test')
  const storage = { getStorageSync: (name: string) => platform.values.get(name),
    setStorageSync: (name: string, value: unknown) => platform.values.set(name, JSON.parse(JSON.stringify(value))) }
  const old = { ...normalizeDrive(rawDrive(false))!, historyRequestOrder: beginHistoryRequest() }
  expect(writeHistoryCache(storage, key, [old])).toBe(true)
  const reopened = readHistoryCache<typeof old>(storage, key)
  expect(writeHistoryCache(storage, key, reopened)).toBe(true)
  expect(readHistoryCache<typeof old>(storage, key)[0].historyRequestOrder).toEqual(old.historyRequestOrder)
  vi.resetModules()
  const freshApi = await import('./api')
  const freshOrder = await import('../domain/history_request_order')
  const freshCache = await import('./history_cache')
  const fresh = { ...freshApi.normalizeDrive(rawDrive(true))!, historyRequestOrder: freshOrder.beginHistoryRequest() }
  expect(fresh.historyRequestOrder.runtime).not.toBe(old.historyRequestOrder.runtime)
  expect(freshCache.writeHistoryCache(storage, key, [fresh])).toBe(true)
  expect(freshCache.readHistoryCache<typeof fresh>(storage, key)[0].coveredEnergy?.energyKwh).toBe(0.42)
  for (const stale of [old, { ...old, historyRequestOrder: undefined }]) {
    expect(freshCache.writeHistoryCache(storage, key, [stale])).toBe(true)
    expect(freshCache.readHistoryCache<typeof fresh>(storage, key)[0].coveredEnergy?.energyKwh).toBe(0.42)
  }
})
