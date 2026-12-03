import { ApiError, assertVehicle, requestJson } from './api'
import { compareEnergyInstants } from '../domain/drive_energy'
import { canStoreCache } from './cache_budget'
import { MOCK_FIXTURE_ENABLED } from './mock_fixture'
import type { Car } from './types'
import type { WechatStorage } from './session'

type Row = Record<string, unknown>
const row = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {}
import { observationUnits as units, type ObservationField, type LastObservation, type LastObservations } from '../domain/last_observations'
export type { ObservationField, LastObservation, LastObservations } from '../domain/last_observations'
const limits: Partial<Record<ObservationField, [number, number]>> = { battery_level: [0, 100], estimated_range_km: [0, 2000], rated_range_km: [0, 2000], odometer_km: [0, 10000000], inside_temp_c: [-60, 80], outside_temp_c: [-60, 80], tpms_pressure_fl: [0, 10], tpms_pressure_fr: [0, 10], tpms_pressure_rl: [0, 10], tpms_pressure_rr: [0, 10] }
const finite = (v: unknown, a: number, b: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= a && v <= b
export function decodeLastObservations(input: unknown, carId: number): LastObservations {
  const data = row(input), raw = row(data.fields)
  if (data.car_id !== carId || !Number.isSafeInteger(carId) || carId <= 0 || !data.fields || typeof data.fields !== 'object' || Array.isArray(data.fields)) throw new ApiError('最近观测响应未通过校验', { code: 'invalid_last_observations' })
  const fields: LastObservations['fields'] = {}
  for (const key of Object.keys(units) as ObservationField[]) {
    const item = row(raw[key]), at = item.observed_at
    if (item.unit !== units[key] || item.source !== 'telemetry_mqtt' || item.time_basis !== 'collector_received_at' || item.quality !== 'last_observed' || typeof at !== 'string' || !at.endsWith('Z') || compareEnergyInstants(at, at) !== 0 || Date.parse(at) > Date.now()) continue
    let value: LastObservation['value']
    if (key === 'location') { const loc = row(item.value); if (!finite(loc.latitude, -90, 90) || !finite(loc.longitude, -180, 180) || (loc.latitude === 0 && loc.longitude === 0)) continue; value = { latitude: loc.latitude, longitude: loc.longitude } }
    else { const range = limits[key]!; if (!finite(item.value, range[0], range[1])) continue; value = item.value }
    fields[key] = { value, unit: units[key], observed_at: at, source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality: 'last_observed' }
  }
  return { car_id: carId, fields }
}
export async function requestLastObservations(car: Car): Promise<LastObservations> {
  if (car.remoteVerified !== true) throw new ApiError('车辆身份尚未验证', { code: 'vehicle_not_found' })
  assertVehicle(null, car.id, car)
  const response = await requestJson<Row>(`/api/v1/cars/${car.id}/last-observations`), data = row(response.data ?? response)
  assertVehicle(data, car.id, car)
  return decodeLastObservations(data, car.id)
}
// Cache-only conflict clocks are not accepted from the remote API.
function decodeCachedObservations(input: unknown, carId: number): LastObservations {
  const data = row(input), parsed = decodeLastObservations(data, carId)
  if (!Object.prototype.hasOwnProperty.call(data, 'conflicts')) return parsed
  if (!data.conflicts || typeof data.conflicts !== 'object' || Array.isArray(data.conflicts)) throw new ApiError('观测冲突记录未通过校验', { code: 'invalid_last_observations' })
  const raw = row(data.conflicts), conflicts: NonNullable<LastObservations['conflicts']> = {}
  const keys = Object.keys(raw)
  if (keys.length > Object.keys(units).length) throw new ApiError('观测冲突记录过多', { code: 'invalid_last_observations' })
  for (const name of keys) {
    if (!Object.prototype.hasOwnProperty.call(units, name)) throw new ApiError('观测冲突字段无效', { code: 'invalid_last_observations' })
    const key = name as ObservationField, at = raw[key]
    if (typeof at !== 'string' || !at.endsWith('Z') || compareEnergyInstants(at, at) !== 0 || Date.parse(at) > Date.now() || Object.prototype.hasOwnProperty.call(row(data.fields), key)) throw new ApiError('观测冲突时间无效', { code: 'invalid_last_observations' })
    conflicts[key] = at
  }
  return keys.length ? { ...parsed, conflicts } : parsed
}
export function mergeLastObservations(old: LastObservations | null, next: LastObservations): LastObservations {
  if (!old || old.car_id !== next.car_id) return next
  const fields = { ...old.fields }, conflicts = { ...old.conflicts }
  for (const key of Object.keys(next.fields) as ObservationField[]) {
    const candidate = next.fields[key]!, conflictAt = conflicts[key]
    if (conflictAt) {
      const order = compareEnergyInstants(candidate.observed_at, conflictAt)
      if (order == null || order <= 0) continue
      delete conflicts[key]
    }
    const prior = fields[key], order = prior ? compareEnergyInstants(candidate.observed_at, prior.observed_at) : 1
    if (!prior || (order != null && order > 0)) fields[key] = candidate
    else if (order === 0 && JSON.stringify(candidate.value) !== JSON.stringify(prior.value)) { delete fields[key]; conflicts[key] = candidate.observed_at }
  }
  return Object.keys(conflicts).length ? { car_id: next.car_id, fields, conflicts } : { car_id: next.car_id, fields }
}
const encode = (value: string) => encodeURIComponent(value).replace(/\./g, '%2E')
export function lastObservationsKey(user: string, uid: string, origin: string) { return `matelink.last-observations.${MOCK_FIXTURE_ENABLED ? 'mock-fixture.' : ''}v1.${encode(origin)}.${encode(user)}.${encode(uid)}` }
export function readLastObservations(storage: Pick<WechatStorage, 'getStorageSync'>, car: Car, user: string, origin: string): LastObservations | null {
  if (!user.trim() || !car.stableId.trim() || !/^https:\/\/[a-z0-9.-]+(?::443)?$/i.test(origin)) return null
  try { const key = lastObservationsKey(user, car.stableId, origin), saved = row(storage.getStorageSync(key)); return saved.schema === 1 && saved.scope === key ? decodeCachedObservations(saved.history, car.id) : null } catch { return null }
}
export function writeLastObservations(storage: WechatStorage, car: Car, user: string, origin: string, history: LastObservations): boolean {
  if (!user.trim() || !car.stableId.trim() || !/^https:\/\/[a-z0-9.-]+(?::443)?$/i.test(origin)) return false
  try { const key = lastObservationsKey(user, car.stableId, origin), value = { schema: 1, scope: key, history: decodeCachedObservations(history, car.id) }; if (!canStoreCache(storage, key, value)) return false; storage.setStorageSync(key, value); return true } catch { return false }
}
