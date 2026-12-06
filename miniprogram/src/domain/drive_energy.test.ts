import { describe, expect, it, vi } from 'vitest'
import type { Car, Charge, Drive, EnergyContract, EnergyMetric, RawDrive } from '../services/types'
import { driveEnergyReceipt, mergeChargeEnergyRecord, mergeDriveEnergyRecord, readCoveredDriveEnergy, resolveChargeEnergy, resolveDriveEnergy, restoreDriveEnergy, sameEnergyInstant } from './drive_energy'

const start = '2026-10-14T00:00:00.000000001Z', end = '2026-10-14T00:01:00.000000001Z'
const raw = (extra: Partial<RawDrive> = {}): RawDrive => ({ drive_id: 4, start_date: start, end_date: end,
  source: 'telemetry_mqtt', odometer_details: { odometer_distance: 2 }, battery_details: { start_battery_level: 80, end_battery_level: 79 }, ...extra })
const car: Car = { id: 7, stableId: 'vehicle-a', name: null, model: 'Y', trim: 'Long Range AWD', exteriorColor: null, wheelType: null, displayName: null }
const reported = (value: number | null, extra: Partial<EnergyMetric> = {}): EnergyMetric => ({ value_kwh: value, unit: 'kWh', method: 'api_reported_net',
  measurement_point: 'reported_net', source: 'telemetry_mqtt', quality: 'reported', start_date: start, end_date: end, ...extra })
const drive = (input: RawDrive, vehicle?: Car): Drive => {
  const energyReceipt = driveEnergyReceipt(input), energy = resolveDriveEnergy(energyReceipt, vehicle)
  return { id: 'drive-4', sessionId: null, startDate: input.start_date ?? null, endDate: input.end_date ?? null, source: input.source ?? null,
    startAddress: null, endAddress: null, durationMinutes: null, distanceKm: input.odometer_details?.odometer_distance ?? null,
    startBatteryLevel: input.battery_details?.start_battery_level ?? null, endBatteryLevel: input.battery_details?.end_battery_level ?? null,
    energyConsumedKwh: energy.energyKwh, efficiencyWhKm: energy.efficiencyWhKm, energy, energyReceipt,
    startLatitude: null, startLongitude: null, endLatitude: null, endLongitude: null, qualityState: 'observed', qualityReason: null }
}

it('accepts an exact drive-local covered estimate without promoting it into net energy', () => {
  const covered = { value_kwh: -0.12, unit: 'kWh', source: 'telemetry_mqtt', method: 'pack_power_integral',
    measurement_point: 'battery_terminal', start_date: start, end_date: end, coverage_seconds: 45, coverage_ratio: 0.75 }
  const input = raw({ covered_net_energy: covered, battery_details: null })
  expect(readCoveredDriveEnergy(input)).toEqual({ energyKwh: -0.12, coverageRatio: 0.75 })
  expect(resolveDriveEnergy(driveEnergyReceipt(input)).energyKwh).toBeNull()
  expect(readCoveredDriveEnergy(raw({ covered_net_energy: { ...covered, coverage_seconds: 22 } }))).toBeNull()
  expect(readCoveredDriveEnergy(raw({ covered_net_energy: { ...covered, start_date: start.replace('001Z', '002Z') } }))).toBeNull()
  expect(readCoveredDriveEnergy(raw({ covered_net_energy: { ...covered, value_kwh: 0 } }))).toEqual({ energyKwh: 0, coverageRatio: 0.75 })
})

