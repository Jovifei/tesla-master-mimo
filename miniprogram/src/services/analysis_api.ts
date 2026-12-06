import Taro from '@tarojs/taro'
import { ApiError, assertVehicle, getApiOrigin, getApiSessionGeneration, matelinkApi, normalizeCharge, normalizeDrive, requestJson } from './api'
import { readAppSession } from './session'
import { collectHistoryInterval } from '../domain/history_controller'
import { compareEnergyInstants, energyInstantKey, energySecondsBetween, sameEnergyInstant } from '../domain/drive_energy'
import { beginHistoryRequest } from '../domain/history_request_order'
import type { Car, Charge, Drive, RawCharge, RawDrive } from './types'
import type { AnalysisHistory, AnalysisMeta, AnalysisOptions, BatteryHealth, ChargeEvidence, ChargeEvidenceSummary, ChargeFieldState, DriveEvidence, DriveEvidencePoint, DriveSensorField, DriveSensorMeta, DriveSensorSample, ParkedDetail, SoftwareUpdate } from './analysis_types'

type Row = Record<string, unknown>
const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
const text = (value: unknown): string | null => typeof value === 'string' && value.trim() && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() : null
const num = (value: unknown, min = -Infinity, max = Infinity): number | null => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null
const id = (value: unknown): string | null => typeof value === 'number' ? Number.isSafeInteger(value) && value > 0 ? String(value) : null : text(value)
function failed(code = 'invalid_api_response'): never { throw new ApiError('数据证据暂时不可用，请刷新重试', { code }) }
function body(value: unknown): Row { const input = row(value); return 'data' in input ? row(input.data) : input }
function meta(data: Row): AnalysisMeta {
  const m = row(data.meta)
  return { availability: text(m.availability), source: text(m.source ?? data.source), qualityState: text(m.quality_state), qualityReason: text(m.quality_reason), observedAt: text(m.observed_at ?? data.observed_at) }
}
function unit(data: Row, key: string): string | null | undefined { return 'units' in data ? text(row(data.units)[key]) : undefined }
function length(value: unknown, lengthUnit: string | null | undefined): number | null {
  const n = num(value, 0), u = lengthUnit === undefined ? 'km' : lengthUnit
  return n !== null && (u === 'km' || u === 'mi') ? num(n * (u === 'mi' ? 1.609344 : 1), 0) : null
}
function temperature(value: unknown, temperatureUnit: string | null | undefined): number | null {
  const n = num(value), u = temperatureUnit === undefined ? 'C' : temperatureUnit
  return n !== null && (u === 'C' || u === 'F') ? num(u === 'F' ? (n - 32) * 5 / 9 : n, -100, 100) : null
}

type BatteryRangePoint = { date: string; normalizedRangeKm: number }
const evidenceInstant = (value: unknown): number | null => {
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) return null
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : null
}
type CapacityHistory = { availability: 'available' | 'unsupported'; points: { date: string; capacityKwh: number }[] }
function capacityHistory(data: Row): CapacityHistory {
  if (!owns(data, 'capacity_history') && !owns(data, 'capacity_history_meta')) return { availability: 'unsupported', points: [] }
  const meta = row(data.capacity_history_meta), rows = data.capacity_history
  if (meta.unit !== 'kWh' || meta.source !== 'teslamate_archive' || meta.method !== 'charge_energy_delta_over_soc_delta' ||
    meta.quality_state !== 'derived' || meta.time_basis !== 'session_started_at' || !Array.isArray(rows) || rows.length > 100) failed()
  let previous = Infinity
  const points = (rows as unknown[]).map(value => {
    const item = row(value), time = evidenceInstant(item.started_at), capacity = num(item.capacity_kwh, 20, 150)
    if (time === null || time > previous || capacity === null) failed()
    previous = time
    return { date: item.started_at as string, capacityKwh: capacity }
  })
  return { availability: 'available', points: points.reverse() }
}
const evidenceSource = (value: unknown): value is string => {
  if (typeof value !== 'string' || !value || value.trim() !== value || /[\u0000-\u001f\u007f]/.test(value)) return false
  try { return unescape(encodeURIComponent(value)).length <= 128 } catch { return false }
}
function withinEvidenceSecond(observed: unknown, reference: number, referenceText: string): boolean {
  const time = evidenceInstant(observed)
  if (time === null || typeof observed !== 'string') return false
  const nanos = (value: string) => Number((/\.(\d{1,9})Z$/.exec(value)?.[1] ?? '').padEnd(9, '0'))
  return Math.abs((Math.floor(time / 1000) - Math.floor(reference / 1000)) * 1e9 + nanos(observed) - nanos(referenceText)) <= 1e9
}
function batteryEvidenceItem(value: unknown): { source: string; key: string; contents: string; point: BatteryRangePoint | null } {
  const item = row(value), observation = row(item.observation), instance = item.source_instance_id, vehicle = item.source_vehicle_id
  const record = observation.source_record_id, hash = item.payload_sha256
  if (!evidenceSource(instance) || !evidenceSource(vehicle) || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) ||
    typeof record !== 'string' || !/^teslamate:drive:[1-9]\d{0,18}$/.test(record) || !Number.isSafeInteger(Number(record.slice(16)))) failed()
  const start = evidenceInstant(observation.started_at), end = evidenceInstant(observation.ended_at)
  if (start === null || end === null || end < start) failed()
  const temp = observation.outside_temp_avg_c
  if (temp == null ? observation.temperature_source != null : num(temp) === null || observation.temperature_source !== 'teslamate_drive_average') failed()
  const sample = (value: unknown, reference: number, date: string, expectedSource: string): BatteryRangePoint | null => {
    if (value == null) return null
    if (typeof value !== 'object' || Array.isArray(value)) failed()
    const part = row(value), position = part.soc_position_id, observed = part.soc_position_observed_at
    if ((position == null) !== (observed == null)) failed()
    if (position != null && (!Number.isSafeInteger(position) || (position as number) <= 0 || !withinEvidenceSecond(observed, reference, date))) failed()
    const soc = part.soc_percent, range = part.rated_range_km
    if (soc != null && (num(soc, 0, 100) === null || position == null)) failed()
    if (range == null ? part.rated_range_source != null || part.rated_range_observed_at != null :
      num(range, 0) === null || part.rated_range_source !== expectedSource || part.rated_range_observed_at != null) failed()
    if (typeof soc !== 'number' || soc < 70 || typeof range !== 'number' || range <= 0 || typeof temp !== 'number' || temp < 15 || temp > 30) return null
    const normalizedRangeKm = range * 100 / soc
    return Number.isFinite(normalizedRangeKm) ? { date, normalizedRangeKm } : null
  }
  const first = sample(observation.start, start, observation.started_at as string, 'teslamate_drive_start_summary')
  const last = sample(observation.end, end, observation.ended_at as string, 'teslamate_drive_end_summary')
  const contents = JSON.stringify(item.observation)
  try { if (unescape(encodeURIComponent(contents)).length > 16 * 1024) failed() } catch { failed() }
  return { source: JSON.stringify([instance, vehicle]), key: JSON.stringify([instance, vehicle, record]), contents: `${hash}:${contents}`, point: first ?? last }
}

