import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Car } from './types'

const platform = vi.hoisted(() => ({ values: new Map<string, unknown>(), request: vi.fn() }))
vi.mock('@tarojs/taro', () => ({ default: { request: platform.request, getStorageSync: (key: string) => platform.values.get(key),
  setStorageSync: (key: string, value: unknown) => platform.values.set(key, value), removeStorageSync: (key: string) => platform.values.delete(key),
  getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) } }))
const car = { id: 7, stableId: 'uid.a', remoteVerified: true } as Car
const origin = 'https://api.example.test'
const sample = (at: string, value: number | null = 0, quality = 'observed') => ({ observed_at: at, soc_percent: value, source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality, origin: 'telemetry_observation', precision: 'reported_percent' })
const payload = (days: 7 | 30 = 7) => ({ car_id: 7, samples: [sample('2026-11-01T00:00:00Z')], meta: { days, unit: 'percent', aggregation: 'last_observation_per_utc_hour',
  window_start: days === 7 ? '2026-11-01T00:00:00Z' : '2026-10-09T00:00:00Z', window_end: '2026-11-08T00:00:00Z', conflict_hours: 0, partial: false } })
const makeStorage = () => { const values = new Map<string, unknown>(); return { values, getStorageSync: (key: string) => values.get(key),
  setStorageSync: (key: string, value: unknown) => { values.set(key, value) }, removeStorageSync: (key: string) => { values.delete(key) },
  getStorageInfoSync: () => ({ keys: [...values.keys()] }) } }
beforeEach(() => { vi.resetModules(); vi.stubEnv('TARO_APP_MOCK_FIXTURE', 'false'); vi.stubEnv('TARO_APP_API_BASE_URL', origin); platform.values.clear(); platform.request.mockReset() })
afterEach(() => vi.unstubAllEnvs())

it('retains observed zero and excludes conflicted hours without inventing zero', async () => {
  const { decodeSocHistory, observationSocTrend } = await import('./soc_history')
  const raw = payload(); raw.samples.push(sample('2026-11-01T01:00:00Z', null, 'conflict'),
    sample('2026-11-01T02:00:00Z', 20), { ...sample('2026-11-01T03:00:00Z', 21), source: 'unknown', time_basis: 'unknown' })
  raw.meta.conflict_hours = 1; raw.meta.partial = true
  const decoded = decodeSocHistory({ ...raw, meta: { ...raw.meta, rejected_charge_points: 2, rejected_charge_sessions: 1 } }, 7, 7)
  const result = observationSocTrend(decoded)
  expect(result.points.map(point => point.soc)).toEqual([0, 20]); expect(result.latestSoc).toBe(20)
  expect(decoded.meta).toMatchObject({ conflict_hours: 1, partial: true, rejected_charge_points: 2, rejected_charge_sessions: 1 })
  expect(decoded.samples[1]).toMatchObject({ quality: 'conflict', soc_percent: null })
  expect(decoded.samples[3]).toMatchObject({ source: 'unknown', time_basis: 'unknown' })
})

it('rejects invalid dates, bounds, identity, units, sources, duplicate hours and conflict values', async () => {
  const { decodeSocHistory } = await import('./soc_history')
  const cases = [
    { ...payload(), car_id: 8 }, { ...payload(), meta: { ...payload().meta, unit: 'kWh' } },
    { ...payload(), samples: [sample('2026-02-30T00:00:00Z')] },
    { ...payload(), meta: { ...payload().meta, window_start: '2026-11-01T00:00:00.000000001Z', window_end: '2026-11-08T00:00:00.000000001Z' } },
    { ...payload(), samples: [{ ...sample('2026-11-01T00:00:00Z'), source: 'fake' }] },
    { ...payload(), samples: [{ ...sample('2026-11-01T00:00:00Z'), time_basis: 'other' }] },
    { ...payload(), samples: [{ ...sample('2026-11-01T00:00:00Z'), origin: 'other' }] },
    { ...payload(), samples: [{ ...sample('2026-11-01T00:00:00Z'), origin: 'charge_session_point', precision: 'reported_percent' }] },
    { ...payload(), samples: [sample('2026-11-01T00:00:00Z'), sample('2026-11-01T00:59:59Z')] },
    { ...payload(), samples: [sample('2026-11-01T00:00:00Z', 0, 'conflict')], meta: { ...payload().meta, conflict_hours: 1 } },
    { ...payload(), samples: [sample('2026-11-01T00:00:00Z', 101)] },
    { ...payload(), meta: { ...payload().meta, window_end: '2026-11-08T00:00:00.000000001Z' } },
  ]
  for (const input of cases) expect(() => decodeSocHistory(input, 7, 7)).toThrow()
  expect(() => decodeSocHistory({ ...payload(), meta: { ...payload().meta, days: 31, window_start: '2026-10-08T00:00:00Z' } }, 7, 31 as 7)).toThrow()
})

