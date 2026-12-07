import type { DriveEvidencePoint } from '../services/analysis_types'
import type { Drive } from '../services/types'

const decimal = (value: number, digits: number): string => {
  const rounded = value.toFixed(digits)
  return Number(rounded) === 0 && value !== 0 ? String(value) : rounded
}

export function energyMetricValue(value: number | null, estimated: boolean, digits: number): number | string | null {
  return value !== null && estimated ? `≈${decimal(value, digits)}` : value
}

/** Drive.energy has already passed the net-energy contract; legacy display scalars cannot replace that proof. */
export function driveEnergyReading(drive: Pick<Drive, 'energy' | 'distanceKm' | 'coveredEnergy'>) {
  const energy = drive.energy
  const totalKwh = energy && (energy.quality === 'reported' || energy.quality === 'estimated') &&
    energy.energyKwh != null && Number.isFinite(energy.energyKwh) ? energy.energyKwh : null
  const distance = drive.distanceKm
  const average = totalKwh != null && distance != null && Number.isFinite(distance) && distance > 0 ? 100 * totalKwh / distance : null
  const averageKwh100Km = average != null && Number.isFinite(average) ? average : null
  const estimated = energy?.quality === 'estimated'
  const covered = drive.coveredEnergy
  const carryNote = energy?.evidence?.gap_fill_method === 'last_valid_sample' ? '；缺采样时段沿用该行程上一有效功率' : ''
  const note = totalKwh != null
    ? `整程净电耗${estimated ? '（估算）' : ''} ${decimal(totalKwh, 2)} kWh${carryNote}${averageKwh100Km == null ? '；缺少有效整程里程，暂不计算平均值。' : ''}`
    : covered && Number.isFinite(covered.energyKwh) && Number.isFinite(covered.coverageRatio) && covered.coverageRatio > 0 && covered.coverageRatio < 1
      ? `片段净电耗（估算） ${decimal(covered.energyKwh, 2)} kWh，时间覆盖 ${decimal(covered.coverageRatio * 100, 1)}%；缺少合格整程净电耗。`
      : '缺少合格整程净电耗，暂不计算平均值。'
  return { totalKwh, averageKwh100Km, estimated, note,
    averageText: averageKwh100Km == null ? '--' : `${estimated ? '≈' : ''}${decimal(averageKwh100Km, 1)} kWh/100km` }
}

/** The instantaneous rate uses power and speed from the same reported point; standstill has no distance denominator. */
export function driveConsumptionPoints(points: readonly DriveEvidencePoint[]): { date: string; value: number | null }[] {
  return points.map(point => {
    const power = point.powerKw, speed = point.speedKmh
    const value = power != null && Number.isFinite(power) && speed != null && Number.isFinite(speed) && speed > 0
      ? power / speed * 100 : null
    return { date: point.date, value: value != null && Number.isFinite(value) ? value : null }
  })
}