const owns = (input: Row, key: string) => Object.prototype.hasOwnProperty.call(input, key)
const sensorFields: DriveSensorField[] = ['Soc', 'PackVoltage', 'PackCurrent']
const safeSensorReason = (value: unknown) => value == null || typeof value === 'string' && /^[a-z][a-z0-9_]{0,95}$/.test(value)
function batteryPowerProjection(raw: Row, drive: Drive, points: DriveEvidencePoint[]): DriveEvidencePoint[] | null {
  const samples = raw.battery_power_samples
  if (drive.source !== 'telemetry_mqtt' || drive.energy?.quality !== 'estimated' || drive.energy.evidence?.method !== 'pack_power_integral' ||
      !Array.isArray(samples) || samples.length === 0 || samples.length > 600 || !Array.isArray(raw.drive_details) || raw.drive_details.length > 20_000 ||
      raw.drive_details.some(value => num(row(value).power) !== null)) return null
  const route = new Map<string, number>()
  for (let i = 0; i < points.length; i++) {
    const key = energyInstantKey(points[i].date)
    if (!key || route.has(key)) return null
    route.set(key, i)
  }
  const result = points.map(point => ({ ...point })), used = new Set<string>()
  let any = false
  for (const value of samples) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const sample = row(value), key = energyInstantKey(sample.date)
    if (Object.keys(sample).some(field => !['date', 'power_kw', 'current_observed_at', 'voltage_observed_at'].includes(field)) ||
        !key || used.has(key) || !route.has(key) || !Object.prototype.hasOwnProperty.call(sample, 'power_kw')) return null
    used.add(key)
    if (sample.power_kw === null) {
      if (sample.current_observed_at != null || sample.voltage_observed_at != null) return null
      continue
    }
    const power = num(sample.power_kw), current = sample.current_observed_at, voltage = sample.voltage_observed_at
    const currentKey = energyInstantKey(current), voltageKey = energyInstantKey(voltage)
    const routeSkew = energySecondsBetween(sample.date, current), pairSkew = energySecondsBetween(current, voltage)
    if (power === null || !currentKey || !voltageKey || routeSkew === null || pairSkew === null ||
        Math.abs(routeSkew) > 2 || Math.abs(pairSkew) > 2 ||
        [sample.date, current, voltage].some(at => {
          const from = compareEnergyInstants(at, drive.startDate), to = compareEnergyInstants(at, drive.endDate)
          return from === null || to === null || from < 0 || to > 0
        })) return null
    result[route.get(key)!].powerKw = power
    any = true
  }
  return any ? result : null
}

