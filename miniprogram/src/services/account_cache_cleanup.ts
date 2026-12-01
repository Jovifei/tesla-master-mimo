import { readTariff, tariffKey } from '../domain/tariff'
import { validTpmsProfile } from '../domain/tpms_alerts'
import { validVehicleAppearance } from './vehicle_appearance'
import { clearNearbyCachesForAccount } from './nearby_cache'
import type { WechatStorage } from './session'
export { clearNearbyCachesForAccount } from './nearby_cache'

const encode = (value: string) => encodeURIComponent(value).replace(/\./g, '%2E')
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
function component(value: string): boolean {
  try { return Boolean(value) && !value.includes('.') && encode(decodeURIComponent(value)) === value } catch { return false }
}

/** Clear only exact owned SOC cache envelopes; other account data is retained on logout. */
export function clearSocHistoryCachesForAccount(storage: Pick<WechatStorage, 'getStorageSync' | 'getStorageInfoSync' | 'removeStorageSync'>, user: string, origin: string): void {
  if (!user.trim() || !/^https:\/\/[a-z0-9.-]+(?::443)?$/i.test(origin)) return
  const prefix = `matelink.soc-history.v1.${encode(origin)}.${encode(user)}.`
  let keys: string[]
  try { keys = storage.getStorageInfoSync?.().keys ?? [] } catch { return }
  for (const key of keys) {
    try {
      if (!key.startsWith(prefix)) continue
      const suffix = key.slice(prefix.length).split('.')
      if (suffix.length !== 2 || !component(suffix[0]) || !['7', '30'].includes(suffix[1])) continue
      const value = record(storage.getStorageSync(key)), history = record(value?.history), meta = record(history?.meta)
      if (value?.schema !== 1 || value.scope !== key || !history || !meta || !Array.isArray(history.samples) ||
        !Number.isSafeInteger(history.car_id) || (history.car_id as number) <= 0 || meta.days !== Number(suffix[1]) ||
        meta.unit !== 'percent' || meta.aggregation !== 'last_observation_per_utc_hour') continue
      storage.removeStorageSync(key)
    } catch { /* Preserve unreadable records and continue. */ }
  }
}

/** Remove only canonical envelopes owned by this account and origin. */
export function clearLastObservationCachesForAccount(storage: Pick<WechatStorage, 'getStorageSync' | 'getStorageInfoSync' | 'removeStorageSync'>, user: string, origin: string): void {
  if (!user.trim() || !/^https:\/\/[a-z0-9.-]+(?::443)?$/i.test(origin)) return
  const prefix = `matelink.last-observations.v1.${encode(origin)}.${encode(user)}.`
  let keys: string[]
  try { keys = storage.getStorageInfoSync?.().keys ?? [] } catch { return }
  for (const key of keys) try {
    if (!key.startsWith(prefix) || !component(key.slice(prefix.length))) continue
    const value = record(storage.getStorageSync(key)), history = record(value?.history)
    if (value?.schema === 1 && value.scope === key && history && Number.isSafeInteger(history.car_id) && record(history.fields)) storage.removeStorageSync(key)
  } catch { /* Preserve unreadable envelopes. */ }
}

/** Only called after a server-confirmed deletion and current epoch/account check. Logout never calls this. */
export function clearNewAccountCaches(storage: Pick<WechatStorage, 'getStorageSync' | 'getStorageInfoSync' | 'removeStorageSync'>, user: string, origin: string): void {
  if (!user.trim() || !/^https:\/\/[a-z0-9.-]+(?::443)?$/i.test(origin)) return
  clearSocHistoryCachesForAccount(storage, user, origin)
  clearLastObservationCachesForAccount(storage, user, origin)
  clearNearbyCachesForAccount(storage, user, origin)
  const owner = `${encode(origin)}.${encode(user)}.`, tariff = tariffKey(user, origin)
  let keys: string[]
  try { keys = storage.getStorageInfoSync?.().keys ?? [] } catch { return }
  for (const key of keys) {
    try {
      const value = record(storage.getStorageSync(key))
      if (!value) continue
      if (key === tariff) {
        // The existing tariff v1 is a plain known profile, not an envelope. Never guess a new schema.
        if (!('schema' in value) && readTariff(storage, user, origin)) storage.removeStorageSync(key)
        continue
      }
      if (value.schema !== 1 || value.scope !== key) continue
      for (const namespace of ['tpms', 'events', 'manual-trips', 'charge-cost', 'tpms-profile', 'vehicle-appearance'] as const) {
        const prefix = `matelink.${namespace}.v1.${owner}`
        if (!key.startsWith(prefix)) continue
        const suffix = key.slice(prefix.length).split('.')
        const validSuffix = component(suffix[0]) && (namespace === 'tpms' ? suffix.length === 2 && suffix[1] === 'telemetry_mqtt' :
          namespace === 'events' ? suffix.length === 2 && ['drives', 'charges'].includes(suffix[1]) : suffix.length === 1)
        if (!validSuffix) continue
        const known = namespace === 'tpms' ? Array.isArray(value.points) : namespace === 'events' ? record(value.sources) !== null :
          namespace === 'manual-trips' ? Array.isArray(value.trips) : namespace === 'charge-cost' ? Array.isArray(value.rows) :
            namespace === 'tpms-profile' ? value.source === 'user_configured' && validTpmsProfile(value.profile) :
              value.source === 'user_configured' && validVehicleAppearance(value.config)
        if (known) storage.removeStorageSync(key)
      }
    } catch { /* Preserve unreadable/unknown records and continue checking other exact owned keys. */ }
  }
}
