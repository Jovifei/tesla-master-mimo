import { mapCoordinate } from './map_coordinate'
import type { DriveEvidencePoint } from '../services/analysis_types'

export const ROUTE_SPEED_BANDS = [
  { below: 30, color: '#2563eb', label: '<30' },
  { below: 60, color: '#16a34a', label: '30–60' },
  { below: 90, color: '#d97706', label: '60–90' },
  { below: Infinity, color: '#dc2626', label: '≥90' },
] as const
export const UNKNOWN_ROUTE_SPEED_COLOR = '#6b7280'

type Coordinate = NonNullable<ReturnType<typeof mapCoordinate>>
type RouteLine = { points: Coordinate[]; color: string; width: number }

/** Each edge uses its two measured speeds. Missing coordinates break the route. */
export function speedColoredRoute(points: readonly Pick<DriveEvidencePoint, 'latitude' | 'longitude' | 'speedKmh'>[]) {
  const polylines: RouteLine[] = []
  const allValidPoints: Coordinate[] = []
  let previous: { coordinate: Coordinate; speed: number | null } | null = null
  let lineIndex = -1
  for (const point of points) {
    const coordinate = mapCoordinate(point.latitude, point.longitude)
    if (!coordinate) {
      previous = null
      lineIndex = -1
      continue
    }
    allValidPoints.push(coordinate)
    const speed = point.speedKmh != null && Number.isFinite(point.speedKmh) && point.speedKmh >= 0 ? point.speedKmh : null
    if (previous) {
      const average = previous.speed != null && speed != null ? previous.speed / 2 + speed / 2 : null
      const color = average == null ? UNKNOWN_ROUTE_SPEED_COLOR : ROUTE_SPEED_BANDS.find(band => average < band.below)!.color
      const line = polylines[lineIndex]
      if (line?.color === color) {
        line.points.push(coordinate)
      } else {
        lineIndex = polylines.length
        polylines.push({ points: [previous.coordinate, coordinate], color, width: 4 })
      }
    }
    previous = { coordinate, speed }
  }
  return { polylines, allValidPoints }
}