function driveSensors(raw: Row, drive: Drive): Pick<DriveEvidence, 'sensorSamples' | 'sensorMeta' | 'sensorReason'> {
  if (!owns(raw, 'drive_sensor_samples') && !owns(raw, 'drive_sensor_samples_meta')) return {}
  const invalid = { sensorSamples: [], sensorMeta: null, sensorReason: 'invalid_drive_sensor_evidence' }
  const samples = raw.drive_sensor_samples, m = row(raw.drive_sensor_samples_meta)
  const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
  const inWindow = (date: unknown): date is string => typeof date === 'string' && evidenceInstant(date) !== null &&
    compareEnergyInstants(date, drive.startDate) !== null && compareEnergyInstants(date, drive.startDate)! >= 0 &&
    compareEnergyInstants(date, drive.endDate) !== null && compareEnergyInstants(date, drive.endDate)! <= 0
  if (!Array.isArray(samples) || samples.length + (Array.isArray(raw.drive_details) ? raw.drive_details.length : 0) > 20_000 || drive.source !== 'telemetry_mqtt' && samples.length > 0 ||
    !sameEnergyInstant(m.window_start, drive.startDate) || !sameEnergyInstant(m.window_end, drive.endDate) ||
    compareEnergyInstants(m.window_start, m.window_end) === null || compareEnergyInstants(m.window_start, m.window_end)! > 0 ||
    m.source !== 'telemetry_mqtt' || m.time_basis !== 'collector_received_at' || m.scope !== 'same_owner_car_source_completed_drive_window' ||
    typeof m.partial !== 'boolean' || !owns(m, 'reason') || !safeSensorReason(m.reason) || !count(m.returned_count) || m.returned_count !== samples.length ||
    !count(m.rejected_count) || !count(m.conflict_count) || m.conflict_count > samples.length ||
    m.cutoff_at !== null && !inWindow(m.cutoff_at) || !Array.isArray(m.missing_channels) ||
    m.missing_channels.some(field => !sensorFields.includes(field)) || new Set(m.missing_channels).size !== m.missing_channels.length) return invalid
  try { if (unescape(encodeURIComponent(JSON.stringify([raw.drive_details ?? [], samples]))).length > 5 * 1024 * 1024) return invalid } catch { return invalid }
  const normalized: DriveSensorSample[] = []
  for (const value of samples) {
    const s = row(value), field = s.field as DriveSensorField
    const unit = field === 'Soc' ? '%' : field === 'PackVoltage' ? 'V' : 'A'
    const number = field === 'Soc' ? num(s.value, 0, 100) : field === 'PackVoltage' ? num(s.value, 0, 1500) : num(s.value, -3000, 3000)
    if (!sensorFields.includes(field) || !inWindow(s.observed_at) || s.unit !== unit || s.source !== 'telemetry_mqtt' ||
      s.time_basis !== 'collector_received_at' || !['nanosecond', 'microsecond'].includes(s.precision as string) ||
      !['drive_sensor_observation', 'soc_observation'].includes(s.origin as string) || s.origin === 'soc_observation' && field !== 'Soc' ||
      s.origin === 'soc_observation' && s.precision !== 'microsecond' || s.origin === 'drive_sensor_observation' && s.precision !== 'nanosecond' ||
      s.precision === 'microsecond' && /\.\d{6}\d*[1-9]\d*Z$/.test(s.observed_at as string) ||
      !['observed', 'invalid', 'conflict'].includes(s.quality as string) || !safeSensorReason(s.reason) ||
      (s.quality === 'observed' ? number === null : s.value !== null) ||
      Object.keys(s).some(key => !['observed_at', 'field', 'value', 'unit', 'source', 'time_basis', 'quality', 'reason', 'precision', 'origin'].includes(key))) return invalid
    normalized.push({ date: s.observed_at, field, value: number, unit, source: 'telemetry_mqtt', timeBasis: 'collector_received_at',
      quality: s.quality as DriveSensorSample['quality'], reason: s.reason as string ?? null,
      precision: s.precision as DriveSensorSample['precision'], origin: s.origin as DriveSensorSample['origin'] })
  }
  if (normalized.filter(s => s.quality === 'conflict').length !== m.conflict_count ||
    !m.partial && (m.rejected_count > 0 || normalized.some(s => s.quality !== 'observed'))) return invalid
  const sensorMeta: DriveSensorMeta = { windowStart: m.window_start as string, windowEnd: m.window_end as string, partial: m.partial,
    reason: m.reason as string ?? null, returnedCount: m.returned_count, rejectedCount: m.rejected_count, conflictCount: m.conflict_count,
    cutoffAt: m.cutoff_at as string | null, missingChannels: m.missing_channels as DriveSensorField[] }
  normalized.sort((a, b) => compareEnergyInstants(a.date, b.date) ?? 0)
  const lastByField = new Map<DriveSensorField, string>()
  for (const sample of normalized) {
    if (sameEnergyInstant(lastByField.get(sample.field), sample.date)) return invalid
    lastByField.set(sample.field, sample.date)
  }
  return { sensorSamples: normalized, sensorMeta, sensorReason: null }
}

/** Each lane keeps its own timestamps and null breaks; GPS values are legacy SOC evidence only. */
export function driveSensorPoints(evidence: DriveEvidence | null | undefined, field: DriveSensorField): { date: string; value: number | null }[] {
  if (!evidence || evidence.sensorReason) return []
  const samples = evidence.sensorSamples?.filter(sample => sample.field === field) ?? []
  if (samples.length) return samples.map(sample => ({ date: sample.date, value: sample.quality === 'observed' ? sample.value : null }))
  return field === 'Soc' ? evidence.points.map(point => ({ date: point.date, value: point.batteryLevel })) : []
}

