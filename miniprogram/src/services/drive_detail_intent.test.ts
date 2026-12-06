import { beforeEach, expect, it } from 'vitest'
import type { Drive } from './types'
import { consumeDriveDetail, currentDriveDetailIntent, matchesDriveDetailTarget, requestDriveDetail } from './drive_detail_intent'

const scope = { userId: 'owner-A', origin: 'https://api.example.test', stableVehicleId: 'car-A', sessionGeneration: 3 }
const target = { id: '5', sessionId: 'trip-5', source: 'telemetry_mqtt', sourceInstanceId: 'collector-A', sourceVehicleId: 'upstream-A',
  sourceRecordId: 'record-5', startDate: '2026-12-05T04:00:00.000000001Z', endDate: '2026-12-05T04:10:00Z',
  qualityState: 'observed', startAddress: 'private address', startLatitude: 30 } as Drive
const values = new Map<string, unknown>()
const storage = { getStorageSync: (key: string) => values.get(key), setStorageSync: (key: string, value: unknown) => values.set(key, value), removeStorageSync: (key: string) => values.delete(key) }
beforeEach(() => values.clear())

it('consumes one exact target once, without persisting addresses or coordinates', () => {
  expect(requestDriveDetail(storage, scope, target, 1000)).toBe(true)
  const intent = consumeDriveDetail(storage, scope, 1001)
  expect(intent).toMatchObject({ ...scope, at: 1000, drive: { id: '5', sourceInstanceId: 'collector-A' } })
  expect(JSON.stringify(intent)).not.toContain('private address')
  expect(JSON.stringify(intent)).not.toContain('startLatitude')
  expect(consumeDriveDetail(storage, scope, 1002)).toBeNull()
})
it('does not mutate storage or report a rejection on a normal visit without an intent', () => {
  expect(consumeDriveDetail({ getStorageSync: () => undefined, removeStorageSync: () => { throw Error('unavailable removal') } }, scope)).toBeNull()
})
it('clears an older target when a new request is invalid or cannot be written', () => {
  requestDriveDetail(storage, scope, target, 1000)
  expect(requestDriveDetail(storage, scope, { ...target, endDate: null }, 1001)).toBe(false)
  expect(values.size).toBe(0)
  requestDriveDetail(storage, scope, target, 1000)
  expect(requestDriveDetail({ ...storage, setStorageSync: () => { throw Error('quota') } }, scope, target, 1001)).toBe(false)
  expect(values.size).toBe(0)
})
it('permits a verified scoped record when both sides omit optional source instance IDs', () => {
  requestDriveDetail(storage, scope, { ...target, sourceInstanceId: null, sourceVehicleId: null, sourceRecordId: null }, 1000)
  const intent = consumeDriveDetail(storage, scope, 1001)
  if (!intent || intent === 'rejected') throw Error('expected intent')
  expect(matchesDriveDetailTarget(intent, { ...target, sourceInstanceId: undefined, sourceVehicleId: undefined, sourceRecordId: undefined })).toBe(true)
})
it.each([{ userId: 'owner-B' }, { origin: 'https://other.example.test' }, { sessionGeneration: 4 }])('rejects a changed session scope %j and clears the intent', patch => {
  requestDriveDetail(storage, scope, target, 1000)
  expect(consumeDriveDetail(storage, { ...scope, ...patch }, 1001)).toBe('rejected')
  expect(values.size).toBe(0)
})
it.each([999, 31_000])('rejects a future or expired hint at %i', now => {
  requestDriveDetail(storage, scope, target, 1000)
  expect(consumeDriveDetail(storage, scope, now)).toBe('rejected')
})
it('requires the receiving page to verify the same stable vehicle again', () => {
  requestDriveDetail(storage, scope, target, 1000)
  const intent = consumeDriveDetail(storage, scope, 1001)
  if (!intent || intent === 'rejected') throw Error('expected intent')
  expect(currentDriveDetailIntent(intent, scope, 1001)).toBe(true)
  expect(currentDriveDetailIntent(intent, { ...scope, stableVehicleId: 'car-B' }, 1001)).toBe(false)
})
it.each([{ id: '6' }, { sessionId: 'trip-6' }, { source: 'teslamate_archive' }, { sourceInstanceId: 'collector-B' },
  { sourceVehicleId: 'upstream-B' }, { sourceRecordId: 'record-6' }, { startDate: '2026-12-05T04:00:00.000000002Z' },
  { endDate: '2026-12-05T04:11:00Z' }, { qualityState: 'quarantined' }, { identityAmbiguous: true }])('rejects an approximate identity or time window %j', patch => {
  requestDriveDetail(storage, scope, target, 1000)
  const intent = consumeDriveDetail(storage, scope, 1001)
  if (!intent || intent === 'rejected') throw Error('expected intent')
  expect(matchesDriveDetailTarget(intent, { ...target, ...patch })).toBe(false)
})
it('compares timezone-equivalent instants without losing submillisecond precision', () => {
  requestDriveDetail(storage, scope, target, 1000)
  const intent = consumeDriveDetail(storage, scope, 1001)
  if (!intent || intent === 'rejected') throw Error('expected intent')
  expect(matchesDriveDetailTarget(intent, { ...target, startDate: '2026-12-05T12:00:00.000000001+08:00' })).toBe(true)
})
it.each([{ startDate: null }, { endDate: target.startDate }, { source: null }, { qualityState: 'quarantined' }])('does not replace an exact request with an invalid target %j', patch => {
  expect(requestDriveDetail(storage, scope, { ...target, ...patch }, 1000)).toBe(false)
  expect(values.size).toBe(0)
})