it('retains source precision for collector, rounded charge history and mixed conflicts', async () => {
  const { decodeSocHistory, writeSocHistory, readSocHistory } = await import('./soc_history')
  const raw = payload()
  raw.samples = [sample('2026-11-01T00:00:00Z', 34.2),
    { ...sample('2026-11-01T01:00:00Z', 35), origin: 'charge_session_point', precision: 'rounded_percent' },
    { ...sample('2026-11-01T02:00:00Z', null, 'conflict'), origin: 'telemetry_and_charge_session', precision: 'mixed' }]
  raw.meta.conflict_hours = 1
  const decoded = decodeSocHistory(raw, 7, 7), storage = makeStorage()
  expect(decoded.samples.map(point => [point.origin, point.precision])).toEqual([
    ['telemetry_observation', 'reported_percent'], ['charge_session_point', 'rounded_percent'], ['telemetry_and_charge_session', 'mixed']])
  expect(writeSocHistory(storage, car, 'a', origin, decoded)).toBe(true)
  expect(readSocHistory(storage, car, 'a', origin, 7)?.samples).toEqual(decoded.samples)
})

it('accepts at most the 721 hourly buckets in a 30-day inclusive window', async () => {
  const { decodeSocHistory } = await import('./soc_history')
  const raw = payload(30), start = Date.parse(raw.meta.window_start)
  raw.samples = Array.from({ length: 721 }, (_, index) => sample(new Date(start + index * 3600000).toISOString()))
  expect(decodeSocHistory(raw, 7, 30).samples).toHaveLength(721)
  raw.samples.push(sample(raw.meta.window_end))
  expect(() => decodeSocHistory(raw, 7, 30)).toThrow()
})

it('isolates owner, vehicle, origin and 7/30 days; failed writes preserve the old cache', async () => {
  const { decodeSocHistory, writeSocHistory, readSocHistory } = await import('./soc_history')
  const storage = makeStorage(), week = decodeSocHistory(payload(), 7, 7), month = decodeSocHistory(payload(30), 7, 30)
  expect(writeSocHistory(storage, car, 'a.b', origin, week)).toBe(true)
  expect(writeSocHistory(storage, car, 'a.b', origin, month)).toBe(true)
  expect(readSocHistory(storage, car, 'a.b', origin, 7)).toEqual(week)
  expect(readSocHistory(storage, car, 'a.b', origin, 30)).toEqual(month)
  expect(readSocHistory(storage, car, 'a', origin, 7)).toBeNull()
  expect(readSocHistory(storage, { ...car, stableId: 'uid' }, 'a.b', origin, 7)).toBeNull()
  expect(readSocHistory(storage, car, 'a.b', 'https://other.test', 7)).toBeNull()
  expect(writeSocHistory({ ...storage, getStorageInfoSync: undefined }, car, 'a.b', origin, week)).toBe(false)
  expect(readSocHistory(storage, car, 'a.b', origin, 7)).toEqual(week)
})

it('does not overwrite valid history when storage refuses or budget is exhausted', async () => {
  const { decodeSocHistory, writeSocHistory, readSocHistory } = await import('./soc_history')
  const storage = makeStorage(), week = decodeSocHistory(payload(), 7, 7)
  expect(writeSocHistory(storage, car, 'a', origin, week)).toBe(true)
  const changed = decodeSocHistory({ ...payload(), samples: [sample('2026-11-01T01:00:00Z', 50)] }, 7, 7)
  expect(writeSocHistory({ ...storage, setStorageSync: () => { throw new Error('full') } }, car, 'a', origin, changed)).toBe(false)
  expect(readSocHistory(storage, car, 'a', origin, 7)).toEqual(week)
  storage.values.set('matelink.other.cache', 'x'.repeat(800 * 1024))
  expect(writeSocHistory(storage, car, 'new-owner', origin, changed)).toBe(false)
  expect(readSocHistory(storage, car, 'a', origin, 7)).toEqual(week)
})

