import { ApiError, assertVehicle, requestJson } from './api'
import { compareEnergyInstants } from '../domain/drive_energy'
import type { SocDailyTrendResult } from '../domain/soc_daily_trend'
import type { Car } from './types'
import type { WechatStorage } from './session'
import { canStoreCache } from './cache_budget'
import { MOCK_FIXTURE_ENABLED } from './mock_fixture'

type Row = Record<string, unknown>
const row = (value: unknown): Row => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
const integer = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const instant = (value: unknown): value is string => typeof value === 'string' && /Z$/.test(value) && compareEnergyInstants(value, value) === 0
const nanos = (value: string) => (/\.(\d{1,9})Z$/.exec(value)?.[1] ?? '').padEnd(9, '0')
const invalid = () => new ApiError('电量历史响应未通过校验', { code: 'invalid_soc_history' })

export type SocHistory = {
  car_id: number
  samples: { observed_at: string; soc_percent: number | null; source: string; time_basis: string; quality: 'observed' | 'conflict';
    origin: 'telemetry_observation' | 'charge_session_point' | 'telemetry_and_charge_session'; precision: 'reported_percent' | 'rounded_percent' | 'mixed' }[]
  meta: { days: 7 | 30; window_start: string; window_end: string; conflict_hours: number; partial: boolean; rejected_charge_points: number; rejected_charge_sessions: number }
}

/** Treat bad units, ownership and time windows as failures rather than empty history. */
export function decodeSocHistory(input: unknown, carID: number, days: 7 | 30): SocHistory {
  const data = row(input), meta = row(data.meta)
  if ((days !== 7 && days !== 30) || data.car_id !== carID || meta.days !== days || meta.unit !== 'percent' || meta.aggregation !== 'last_observation_per_utc_hour' ||
    !instant(meta.window_start) || !instant(meta.window_end) ||
    Date.parse(meta.window_end) - Date.parse(meta.window_start) !== days * 86400000 ||
    nanos(meta.window_start) !== nanos(meta.window_end) ||
    !integer(meta.conflict_hours) || !Array.isArray(data.samples) || data.samples.length > days * 24 + 1) throw invalid()
  const hours = new Set<number>()
  let previous = -Infinity, conflicts = 0
  const samples = data.samples.map(value => {
    const sample = row(value), time = instant(sample.observed_at) ? Date.parse(sample.observed_at) : NaN
    const conflict = sample.quality === 'conflict'
    const sourceOK = typeof sample.source === 'string' && ['telemetry_mqtt', 'unknown', 'multiple', ...(MOCK_FIXTURE_ENABLED ? ['mock_fixture'] : [])].includes(sample.source)
    const basisOK = typeof sample.time_basis === 'string' && ['collector_received_at', 'unknown', 'multiple', ...(MOCK_FIXTURE_ENABLED ? ['synthetic'] : [])].includes(sample.time_basis)
    const provenanceOK = sample.origin === 'telemetry_observation' ? sample.precision === 'reported_percent' :
      sample.origin === 'charge_session_point' ? sample.precision === 'rounded_percent' :
        sample.origin === 'telemetry_and_charge_session' && (conflict ? sample.precision === 'mixed' : sample.precision === 'reported_percent')
    if (!Number.isFinite(time) || time <= previous || (compareEnergyInstants(sample.observed_at, meta.window_start) ?? -1) < 0 || (compareEnergyInstants(sample.observed_at, meta.window_end) ?? 1) > 0 ||
      hours.has(Math.floor(time / 3600000)) || !sourceOK || !basisOK || !provenanceOK || (!conflict && sample.quality !== 'observed') ||
      (conflict ? sample.soc_percent !== null : typeof sample.soc_percent !== 'number' || !Number.isFinite(sample.soc_percent) || sample.soc_percent < 0 || sample.soc_percent > 100)) throw invalid()
    previous = time; hours.add(Math.floor(time / 3600000)); if (conflict) conflicts++
    return { observed_at: sample.observed_at as string, soc_percent: sample.soc_percent as number | null,
      source: sample.source as string, time_basis: sample.time_basis as string, quality: sample.quality as 'observed' | 'conflict',
      origin: sample.origin as SocHistory['samples'][number]['origin'], precision: sample.precision as SocHistory['samples'][number]['precision'] }
  })
  if (conflicts !== meta.conflict_hours || (meta.partial !== undefined && typeof meta.partial !== 'boolean') ||
    (meta.rejected_charge_points !== undefined && !integer(meta.rejected_charge_points)) ||
    (meta.rejected_charge_sessions !== undefined && !integer(meta.rejected_charge_sessions))) throw invalid()
  return { car_id: carID, samples, meta: { days, window_start: meta.window_start as string, window_end: meta.window_end as string,
    conflict_hours: conflicts, partial: meta.partial === true, rejected_charge_points: Number(meta.rejected_charge_points ?? 0), rejected_charge_sessions: Number(meta.rejected_charge_sessions ?? 0) } }
}