describe('qualified per-drive energy inputs', () => {
  it('estimates independently when Fleet explicitly lacks a verified net-energy value', () => {
    const energy_contract: EnergyContract = { version: 1, net_energy: { value_kwh: null, unit: 'kWh',
      source: 'telemetry_mqtt', quality: 'unknown', reason: 'no_verified_driving_net_energy' } }
    const result = resolveDriveEnergy(raw({ energy_contract }), car)
    expect(result.energyKwh).toBeCloseTo(0.784, 12)
    expect(result).toMatchObject({ source: 'soc_capacity_estimate', quality: 'estimated',
      evidence: { method: 'soc_capacity_estimate', start_soc: 80, end_soc: 79 } })
    expect(resolveDriveEnergy(raw({ energy_contract })).energyKwh).toBeNull()
    expect(resolveDriveEnergy(raw({ energy_contract, battery_details: { start_battery_level: 80, end_battery_level: 80 } }), car).energyKwh).toBeNull()
    expect(resolveDriveEnergy(raw({ energy_contract, end_date: null }), car).energyKwh).toBeNull()

    const samples = [0, 15, 30, 45, 60].map(seconds => ({ date: `2026-10-14T00:${seconds === 60 ? '01' : '00'}:${String(seconds % 60).padStart(2, '0')}.000000001Z`, power: 10 }))
    // The deployed Fleet route does not establish that its power field is drive power.
    expect(resolveDriveEnergy(raw({ energy_contract, battery_details: null, drive_details: samples })).energyKwh).toBeNull()
    const reopened = JSON.parse(JSON.stringify(driveEnergyReceipt(raw({ energy_contract }))))
    expect(resolveDriveEnergy(reopened, car).energyKwh).toBeCloseTo(0.784, 12)
  })

  it('does not estimate over other or contradictory explicit unknown contracts', () => {
    const sentinel: EnergyMetric = { value_kwh: null, unit: 'kWh', source: 'telemetry_mqtt', quality: 'unknown', reason: 'no_verified_driving_net_energy' }
    const rejected: EnergyContract[] = [
      { version: 2, net_energy: sentinel },
      { version: 1, net_energy: { ...sentinel, source: 'other_source' } },
      { version: 1, net_energy: { ...sentinel, unit: 'Wh' } },
      { version: 1, net_energy: { ...sentinel, reason: 'provider_energy_unsupported' } },
      { version: 1, net_energy: { ...sentinel, value_kwh: 0 } },
      { version: 1, net_energy: { ...sentinel, method: 'api_reported_net' } },
    ]
    for (const energy_contract of rejected) expect(resolveDriveEnergy(raw({ energy_contract }), car).energyKwh).toBeNull()
    expect(resolveDriveEnergy(raw({ source: 'teslamate_archive', energy_contract: { version: 1, net_energy: sentinel } }), car).energyKwh).toBeNull()
    for (const malformed of [{ value_kwh: '7' }, { method: {} }, { start_date: 123 }]) {
      const net_energy = { ...sentinel, ...malformed } as unknown as EnergyMetric
      const receipt = driveEnergyReceipt(raw({ energy_contract: { version: 1, net_energy } }))
      expect(resolveDriveEnergy(receipt, car).energyKwh).toBeNull()
      expect(resolveDriveEnergy(JSON.parse(JSON.stringify(receipt)), car).energyKwh).toBeNull()
    }
  })

  it('rejects default capacity assumptions while retaining explicit capacity for unknown models', () => {
    for (const model of [null, '', 'unknown', 'Roadster']) {
      const vehicle = { ...car, model }
      expect(resolveDriveEnergy(raw(), vehicle).energyKwh).toBeNull()
      expect(resolveDriveEnergy(raw(), { ...vehicle, capacityKwh: 70, capacityBasis: 'provided_capacity' }).energyKwh).toBeCloseTo(0.7)
    }
    const m: EnergyMetric = { ...reported(0.6), quality: 'estimated', method: 'soc_capacity_estimate', measurement_point: 'battery_soc',
      coverage_kind: 'endpoints', coverage_ratio: 1, capacity_kwh: 60, capacity_basis: 'default_assumption',
      calculation_version: 1, start_soc: 80, end_soc: 79 }
    expect(resolveDriveEnergy(raw({ energy_contract: { net_energy: m } })).energyKwh).toBeNull()
  })
  it('keeps reported zero and signed net energy separate from missing', () => {
    for (const value of [0, -0.25, 0.5]) {
      const energy = resolveDriveEnergy(raw({ energy_contract: { version: 1, net_energy: reported(value) } }))
      expect(energy.energyKwh).toBe(value); expect(energy.efficiencyWhKm).toBe(value * 500)
      expect(energy.quality).toBe('reported')
    }
    expect(resolveDriveEnergy(raw({ energy_contract: { net_energy: reported(null) } })).energyKwh).toBeNull()
  })

  it('rejects malformed contract versions, units, purpose and exact nanosecond window mismatches', () => {
    expect(sameEnergyInstant(start, '2026-10-14T08:00:00.000000001+08:00')).toBe(true)
    expect(sameEnergyInstant(start, '2026-10-14T00:00:00Z')).toBe(false)
    const bad: EnergyContract[] = [{ version: 2, net_energy: reported(2) }, { version: null, net_energy: reported(2) },
      { net_energy: reported(2, { unit: 'Wh' }) }, { net_energy: reported(2, { measurement_point: 'battery_input' }) },
      { net_energy: reported(2, { start_date: '2026-10-14T00:00:00Z' }) },
      { net_energy: reported(2, { source: 'other_source' }) }, { net_energy: reported(Infinity) }]
    for (const energy_contract of bad) expect(resolveDriveEnergy(raw({ energy_contract })).energyKwh).toBeNull()
    expect(resolveDriveEnergy(raw({ energy_contract: { net_energy: reported(1, { start_date: '2026-10-14T08:00:00.000000001+08:00' }) } })).energyKwh).toBe(1)
  })

  it('requires real nominal endpoints, source field, activity and no-charge proof', () => {
    const nominal: EnergyMetric = { ...reported(-0.2), quality: 'estimated', method: 'energy_remaining_delta', measurement_point: 'nominal_battery_remaining',
      source_field: 'EnergyRemaining', time_basis: 'collector_received_at', coverage_kind: 'endpoints', coverage_ratio: 1,
      observed_start_at: start, observed_end_at: end, activity_evidence: 'continuous_drive_no_charging_with_valid_endpoints' }
    expect(resolveDriveEnergy(raw({ energy_contract: { net_energy: nominal } })).energyKwh).toBe(-0.2)
    const bad: EnergyMetric[] = [{ ...nominal, activity_evidence: undefined }, { ...nominal, activity_evidence: 'charging_during_window' },
      { ...nominal, source_field: 'BatteryLevel' }, { ...nominal, time_basis: 'source_report' },
      { ...nominal, observed_start_at: null }, { ...nominal, observed_end_at: '2026-10-14T00:02:00Z' },
      { ...nominal, observed_start_at: '2026-10-14T00:00:31Z' }, { ...nominal, observed_end_at: start },
      { ...nominal, observed_start_at: '2026-10-14T00:00:05Z', observed_end_at: '2026-10-14T00:00:55Z' }]
    for (const m of bad) expect(resolveDriveEnergy(raw({ energy_contract: { net_energy: m } })).energyKwh).toBeNull()
  })

  it('uses complete trapezoids, replay deduplication and nanosecond timestamp identity', () => {
    const drive_details = [0, 15, 30, 45, 60].map(seconds => ({ date: `2026-10-14T00:${seconds === 60 ? '01' : '00'}:${String(seconds % 60).padStart(2, '0')}.000000001Z`, power: 10 }))
    const result = resolveDriveEnergy(raw({ drive_details: [...drive_details, drive_details[2]] }))
    expect(result.energyKwh).toBeCloseTo(1 / 6, 12)
    expect(result.coverageSeconds).toBe(60); expect(result.coverageRatio).toBe(1)
    expect(result.source).toBe('power_samples'); expect(result.quality).toBe('estimated')
  })

  it('keeps partial power diagnostic while SOC uses an explicit capacity assumption', () => {
    const input = raw({ drive_details: [{ date: start, power: 10 }, { date: '2026-10-14T00:00:10.000000001Z', power: 10 }] })
    const result = resolveDriveEnergy(input, car)
    expect(result.energyKwh).toBeCloseTo(0.784, 12)
    expect(result.evidence).toMatchObject({ method: 'soc_capacity_estimate', coverage_kind: 'endpoints', capacity_kwh: 78.4,
      capacity_basis: 'model_trim_assumption', calculation_version: 1, start_soc: 80, end_soc: 79 })
    expect(result.observedEnergyKwh).toBeCloseTo(1 / 36, 12)
    expect(resolveDriveEnergy(raw(), { ...car, capacityKwh: 70, capacityBasis: 'api_reported_current_capacity' }).energyKwh).toBeCloseTo(0.7, 12)
  })

  it('only permits the unchanged-SOC power fallback above 85% and never manufactures zero', () => {
    const points = (seconds: number) => [{ date: `2026-10-14T00:00:${String(seconds).padStart(2, '0')}.000000001Z`, power: 10 },
      { date: '2026-10-14T00:00:30.000000001Z', power: 10 }, { date: end, power: 10 }]
    const input = raw({ battery_details: { start_battery_level: 80, end_battery_level: 80 } })
    expect(resolveDriveEnergy({ ...input, drive_details: points(9) }).source).toBe('power_samples')
    expect(resolveDriveEnergy({ ...input, drive_details: points(10) }).energyKwh).toBeNull()
    expect(resolveDriveEnergy(input).energyKwh).toBeNull()
    expect(resolveDriveEnergy({ ...input, drive_details: [{ date: start, power: 10 }, { date: end, power: 10 }] }).energyKwh).toBeNull()
  })

  it('barriers and invalid sample dates cannot become complete power evidence', () => {
    const middle = '2026-10-14T00:00:30.000000001Z'
    const samples = [{ date: start, power: 10 }, { date: middle, power: 10 }, { date: end, power: 10 }]
    const input = raw({ battery_details: null })
    expect(resolveDriveEnergy({ ...input, drive_details: [...samples, { date: middle, power: 20 }] }).energyKwh).toBeNull()
    expect(resolveDriveEnergy({ ...input, drive_details: [samples[0], { date: middle, power: null }, samples[2]] }).energyKwh).toBeNull()
    expect(resolveDriveEnergy({ ...input, drive_details: [...samples, { date: 'invalid', power: 10 }] }).energyKwh).toBeNull()
    expect(sameEnergyInstant('2026-02-30T00:00:00Z', '2026-03-02T00:00:00Z')).toBe(false)
  })

  it('never uses the unchanged-SOC fallback across unplaceable or explicitly foreign power samples', () => {
    const points = [start, '2026-10-14T00:00:30.000000001Z', end].map(date => ({ date, power: 10 }))
    const input = raw({ source: 'telemetry_mqtt', battery_details: { start_battery_level: 80, end_battery_level: 80 } })
    expect(resolveDriveEnergy({ ...input, drive_details: points }).source).toBe('power_samples')
    for (const foreign of [{ date: 'invalid', power: 10 }, { ...points[1], source: 'teslamate_archive' },
      { ...points[1], source_instance_id: 'unverified' }, { ...points[1], vehicle_uid: 'unverified' },
      { ...points[1], account_id: 'unverified' }]) {
      expect(resolveDriveEnergy({ ...input, drive_details: [...points, foreign] }).energyKwh).toBeNull()
    }
    expect(resolveDriveEnergy({ ...input, drive_details: points.map(point => ({ ...point, source: 'telemetry_mqtt' })) }).source).toBe('power_samples')
  })

  it('retains bounded parsed input without route arrays, locations or unknown fields', () => {
    const input = { ...raw(), drive_details: [{ date: start, power: 10 }, { date: end, power: 10 }], start_address: 'private address',
      start_latitude: 10, access_token: 'must not persist', ignored: Array(100).fill('unexpected') }
    const receipt = driveEnergyReceipt(input)
    expect(Object.keys(receipt)).not.toContain('drive_details')
    expect(JSON.stringify(receipt)).not.toMatch(/private address|access_token|unexpected|start_latitude/)
    expect(receipt.parsedEnergyVersion).toBe(1)
  })
})

