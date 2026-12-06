import type { Drive } from '../services/types'
import { formatRouteAddresses, toChineseDisplayAddress } from './address_display'
import { driveEnergyReading } from './drive_consumption'

/**
 * Dashboard "最近行程" card model + location-card text, aligned with the
 * Android App (DashboardRecentDriveCard / VehicleStatusPresentation
 * .locationDisplay): geofence name wins, then an address. The
 * miniprogram has no client reverse-geocoder, so the address step uses
 * the latest drive's end address — but only when the car is still
 * within 300 m of that drive's end point, i.e. it has not moved since
 * the trip ended. The final fallback mirrors the App's raw-coordinate
 * branch ("%.4f, %.4f"); with no GPS at all the page shows 等待车端 GPS.
 */

export type RecentDriveCardModel = {
  routeText: string
  endTimeText: string
  distanceText: string
  socRangeText: string | null
  capsules: { label: string; value: string }[]
  energyNote: string
}

const UNKNOWN = '未知'

function formatEndTime(endDate: string | null): string {
  if (!endDate) return ''
  const parsed = new Date(endDate)
  if (Number.isNaN(parsed.getTime())) return endDate.slice(0, 16).replace('T', ' ')
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
}

export function recentDriveCardModel(drive: Drive): RecentDriveCardModel {
  const [startText, endText] = formatRouteAddresses(drive.startAddress, drive.endAddress, UNKNOWN)
  const routeText =
    startText === UNKNOWN && endText === UNKNOWN
      ? UNKNOWN
      : startText === UNKNOWN
        ? endText
        : endText === UNKNOWN || startText === endText
          ? startText
          : `${startText} → ${endText}`

  const distanceText =
    drive.distanceKm != null && drive.distanceKm >= 0 ? `${drive.distanceKm.toFixed(1)} km` : '--'
  const durationText =
    drive.durationMinutes != null && drive.durationMinutes >= 0
      ? `${Math.round(drive.durationMinutes)} min`
      : '--'
  const energy = driveEnergyReading(drive)
  const speedText =
    drive.speedMaxKmh != null && drive.speedMaxKmh >= 0 ? `${Math.round(drive.speedMaxKmh)} km/h` : '--'

  const validSoc = (value: number | null) => value != null && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null
  const startSoc = validSoc(drive.startBatteryLevel)
  const endSoc = validSoc(drive.endBatteryLevel)
  // App UnitFormatter.formatSocRange: a missing side renders as "—", never dropped.
  const socText = (value: number | null) => value == null ? '—' : `${value}%`
  const socRangeText =
    startSoc != null || endSoc != null
      ? `${socText(startSoc)} → ${socText(endSoc)}`
      : null

  return {
    routeText,
    endTimeText: formatEndTime(drive.endDate),
    distanceText,
    socRangeText,
    energyNote: energy.note,
    capsules: [
      { label: '能耗', value: energy.averageText },
      { label: '极速', value: speedText },
      { label: '里程', value: distanceText },
      { label: '时长', value: durationText },
    ],
  }
}

function haversineKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = (deg: number) => (deg * Math.PI) / 180
  const dLat = rad(bLat - aLat)
  const dLng = rad(bLng - aLng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2
  return 6371 * 2 * Math.asin(Math.sqrt(h))
}

export function locationDisplayText(input: {
  geofence?: string | null
  location?: { latitude: number; longitude: number } | null
  recentDrive?: Drive | null
}): string | null {
  const geofence = input.geofence?.trim()
  if (geofence) return geofence
  const location = input.location
  if (!location) return null
  // (0, 0) is the "no GPS fix yet" sentinel, not a real position — the page
  // then falls back to the App's 等待车端 GPS wording.
  if (location.latitude === 0 && location.longitude === 0) return null
  const drive = input.recentDrive
  if (
    drive?.endAddress &&
    drive.endLatitude != null &&
    drive.endLongitude != null &&
    haversineKm(location.latitude, location.longitude, drive.endLatitude, drive.endLongitude) <= 0.3
  ) {
    const address = toChineseDisplayAddress(drive.endAddress) ?? drive.endAddress.trim()
    if (address) return address
  }
  // App locationDisplay: without a geofence or cached address the card shows
  // raw coordinates — "%.4f, %.4f" — never an invented affordance label.
  return `${location.latitude.toFixed(4)}, ${location.longitude.toFixed(4)}`
}
