import type { WechatStorage } from './session'
import { historyRowKey, isHistoryQuarantined, mergeHistoryByKey } from '../domain/history'
import { CACHE_BUDGET_BYTES, cacheBytes, canStoreCache, localStorageUsage, USER_DATA_RESERVE_BYTES } from './cache_budget'
import { MOCK_FIXTURE_ENABLED } from './mock_fixture'
import { restoreDriveEnergy } from '../domain/drive_energy'
import type { Drive } from './types'

export type HistoryKind = 'drives' | 'charges'

type HistoryCache<T> = {
  schema: number
  scope: string
  items: T[]
  savedAt: string
}

export const HISTORY_CACHE_MAX_ROWS = 500
export const HISTORY_CACHE_MAX_BYTES = 800 * 1024
export const HISTORY_CACHE_SCHEMA = 3

export type HistoryCacheEvidence = { rows: number; qualified: number; quarantined: number; savedAt: string | null }

/** Diagnostic-only inspection. Never enumerates, migrates, writes or returns private history rows. */
export function inspectHistoryCache(storage: Pick<WechatStorage, 'getStorageSync'>, userId: string, stableId: string, origin: string): HistoryCacheEvidence {
  const evidence: HistoryCacheEvidence = { rows: 0, qualified: 0, quarantined: 0, savedAt: null }
  if (!userId.trim() || !stableId.trim() || !origin.startsWith('https://')) return evidence
  for (const kind of ['drives', 'charges'] as const) {
    const key = historyCacheKey(kind, userId, stableId, origin)
    try {
      const value = storage.getStorageSync(key) as Partial<HistoryCache<unknown>> | null
      if (value?.schema !== HISTORY_CACHE_SCHEMA || value.scope !== key || !Array.isArray(value.items)) continue
      const rows = value.items.slice(0, HISTORY_CACHE_MAX_ROWS).filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string' && String((item as Record<string, unknown>).id).trim()))
      evidence.rows += rows.length
      evidence.qualified += rows.filter(row => !isHistoryQuarantined(row) && (row.qualityState === 'observed' || row.qualityState === 'derived')).length
      evidence.quarantined += rows.filter(isHistoryQuarantined).length
      if (typeof value.savedAt === 'string' && Number.isFinite(Date.parse(value.savedAt)) &&
          (!evidence.savedAt || Date.parse(value.savedAt) > Date.parse(evidence.savedAt))) evidence.savedAt = value.savedAt
    } catch { /* An unreadable archive supplies no evidence. */ }
  }
  return evidence
}
const PREVIOUS_HISTORY_CACHE_SCHEMA = 2
const encodeScope = (value: string) => encodeURIComponent(value).replace(/\./g, '%2E')

export function historyCacheKey(
  kind: HistoryKind,
  userId: string | null,
  stableCarId: string,
  apiOrigin = 'https://unconfigured.invalid',
  _sessionGeneration?: number,
): string {
  return `matelink.history.v${HISTORY_CACHE_SCHEMA}.${encodeScope(apiOrigin)}.${encodeScope(userId || 'anonymous')}.${encodeScope(stableCarId)}.${kind}`
}