describe('canonical drive and charge energy merge', () => {
  it('retains a bound Fleet SOC estimate through a weak same-window summary', () => {
    const energy_contract: EnergyContract = { version: 1, net_energy: { value_kwh: null, unit: 'kWh',
      source: 'telemetry_mqtt', quality: 'unknown', reason: 'no_verified_driving_net_energy' } }
    const prior = drive(raw({ energy_contract }), car)
    const weak = drive(raw({ energy_contract: null, battery_details: null, odometer_details: null }))
    const next = mergeDriveEnergyRecord(prior, weak, prior)
    expect(next.energyConsumedKwh).toBeCloseTo(0.784, 12)
    expect(next.energy?.quality).toBe('estimated')
    const reopened = JSON.parse(JSON.stringify(next)) as Drive
    expect(mergeDriveEnergyRecord(reopened, weak, reopened).energyConsumedKwh).toBeCloseTo(0.784, 12)
  })

  it('does not reuse cached estimate capacity when its source or SOC conflicts with the receipt', () => {
    const energy_contract: EnergyContract = { version: 1, net_energy: { value_kwh: null, unit: 'kWh',
      source: 'telemetry_mqtt', quality: 'unknown', reason: 'no_verified_driving_net_energy' } }
    const prior = drive(raw({ energy_contract }), car)
    const weak = drive(raw({ energy_contract: null, battery_details: null, odometer_details: null }))
    const evidence = prior.energy!.evidence!
    for (const changed of [
      { ...evidence, source: 'teslamate_archive' },
      { ...evidence, end_soc: 78, value_kwh: 1.568 },
    ]) {
      const forged = JSON.parse(JSON.stringify({ ...prior, energy: { ...prior.energy, evidence: changed } })) as Drive
      for (const summary of [weak, { ...weak, energyReceipt: undefined }, { ...weak, source: 'fleet_api' }]) {
        expect(mergeDriveEnergyRecord(forged, summary, forged).energyConsumedKwh).toBeNull()
      }
    }
    const wrongWindow = { ...prior, energyReceipt: { ...prior.energyReceipt, end_date: '2026-10-14T00:02:00Z' } }
    for (const summary of [{ ...weak, energyReceipt: undefined }, { ...weak, source: 'fleet_api' }]) {
      expect(mergeDriveEnergyRecord(wrongWindow, summary, wrongWindow).energyConsumedKwh).toBeNull()
    }
  })

  it('keeps known SOC and distance through same-window weak null scalar fields', () => {
    const prior = drive(raw(), car)
    const weak = drive(raw({ battery_details: { start_battery_level: null, end_battery_level: null },
      odometer_details: { odometer_distance: null }, energy_contract: null }))
    const next = mergeDriveEnergyRecord(prior, weak, prior)
    expect(next.energyConsumedKwh).toBeCloseTo(0.784, 12)
    expect([next.startBatteryLevel, next.endBatteryLevel, next.distanceKm, next.efficiencyWhKm]).toEqual([80, 79, 2, 392])
  })
  it('keeps reported energy efficiency when a weak summary has a null distance', () => {
    const prior = drive(raw({ energy_contract: { version: 1, net_energy: reported(-0.25) } }))
    const weak = drive(raw({ odometer_details: { odometer_distance: null }, energy_contract: null }))
    const next = mergeDriveEnergyRecord(prior, weak, prior)
    expect(next.energyConsumedKwh).toBe(-0.25)
    expect(next.distanceKm).toBe(2)
    expect(next.efficiencyWhKm).toBe(-125)
  })

  it('retains weak numeric nulls without masking real zero, unknown contracts or changed scopes', () => {
    const prior = drive(raw(), car)
    const zero = drive(raw({ battery_details: { start_battery_level: 0, end_battery_level: 0 }, odometer_details: { odometer_distance: 0 } }))
    const corrected = mergeDriveEnergyRecord(prior, zero, prior)
    expect(corrected).toMatchObject({ startBatteryLevel: 0, endBatteryLevel: 0, distanceKm: 0, energyConsumedKwh: null, efficiencyWhKm: null })
    const input = { battery_details: { start_battery_level: null, end_battery_level: null },
      odometer_details: { odometer_distance: null }, energy_contract: null }
    const unknown = drive(raw({ ...input, energy_contract: { version: 1, net_energy: reported(null, { quality: 'unknown' }) } }))
    const revoked = mergeDriveEnergyRecord(prior, unknown, prior)
    expect(revoked).toMatchObject({ startBatteryLevel: 80, endBatteryLevel: 79, distanceKm: 2, energyConsumedKwh: null })
    for (const changed of [
      drive(raw({ ...input, source: 'teslamate_archive' })),
      drive(raw({ ...input, end_date: '2026-10-14T00:02:00Z' })),
      { ...drive(raw(input)), id: 'drive-5' },
    ]) expect(mergeDriveEnergyRecord(prior, changed, changed)).toMatchObject({
      startBatteryLevel: null, endBatteryLevel: null, distanceKm: null, energyConsumedKwh: null, efficiencyWhKm: null,
    })
  })
  it('keeps the first equally qualified capacity and only upgrades a stronger basis', () => {
    const original = drive(raw(), { ...car, capacityKwh: 90, capacityBasis: 'api_reported_current_capacity' })
    const late = drive(raw(), { ...car, capacityKwh: 60, capacityBasis: 'api_reported_current_capacity' })
    const next = mergeDriveEnergyRecord(original, late, original)
    expect(next.energyConsumedKwh).toBeCloseTo(0.9, 12)
    expect(next.energy?.evidence?.capacity_kwh).toBe(90)
    const correction = drive(raw({ battery_details: { start_battery_level: 80, end_battery_level: 78 } }), { ...car, capacityKwh: 60, capacityBasis: 'api_reported_current_capacity' })
    expect(mergeDriveEnergyRecord(next, correction, next).energyConsumedKwh).toBeCloseTo(1.8, 12)
    const guessed = drive(raw(), car)
    expect(mergeDriveEnergyRecord(guessed, original, guessed).energyConsumedKwh).toBeCloseTo(0.9, 12)
    const otherSource = { ...late, source: 'teslamate_archive', energyReceipt: { ...late.energyReceipt!, source: 'teslamate_archive' } }
    expect(mergeDriveEnergyRecord(original, otherSource, otherSource).energy?.evidence?.capacity_kwh).not.toBe(90)
  })

  it('preserves a real legacy report through same-input weak null without upgrading a display scalar', () => {
    const original = drive(raw({ source: 'teslamate_archive', energy_consumed_net: 8 }))
    const weak = drive(raw({ source: 'teslamate_archive', energy_consumed_net: null }))
    const next = mergeDriveEnergyRecord(original, weak, original)
    expect(next.energyConsumedKwh).toBe(8)
    expect(next.energy?.quality).toBe('reported')
    expect(next.energyReceipt?.energy_consumed_net).toBe(8)
    expect(next.energyReceipt?.energy_contract).toBeUndefined()
    const reopened = JSON.parse(JSON.stringify(next)) as Drive
    expect(mergeDriveEnergyRecord(reopened, weak, reopened).energyConsumedKwh).toBe(8)
    const zero = drive(raw({ source: 'teslamate_archive', energy_consumed_net: 0 }))
    expect(mergeDriveEnergyRecord(next, zero, next).energyConsumedKwh).toBe(0)
    const providedCapacity = { ...car, capacityKwh: 60, capacityBasis: 'provided_capacity' }
    const corrected = drive(raw({ source: 'teslamate_archive', energy_consumed_net: null, battery_details: { start_battery_level: 80, end_battery_level: 78 } }), providedCapacity)
    expect(mergeDriveEnergyRecord(next, corrected, next).energyConsumedKwh).toBeCloseTo(1.2, 12)
    const distanceCorrection = drive(raw({ source: 'teslamate_archive', energy_consumed_net: null, odometer_details: { odometer_distance: 4 } }), providedCapacity)
    expect(mergeDriveEnergyRecord(next, distanceCorrection, next).efficiencyWhKm).toBeCloseTo(150, 12)
    const moved = drive(raw({ source: 'teslamate_archive', end_date: '2026-10-14T00:02:00Z', energy_consumed_net: null }))
    expect(mergeDriveEnergyRecord(next, moved, moved).energyConsumedKwh).not.toBe(8)
    const unknown = drive(raw({ source: 'teslamate_archive', energy_consumed_net: null, energy_contract: { version: 1, net_energy: reported(null, { source: 'teslamate_archive', quality: 'unknown' }) } }))
    const revoked = mergeDriveEnergyRecord(next, unknown, next)
    expect(revoked.energyConsumedKwh).toBeNull()
    expect(mergeDriveEnergyRecord(revoked, weak, revoked).energyConsumedKwh).toBeNull()
  })

  it('recomputes corrected SOC and distance with retained stronger capacity and survives JSON reopening', () => {
    const prior = drive(raw(), car)
    const incoming = drive(raw({ battery_details: { start_battery_level: 80, end_battery_level: 78 }, odometer_details: { odometer_distance: 4 } }))
    const next = mergeDriveEnergyRecord(prior, incoming, prior)
    expect(next.energyConsumedKwh).toBeCloseTo(1.568, 12)
    expect(next.efficiencyWhKm).toBeCloseTo(392, 12)
    expect(next.endBatteryLevel).toBe(78); expect(next.distanceKm).toBe(4)
    const reopened = JSON.parse(JSON.stringify(next)) as Drive
    const weak = drive({ drive_id: 4, start_date: start, end_date: end, source: 'telemetry_mqtt' })
    const refreshed = mergeDriveEnergyRecord(reopened, weak, reopened)
    expect(refreshed.energyConsumedKwh).toBeCloseTo(1.568, 12)
    expect(refreshed.energy?.evidence?.capacity_basis).toBe('model_trim_assumption')
  })

  it('retains qualified power through weak summaries but revokes explicit unknown immediately', () => {
    const prior = drive(raw({ energy_contract: { version: 1, net_energy: reported(-0.25) } }))
    const weak = drive({ drive_id: 4, start_date: start, end_date: end, source: 'telemetry_mqtt' })
    expect(mergeDriveEnergyRecord(prior, weak, prior).energyConsumedKwh).toBe(-0.25)
    const unknown = drive(raw({ energy_contract: { version: 1, net_energy: reported(null, { quality: 'unknown', reason: 'provider_energy_unsupported' }) } }))
    const revoked = mergeDriveEnergyRecord(prior, unknown, prior)
    expect(revoked.energyConsumedKwh).toBeNull()
    expect(mergeDriveEnergyRecord(revoked, weak, revoked).energyConsumedKwh).toBeNull()
  })

  it('keeps an authoritative unknown contract through a same-window weak null contract', () => {
    const prior = drive(raw({ energy_contract: { version: 1, net_energy: reported(null, { quality: 'unknown', reason: 'provider_energy_unsupported' }) } }))
    const weak = drive(raw({ energy_contract: null }))
    const refreshed = mergeDriveEnergyRecord(prior, weak, prior)
    expect(refreshed.energyConsumedKwh).toBeNull()
    expect(refreshed.energyReceipt?.energy_contract).toEqual(prior.energyReceipt?.energy_contract)
    const reopened = JSON.parse(JSON.stringify(refreshed)) as Drive
    expect(mergeDriveEnergyRecord(reopened, weak, reopened).energyConsumedKwh).toBeNull()
  })

  it('retains a valid contract through weak null but never lends it across source, window or ID', () => {
    const prior = drive(raw({ energy_contract: { version: 1, net_energy: reported(-0.25) } }))
    const weak = drive(raw({ energy_contract: null }))
    expect(mergeDriveEnergyRecord(prior, weak, prior).energyConsumedKwh).toBe(-0.25)
    for (const changed of [
      drive({ drive_id: 4, source: 'teslamate_archive', start_date: start, end_date: end, energy_contract: null }),
      drive({ drive_id: 4, source: 'telemetry_mqtt', start_date: start, end_date: '2026-10-14T00:02:00Z', energy_contract: null }),
      { ...drive({ drive_id: 5, source: 'telemetry_mqtt', start_date: start, end_date: end, energy_contract: null }), id: 'drive-5' },
    ]) {
      const result = mergeDriveEnergyRecord(prior, changed, changed)
      expect(result.energyConsumedKwh).toBeNull()
      expect(result.energyReceipt?.energy_contract).toBeNull()
    }
  })

  it('cannot graft old SOC or energy across source, window, ID or display-only legacy caches', () => {
    const prior = drive(raw(), car)
    const changed = drive({ drive_id: 4, source: 'telemetry_mqtt', start_date: start, end_date: '2026-10-14T00:02:00Z' })
    expect(mergeDriveEnergyRecord(prior, changed, { ...prior, endDate: changed.endDate }).energyConsumedKwh).toBeNull()
    const foreign = drive({ drive_id: 4, source: 'teslamate_archive', start_date: start, end_date: end })
    expect(mergeDriveEnergyRecord(prior, foreign, foreign).energyConsumedKwh).toBeNull()
    const legacy = { ...prior, energy: undefined, energyReceipt: undefined, energyConsumedKwh: 9 }
    expect(mergeDriveEnergyRecord(legacy, legacy, legacy).energyConsumedKwh).toBeNull()
    expect(mergeDriveEnergyRecord(prior, { ...changed, id: 'drive-5' }, changed).energyConsumedKwh).toBeNull()
  })

  it('separates battery and AC input, requires AC mode proof and never integrates charger power', () => {
    const counter = (point: string, value: number): EnergyMetric => ({ ...reported(value), method: 'session_counter_delta', measurement_point: point,
      coverage_kind: 'endpoints', coverage_ratio: 1 })
    const proof: EnergyContract = { version: 1, battery_input: counter('battery_input', 0), ac_input: counter('ac_charger_input', 2),
      charge_mode: 'ac', charge_mode_evidence: 'observed_boundary_modes_no_conflict' }
    const input = { source: 'telemetry_mqtt', start_date: start, end_date: end, energy_contract: proof, charger_power: 20 }
    expect(resolveChargeEnergy(input)).toMatchObject({ batteryInputKwh: 0, acInputKwh: 2, inputEnergyKwh: 2, chargeMode: 'ac' })
    expect(resolveChargeEnergy({ ...input, energy_contract: { ...proof, charge_mode: 'dc' } }).acInputKwh).toBeNull()
    expect(resolveChargeEnergy({ ...input, energy_contract: null }).batteryInputKwh).toBeNull()
    expect(resolveChargeEnergy({ charge_energy_added: -1 }).batteryInputKwh).toBeNull()
    const prior = { id: 'charge-1', source: 'telemetry_mqtt', startDate: start, endDate: end, energy: resolveChargeEnergy(input), energyAddedKwh: 0, energyUsedKwh: 2 } as Charge
    const next = { ...prior, energy: resolveChargeEnergy({ ...input, energy_contract: { version: 1, battery_input: { quality: 'unknown' } } }) }
    expect(mergeChargeEnergyRecord(prior, next, prior).energyAddedKwh).toBeNull()
    expect(mergeChargeEnergyRecord(prior, next, prior).energyUsedKwh).toBeNull()
  })

  it.each([5, 0])('keeps qualified legacy charging %s through absent/null summary but never revives unknown', value => {
    const input = { source: 'teslamate_archive', start_date: start, end_date: end, charge_energy_added: value }
    const prior = { id: 'charge-1', source: input.source, startDate: start, endDate: end,
      energy: resolveChargeEnergy(input), energyAddedKwh: value, energyUsedKwh: null } as Charge
    for (const charge_energy_added of [undefined, null]) {
      const incoming = { ...prior, energy: resolveChargeEnergy({ ...input, charge_energy_added }), energyAddedKwh: null }
      const kept = mergeChargeEnergyRecord(prior, incoming, prior)
      expect(kept.energyAddedKwh).toBe(value)
      const reopened = JSON.parse(JSON.stringify(kept)) as Charge
      expect(mergeChargeEnergyRecord(reopened, incoming, reopened).energyAddedKwh).toBe(value)
      const unknown = { ...incoming, energy: resolveChargeEnergy({ ...input, energy_contract: { version: 1, battery_input: { quality: 'unknown' } } }) }
      const revoked = mergeChargeEnergyRecord(kept, unknown, kept)
      expect(revoked.energyAddedKwh).toBeNull()
      expect(mergeChargeEnergyRecord(revoked, prior, revoked).energyAddedKwh).toBeNull()
      const other = { ...incoming, source: 'telemetry_mqtt' }
      expect(mergeChargeEnergyRecord(prior, other, other).energyAddedKwh).toBeNull()
      const otherId = { ...incoming, id: 'charge-2' }
      expect(mergeChargeEnergyRecord(prior, otherId, otherId).energyAddedKwh).toBeNull()
      const otherWindow = { ...incoming, endDate: '2026-10-14T00:02:00Z' }
      expect(mergeChargeEnergyRecord(prior, otherWindow, otherWindow).energyAddedKwh).toBeNull()
    }
  })

  it('merges independently reported legacy battery and generic input fields without clearing legitimate zero', () => {
    const input = { source: 'teslamate_archive', start_date: start, end_date: end, charge_energy_added: 5, charge_energy_used: 6 }
    const prior = { id: 'charge-1', source: input.source, startDate: start, endDate: end,
      energy: resolveChargeEnergy(input), energyAddedKwh: 5, energyUsedKwh: 6 } as Charge
    const incoming = { ...prior, energy: resolveChargeEnergy({ ...input, charge_energy_added: 0, charge_energy_used: null }), energyAddedKwh: 0, energyUsedKwh: null }
    expect(mergeChargeEnergyRecord(prior, incoming, prior)).toMatchObject({ energyAddedKwh: 0, energyUsedKwh: 6,
      energy: { batteryInputKwh: 0, acInputKwh: null, inputEnergyKwh: 6, quality: 'reported' } })
  })

  it.each(['dc', undefined] as const)('keeps legacy charging input generic without claiming AC for mode %s', mode => {
    const input = { source: 'teslamate_archive', start_date: start, end_date: end,
      charge_energy_added: 5, charge_energy_used: 6, charge_type: mode }
    const energy = resolveChargeEnergy(input)
    expect(energy).toMatchObject({ batteryInputKwh: 5, acInputKwh: null, inputEnergyKwh: 6, evidence: null })
    const prior = { id: 'charge-1', source: input.source, startDate: start, endDate: end,
      energy, energyAddedKwh: 5, energyUsedKwh: 6 } as Charge
    const weak = { ...prior, energy: resolveChargeEnergy({ ...input, charge_energy_added: null, charge_energy_used: null }) }
    const kept = mergeChargeEnergyRecord(prior, weak, prior)
    expect(kept.energy).toMatchObject({ acInputKwh: null, inputEnergyKwh: 6 })
    expect(kept.energyUsedKwh).toBe(6)
    const reopened = JSON.parse(JSON.stringify(kept)) as Charge
    expect(mergeChargeEnergyRecord(reopened, weak, reopened).energy?.inputEnergyKwh).toBe(6)
    const unknown = { ...weak, energy: resolveChargeEnergy({ ...input, energy_contract: { version: 1, battery_input: { quality: 'unknown' }, ac_input: { quality: 'unknown' } } }) }
    const revoked = mergeChargeEnergyRecord(kept, unknown, kept)
    expect(revoked.energy).toMatchObject({ batteryInputKwh: null, acInputKwh: null, inputEnergyKwh: null })
    expect(mergeChargeEnergyRecord(revoked, weak, revoked).energy?.inputEnergyKwh).toBeNull()
    const foreign = { ...weak, source: 'telemetry_mqtt' }
    expect(mergeChargeEnergyRecord(prior, foreign, foreign).energy?.inputEnergyKwh).toBeNull()
  })

  it('demotes old cached AC without a contract to generic input through weak null and reopening', () => {
    const input = { source: 'teslamate_archive', start_date: start, end_date: end, charge_energy_added: 5, charge_energy_used: 6 }
    const old = { id: 'charge-1', source: input.source, startDate: start, endDate: end, energyAddedKwh: 5, energyUsedKwh: 6,
      energy: { ...resolveChargeEnergy(input), acInputKwh: 6 } } as Charge
    const weak = { ...old, energy: resolveChargeEnergy({ ...input, charge_energy_added: null, charge_energy_used: null }) }
    const refreshed = mergeChargeEnergyRecord(old, weak, old)
    expect(refreshed.energy).toMatchObject({ acInputKwh: null, inputEnergyKwh: 6, evidence: null })
    expect(refreshed.energyUsedKwh).toBe(6)
    const reopened = JSON.parse(JSON.stringify(refreshed)) as Charge
    expect(mergeChargeEnergyRecord(reopened, weak, reopened).energy).toMatchObject({ acInputKwh: null, inputEnergyKwh: 6 })
    const unknown = { ...weak, energy: resolveChargeEnergy({ ...input, energy_contract: { version: 1, ac_input: { quality: 'unknown' } } }) }
    const revoked = mergeChargeEnergyRecord(refreshed, unknown, refreshed)
    expect(mergeChargeEnergyRecord(revoked, weak, revoked).energy).toMatchObject({ acInputKwh: null, inputEnergyKwh: null })
  })
})

