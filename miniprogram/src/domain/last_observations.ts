export const observationUnits = { battery_level: '%', estimated_range_km: 'km', rated_range_km: 'km', odometer_km: 'km', location: 'WGS84', inside_temp_c: 'C', outside_temp_c: 'C', tpms_pressure_fl: 'bar', tpms_pressure_fr: 'bar', tpms_pressure_rl: 'bar', tpms_pressure_rr: 'bar' } as const
export type ObservationField = keyof typeof observationUnits
export type LastObservation = { value: number | { latitude: number; longitude: number }; unit: string; observed_at: string; source: 'telemetry_mqtt'; time_basis: 'collector_received_at'; quality: 'last_observed' }
export type LastObservations = { car_id: number; fields: Partial<Record<ObservationField, LastObservation>>; conflicts?: Partial<Record<ObservationField, string>> }
export function lastObservationNumber(field: LastObservation | undefined): number | null { return typeof field?.value === 'number' ? field.value : null }
