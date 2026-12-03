import { expect, it } from 'vitest'
import { driveConsumptionPoints } from './drive_consumption'
import type { DriveEvidencePoint } from '../services/analysis_types'

const point = (powerKw: number | null, speedKmh: number | null): DriveEvidencePoint => ({ date: '2026-11-30T00:00:00Z', powerKw, speedKmh, batteryLevel: null, elevationM: null, latitude: null, longitude: null })
it('converts contemporaneous kW and km/h to kWh/100km, retaining real zero and regeneration', () => {
  expect(driveConsumptionPoints([point(12, 60), point(0, 60), point(-6, 60)]).map(p => p.value)).toEqual([20, 0, -10])
})
it('leaves unknown power, standstill and invalid speed as actual gaps without borrowing another sample', () => {
  const inputs = [point(null, 60), point(12, 0), point(12, null), point(12, Infinity), point(Infinity, 50)]
  expect(driveConsumptionPoints(inputs)).toEqual(inputs.map(p => ({ date: p.date, value: null })))
})
