import type { DriveEvidencePoint } from '../services/analysis_types'

/** The instantaneous rate uses power and speed from the same reported point; standstill has no distance denominator. */
export function driveConsumptionPoints(points: readonly DriveEvidencePoint[]): { date: string; value: number | null }[] {
  return points.map(point => {
    const power = point.powerKw, speed = point.speedKmh
    const value = power != null && Number.isFinite(power) && speed != null && Number.isFinite(speed) && speed > 0
      ? power / speed * 100 : null
    return { date: point.date, value: value != null && Number.isFinite(value) ? value : null }
  })
}