export async function requestSocHistory(car: Car, days: 7 | 30): Promise<SocHistory> {
  if (car.remoteVerified !== true) throw new ApiError('车辆身份尚未验证', { code: 'vehicle_not_found' })
  assertVehicle(null, car.id, car)
  const response = await requestJson<Row>(`/api/v1/cars/${car.id}/soc-history?days=${days}`)
  const data = row(response.data ?? response)
  assertVehicle(data, car.id, car)
  return decodeSocHistory(data, car.id, days)
}

const encode = (value: string) => encodeURIComponent(value).replace(/\./g, '%2E')
function cacheKey(user: string, uid: string, origin: string, days: 7 | 30): string {
  return `matelink.soc-history.${MOCK_FIXTURE_ENABLED ? 'mock-fixture.' : ''}v1.${encode(origin)}.${encode(user)}.${encode(uid)}.${days}`
}
export function readSocHistory(storage: Pick<WechatStorage, 'getStorageSync'>, car: Car, user: string, origin: string, days: 7 | 30): SocHistory | null {
  if (!user.trim() || !car.stableId.trim() || !origin.startsWith('https://')) return null
  try {
    const key = cacheKey(user, car.stableId, origin, days), saved = row(storage.getStorageSync(key))
    return saved.schema === 1 && saved.scope === key ? decodeSocHistory(saved.history, car.id, days) : null
  } catch { return null }
}
export function writeSocHistory(storage: WechatStorage, car: Car, user: string, origin: string, history: SocHistory): boolean {
  if (!user.trim() || !car.stableId.trim() || !origin.startsWith('https://')) return false
  try {
    const value = decodeSocHistory({ ...history, meta: { ...history.meta, unit: 'percent', aggregation: 'last_observation_per_utc_hour' } }, car.id, history.meta.days)
    const key = cacheKey(user, car.stableId, origin, history.meta.days)
    const saved = { schema: 1, scope: key, history: { ...value, meta: { ...value.meta, unit: 'percent', aggregation: 'last_observation_per_utc_hour' } } }
    if (!canStoreCache(storage, key, saved)) return false
    storage.setStorageSync(key, saved); return true
  } catch { return false }
}

export function observationSocTrend(history: SocHistory): SocDailyTrendResult {
  const points = history.samples.flatMap(sample => sample.quality === 'observed' && sample.soc_percent !== null &&
    (sample.source === 'telemetry_mqtt' && sample.time_basis === 'collector_received_at' || MOCK_FIXTURE_ENABLED && sample.source === 'mock_fixture' && sample.time_basis === 'synthetic')
    ? [{ date: sample.observed_at, day: sample.observed_at.slice(0, 10), soc: sample.soc_percent }] : [])
  return { points, drivesInWindow: 0, resolution: 'hour', change: points.length > 1 ? points[points.length - 1]!.soc - points[0]!.soc : null,
    latestSoc: points.length ? points[points.length - 1]!.soc : null, unavailableReason: points.length ? null : 'no_qualified_soc_samples' }
}