const calibratedPack = (value: number) => ({ value_kwh: value, unit: 'kWh', method: 'pack_power_integral', measurement_point: 'battery_terminal',
  source: 'telemetry_mqtt', source_field: 'PackVoltage*PackCurrent', quality: 'estimated', start_date: start, end_date: end,
  time_basis: 'collector_received_at', coverage_kind: 'time', coverage_seconds: 55, coverage_ratio: 55 / 60, covered_energy_kwh: value,
  max_pair_skew_seconds: 2, integration_max_gap_seconds: 5, current_polarity: 'negative_current_charging', calibration_basis: 'same_vehicle_charge_counter_soc',
  calibration_sample_count: 20, calibration_agreement_ratio: 0.98, calibration_counter_kwh: 1, calibration_integral_ratio: 0.75,
  calibration_coverage_seconds: 60, calibration_start_date: '2026-10-13T23:58:00Z', calibration_end_date: '2026-10-13T23:59:00Z' })

it('qualifies calibrated battery terminal energy and preserves signed or zero values across receipt serialization', () => {
  for (const value of [-0.25, 0, 1.2]) {
    const input = raw({ energy_contract: { version: 1, net_energy: calibratedPack(value) } })
    for (const receipt of [driveEnergyReceipt(input), JSON.parse(JSON.stringify(driveEnergyReceipt(input)))]) {
      expect(resolveDriveEnergy(receipt)).toMatchObject({ energyKwh: value, efficiencyWhKm: value * 500, quality: 'estimated', source: 'power_samples', evidence: { method: 'pack_power_integral', current_polarity: 'negative_current_charging' } })
    }
  }
})
it.each([
  { unit: 'Wh' }, { source: 'other' }, { source_field: 'PackCurrent' }, { measurement_point: 'drive_power' },
  { quality: 'reported' }, { time_basis: 'vehicle_time' }, { coverage_kind: 'endpoints' },
  { coverage_ratio: 0.849 }, { coverage_ratio: 1.001 }, { coverage_seconds: -1 }, { coverage_seconds: 0 },
  { coverage_seconds: 61 }, { coverage_ratio: 0.95 }, { covered_energy_kwh: null }, { covered_energy_kwh: 1.01 },
  { max_pair_skew_seconds: 3 }, { integration_max_gap_seconds: 6 }, { current_polarity: 'unknown' },
  { calibration_basis: 'other' }, { calibration_sample_count: 19 }, { calibration_sample_count: 20.5 },
  { calibration_agreement_ratio: 0.979 }, { calibration_agreement_ratio: 1.01 }, { calibration_counter_kwh: 0.99 },
  { calibration_integral_ratio: 0.74 }, { calibration_integral_ratio: 1.26 }, { calibration_coverage_seconds: 59 }, { calibration_coverage_seconds: 61 },
  { calibration_start_date: '2026-10-10T23:58:00Z', calibration_end_date: '2026-10-10T23:59:00Z' },
  { calibration_start_date: '2026-10-13T23:59:00Z', calibration_end_date: '2026-10-13T23:58:00Z' },
  { calibration_start_date: '2026-10-13T23:58:00' }, { start_date: '2026-10-14T00:00:01Z' },
  { value_kwh: Number.NaN },
])('rejects pack energy when calibration or coverage is invalid: %j', change => {
  const input = raw({ energy_contract: { version: 1, net_energy: { ...calibratedPack(1), ...change } } })
  expect(resolveDriveEnergy(input, car).energyKwh).toBeNull()
})
it('does not qualify pack energy with missing version or mismatched raw source, and honors explicit revocation', () => {
  const proof = calibratedPack(1)
  expect(resolveDriveEnergy(raw({ energy_contract: { net_energy: proof } }), car).energyKwh).toBeNull()
  expect(resolveDriveEnergy(raw({ source: 'teslamate_archive', energy_contract: { version: 1, net_energy: proof } }), car).energyKwh).toBeNull()
  const prior = drive(raw({ energy_contract: { version: 1, net_energy: proof } }), car)
  const revoked = drive(raw({ energy_contract: { version: 1, net_energy: { ...proof, value_kwh: null, quality: 'unknown' } } }), car)
  expect(mergeDriveEnergyRecord(prior, revoked, revoked).energy?.energyKwh).toBeNull()
})
it('retains a validated battery-terminal estimate across same-window sparse refresh but rejects changed scope', () => {
  const proof = calibratedPack(-0.25)
  const prior = drive(raw({ energy_contract: { version: 1, net_energy: proof } }), car)
  const reopened = JSON.parse(JSON.stringify(prior)) as Drive
  const weak = drive(raw({ energy_contract: null, battery_details: null, odometer_details: null }))
  const retained = mergeDriveEnergyRecord(reopened, weak, reopened)
  expect(retained.energy).toMatchObject({ energyKwh: -0.25, quality: 'estimated', evidence: { method: 'pack_power_integral' } })
  const moved = drive(raw({ end_date: '2026-10-14T00:02:00.000000001Z', energy_contract: null, battery_details: null }))
  expect(mergeDriveEnergyRecord(reopened, moved, moved).energy?.energyKwh).toBeNull()
  const wrongVersion = { ...reopened, energyReceipt: { ...reopened.energyReceipt, energy_contract: { version: 2, net_energy: proof } } }
  expect(mergeDriveEnergyRecord(wrongVersion, { ...weak, energyReceipt: undefined }, wrongVersion).energy?.energyKwh).toBeNull()
})