export function driveSensorSourceText(evidence: DriveEvidence | null | undefined): string {
  if (!evidence) return '传感采样尚未读取。'
  if (evidence.powerMeasurementPoint === 'battery_terminal') return '原始电压、电流保留各自接收时间。电池端功率由同车充电记录核验方向后，按近时观测估算；正值耗电，负值回收。估算不会改写原始采样。'
  if (evidence.sensorReason) return '独立传感采样校验失败，未绘制；GPS 路线按原始证据保留。'
  const m = evidence.sensorMeta
  if (!m) return '旧版响应未提供独立传感采样；电量仅使用路线原始值，电压/电流旧原值不可恢复。'
  const reason: Record<string, string> = { no_recorded_sensor_samples: '未保存独立采样', unsupported_source: '此来源不提供独立采样', invalid_window: '行程窗口无效', session_changed: '会话已变化', overlapping_session: '存在重叠行程', sample_limit_exceeded: '达到采样上限', byte_limit_exceeded: '达到数据大小上限', read_timeout: '读取超时', read_unavailable: '读取不可用', invalid_observations: '存在无效采样', conflicting_observations: '存在冲突采样' }
  const labels = { Soc: '电量', PackVoltage: '电压', PackCurrent: '电流' }
  const channels = sensorFields.map(field => {
    const points = evidence.sensorSamples?.filter(sample => sample.field === field) ?? []
    return `${labels[field]} ${points.filter(sample => sample.quality === 'observed').length}/${points.length} 有效`
  }).join('，')
  const legacySoc = evidence.sensorSamples?.filter(sample => sample.origin === 'soc_observation').length ?? 0
  return `独立传感采样：车端遥测，按采集器收到时间；${m.windowStart} 至 ${m.windowEnd}。返回 ${m.returnedCount}，拒收 ${m.rejectedCount}，冲突 ${m.conflictCount}。${channels}。${legacySoc ? `含旧独立SOC ${legacySoc} 条，保留微秒时间。` : ''}${m.reason ? `${reason[m.reason] ?? '采样受限'}。` : ''}${m.partial ? '部分采样，不代表全程。' : '仅表示窗口内已保存采样，不代表全程覆盖。'}${m.cutoffAt ? `最后纳入采样 ${m.cutoffAt}。` : ''}${m.missingChannels.length ? `缺少通道 ${m.missingChannels.map(field => labels[field]).join('/')}；未保存的旧电压/电流原值不可恢复。` : ''}各通道保留原始时间，不向GPS时间补值；SOC 无独立记录时仅沿用路线原始值；无效/冲突断线，间隔内采样未知。电池侧电流保留原符号，尚未标定，不据电压×电流推算功率或全程能量。`
}
function fieldState(input: Row, key: string, normalized: number | null): ChargeFieldState {
  return !owns(input, key) ? 'absent' : normalized === null ? 'invalid' : 'reported'
}
/** A sample may omit source metadata, but explicit source identity must match the enclosing charge. */
function chargeSampleSourceConflict(sample: Row, charge: Charge, car: Car): boolean {
  return [sample, row(sample.charger_details)].some(part => {
    if (['user_id', 'account_id', 'owner_id', 'userId', 'accountId', 'ownerId', 'vin', 'vehicle_vin'].some(key => owns(part, key))) return true
    if (owns(part, 'car_id') && (car.remoteVerified !== true || part.car_id !== car.id)) return true
    if (['vehicle_uid', 'provider_vehicle_id'].some(key => owns(part, key) &&
      (car.remoteVerified !== true || text(part[key]) !== car.stableId))) return true
    return ([['source', charge.source], ['session_id', charge.sessionId], ['source_instance_id', charge.sourceInstanceId],
      ['source_vehicle_id', charge.sourceVehicleId], ['source_id', charge.sourceRecordId], ['source_record_id', charge.sourceRecordId]] as const)
      .some(([key, expected]) => owns(part, key) && (text(part[key]) === null || text(part[key]) !== expected))
  })
}

function chargeSummary(raw: Row, data: Row): ChargeEvidenceSummary {
  const phases = num(raw.charger_phases, 0, 3), lengthUnit = unit(data, 'unit_of_length')
  return { chargerPowerKw: num(raw.charger_power), chargerVoltageV: num(raw.charger_voltage, 0), currentA: num(raw.charger_actual_current),
    phases: phases !== null && Number.isInteger(phases) ? phases : null, currentRequestA: num(raw.charge_current_request, 0),
    currentRequestMaxA: num(raw.charge_current_request_max, 0), timeToFullHours: num(raw.time_to_full_charge, 0),
    currentBatteryLevel: num(row(raw.battery_details).current_battery_level, 0, 100), outsideTempC: temperature(raw.outside_temp_avg, unit(data, 'unit_of_temperature')),
    startRatedRangeKm: length(row(raw.range_rated).start_range, lengthUnit), endRatedRangeKm: length(row(raw.range_rated).end_range, lengthUnit),
    odometerKm: length(raw.odometer, lengthUnit), isCharging: typeof raw.is_charging === 'boolean' ? raw.is_charging : null }
}

