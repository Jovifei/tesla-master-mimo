import { statusFieldSources, type CarStatus, type RawCarStatus, type StatusReading, type StatusReadingField } from './types'
import type { WechatStorage } from './session'
import { restoreTpmsSnapshot } from '../domain/tpms'
import { canStoreCache } from './cache_budget'

const encode = (value: string) => encodeURIComponent(value).replace(/\./g, '%2E')
const readingPaths = {
  batteryLevel: ['battery_details', 'battery_level'], ratedRange: ['battery_details', 'rated_battery_range'],
  idealRange: ['battery_details', 'ideal_battery_range'], estimatedRange: ['battery_details', 'est_battery_range'],
  odometer: ['odometer'], insideTemp: ['climate_details', 'inside_temp'], outsideTemp: ['climate_details', 'outside_temp'],
  power: ['driving_details', 'power'], chargeEnergyAdded: ['charging_details', 'charge_energy_added'],
  chargerPower: ['charging_details', 'charger_power'], chargerVoltage: ['charging_details', 'charger_voltage'],
  chargerActualCurrent: ['charging_details', 'charger_actual_current'], timeToFullChargeHours: ['charging_details', 'time_to_full_charge'],
} satisfies Record<StatusReadingField, string[]>
const readingFields = Object.keys(readingPaths) as StatusReadingField[]
const text = (value: unknown): string | null => typeof value === 'string' && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value) ? value : null
const reportTime = (value: string | null) => {
  const at = Date.parse(value ?? '')
  return Number.isFinite(at) && at <= Date.now() ? at : null
}

export function missingVehicleStatusFields(raw: RawCarStatus): NonNullable<CarStatus['missingFields']> {
  const missing = (path: string[]) => {
    let value: unknown = raw
    for (const part of path) {
      if (value === null || typeof value !== 'object') return false
      if (!Object.prototype.hasOwnProperty.call(value, part)) return true
      value = (value as Record<string, unknown>)[part]
    }
    return false
  }
  return [...readingFields.filter(field => missing(readingPaths[field])), ...(missing(['car_geodata', 'latitude']) && missing(['car_geodata', 'longitude']) ? ['location' as const] : [])]
}

/** Keep report history separate: callers still see null for an unavailable current reading. */
export function mergeVehicleStatus(previous: CarStatus | null, next: CarStatus): CarStatus {
  const old = project(previous), current = project(next)!
  const readings: NonNullable<CarStatus['previousReadings']> = {}
  const missing = new Set(next.missingFields ?? [])
  for (const field of readingFields) {
    const path = readingPaths[field]
    const source = (status: CarStatus) => status.fieldSources?.[field] ?? status.fieldSources?.[path[path.length - 1]!] ?? status.source
    const prior = old?.[field] != null ? { value: old[field]!, reportedAt: old.observedAt, source: source(old) } : old?.previousReadings?.[field]
    if (!prior || source(current) !== prior.source) continue
    const reportedAt = reportTime(next.observedAt), previousAt = reportTime(prior.reportedAt)
    const older = reportedAt !== null && previousAt !== null && reportedAt < previousAt
    if (older) { current[field] = null; missing.add(field) }
    if (missing.has(field) && current[field] == null) readings[field] = prior
  }
  const result = { ...next, missingFields: [...missing] }
  for (const field of readingFields) if (missing.has(field) && current[field] === null) result[field] = null
  delete result.previousReadings
  return Object.keys(readings).length ? { ...result, previousReadings: readings } : result
}

/** Only pass this projection to read-only metrics, never commands, polling or alerts. */
export function displayVehicleStatus(status: CarStatus): CarStatus {
  const result = { ...status }
  for (const field of readingFields) {
    const reading = status.previousReadings?.[field]
    if (status[field] == null && status.missingFields?.includes(field) && reading) result[field] = reading.value
  }
  return result
}

