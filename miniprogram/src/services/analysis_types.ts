import type { Charge, Drive, HistoryPageMeta } from './types'

export type AnalysisMeta = { availability: string | null; source: string | null; qualityState: string | null; qualityReason: string | null; observedAt: string | null }
export type AnalysisOptions = { isCurrent?: () => boolean }
export type AnalysisHistory<T extends Drive | Charge> = { items: T[]; complete: boolean; pages: number; receivedPages: number; reason: string | null; meta: HistoryPageMeta }
export type BatteryHealth = { maxRangeKm: number | null; currentRangeKm: number | null; maxCapacityKwh: number | null; currentCapacityKwh: number | null; ratedEfficiencyWhKm: number | null; healthPercentage: number | null }
export type SoftwareUpdate = { id: string; version: string | null; startDate: string | null; endDate: string | null }
export type DriveEvidencePoint = { date: string; speedKmh: number | null; powerKw: number | null; batteryLevel: number | null; elevationM: number | null; latitude: number | null; longitude: number | null }
export type DriveSensorField = 'Soc' | 'PackVoltage' | 'PackCurrent'
export type DriveSensorSample = { date: string; field: DriveSensorField; value: number | null; unit: '%' | 'V' | 'A'; source: 'telemetry_mqtt'; timeBasis: 'collector_received_at'; quality: 'observed' | 'invalid' | 'conflict'; reason: string | null; precision: 'nanosecond' | 'microsecond'; origin: 'drive_sensor_observation' | 'soc_observation' }
export type DriveSensorMeta = { windowStart: string; windowEnd: string; partial: boolean; reason: string | null; returnedCount: number; rejectedCount: number; conflictCount: number; cutoffAt: string | null; missingChannels: DriveSensorField[] }
export type DriveEvidence = { drive: Drive | null; points: DriveEvidencePoint[]; source: string | null; qualityState: string | null; pointsComplete: boolean; reason: string | null;
  sensorSamples?: DriveSensorSample[]; sensorMeta?: DriveSensorMeta | null; sensorReason?: string | null; powerMeasurementPoint?: 'battery_terminal' }
export type ChargeFieldState = 'reported' | 'absent' | 'invalid'
export type ChargeSampleChannel = 'batteryLevel' | 'powerKw' | 'voltageV' | 'currentA' | 'temperatureC' | 'acInputCurrentA' | 'packVoltageV' | 'packCurrentA'
/** In-memory field presence is independent of the normalized number/null value. */
export type ChargeEvidencePoint = { date: string; batteryLevel: number | null; powerKw: number | null; voltageV: number | null; currentA: number | null; temperatureC: number | null; acInputCurrentA: number | null; packVoltageV: number | null; packCurrentA: number | null;
  fieldState: Record<ChargeSampleChannel, ChargeFieldState>; sourceConflict: boolean }
export type ChargeEvidenceSummary = { chargerPowerKw: number | null; chargerVoltageV: number | null; currentA: number | null; phases: number | null;
  currentRequestA: number | null; currentRequestMaxA: number | null; timeToFullHours: number | null; currentBatteryLevel: number | null;
  outsideTempC: number | null; startRatedRangeKm: number | null; endRatedRangeKm: number | null; odometerKm: number | null; isCharging: boolean | null }
export type ChargeEvidence = { charge: Charge | null; points: ChargeEvidencePoint[]; summary: ChargeEvidenceSummary; source: string | null; qualityState: string | null; pointsComplete: boolean; hasUnplaceableSamples: boolean; reason: string | null; locationOmitted?: true }
export type ParkedDetail = { olderDriveId: string | null; newerDriveId: string | null; startDate: string | null; endDate: string | null; address: string | null;
  startBatteryLevel: number | null; endBatteryLevel: number | null; batteryDelta: number | null;
  energyKwh: number | null; averagePowerW: number | null; peakPowerW: number | null;
  insideTempC: number | null; outsideTempC: number | null; sampleCount: number | null;
  coverageSeconds: number | null; coverageRatio: number | null; linkedChargeId: string | null; chargeSessionsComplete?: boolean | null; source: string | null; energyReason: string | null }