it('rejects a calibration ending after the current clock even when near the drive', () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(new Date('2026-10-13T23:58:30Z'))
    expect(resolveDriveEnergy(raw({ energy_contract: { version: 1, net_energy: calibratedPack(1) } }), car).energyKwh).toBeNull()
  } finally { vi.useRealTimers() }
})

it('keeps a historical pack calibration at the 48 hour trip boundary across later readings', () => {
  vi.useFakeTimers()
  try {
    const metric = { ...calibratedPack(0.24), calibration_start_date: '2026-10-11T23:59:00.000000001Z',
      calibration_end_date: '2026-10-12T00:00:00.000000001Z' }
    const receipt = driveEnergyReceipt(raw({ energy_contract: { version: 1, net_energy: metric } }))
    for (const when of ['2026-10-15', '2026-12-03']) {
      vi.setSystemTime(new Date(when + 'T00:00:00Z'))
      expect(resolveDriveEnergy(receipt).energyKwh).toBe(0.24)
    }
    const outside = { ...metric, calibration_end_date: '2026-10-11T23:59:59.999Z',
      calibration_start_date: '2026-10-11T23:58:59.999Z' }
    expect(resolveDriveEnergy(raw({ energy_contract: { version: 1, net_energy: outside } })).energyKwh).toBeNull()
  } finally { vi.useRealTimers() }
})


