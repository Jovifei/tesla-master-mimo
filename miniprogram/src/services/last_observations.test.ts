import { expect, it, vi } from 'vitest'
vi.mock('@tarojs/taro', () => ({ default: {} }))
import { decodeLastObservations, mergeLastObservations, readLastObservations, writeLastObservations } from './last_observations'
import { clearLastObservationCachesForAccount } from './account_cache_cleanup'
import type { Car } from './types'
const car = { id: 7, stableId: 'uid.a', remoteVerified: true } as Car
const origin = 'https://api.example.test'
const observation = (value: unknown, unit: string, observed_at = '2026-11-01T00:00:00Z') => ({ value, unit, observed_at, source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality: 'last_observed' })
const storage = () => { const values = new Map<string, unknown>(); return { values, getStorageSync: (key: string) => values.get(key), setStorageSync: (key: string, value: unknown) => { values.set(key, value) }, removeStorageSync: (key: string) => values.delete(key), getStorageInfoSync: () => ({ keys: [...values.keys()] }) } }
it('keeps only scoped, validated per-field evidence including genuine zero', () => {
 const valid = { car_id: 7, fields: { battery_level: observation(0, '%'), location: observation({ latitude: 30, longitude: 120 }, 'WGS84'), pack_current: observation(1, 'A') } }
 const result = decodeLastObservations(valid, 7)
 expect(result.fields.battery_level?.value).toBe(0); expect(result.fields.location?.value).toEqual({ latitude: 30, longitude: 120 }); expect(result.fields).not.toHaveProperty('pack_current')
 expect(() => decodeLastObservations({ ...valid, car_id: 8 }, 7)).toThrow()
 expect(decodeLastObservations({ car_id: 7, fields: { battery_level: observation(42, 'km') } }, 7).fields).toEqual({})
 expect(decodeLastObservations({ car_id: 7, fields: { battery_level: { ...observation(42, '%'), source: 'fake' } } }, 7).fields).toEqual({})
})
it('merges newer independent observations, preserves prior values on empty response or write failure, and cleans only the matching account', () => {
 const a = storage(), previous = decodeLastObservations({ car_id: 7, fields: { battery_level: observation(42, '%') } }, 7)
 const later = decodeLastObservations({ car_id: 7, fields: { battery_level: observation(0, '%', '2026-11-02T00:00:00Z') } }, 7)
 expect(mergeLastObservations(previous, decodeLastObservations({ car_id: 7, fields: {} }, 7)).fields.battery_level?.value).toBe(42)
 expect(writeLastObservations(a, car, 'a', origin, previous)).toBe(true)
 expect(writeLastObservations(a, car, 'b', origin, later)).toBe(true)
 expect(writeLastObservations({ ...a, setStorageSync: () => { throw Error('quota') } }, car, 'a', origin, later)).toBe(false)
 expect(readLastObservations(a, car, 'a', origin)?.fields.battery_level?.value).toBe(42)
 clearLastObservationCachesForAccount(a, 'a', origin)
 expect(readLastObservations(a, car, 'a', origin)).toBeNull(); expect(readLastObservations(a, car, 'b', origin)?.fields.battery_level?.value).toBe(0)
})


it('rejects future observations and avoids choosing conflicting values at one timestamp', () => {
  const at = '2026-11-01T00:00:00Z'
  const a = decodeLastObservations({ car_id: 7, fields: { battery_level: observation(42, '%', at) } }, 7)
  const b = decodeLastObservations({ car_id: 7, fields: { battery_level: observation(44, '%', at) } }, 7)
  expect(mergeLastObservations(a, b).fields.battery_level).toBeUndefined()
  expect(decodeLastObservations({ car_id: 7, fields: { battery_level: observation(44, '%', '2999-01-01T00:00:00Z') } }, 7).fields).toEqual({})
})


it('persists same-instant conflicts across reopen and resolves only with a newer valid observation', () => {
  const s = storage(), at = '2026-11-01T00:00:00Z', newer = '2026-11-02T00:00:00Z'
  const decode = (value: number, time: string) => decodeLastObservations({ car_id: 7, fields: { battery_level: observation(value, '%', time) } }, 7)
  let history = mergeLastObservations(decode(42, at), decode(44, at))
  expect(history.fields.battery_level).toBeUndefined()
  expect(writeLastObservations(s, car, 'a', origin, history)).toBe(true)
  history = readLastObservations(s, car, 'a', origin)!
  history = mergeLastObservations(history, decode(44, at))
  expect(history.fields.battery_level).toBeUndefined()
  history = mergeLastObservations(history, decode(20, '2026-10-31T00:00:00Z'))
  expect(history.fields.battery_level).toBeUndefined()
  expect(writeLastObservations(s, car, 'a', origin, history)).toBe(true)
  history = mergeLastObservations(readLastObservations(s, car, 'a', origin), decode(0, newer))
  expect(history.fields.battery_level?.value).toBe(0)
  expect(writeLastObservations(s, car, 'a', origin, history)).toBe(true)
  expect(readLastObservations(s, car, 'a', origin)?.fields.battery_level?.value).toBe(0)
})

it('rejects untrusted or malformed conflict metadata without promoting it as a provider observation', () => {
  const fromProvider = decodeLastObservations({ car_id: 7, fields: { battery_level: observation(4, '%') }, conflicts: { battery_level: '2026-11-01T00:00:00Z' } }, 7)
  expect(fromProvider.conflicts).toBeUndefined()
  const s = storage(); expect(writeLastObservations(s, car, 'a', origin, fromProvider)).toBe(true)
  const [key] = s.values.keys(); const envelope = s.values.get(key) as { history: { conflicts?: unknown } }
  envelope.history.conflicts = { made_up: '2026-11-01T00:00:00Z' }
  expect(readLastObservations(s, car, 'a', origin)).toBeNull()
})


it('rejects invalid cached conflict clocks and never overwrites the previous cache on failed writes', () => {
  const s = storage(), value = decodeLastObservations({ car_id: 7, fields: { battery_level: observation(42, '%') } }, 7)
  expect(writeLastObservations(s, car, 'a', origin, value)).toBe(true)
  const conflicting = mergeLastObservations(value, decodeLastObservations({ car_id: 7, fields: { battery_level: observation(43, '%') } }, 7))
  expect(writeLastObservations({ ...s, setStorageSync: () => { throw Error('quota') } }, car, 'a', origin, conflicting)).toBe(false)
  expect(readLastObservations(s, car, 'a', origin)?.fields.battery_level?.value).toBe(42)
  expect(writeLastObservations(s, car, 'a', origin, { ...value, conflicts: { battery_level: '2026-11-01T00:00:00Z' } })).toBe(false)
  expect(writeLastObservations(s, car, 'a', origin, { car_id: 7, fields: {}, conflicts: { battery_level: '2999-01-01T00:00:00Z' } })).toBe(false)
  expect(readLastObservations(s, car, 'a', origin)?.fields.battery_level?.value).toBe(42)
})
