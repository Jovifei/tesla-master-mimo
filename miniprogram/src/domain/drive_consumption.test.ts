import { expect, it } from 'vitest'
import { driveConsumptionPoints, driveEnergyReading, energyMetricValue } from './drive_consumption'
import type { DriveEvidencePoint } from '../services/analysis_types'
import type { DriveEnergy } from '../services/types'

const point = (powerKw: number | null, speedKmh: number | null): DriveEvidencePoint => ({ date: '2026-11-30T00:00:00Z', powerKw, speedKmh, batteryLevel: null, elevationM: null, latitude: null, longitude: null })
it('converts contemporaneous kW and km/h to kWh/100km, retaining real zero and regeneration', () => {
  expect(driveConsumptionPoints([point(12, 60), point(0, 60), point(-6, 60)]).map(p => p.value)).toEqual([20, 0, -10])
})
it('leaves unknown power, standstill and invalid speed as actual gaps without borrowing another sample', () => {
  const inputs = [point(null, 60), point(12, 0), point(12, null), point(12, Infinity), point(Infinity, 50)]
  expect(driveConsumptionPoints(inputs)).toEqual(inputs.map(p => ({ date: p.date, value: null })))
})

const energy = (energyKwh: number | null, quality: 'reported' | 'estimated' | 'unknown' = 'reported'): DriveEnergy => ({
  energyKwh, efficiencyWhKm: 999, quality, source: 'api', reason: null, coverageRatio: 1,
  coverageSeconds: 600, observedEnergyKwh: null, evidence: null,
})
it.each([3.6, 0, -3.6])('uses qualified net energy %s and unified distance for the average', total => {
  expect(driveEnergyReading({ distanceKm: 20, energy: energy(total) }).averageKwh100Km).toBe(5 * total)
})
it.each([0, null, NaN, Infinity, -20])('retains total energy but does not divide by invalid distance %s', distanceKm => {
  const reading = driveEnergyReading({ distanceKm, energy: energy(3.6) })
  expect(reading.totalKwh).toBe(3.6)
  expect(reading.averageKwh100Km).toBeNull()
  expect(reading.note).toContain('缺少有效整程里程')
})
it('labels covered energy separately and does not extrapolate it to a whole-trip average', () => {
  const reading = driveEnergyReading({ distanceKm: 20, energy: energy(null, 'unknown'), coveredEnergy: { energyKwh: -0.42, coverageRatio: 0.7 } })
  expect(reading.totalKwh).toBeNull()
  expect(reading.averageKwh100Km).toBeNull()
  expect(reading.note).toContain('片段净电耗（估算） -0.42 kWh')
  expect(reading.note).toContain('70.0%')
})
it('marks estimates and never rounds a measured nonzero energy into a genuine zero', () => {
  const reading = driveEnergyReading({ distanceKm: 20, energy: energy(-0.0001, 'estimated') })
  expect(reading.averageText).toBe('≈-0.0005 kWh/100km')
  expect(reading.note).toContain('-0.0001 kWh')
})

it('marks estimated metrics consistently while preserving reported values, zero and negative values', () => {
  expect(energyMetricValue(18, true, 1)).toBe('≈18.0')
  expect(energyMetricValue(0, true, 1)).toBe('≈0.0')
  expect(energyMetricValue(-0.0001, true, 1)).toBe('≈-0.0001')
  expect(energyMetricValue(18, false, 1)).toBe(18)
  expect(energyMetricValue(null, true, 1)).toBeNull()
})