/** Captures the same proven car identity and rejects cancellation/account/epoch changes after every await. */
function guard(car: Car, options: AnalysisOptions = {}): () => void {
  const origin = getApiOrigin(), account = readAppSession(Taro)?.userId, generation = getApiSessionGeneration(), uid = car.stableId, carId = car.id
  const check = () => {
    if (!account || origin !== getApiOrigin() || account !== readAppSession(Taro)?.userId || generation !== getApiSessionGeneration() ||
      uid !== car.stableId || carId !== car.id || options.isCurrent?.() === false) failed('session_changed')
    if (car.remoteVerified !== true) failed('vehicle_not_found')
    assertVehicle(null, car.id, car)
  }
  check(); return check
}
async function read(car: Car, path: string, options: AnalysisOptions = {}): Promise<Row> {
  const check = guard(car, options)
  try {
    const response = await requestJson<Row>(path, { method: 'GET' })
    const payload = body(response)
    const outerMeta = row(response.meta)
    const data = Object.keys(outerMeta).length ? { ...payload, meta: { ...outerMeta, ...row(payload.meta) } } : payload
    check(); assertVehicle(data, car.id, car); return data
  } catch (error) { check(); throw error }
}

function qualifyParked(raw: Row, units: Row): ParkedDetail {
  const source = text(raw.source), startDate = text(raw.start_date), endDate = text(raw.end_date)
  const proof = row(raw.energy_contract), m = row(proof.stored_change), value = num(m.value_kwh)
  const ratio = num(m.coverage_ratio), seconds = startDate && endDate ? (Date.parse(endDate) - Date.parse(startDate)) / 1000 : NaN
  const valid = (proof.version === undefined ? 1 : proof.version) === 1 && value !== null && !raw.linked_charge && ['telemetry_mqtt', 'fleet_telemetry'].includes(source ?? '') &&
    m.source === source && m.source_field === 'EnergyRemaining' && m.method === 'energy_remaining_delta' && m.measurement_point === 'nominal_battery_remaining' &&
    m.quality === 'estimated' && (m.unit === undefined || m.unit === 'kWh') && m.coverage_kind === 'endpoints' && ratio !== null && ratio >= 1 - 1e-9 && ratio <= 1 &&
    m.activity_evidence === 'no_driving_or_charging_during_window' && sameEnergyInstant(startDate, m.start_date) && sameEnergyInstant(endDate, m.end_date) &&
    sameEnergyInstant(startDate, m.observed_start_at) && sameEnergyInstant(endDate, m.observed_end_at) && Number.isFinite(seconds) && seconds > 0
  const energyKwh = valid ? value : null
  return { olderDriveId: id(raw.older_drive_id), newerDriveId: id(raw.newer_drive_id), startDate, endDate, address: text(raw.address),
    startBatteryLevel: num(raw.start_battery_level, 0, 100), endBatteryLevel: num(raw.end_battery_level, 0, 100), batteryDelta: num(raw.battery_delta, -100, 100),
    energyKwh, averagePowerW: energyKwh === null ? null : num(energyKwh * 3_600_000 / seconds), peakPowerW: null,
    insideTempC: temperature(raw.inside_temp_average, unit(units, 'unit_of_temperature')), outsideTempC: temperature(raw.outside_temp_average, unit(units, 'unit_of_temperature')),
    sampleCount: num(raw.sample_count, 0), coverageSeconds: num(raw.coverage_seconds, 0), coverageRatio: num(raw.coverage_ratio, 0, 1),
    linkedChargeId: id(row(raw.linked_charge).charge_id), chargeSessionsComplete: typeof raw.charge_sessions_complete === 'boolean' ? raw.charge_sessions_complete : null,
    source, energyReason: valid ? null : text(m.reason) ?? 'no_qualified_parked_energy' }
}