/** WeChat quotas count UTF-8 bytes, not JavaScript UTF-16 code units. */
export function historyUtf8Bytes(value: string): number {
  let bytes = 0
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i)
    if (unit < 0x80) bytes++
    else if (unit < 0x800) bytes += 2
    else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < value.length && value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++ }
    else bytes += 3
  }
  return bytes
}
function cacheProjection(value: unknown, depth = 0): unknown {
  if (depth > 10) return null
  if (Array.isArray(value)) return value.slice(0, 100).map(item => cacheProjection(item, depth + 1))
  if (!value || typeof value !== 'object') return value
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    // Parsed receipts retain qualified power_integral, never raw sample arrays or upstream identities/secrets.
    const normalizedKey = key.replace(/_/g, '').toLowerCase()
    if (['vin', 'accesstoken', 'refreshtoken', 'sessionkey', 'appsecret', 'privatekey', 'clientsecret', 'authorization',
      'password', 'clientproof', 'linktoken', 'drivedetails'].includes(normalizedKey)) continue
    if (['positions', 'drive_positions', 'charge_details', 'chargePoints', 'route', 'rawPositions',
      'startLatitude', 'startLongitude', 'endLatitude', 'endLongitude', 'latitude', 'longitude',
      'start_latitude', 'start_longitude', 'end_latitude', 'end_longitude', 'lat', 'lon', 'lng'].includes(key)) continue
    result[key] = cacheProjection(item, depth + 1)
  }
  return result
}
function boundedItems<T>(key: string, rows: readonly T[], savedAt: string, byteLimit = HISTORY_CACHE_MAX_BYTES): T[] {
  const result: T[] = []
  let bytes = historyUtf8Bytes(JSON.stringify({ schema: HISTORY_CACHE_SCHEMA, scope: key, items: [], savedAt }))
  const latest = [...rows].sort((a, b) => {
    const date = (row: T) => { const value = (row as { startDate?: unknown })?.startDate; const time = typeof value === 'string' ? Date.parse(value) : Number.NaN; return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY }
    const left = date(a), right = date(b)
    return left === right ? 0 : left < right ? 1 : -1
  })
  for (const row of latest.slice(0, HISTORY_CACHE_MAX_ROWS)) {
    const item = key.endsWith('.drives') && row && typeof row === 'object' && ('coveredEnergy' in row || 'energyReceipt' in row)
      ? restoreDriveEnergy(row as unknown as Drive) : row
    const projected = cacheProjection(item) as T
    const serialized = JSON.stringify(projected)
    if (serialized === undefined) continue
    const additional = historyUtf8Bytes(serialized) + (result.length > 0 ? 1 : 0)
    if (bytes + additional > byteLimit) continue
    bytes += additional
    result.push(projected)
  }
  return result
}

export function readHistoryCache<T>(storage: Pick<WechatStorage, 'getStorageSync' | 'setStorageSync'>, key: string): T[] {
  if (key.includes('.anonymous.')) return []
  try {
    const value = storage.getStorageSync(key) as Partial<HistoryCache<T>> | undefined
    if (value && value.schema === HISTORY_CACHE_SCHEMA && value.scope === key && Array.isArray(value.items)) return boundedItems(key, value.items, value.savedAt ?? new Date().toISOString())
    if (MOCK_FIXTURE_ENABLED) return []
    const storageInfo = storage as Pick<WechatStorage, 'getStorageInfoSync'>
    if (typeof storageInfo.getStorageInfoSync !== 'function') return []
    const legacyPrefix = key.replace(`.v${HISTORY_CACHE_SCHEMA}.`, `.v${PREVIOUS_HISTORY_CACHE_SCHEMA}.`) + '.'
    const legacyItems: T[] = []
    for (const legacyKey of storageInfo.getStorageInfoSync().keys ?? []) {
      if (!legacyKey.startsWith(legacyPrefix) || !/^\d+$/.test(legacyKey.slice(legacyPrefix.length))) continue
      const legacy = storage.getStorageSync(legacyKey) as Partial<HistoryCache<T>> | undefined
      if (!legacy || legacy.schema !== PREVIOUS_HISTORY_CACHE_SCHEMA || legacy.scope !== legacyKey || !Array.isArray(legacy.items)) continue
      legacyItems.push(...legacy.items)
    }
    if (legacyItems.length === 0) return []
    const merged = mergeHistoryByKey([], legacyItems, item => {
      const row = item as T & { id?: string; sessionId?: string | null; startDate?: string | null }
      return row.id ? historyRowKey({ ...row, id: row.id }) : JSON.stringify(row)
    }).items
    writeHistoryCache(storage, key, merged)
    return boundedItems(key, merged, new Date().toISOString())
  } catch {
    return []
  }
}

