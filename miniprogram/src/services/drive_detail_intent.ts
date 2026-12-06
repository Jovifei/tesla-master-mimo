import { energySecondsBetween, sameEnergyInstant } from '../domain/drive_energy'
import { isHistoryQuarantined, sameHistoryIdentity } from '../domain/history'
import type { Drive } from './types'
import type { WechatStorage } from './session'

const KEY = 'matelink.ui.drive-detail.v1'
const TTL = 30_000
type Scope = { userId: string; origin: string; stableVehicleId: string; sessionGeneration: number }
type Target = Pick<Drive, 'id' | 'sessionId' | 'source' | 'sourceInstanceId' | 'sourceVehicleId' | 'sourceRecordId' | 'startDate' | 'endDate'>
export type DriveDetailIntent = Scope & { at: number; drive: Target }

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)
function valid(value: unknown): value is DriveDetailIntent {
  if (!value || typeof value !== 'object') return false
  const item = value as DriveDetailIntent, drive = item.drive
  return text(item.userId) && text(item.origin) && item.origin.startsWith('https://') && text(item.stableVehicleId) &&
    Number.isSafeInteger(item.sessionGeneration) && item.sessionGeneration >= 0 && Number.isFinite(item.at) &&
    Boolean(drive && text(drive.id) && text(drive.source) && text(drive.startDate) && text(drive.endDate) &&
      (energySecondsBetween(drive.startDate, drive.endDate) ?? 0) > 0 &&
      ['sessionId', 'sourceInstanceId', 'sourceVehicleId', 'sourceRecordId'].every(key => drive[key as keyof Target] == null || text(drive[key as keyof Target])))
}

export function currentDriveDetailIntent(intent: DriveDetailIntent, scope: Scope, now = Date.now()): boolean {
  return valid(intent) && intent.userId === scope.userId && intent.origin === scope.origin && intent.stableVehicleId === scope.stableVehicleId &&
    intent.sessionGeneration === scope.sessionGeneration && intent.at <= now && now - intent.at < TTL
}

/** Like data-status hints, this is one-use and contains no coordinates, addresses or credentials. */
export function clearDriveDetail(storage: Pick<WechatStorage, 'removeStorageSync'>): void { storage.removeStorageSync(KEY) }

export function requestDriveDetail(storage: Pick<WechatStorage, 'setStorageSync' | 'removeStorageSync'>, scope: Scope, drive: Drive, now = Date.now()): boolean {
  const intent: DriveDetailIntent = { ...scope, at: now, drive: { id: drive.id, sessionId: drive.sessionId, source: drive.source,
    sourceInstanceId: drive.sourceInstanceId ?? null, sourceVehicleId: drive.sourceVehicleId ?? null, sourceRecordId: drive.sourceRecordId ?? null,
    startDate: drive.startDate, endDate: drive.endDate } }
  try {
    clearDriveDetail(storage)
    if (!valid(intent) || isHistoryQuarantined(drive)) return false
    storage.setStorageSync(KEY, intent)
    return true
  } catch { return false }
}

export function consumeDriveDetail(storage: Pick<WechatStorage, 'getStorageSync' | 'removeStorageSync'>,
  scope: Omit<Scope, 'stableVehicleId'>, now = Date.now()): DriveDetailIntent | 'rejected' | null {
  try {
    const value: unknown = storage.getStorageSync(KEY)
    if (value == null || value === '') return null
    clearDriveDetail(storage)
    return valid(value) && currentDriveDetailIntent(value, { ...scope, stableVehicleId: value.stableVehicleId }, now) ? value : 'rejected'
  } catch { return 'rejected' }
}

export function matchesDriveDetailTarget(intent: DriveDetailIntent, drive: Drive): boolean {
  return drive.id === intent.drive.id && !isHistoryQuarantined(drive) && sameHistoryIdentity(intent.drive, drive) &&
    sameEnergyInstant(intent.drive.startDate, drive.startDate) && sameEnergyInstant(intent.drive.endDate, drive.endDate)
}