export const analysisApi = {
  async getBatteryTrendEvidence(car: Car, options: AnalysisOptions = {}): Promise<BatteryRangePoint[]> {
    const check = guard(car, options), seen = new Map<string, string>(), points: BatteryRangePoint[] = []
    let cursor = 0, snapshot: number | null = null, source: string | null = null
    for (let page = 0; page < 200; page++) {
      check()
      const query = cursor ? `?limit=50&cursor=${cursor}&snapshot_max_seq=${snapshot}` : '?limit=50'
      const data = await read(car, `/api/v1/cars/${car.id}/battery-trend/evidence${query}`, options), units = row(data.units), max = data.snapshot_max_seq
      if (data.schema_version !== 1 || units.rated_range !== 'km' || units.temperature !== 'C' || units.soc !== 'percent' ||
        !Number.isSafeInteger(max) || (max as number) < cursor || (snapshot !== null && snapshot !== max) ||
        !Array.isArray(data.observations) || data.observations.length > 50 || (max === 0 && data.observations.length > 0) || typeof data.complete !== 'boolean') failed()
      snapshot = max as number
      for (const raw of data.observations as unknown[]) {
        const item = batteryEvidenceItem(raw)
        if (source !== null && source !== item.source) failed()
        source = item.source
        const prior = seen.get(item.key)
        if (prior !== undefined && prior !== item.contents) failed()
        if (prior === undefined) { seen.set(item.key, item.contents); if (item.point) points.push(item.point) }
      }
      if (data.complete) {
        if (data.next_cursor != null) failed()
        check(); return points.sort((a, b) => Date.parse(a.date) - Date.parse(b.date))
      }
      if (typeof data.next_cursor !== 'string' || !/^[1-9]\d*$/.test(data.next_cursor)) failed()
      const next = Number(data.next_cursor)
      if (!Number.isSafeInteger(next) || next <= cursor || next > snapshot) failed()
      cursor = next
    }
    failed()
  },
  async getHistory<K extends 'drives' | 'charges'>(car: Car, kind: K, options: AnalysisOptions = {}): Promise<AnalysisHistory<K extends 'drives' ? Drive : Charge>> {
    const check = guard(car, options)
    const fetch = async (page: number) => {
      check()
      try {
        const data = kind === 'drives' ? await matelinkApi.getDrives(car.id, page, 20, car) : await matelinkApi.getCharges(car.id, page, 20, car)
        check(); return data
      } catch (error) { check(); throw error }
    }
    const first = await fetch(1)
    const interval = await collectHistoryInterval<Drive | Charge>(first, fetch, () => { try { check(); return true } catch { return false } })
    check()
    if (!interval) failed('session_changed')
    return { items: interval.items, complete: interval.complete, pages: interval.receivedPages, receivedPages: interval.receivedPages, reason: interval.reason, meta: first.meta } as AnalysisHistory<K extends 'drives' ? Drive : Charge>
  },

  async getBatteryHealth(car: Car, options: AnalysisOptions = {}): Promise<{ batteryHealth: BatteryHealth | null; meta: AnalysisMeta; capacityHistory: CapacityHistory }> {
    const data = await read(car, `/api/v1/cars/${car.id}/battery-health`, options)
    if (!('battery_health' in data) || (data.battery_health !== null && (typeof data.battery_health !== 'object' || Array.isArray(data.battery_health)))) failed()
    const health = row(data.battery_health), distanceUnit = unit(data, 'unit_of_length')
    assertVehicle(health, car.id, car)
    const efficiency = num(health.rated_efficiency, 0), knownUnit = distanceUnit === undefined || distanceUnit === 'km' || distanceUnit === 'mi'
    return { batteryHealth: data.battery_health === null ? null : { maxRangeKm: length(health.max_range, distanceUnit), currentRangeKm: length(health.current_range, distanceUnit),
      maxCapacityKwh: num(health.max_capacity, Number.MIN_VALUE), currentCapacityKwh: num(health.current_capacity, Number.MIN_VALUE),
      ratedEfficiencyWhKm: efficiency !== null && knownUnit ? efficiency / (distanceUnit === 'mi' ? 1.609344 : 1) : null,
      healthPercentage: num(health.battery_health_percentage, 0) }, meta: meta(data), capacityHistory: capacityHistory(data) }
  },

  async getUpdates(car: Car, page = 1, options: AnalysisOptions = {}): Promise<{ items: SoftwareUpdate[]; meta: AnalysisMeta; hasMore: boolean }> {
    if (!Number.isSafeInteger(page) || page < 1) failed()
    const data = await read(car, `/api/v1/cars/${car.id}/updates?page=${page}&show=20`, options)
    if (!Array.isArray(data.updates) || data.updates.length > 500) failed()
    const pagination = row(data.meta), totalPages = num(pagination.total_pages, 0), total = num(pagination.total, 0)
    const hasMore = typeof pagination.has_more === 'boolean' ? pagination.has_more :
      totalPages !== null && Number.isSafeInteger(totalPages) ? page < totalPages :
        total !== null && Number.isSafeInteger(total) ? page * 20 < total : data.updates.length >= 20
    return { items: data.updates.map(value => { const update = row(value), key = id(update.update_id); assertVehicle(update, car.id, car); return key ? { id: key, version: text(update.version), startDate: text(update.start_date), endDate: text(update.end_date) } : null }).filter((value): value is SoftwareUpdate => value !== null), meta: meta(data), hasMore }
  },

  async getDriveEvidence(car: Car, driveId: string, options: AnalysisOptions = {}): Promise<DriveEvidence> {
    if (!driveId || driveId.length > 256 || /[\s\u0000-\u001f\u007f]/.test(driveId) || driveId === '.' || driveId === '..') failed()
    const historyRequestOrder = beginHistoryRequest()
    const data = await read(car, `/api/v1/cars/${car.id}/drives/${encodeURIComponent(driveId)}`, options), raw = row(data.drive)
    if (!('drive' in data)) failed()
    assertVehicle(data.car, car.id, car)
    assertVehicle(raw, car.id, car)
    if (data.drive == null) return { drive: null, points: [], source: null, qualityState: null, pointsComplete: false, reason: 'detail_unavailable' }
    const normalizedDrive = normalizeDrive(raw as RawDrive, car, unit(data, 'unit_of_length'), unit(data, 'unit_of_temperature'))
    const drive = normalizedDrive ? { ...normalizedDrive, historyRequestOrder } : null
    if (!drive || drive.id !== driveId) failed()
    if (drive.qualityState === 'quarantined') return { drive, points: [], source: drive.source, qualityState: drive.qualityState, pointsComplete: false, reason: 'quarantined_history' }
    const sensors = driveSensors(raw, drive)
    const samples = raw.drive_details
    if (!Array.isArray(samples)) return { drive, points: [], source: drive.source, qualityState: drive.qualityState, pointsComplete: false, reason: 'route_samples_unavailable', ...sensors }
    const points = samples.slice(0, 20_000).flatMap(value => {
      const sample = row(value), date = text(sample.date)
      const afterStart = compareEnergyInstants(date, drive.startDate), beforeEnd = compareEnergyInstants(date, drive.endDate)
      if (!date || afterStart === null || beforeEnd === null || afterStart < 0 || beforeEnd > 0) return []
      const speed = num(sample.speed, 0), speedUnit = text(raw.speed_unit)
      const speedKmh = raw.speed_unit == null ? length(speed, unit(data, 'unit_of_length')) : speed !== null && speedUnit !== null && ['km/h', 'kph', 'mph'].includes(speedUnit) ? num(speed * (speedUnit === 'mph' ? 1.609344 : 1), 0) : null
      return [{ date, speedKmh, powerKw: num(sample.power),
        batteryLevel: num(sample.battery_level, 0, 100), elevationM: num(sample.elevation, -500, 10000),
        latitude: num(sample.latitude, -90, 90), longitude: num(sample.longitude, -180, 180) }]
    }).sort((a, b) => Date.parse(a.date) - Date.parse(b.date))
    const batteryPower = batteryPowerProjection(raw, drive, points)
    return { drive, points: batteryPower ?? points, ...sensors, ...(batteryPower ? { powerMeasurementPoint: 'battery_terminal' as const } : {}),
      source: drive.source, qualityState: drive.qualityState, pointsComplete: false,
      reason: samples.length > 20_000 ? 'route_sample_limit' : 'response_samples_only' }
  },

  async getChargeEvidence(car: Car, chargeId: string, options: AnalysisOptions = {}): Promise<ChargeEvidence> {
    if (!chargeId || chargeId.length > 256 || /[\s\u0000-\u001f\u007f]/.test(chargeId) || chargeId === '.' || chargeId === '..') failed()
    const data = await read(car, `/api/v1/cars/${car.id}/charges/${encodeURIComponent(chargeId)}`, options), raw = row(data.charge)
    assertVehicle(data.car, car.id, car); assertVehicle(raw, car.id, car)
    if (data.charge == null) return { charge: null, points: [], summary: chargeSummary({}, data), source: null, qualityState: null, pointsComplete: false, hasUnplaceableSamples: false, reason: 'detail_unavailable' }
    // Reuse the exact detail energy/currency parser; samples never confer kWh qualification.
    const charge = normalizeCharge(raw as RawCharge)
    if (!charge || charge.id !== chargeId) failed()
    if (charge.qualityState === 'quarantined') return { charge, points: [], summary: chargeSummary({}, data), source: charge.source, qualityState: charge.qualityState, pointsComplete: false, hasUnplaceableSamples: false, reason: 'quarantined_history' }
    const summary = chargeSummary(raw, data), samples = raw.charge_details
    const location = !owns(raw, 'latitude') && !owns(raw, 'longitude') ? { locationOmitted: true as const } : {}
    const ongoing = raw.end_date == null && raw.is_charging === true
    const end = ongoing ? new Date().toISOString() : charge.endDate
    const windowOrder = compareEnergyInstants(charge.startDate, end)
    if (windowOrder === null || windowOrder > 0) return { charge, points: [], summary, source: charge.source, qualityState: charge.qualityState, pointsComplete: false, hasUnplaceableSamples: false, reason: 'charge_window_unavailable' }
    if (!Array.isArray(samples)) return { charge, points: [], summary, source: charge.source, qualityState: charge.qualityState, pointsComplete: false, hasUnplaceableSamples: false, reason: 'charge_samples_unavailable', ...location }
    // Discarded invalid timestamps and truncated rows cannot be placed safely in the sorted timeline.
    let hasUnplaceableSamples = samples.length > 20_000
    const points = samples.slice(0, 20_000).flatMap(value => {
      const sample = row(value), date = text(sample.date), charger = row(sample.charger_details)
      const afterStart = compareEnergyInstants(date, charge.startDate), beforeEnd = compareEnergyInstants(date, end)
      if (!date || afterStart === null || beforeEnd === null) { hasUnplaceableSamples = true; return [] }
      if (afterStart < 0 || beforeEnd > 0) return []
      // Keep the timeline break, but do not expose any values from a conflicting source to other consumers.
      const sourceConflict = chargeSampleSourceConflict(sample, charge, car) || (owns(sample, 'sample_conflict') && sample.sample_conflict !== false)
      const provenance = row(sample.sample_provenance)
      const qualifiedSample = (field: string, expectedUnit: string) => charge.source === 'telemetry_mqtt' &&
        provenance.field === field && provenance.unit === expectedUnit && provenance.source === 'telemetry_mqtt' && provenance.time_basis === 'collector_received_at'
      const temperatureConflict = owns(sample, 'outside_temp_conflict') && sample.outside_temp_conflict !== false
      const hasClimateProvenance = ['outside_temp_source', 'outside_temp_quality', 'outside_temp_time_basis', 'outside_temp_unit'].some(key => owns(sample, key))
      const qualifiedClimate = sample.outside_temp_source === 'climate_samples' && sample.outside_temp_quality === 'stored_observation' &&
        sample.outside_temp_time_basis === 'stored_observed_at' && sample.outside_temp_unit === 'C' && !owns(sample, 'sample_provenance')
      const batteryLevel = sourceConflict ? null : num(sample.battery_level, 0, 100), powerKw = sourceConflict ? null : num(charger.charger_power),
        voltageV = sourceConflict ? null : num(charger.charger_voltage, 0), currentA = sourceConflict ? null : num(charger.charger_actual_current),
        temperatureC = sourceConflict || temperatureConflict || (hasClimateProvenance && !qualifiedClimate) || (!hasClimateProvenance && owns(sample, 'sample_provenance') && !qualifiedSample('OutsideTemp', 'C')) ? null : temperature(sample.outside_temp, hasClimateProvenance || owns(sample, 'sample_provenance') ? 'C' : unit(data, 'unit_of_temperature')),
        acInputCurrentA = !sourceConflict && qualifiedSample('ChargeAmps', 'A') ? num(sample.ac_input_current, 0) : null,
        packVoltageV = !sourceConflict && qualifiedSample('PackVoltage', 'V') ? num(sample.pack_voltage, 0) : null,
        packCurrentA = !sourceConflict && qualifiedSample('PackCurrent', 'A') ? num(sample.pack_current) : null
      const badCharger = owns(sample, 'charger_details') && (sample.charger_details === null || typeof sample.charger_details !== 'object' || Array.isArray(sample.charger_details))
      const chargerState = (key: string, value: number | null): ChargeFieldState => badCharger ? 'invalid' : fieldState(charger, key, value)
      return [{ date, batteryLevel, powerKw, voltageV, currentA, temperatureC, acInputCurrentA, packVoltageV, packCurrentA,
        fieldState: { batteryLevel: fieldState(sample, 'battery_level', batteryLevel), powerKw: chargerState('charger_power', powerKw),
          voltageV: chargerState('charger_voltage', voltageV), currentA: chargerState('charger_actual_current', currentA),
          temperatureC: temperatureConflict ? 'invalid' : fieldState(sample, 'outside_temp', temperatureC), acInputCurrentA: fieldState(sample, 'ac_input_current', acInputCurrentA),
          packVoltageV: fieldState(sample, 'pack_voltage', packVoltageV), packCurrentA: fieldState(sample, 'pack_current', packCurrentA) }, sourceConflict }]
    }).sort((a, b) => compareEnergyInstants(a.date, b.date) ?? 0)
    return { charge, points, summary, source: charge.source, qualityState: charge.qualityState, pointsComplete: false, hasUnplaceableSamples, ...location,
      reason: samples.length > 20_000 ? 'charge_sample_limit' : ongoing ? 'ongoing_response_samples_only' : 'response_samples_only' }
  },

  async getParkedDetail(car: Car, olderDriveId: string, newerDriveId: string, options: AnalysisOptions = {}): Promise<{ detail: ParkedDetail | null; meta: AnalysisMeta }> {
    if (![olderDriveId, newerDriveId].every(value => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))) || olderDriveId === newerDriveId) failed()
    let data: Row
    try { data = await read(car, `/api/matelink/v1/cars/${car.id}/parked/${olderDriveId}/${newerDriveId}`, options) }
    catch (error) {
      if (error instanceof ApiError && error.code === 'parked_history_bounds_unavailable') return { detail: null,
        meta: { availability: 'unavailable', source: null, qualityState: null, qualityReason: error.code, observedAt: null } }
      throw error
    }
    // Exact endpoint returns the window directly under data, not an invented parked wrapper.
    if (data.older_drive_id == null && data.newer_drive_id == null) failed()
    if (id(data.older_drive_id) !== olderDriveId || id(data.newer_drive_id) !== newerDriveId) failed('vehicle_not_found')
    return { detail: qualifyParked(data, data), meta: meta(data) }
  },

  async getStandby(car: Car, options: AnalysisOptions = {}): Promise<{ windows: ParkedDetail[]; meta: AnalysisMeta }> {
    const data = await read(car, `/api/matelink/v1/cars/${car.id}/standby`, options)
    if (!Array.isArray(data.windows) || data.windows.length > 500) failed()
    return { windows: data.windows.map(value => { assertVehicle(value, car.id, car); return qualifyParked(row(value), data) }), meta: meta(data) }
  },

  async getHistoryContext(car: Car, options: AnalysisOptions = {}): Promise<{ carId: number; stableId: string; capabilityVersion: number }> {
    const data = await read(car, `/api/matelink/v1/cars/${car.id}/history-context`, options)
    if (data.car_id !== car.id || data.vehicle_uid !== car.stableId || data.capability_version !== 1) failed('vehicle_not_found')
    return { carId: car.id, stableId: car.stableId, capabilityVersion: 1 }
  },

  async getCurrentCharge(car: Car, options: AnalysisOptions = {}): Promise<Charge | null> {
    const check = guard(car, options)
    try { const charge = await matelinkApi.getCurrentCharge(car.id, car); check(); return charge } catch (error) { check(); throw error }
  },
}