export function writeHistoryCache<T>(storage: Pick<WechatStorage, 'setStorageSync'> & Partial<Pick<WechatStorage, 'getStorageSync' | 'getStorageInfoSync'>>, key: string, items: readonly T[]): boolean {
  if (key.includes('.anonymous.')) return false
  try {
    const savedAt = new Date().toISOString()
    let retained = [...items]
    // New caches share the user reserve; old stored archives retain the original read/write bound.
    // This never shrinks a user's existing archive solely because this version added a reserve.
    let newCache = true
    if (storage.getStorageSync) {
      const stored: unknown = storage.getStorageSync(key)
      if (stored != null && stored !== '') {
        newCache = false
        if (typeof stored !== 'object' || Array.isArray(stored)) return false
        const old = stored as Partial<HistoryCache<T>>
        if (old.schema !== HISTORY_CACHE_SCHEMA || old.scope !== key || !Array.isArray(old.items) || old.items.length > HISTORY_CACHE_MAX_ROWS ||
          historyUtf8Bytes(JSON.stringify(old)) > HISTORY_CACHE_MAX_BYTES) return false
        retained = mergeHistoryByKey(old.items, retained, item => {
          const row = item as T & { id?: string; sessionId?: string | null; startDate?: string | null }
          return row && typeof row === 'object' && row.id ? historyRowKey({ ...row, id: row.id }) : JSON.stringify(row)
        }).items
      }
    }
    let byteLimit = newCache ? HISTORY_CACHE_MAX_BYTES - USER_DATA_RESERVE_BYTES - cacheBytes(key) : HISTORY_CACHE_MAX_BYTES
    if (storage.getStorageInfoSync && storage.getStorageSync) {
      const usage = localStorageUsage(storage)
      if (!usage) return false
      const old = storage.getStorageSync(key)
      const oldBytes = old == null || old === '' ? 0 : cacheBytes(old)
      const occupied = oldBytes ? oldBytes + cacheBytes(key) : 0
      const available = Math.min(CACHE_BUDGET_BYTES - usage.totalBytes + occupied,
        CACHE_BUDGET_BYTES - Math.max(USER_DATA_RESERVE_BYTES, usage.userBytes) - usage.cacheBytes + occupied) - cacheBytes(key)
      // Fit this response into remaining capacity; never evict another scope or shrink an existing archive for the reserve.
      if (newCache || oldBytes <= available) byteLimit = Math.min(byteLimit, Math.max(0, available))
    }
    const cache: HistoryCache<T> = { schema: HISTORY_CACHE_SCHEMA, scope: key, items: boundedItems(key, retained, savedAt, byteLimit), savedAt }
    if (retained.length > 0 && cache.items.length === 0) return false
    // Keep ambiguous or local-only records even when replaceable server summaries hit the cache limit.
    const protectedCount = (rows: readonly T[]) => rows.filter(row => {
      if (!row || typeof row !== 'object') return false
      const item = row as Record<string, unknown>
      return item.identityAmbiguous === true || item.source === 'local_import' || item.source === 'local_history'
    }).length
    if (protectedCount(cache.items) < protectedCount(retained)) return false
    if (historyUtf8Bytes(JSON.stringify(cache)) > HISTORY_CACHE_MAX_BYTES) return false
    if (storage.getStorageInfoSync && !canStoreCache(storage, key, cache)) return false
    storage.setStorageSync(key, cache)
    return cache.items.length === retained.length
  } catch {
    // A full device cache must never turn a successful API response into an error.
    return false
  }
}

export function clearHistoryCache(storage: Pick<WechatStorage, 'removeStorageSync'>, key: string): void {
  try {
    storage.removeStorageSync(key)
  } catch {
    // Clearing an optional cache is best effort.
  }
}

export function clearHistoryCachesForAccount(
  storage: Pick<WechatStorage, 'getStorageInfoSync' | 'removeStorageSync'>,
  userId: string,
  apiOrigin: string,
): void {
  if (!userId.trim() || !apiOrigin.startsWith('https://')) return
  const owner = `${encodeScope(apiOrigin)}.${encodeScope(userId)}.`
  try {
    for (const key of storage.getStorageInfoSync?.().keys ?? []) {
      for (const schema of [HISTORY_CACHE_SCHEMA, PREVIOUS_HISTORY_CACHE_SCHEMA]) {
        const prefix = `matelink.history.v${schema}.${owner}`
        if (!key.startsWith(prefix)) continue
        // Legacy keys leave dots unescaped. Preserve ambiguous identities rather
        // than risk deleting another account's archive.
        const suffix = key.slice(prefix.length)
        const valid = schema === HISTORY_CACHE_SCHEMA
          ? /^[^.]+\.(drives|charges)(?:\.query)?$/.test(suffix)
          : /^[^.]+\.(drives|charges)\.\d+$/.test(suffix)
        if (valid) storage.removeStorageSync(key)
      }
    }
  } catch {
    // Server-side account deletion remains authoritative if optional local cache cleanup fails.
  }
}