export function previousStatusNotice(status: CarStatus | null): string | null {
  if (!status?.previousReadings || !Object.keys(status.previousReadings).length) return null
  const labels: Record<StatusReadingField, string> = { batteryLevel: '电量', ratedRange: '额定续航', idealRange: '理想续航', estimatedRange: '预计续航', odometer: '里程', insideTemp: '车内温度', outsideTemp: '车外温度', power: '功率', chargeEnergyAdded: '已充入电量', chargerPower: '充电功率', chargerVoltage: '充电电压', chargerActualCurrent: '充电电流', timeToFullChargeHours: '剩余充电时间' }
  return `上次读数（非当前状态）：${readingFields.flatMap(field => {
    const reading = status.previousReadings?.[field]
    return reading && status[field] == null && status.missingFields?.includes(field) ? [`${labels[field]} · ${reading.reportedAt || '报告时间未提供'} · ${reading.source || '来源未标明'}`] : []
  }).join('；')}。时间为状态报告时间，并非字段独立观测时间。`
}
function key(user: string, origin: string, uid: string): string {
  return `matelink.status.v1.${[origin, user, uid].map(encode).join('.')}`
}
function project(value: unknown): CarStatus | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  const n = (k: string, min: number, max: number): number | null =>
    typeof row[k] === 'number' && Number.isFinite(row[k]) && row[k] >= min && row[k] <= max ? row[k] as number : null
  const b = (k: string): boolean | null => typeof row[k] === 'boolean' ? row[k] as boolean : null
  const t = (k: string): string | null => typeof row[k] === 'string' && row[k].length <= 128 ? row[k] as string : null
  const shift = t('shiftState')?.trim().toUpperCase(), phases = n('chargerPhases', 0, 3), limitSoc = n('chargeLimitSoc', 0, 100)
  const result: CarStatus = {
    ...(row.tpms ? { tpms: restoreTpmsSnapshot(row.tpms) } : {}),
    state: t('state'), model: t('model'), trim: t('trim'), exteriorColor: t('exteriorColor'), wheelType: t('wheelType'),
    batteryLevel: n('batteryLevel', 0, 100), ratedRange: n('ratedRange', 0, 2000), odometer: n('odometer', 0, 10_000_000), location: null,
    idealRange: n('idealRange', 0, 2000), estimatedRange: n('estimatedRange', 0, 2000),
    locked: b('locked'), sentryMode: b('sentryMode'), windowsOpen: b('windowsOpen'), doorsOpen: b('doorsOpen'),
    trunkOpen: b('trunkOpen'), frunkOpen: b('frunkOpen'), isClimateOn: b('isClimateOn'), pluggedIn: b('pluggedIn'),
    isPreconditioning: b('isPreconditioning'),
    insideTemp: n('insideTemp', -100, 100), outsideTemp: n('outsideTemp', -100, 100), speed: n('speed', 0, 500),
    power: n('power', -2000, 2000), heading: n('heading', 0, 360), shiftState: shift && ['P', 'R', 'N', 'D'].includes(shift) ? shift : null, chargingState: t('chargingState'),
    chargeEnergyAdded: n('chargeEnergyAdded', 0, 2000), chargerPower: n('chargerPower', 0, 2000),
    chargerVoltage: n('chargerVoltage', 0, Infinity), chargerActualCurrent: n('chargerActualCurrent', -Infinity, Infinity),
    timeToFullChargeHours: n('timeToFullChargeHours', 0, Infinity), chargeLimitSoc: limitSoc !== null && Number.isInteger(limitSoc) ? limitSoc : null,
    chargerPhases: phases !== null && Number.isInteger(phases) ? phases : null,
    chargeCurrentRequest: n('chargeCurrentRequest', 0, Infinity), chargeCurrentRequestMax: n('chargeCurrentRequestMax', 0, Infinity), chargePortDoorOpen: b('chargePortDoorOpen'),
    observedAt: t('observedAt'), source: t('source'),
    fieldSources: statusFieldSources(row.fieldSources),
  }
  if (Array.isArray(row.missingFields)) {
    const fields = row.missingFields
    result.missingFields = [...readingFields.filter(field => fields.includes(field)), ...(fields.includes('location') ? ['location' as const] : [])]
  }
  if (row.locationCleared === true) result.locationCleared = true
  if (row.previousReadings && typeof row.previousReadings === 'object') {
    const readings: NonNullable<CarStatus['previousReadings']> = {}
    for (const field of readingFields) {
      const reading = (row.previousReadings as Record<string, StatusReading>)[field]
      if (!reading || typeof reading !== 'object' || !result.missingFields?.includes(field) || result[field] != null) continue
      const value = project({ [field]: reading.value })?.[field]
      if (value != null) readings[field] = { value, reportedAt: text(reading.reportedAt), source: text(reading.source) }
    }
    if (Object.keys(readings).length) result.previousReadings = readings
  }
  return result
}
export function readVehicleCache(storage: Pick<WechatStorage, 'getStorageSync'>, user: string, origin: string, uid: string): CarStatus | null {
  if (!user.trim() || !uid.trim()) return null
  const scope = key(user, origin, uid)
  try {
    const value = storage.getStorageSync(scope) as { schema?: number; scope?: string; status?: unknown } | null
    return value?.schema === 1 && value.scope === scope ? project(value.status) : null
  } catch { return null }
}
export function writeVehicleCache(storage: Pick<WechatStorage, 'setStorageSync'> & Partial<Pick<WechatStorage, 'getStorageSync' | 'getStorageInfoSync'>>, user: string, origin: string, uid: string, status: CarStatus): boolean {
  if (!user.trim() || !uid.trim()) return false
  const scope = key(user, origin, uid)
  try {
    const previous = storage.getStorageSync ? readVehicleCache(storage as Pick<WechatStorage, 'getStorageSync'>, user, origin, uid) : null
    const value = { schema: 1, scope, status: project(mergeVehicleStatus(previous, status)), savedAt: new Date().toISOString() }
    if (storage.getStorageInfoSync && !canStoreCache(storage, scope, value)) return false
    storage.setStorageSync(scope, value); return true
  } catch { return false }
}
export function clearVehicleCachesForAccount(storage: Pick<WechatStorage, 'getStorageInfoSync' | 'removeStorageSync'> & Partial<Pick<WechatStorage, 'getStorageSync'>>, user: string, origin: string): void {
  if (!user.trim()) return
  const prefix = `matelink.status.v1.${encode(origin)}.${encode(user)}.`
  try {
    for (const item of storage.getStorageInfoSync?.().keys ?? []) {
      if (!item.startsWith(prefix)) continue
      const suffix = item.slice(prefix.length)
      // Current keys encode dots in the stable UID; old literal separators are ambiguous.
      let canonical = false
      try { canonical = Boolean(suffix) && !suffix.includes('.') && encode(decodeURIComponent(suffix)) === suffix } catch { /* Unknown encoding stays untouched. */ }
      if (!canonical) continue
      if (storage.getStorageSync) {
        const value = storage.getStorageSync(item) as { schema?: unknown; scope?: unknown } | undefined
        if (!value || value.schema !== 1 || value.scope !== item) continue
      }
      storage.removeStorageSync(item)
    }
  } catch { /* optional local cache */ }
}