it('removes only the known SOC cache for the requested account, retaining others and future schemas', async () => {
  const { decodeSocHistory, writeSocHistory } = await import('./soc_history')
  const { clearSocHistoryCachesForAccount } = await import('./account_cache_cleanup')
  const storage = makeStorage(), data = decodeSocHistory(payload(), 7, 7)
  expect(writeSocHistory(storage, car, 'a.b', origin, data)).toBe(true)
  expect(writeSocHistory(storage, car, 'a', origin, data)).toBe(true)
  const [owned] = [...storage.values.keys()].filter(key => key.includes('.a%2Eb.'))
  const future = `${owned}.future`; storage.values.set(future, { schema: 9, scope: future })
  clearSocHistoryCachesForAccount(storage, 'a.b', origin)
  expect(storage.values.has(owned)).toBe(false); expect(storage.values.has(future)).toBe(true)
  expect(storage.values.size).toBe(2)
})

it('never writes or reads real cache in synthetic mode', async () => {
  vi.stubEnv('TARO_APP_MOCK_FIXTURE', 'true')
  const { decodeSocHistory, writeSocHistory, readSocHistory } = await import('./soc_history')
  const storage = makeStorage(), data = decodeSocHistory(payload(), 7, 7)
  expect(writeSocHistory(storage, car, 'a', origin, data)).toBe(false)
  expect(readSocHistory(storage, car, 'a', origin, 7)).toBeNull()
})

it('requests the scoped endpoint and rejects an old account response', async () => {
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: origin, accessToken: 'fixture-a', userId: 'a', refreshToken: null, expiresAt: null, linkRequired: false })
  const { matelinkApi } = await import('./api'), { requestSocHistory } = await import('./soc_history')
  await expect(requestSocHistory({ ...car, remoteVerified: undefined }, 7)).rejects.toMatchObject({ code: 'vehicle_not_found' })
  expect(platform.request).not.toHaveBeenCalled()
  platform.request.mockResolvedValueOnce({ statusCode: 200, header: {}, data: { data: { cars: [{ car_id: 7, vehicle_uid: 'uid.a' }] } } })
  const [verifiedCar] = await matelinkApi.getCars()
  platform.request.mockResolvedValueOnce({ statusCode: 200, header: {}, data: { data: payload() } })
  await expect(requestSocHistory(verifiedCar, 7)).resolves.toMatchObject({ car_id: 7 })
  expect(platform.request.mock.calls[1][0].url).toBe(`${origin}/api/v1/cars/7/soc-history?days=7`)
  let release!: (result: unknown) => void
  platform.request.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const pending = requestSocHistory(verifiedCar, 7)
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: origin, accessToken: 'fixture-b', userId: 'b', refreshToken: null, expiresAt: null, linkRequired: false })
  release({ statusCode: 200, header: {}, data: { data: payload() } })
  await expect(pending).rejects.toMatchObject({ code: 'session_changed' })
})

it('logout removes only the departing account SOC cache', async () => {
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: origin, accessToken: 'fixture-a', userId: 'a.b', refreshToken: null, expiresAt: null, linkRequired: false })
  const { matelinkApi } = await import('./api'), { decodeSocHistory, writeSocHistory, readSocHistory } = await import('./soc_history')
  const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) },
    removeStorageSync: (key: string) => { platform.values.delete(key) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
  const data = decodeSocHistory(payload(), 7, 7)
  expect(writeSocHistory(storage, car, 'a.b', origin, data)).toBe(true)
  expect(writeSocHistory(storage, car, 'a', origin, data)).toBe(true)
  platform.request.mockResolvedValueOnce({ statusCode: 200, header: {}, data: { status: 'logged_out' } })
  await matelinkApi.logout()
  expect(readSocHistory(storage, car, 'a.b', origin, 7)).toBeNull()
  expect(readSocHistory(storage, car, 'a', origin, 7)).toEqual(data)
})

it('confirmed account deletion removes the owned SOC cache but leaves other users intact', async () => {
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: origin, accessToken: 'fixture-a', userId: 'a.b', refreshToken: null, expiresAt: null, linkRequired: false })
  const { matelinkApi } = await import('./api'), { decodeSocHistory, writeSocHistory, readSocHistory } = await import('./soc_history')
  const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) },
    removeStorageSync: (key: string) => { platform.values.delete(key) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
  const data = decodeSocHistory(payload(), 7, 7)
  expect(writeSocHistory(storage, car, 'a.b', origin, data)).toBe(true)
  expect(writeSocHistory(storage, car, 'a', origin, data)).toBe(true)
  platform.request.mockResolvedValueOnce({ statusCode: 200, header: {}, data: { status: 'deleted' } })
  await matelinkApi.deleteAccount()
  expect(readSocHistory(storage, car, 'a.b', origin, 7)).toBeNull()
  expect(readSocHistory(storage, car, 'a', origin, 7)).toEqual(data)
})