describe('observed and carried drive energy', () => {
  const packWithGap = (value: number) => ({ ...calibratedPack(value),
    coverage_seconds: 30, coverage_ratio: 0.5, covered_energy_kwh: 0.05,
    gap_fill_method: 'last_valid_sample', gap_fill_seconds: 30 })

  it.each([0.1, 0, -0.05])('reads the estimated total %s, keeping measured coverage separate', value => {
    const net_energy = packWithGap(value)
    const input = raw({ energy_contract: { version: 1, net_energy } })
    const receipt = driveEnergyReceipt(input)
    expect(resolveDriveEnergy(receipt)).toMatchObject({ energyKwh: value, efficiencyWhKm: value * 500,
      quality: 'estimated', coverageSeconds: 30, coverageRatio: 0.5, observedEnergyKwh: 0.05,
      evidence: { gap_fill_method: 'last_valid_sample', gap_fill_seconds: 30 } })
    const sameRecord = { ...drive(input), id: '4' }
    expect(restoreDriveEnergy(JSON.parse(JSON.stringify(sameRecord)) as Drive).energy?.energyKwh).toBe(value)
    const update = { ...drive(raw({ energy_contract: { version: 1, net_energy: packWithGap(0.12) } })), id: '4' }
    expect(mergeDriveEnergyRecord(sameRecord, update, update).energy?.energyKwh).toBe(0.12)
  })

  it('accepts archived drive-power estimates with short measured coverage and sufficient carried time', () => {
    const source = 'teslamate_archive'
    const net_energy = { value_kwh: 0.1, unit: 'kWh', method: 'drive_power_integral', measurement_point: 'drive_power',
      source, start_date: start, end_date: end, quality: 'estimated', coverage_kind: 'time', coverage_seconds: 0,
      coverage_ratio: 0, covered_energy_kwh: 0, gap_fill_method: 'last_valid_sample', gap_fill_seconds: 60 }
    expect(resolveDriveEnergy(raw({ source, energy_contract: { version: 1, net_energy } })))
      .toMatchObject({ energyKwh: 0.1, coverageSeconds: 0, observedEnergyKwh: 0, quality: 'estimated' })
  })

  it('only accepts a preceding historical polarity proof up to 72 hours with carry-forward evidence', () => {
    const net = { ...packWithGap(0.1), calibration_start_date: '2026-10-11T20:58:00Z',
      calibration_end_date: '2026-10-11T21:00:00Z', activity_evidence: 'same_vehicle_historical_calibration' }
    const estimate = (net_energy: EnergyMetric) => resolveDriveEnergy(raw({ energy_contract: { version: 1, net_energy } })).energyKwh
    expect(estimate(net)).toBe(0.1)
    expect(estimate({ ...net, activity_evidence: undefined })).toBeNull()
    expect(estimate({ ...net, calibration_start_date: '2026-10-10T23:58:00Z', calibration_end_date: '2026-10-11T00:00:00Z' })).toBeNull()
    expect(estimate({ ...net, calibration_start_date: '2026-10-16T03:00:00Z', calibration_end_date: '2026-10-16T03:02:00Z' })).toBeNull()
    expect(estimate({ ...calibratedPack(0.1), calibration_start_date: net.calibration_start_date,
      calibration_end_date: net.calibration_end_date, activity_evidence: net.activity_evidence })).toBeNull()
  })

  it('reads the server historical calibration marker when measured coverage needs no carried power', () => {
    const net: EnergyMetric = { ...calibratedPack(0.1), calibration_max_age_hours: 72,
      calibration_start_date: '2026-10-10T23:58:00Z', calibration_end_date: '2026-10-11T00:00:00.000000001Z' }
    const input = (net_energy: EnergyMetric) => raw({ energy_contract: { version: 1, net_energy } })
    expect(resolveDriveEnergy(input(net)).energyKwh).toBe(0.1)
    const recorded = { ...drive(input(net)), id: '4' }
    expect(restoreDriveEnergy(JSON.parse(JSON.stringify(recorded)) as Drive).energy?.energyKwh).toBe(0.1)
    const { calibration_max_age_hours: _, ...legacy } = net
    expect(resolveDriveEnergy(input(legacy)).energyKwh).toBeNull()
    expect(resolveDriveEnergy(input({ ...net, calibration_max_age_hours: 73 })).energyKwh).toBeNull()
    expect(resolveDriveEnergy(input({ ...net, calibration_end_date: '2026-10-11T00:00:00Z' })).energyKwh).toBeNull()
    expect(resolveDriveEnergy(input({ ...net, calibration_start_date: '2026-10-16T03:00:00Z', calibration_end_date: '2026-10-16T03:02:00Z' })).energyKwh).toBeNull()
  })

  it.each([
    { gap_fill_seconds: 31 }, { gap_fill_seconds: null }, { gap_fill_seconds: 0 },
    { gap_fill_method: 'unsupported' }, { coverage_seconds: 31 }, { current_polarity: null },
    { coverage_seconds: 0, coverage_ratio: 0, gap_fill_seconds: 60 },
  ])('rejects unsupported carry-forward evidence %j', change => {
    const net_energy = { ...packWithGap(0.1), ...change }
    expect(resolveDriveEnergy(raw({ energy_contract: { version: 1, net_energy } })).energyKwh).toBeNull()
  })
})
