import { beforeEach, expect, it, vi } from 'vitest'
import type { Car } from './types'
const platform = vi.hoisted(() => ({ values: new Map<string, unknown>(), request: vi.fn() }))
vi.mock('@tarojs/taro', () => ({ default: { request: platform.request,
  getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => platform.values.set(key, value),
  removeStorageSync: (key: string) => platform.values.delete(key), getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) } }))
const response = (data: unknown) => ({ statusCode: 200, data: { data }, header: {} })
const session = (userId: string) => ({ apiOrigin: 'https://api.example.test', accessToken: `fixture-${userId}`, refreshToken: null, expiresAt: null, userId, linkRequired: false })
const sensorStart = '2026-10-14T00:00:00.000000100Z', sensorEnd = '2026-10-14T00:10:00.000000200Z'
const sensorSample = (field: string, at: string, value: number | null, quality = 'observed') => ({ observed_at: at, field, value, quality,
  unit: field === 'Soc' ? '%' : field === 'PackVoltage' ? 'V' : 'A', source: 'telemetry_mqtt', time_basis: 'collector_received_at', precision: 'nanosecond', origin: 'drive_sensor_observation' })
const sensorDrive = (samples: ReturnType<typeof sensorSample>[]) => ({ drive_id: 9, source: 'telemetry_mqtt', quality_state: 'observed', start_date: sensorStart, end_date: sensorEnd,
  drive_details: [{ date: '2026-10-14T00:01:00Z', latitude: 31, longitude: 121, speed: 10, battery_level: 99 }],
  drive_sensor_samples: samples, drive_sensor_samples_meta: { window_start: sensorStart, window_end: sensorEnd, source: 'telemetry_mqtt', time_basis: 'collector_received_at', scope: 'same_owner_car_source_completed_drive_window',
    partial: samples.some(s => s.quality !== 'observed'), reason: null, returned_count: samples.length, rejected_count: 0, conflict_count: samples.filter(s => s.quality === 'conflict').length, cutoff_at: null, missing_channels: [] } })

it('keeps independent sensor instants, zero/signed values and invalid/conflict breaks without changing GPS', async () => {
  const { car, analysisApi } = await setup()
  const samples = [sensorSample('Soc', sensorStart, 80), sensorSample('PackCurrent', '2026-10-14T00:00:01Z', 0),
    sensorSample('PackCurrent', '2026-10-14T00:00:02Z', -12), sensorSample('Soc', '2026-10-14T00:00:03Z', null, 'invalid'),
    sensorSample('Soc', '2026-10-14T00:00:04Z', null, 'conflict'), sensorSample('Soc', sensorEnd, 79)]
  platform.request.mockResolvedValueOnce(response({ drive: sensorDrive(samples) }))
  const result = await analysisApi.getDriveEvidence(car, '9')
  expect(result.sensorSamples?.map(s => [s.date, s.field, s.value, s.quality])).toEqual(samples.map(s => [s.observed_at, s.field, s.value, s.quality]))
  expect(result.points).toHaveLength(1)
  expect(result.points[0].batteryLevel).toBe(99)
  const { driveSensorPoints } = await import('./analysis_api')
  expect(driveSensorPoints(result, 'Soc').map(s => s.value)).toEqual([80, null, null, 79])
  expect(driveSensorPoints(result, 'PackCurrent').map(s => s.value)).toEqual([0, -12])
  expect(result.points.every(s => s.powerKw === null)).toBe(true)
})
it.each([
  (d: any) => { d.drive_sensor_samples[0].observed_at = '2026-10-14T00:00:00.000000099Z' },
  (d: any) => { d.drive_sensor_samples[0].observed_at = '2026-10-14T00:10:00.000000201Z' },
  (d: any) => { d.drive_sensor_samples[0].unit = 'kW' },
  (d: any) => { d.drive_sensor_samples[0].value = Infinity },
  (d: any) => { d.drive_sensor_samples[0].source = 'other' },
  (d: any) => { d.drive_sensor_samples[0].origin = 'soc_observation' },
  (d: any) => { d.drive_sensor_samples_meta.returned_count = 2 },
  (d: any) => { d.drive_sensor_samples[0].value = 3000.001 },
  (d: any) => { d.drive_sensor_samples[0].value = -3000.001 },
  (d: any) => { d.drive_sensor_samples[0].quality = 'derived' },
  (d: any) => { d.drive_sensor_samples[0].reason = 'unsafe\nreason' },
  (d: any) => { d.drive_sensor_samples[0].owner_id = 'other' },
  (d: any) => { d.drive_sensor_samples_meta.source = 'other' },
  (d: any) => { d.drive_sensor_samples_meta.time_basis = 'vehicle_time' },
  (d: any) => { d.drive_sensor_samples_meta.scope = 'all_history' },
  (d: any) => { d.drive_sensor_samples_meta.window_end = '2026-10-14T00:10:00.000000201Z' },
  (d: any) => { d.drive_sensor_samples[0].precision = 'microsecond' },
  (d: any) => { d.drive_sensor_samples[0].quality = 'invalid'; d.drive_sensor_samples[0].value = null },
  (d: any) => { d.drive_sensor_samples.push(d.drive_sensor_samples[0]); d.drive_sensor_samples_meta.returned_count = 2 },
  (d: any) => { d.drive_sensor_samples = Array(20_001).fill(d.drive_sensor_samples[0]); d.drive_sensor_samples_meta.returned_count = 20_001 },
])('isolates malformed sensor evidence from valid GPS', async mutate => {
  const { car, analysisApi } = await setup(), data = sensorDrive([sensorSample('PackCurrent', sensorStart, 1)])
  mutate(data)
  platform.request.mockResolvedValueOnce(response({ drive: data }))
  const result = await analysisApi.getDriveEvidence(car, '9')
  expect(result.points).toHaveLength(1)
  expect(result.sensorSamples).toEqual([])
  expect(result.sensorReason).toBe('invalid_drive_sensor_evidence')
})
it('admits hardware range boundaries and preserves sensor evidence even without GPS samples', async () => {
  const { car, analysisApi } = await setup()
  const samples = [sensorSample('Soc', sensorStart, 100), sensorSample('PackVoltage', sensorStart, 1500), sensorSample('PackCurrent', sensorStart, -3000),
    sensorSample('PackCurrent', sensorEnd, 3000)]
  const data: any = sensorDrive(samples); delete data.drive_details
  platform.request.mockResolvedValueOnce(response({ drive: data }))
  const result = await analysisApi.getDriveEvidence(car, '9')
  expect(result.points).toEqual([])
  expect(result.sensorSamples?.map(s => s.value)).toEqual([100, 1500, -3000, 3000])
})
it('keeps precise GPS and sensor windows identical at both inclusive boundaries', async () => {
  const { car, analysisApi } = await setup(), data = sensorDrive([])
  data.drive_details = ['2026-10-14T00:00:00.000000099Z', sensorStart, sensorEnd, '2026-10-14T00:10:00.000000201Z']
    .map(date => ({ date, latitude: 31, longitude: 121, speed: 10, battery_level: 99 }))
  platform.request.mockResolvedValueOnce(response({ drive: data }))
  expect((await analysisApi.getDriveEvidence(car, '9')).points.map(s => s.date)).toEqual([sensorStart, sensorEnd])
})
it('keeps old wire compatible and five legacy SOC observations independent of GPS', async () => {
  const { car, analysisApi } = await setup()
  const data: any = sensorDrive([]); delete data.drive_sensor_samples; delete data.drive_sensor_samples_meta
  platform.request.mockResolvedValueOnce(response({ drive: data }))
  const legacy = await analysisApi.getDriveEvidence(car, '9')
  const { driveSensorPoints } = await import('./analysis_api')
  expect(driveSensorPoints(legacy, 'Soc')).toEqual([{ date: data.drive_details[0].date, value: 99 }])
  const samples = Array.from({ length: 5 }, (_, i) => ({ ...sensorSample('Soc', `2026-10-14T00:00:0${i}Z`, 80 - i), origin: 'soc_observation', precision: 'microsecond' }))
  samples[0].observed_at = '2026-10-14T00:00:00.000001Z'
  platform.request.mockResolvedValueOnce(response({ drive: sensorDrive(samples) }))
  const result = await analysisApi.getDriveEvidence(car, '9')
  expect(driveSensorPoints(result, 'Soc').map(s => s.date)).toEqual(samples.map(s => s.observed_at))
  expect(driveSensorPoints(result, 'Soc').map(s => s.value)).toEqual([80, 79, 78, 77, 76])
})
it('does not replace an invalid SOC lane with GPS and preserves unsupported archive legacy fields', async () => {
  const { car, analysisApi } = await setup(), { driveSensorPoints } = await import('./analysis_api')
  const samples = [sensorSample('Soc', sensorStart, null, 'invalid')]
  platform.request.mockResolvedValueOnce(response({ drive: sensorDrive(samples) }))
  expect(driveSensorPoints(await analysisApi.getDriveEvidence(car, '9'), 'Soc')).toEqual([{ date: sensorStart, value: null }])
  const archive = { ...sensorDrive([]), source: 'teslamate_archive' }
  archive.drive_sensor_samples_meta.reason = 'unsupported_source' as any
  platform.request.mockResolvedValueOnce(response({ drive: archive }))
  const result = await analysisApi.getDriveEvidence(car, '9')
  expect(result.sensorReason).toBeNull()
  expect(driveSensorPoints(result, 'Soc')).toEqual([{ date: archive.drive_details[0].date, value: 99 }])
})
it.each([
  { ...sensorSample('Soc', sensorStart, 80), origin: 'soc_observation' },
  { ...sensorSample('Soc', '2026-10-14T00:00:00.000001Z', 80), precision: 'microsecond' },
])('rejects mismatched sensor origin and precision while retaining GPS', async sample => {
  const { car, analysisApi } = await setup()
  platform.request.mockResolvedValueOnce(response({ drive: sensorDrive([sample]) }))
  const result = await analysisApi.getDriveEvidence(car, '9')
  expect(result.sensorSamples).toEqual([])
  expect(result.sensorReason).toBe('invalid_drive_sensor_evidence')
  expect(result.points).toHaveLength(1)
})
it('accepts paired legacy microseconds and native nanoseconds with omitted trailing zeroes', async () => {
  const { car, analysisApi } = await setup()
  const samples = [
    { ...sensorSample('Soc', '2026-10-14T00:00:00.000001Z', 80), origin: 'soc_observation', precision: 'microsecond' },
    sensorSample('PackCurrent', '2026-10-14T00:00:01Z', -1),
    sensorSample('PackVoltage', '2026-10-14T00:00:01.1Z', 380),
  ]
  platform.request.mockResolvedValueOnce(response({ drive: sensorDrive(samples) }))
  const result = await analysisApi.getDriveEvidence(car, '9')
  expect(result.sensorReason).toBeNull()
  expect(result.sensorSamples?.map(s => [s.date, s.precision])).toEqual(samples.map(s => [s.observed_at, s.precision]))
})
beforeEach(() => { vi.resetModules(); platform.values.clear(); platform.request.mockReset(); vi.stubEnv('TARO_APP_API_BASE_URL', 'https://api.example.test') })
async function setup() {
  platform.values.set('matelink.wechat.session.v1', session('a'))
  const { matelinkApi } = await import('./api'), { analysisApi } = await import('./analysis_api')
  platform.request.mockResolvedValueOnce(response({ cars: [{ car_id: 7, vehicle_uid: 'uid-a', model: 'Y' }] }))
  const [car] = await matelinkApi.getCars()
  return { car, analysisApi, matelinkApi }
}

const trendBoundary = (at: string, soc: number, range: number) => ({ soc_percent: soc, soc_position_observed_at: at,
  soc_position_id: 1, rated_range_km: range, rated_range_source: 'teslamate_drive_start_summary', rated_range_observed_at: null })
const trendItem = (record: number, at: string, soc = 80, range = 320) => ({ source_instance_id: 'instance', source_vehicle_id: 'vehicle', payload_sha256: 'a'.repeat(64),
  observation: { source_record_id: `teslamate:drive:${record}`, started_at: at, ended_at: at, start: trendBoundary(at, soc, range), end: null,
    outside_temp_avg_c: 20, temperature_source: 'teslamate_drive_average' } })
const trendPage = (items: unknown[], snapshot: number, cursor: string | null) => ({ schema_version: 1, units: { rated_range: 'km', temperature: 'C', soc: 'percent' },
  snapshot_max_seq: snapshot, complete: cursor === null, next_cursor: cursor, observations: items })

it('reads a fixed paginated source-bound battery evidence snapshot as normalized range, not health', async () => {
  const { car, analysisApi } = await setup()
  platform.request.mockResolvedValueOnce(response(trendPage([trendItem(1, '2026-10-14T00:00:00Z')], 2, '1')))
    .mockResolvedValueOnce(response(trendPage([trendItem(2, '2026-10-15T00:00:00Z', 50)], 2, null)))
  const result = await analysisApi.getBatteryTrendEvidence(car)
  expect(result).toEqual([{ date: '2026-10-14T00:00:00Z', normalizedRangeKm: 400 }])
  expect(platform.request.mock.calls[2][0].url).toContain('cursor=1&snapshot_max_seq=2')
})

it('rejects changed snapshots, conflicting sources and invalid units without returning partial evidence', async () => {
  const { car, analysisApi } = await setup()
  platform.request.mockResolvedValueOnce(response(trendPage([trendItem(1, '2026-10-14T00:00:00Z')], 2, '1')))
    .mockResolvedValueOnce(response(trendPage([], 3, null)))
  await expect(analysisApi.getBatteryTrendEvidence(car)).rejects.toMatchObject({ code: 'invalid_api_response' })
  platform.request.mockResolvedValueOnce(response(trendPage([trendItem(1, '2026-10-14T00:00:00Z'), { ...trendItem(2, '2026-10-15T00:00:00Z'), source_vehicle_id: 'other' }], 2, null)))
  await expect(analysisApi.getBatteryTrendEvidence(car)).rejects.toMatchObject({ code: 'invalid_api_response' })
  platform.request.mockResolvedValueOnce(response({ ...trendPage([], 0, null), units: { rated_range: 'mi', temperature: 'C', soc: 'percent' } }))
  await expect(analysisApi.getBatteryTrendEvidence(car)).rejects.toMatchObject({ code: 'invalid_api_response' })
})

it('requires matched boundary evidence and temperature before drawing normalized range', async () => {
  const { car, analysisApi } = await setup()
  const valid = trendItem(1, '2026-10-14T00:00:00Z')
  const tooCold = { ...trendItem(2, '2026-10-15T00:00:00Z'), observation: { ...trendItem(2, '2026-10-15T00:00:00Z').observation, outside_temp_avg_c: 10 } }
  platform.request.mockResolvedValueOnce(response(trendPage([valid, tooCold], 2, null)))
  await expect(analysisApi.getBatteryTrendEvidence(car)).resolves.toEqual([{ date: '2026-10-14T00:00:00Z', normalizedRangeKm: 400 }])
  const wrongTime = { ...valid, observation: { ...valid.observation, start: { ...valid.observation.start, soc_position_observed_at: '2026-10-14T00:00:02Z' } } }
  platform.request.mockResolvedValueOnce(response(trendPage([wrongTime], 1, null)))
  await expect(analysisApi.getBatteryTrendEvidence(car)).rejects.toMatchObject({ code: 'invalid_api_response' })
  const fractionalTime = { ...valid, observation: { ...valid.observation, start: { ...valid.observation.start, soc_position_observed_at: '2026-10-14T00:00:01.000001Z' } } }
  platform.request.mockResolvedValueOnce(response(trendPage([fractionalTime], 1, null)))
  await expect(analysisApi.getBatteryTrendEvidence(car)).rejects.toMatchObject({ code: 'invalid_api_response' })
})

it('accepts only ordered, qualified capacity history with its full provenance and distinguishes legacy responses', async () => {
  const { car, analysisApi } = await setup()
  const provenance = { unit: 'kWh', source: 'teslamate_archive', method: 'charge_energy_delta_over_soc_delta', quality_state: 'derived', time_basis: 'session_started_at' }
  platform.request.mockResolvedValueOnce(response({ battery_health: null }))
  await expect(analysisApi.getBatteryHealth(car)).resolves.toMatchObject({ capacityHistory: { availability: 'unsupported', points: [] } })
  platform.request.mockResolvedValueOnce(response({ battery_health: null, capacity_history_meta: provenance, capacity_history: [
    { started_at: '2026-10-15T00:00:00Z', capacity_kwh: 60 }, { started_at: '2026-10-14T00:00:00Z', capacity_kwh: 55 }] }))
  await expect(analysisApi.getBatteryHealth(car)).resolves.toMatchObject({ capacityHistory: { availability: 'available', points: [
    { date: '2026-10-14T00:00:00Z', capacityKwh: 55 }, { date: '2026-10-15T00:00:00Z', capacityKwh: 60 }] } })
  for (const bad of [
    { capacity_history_meta: { ...provenance, source: 'other' }, capacity_history: [] },
    { capacity_history_meta: provenance, capacity_history: [{ started_at: '2026-10-15T00:00:00Z', capacity_kwh: 0 }] },
    { capacity_history_meta: provenance, capacity_history: [{ started_at: '2026-02-30T00:00:00Z', capacity_kwh: 55 }] },
    { capacity_history_meta: provenance, capacity_history: [{ started_at: '2026-10-14T00:00:00Z', capacity_kwh: 55 }, { started_at: '2026-10-15T00:00:00Z', capacity_kwh: 60 }] },
  ]) {
    platform.request.mockResolvedValueOnce(response({ battery_health: null, ...bad }))
    await expect(analysisApi.getBatteryHealth(car)).rejects.toMatchObject({ code: 'invalid_api_response' })
  }
})

it('reads only the actual battery endpoint and retains cloud unsupported data as unknown', async () => {
  const { car, analysisApi } = await setup()
  platform.request.mockResolvedValueOnce(response({ battery_health: null, meta: { availability: 'unsupported', source: 'local_history', quality_reason: 'no_battery_health' } }))
  await expect(analysisApi.getBatteryHealth(car)).resolves.toMatchObject({ batteryHealth: null, meta: { availability: 'unsupported', source: 'local_history', qualityReason: 'no_battery_health' } })
  expect(platform.request.mock.calls[1][0]).toMatchObject({ url: 'https://api.example.test/api/v1/cars/7/battery-health', method: 'GET', header: { Authorization: 'Bearer fixture-a' } })
  platform.request.mockResolvedValueOnce(response({ battery_health: { max_range: 300, current_range: 250, current_capacity: 0, rated_efficiency: 200, battery_health_percentage: 101 }, units: { unit_of_length: 'mi' } }))
  const result = await analysisApi.getBatteryHealth(car)
  expect(result.batteryHealth?.maxRangeKm).toBeCloseTo(482.8032)
  expect(result.batteryHealth?.ratedEfficiencyWhKm).toBeCloseTo(200 / 1.609344)
  expect(result.batteryHealth?.currentCapacityKwh).toBeNull()
  expect(result.batteryHealth?.healthPercentage).toBe(101)
  expect(result.meta.source).toBeNull()
})

it('rejects cached numeric car authority, forged response identity and malformed updates', async () => {
  const { car, analysisApi } = await setup()
  await expect(analysisApi.getUpdates({ ...car, remoteVerified: false })).rejects.toMatchObject({ code: 'vehicle_not_found' })
  expect(platform.request).toHaveBeenCalledTimes(1)
  platform.request.mockResolvedValueOnce(response({ car_id: 8, updates: [] }))
  await expect(analysisApi.getUpdates(car)).rejects.toMatchObject({ code: 'vehicle_not_found' })
  platform.request.mockResolvedValueOnce(response({ updates: {} }))
  await expect(analysisApi.getUpdates(car)).rejects.toMatchObject({ code: 'invalid_api_response' })
  platform.request.mockResolvedValueOnce(response({ updates: [{ update_id: 1, version: '2026.38.1', start_date: '2026-10-15T00:00:00Z' }] }))
  await expect(analysisApi.getUpdates(car)).resolves.toMatchObject({ items: [{ id: '1', version: '2026.38.1' }] })
  expect(platform.request.mock.calls[3][0].url).toBe('https://api.example.test/api/v1/cars/7/updates?page=1&show=20')
})
it('preserves outer pagination when the data body has separate availability metadata', async () => {
  const { car, analysisApi } = await setup()
  platform.request.mockResolvedValueOnce({ statusCode: 200, data: { data: { updates: [{ update_id: 1, version: 'v1' }], meta: { availability: 'available' } }, meta: { page: 1, total_pages: 2 } }, header: {} })
  await expect(analysisApi.getUpdates(car)).resolves.toMatchObject({ hasMore: true, meta: { availability: 'available' } })
})

it('caps real history at 25 pages/500 rows and never claims a complete interval', async () => {
  const { car, analysisApi } = await setup()
  platform.request.mockImplementation(options => {
    const page = Number(/page=(\d+)/.exec(options.url)?.[1])
    return Promise.resolve(response({ drives: Array.from({ length: 20 }, (_, index) => ({ drive_id: (page - 1) * 20 + index + 1, source: 'teslamate_archive', start_date: `2026-10-14T00:00:00Z` })),
      meta: { page, show: 20, total: 1000, total_pages: 50, availability: 'available', source: 'teslamate_archive' } }))
  })
  const result = await analysisApi.getHistory(car, 'drives')
  expect(result).toMatchObject({ complete: false, pages: 25, receivedPages: 25, reason: 'limit' })
  expect(result.items).toHaveLength(500)
  expect(platform.request).toHaveBeenCalledTimes(26)
})

it('page cancellation and late account change reject actual responses without another fetch', async () => {
  const { car, analysisApi } = await setup()
  let current = true
  platform.request.mockImplementationOnce(async () => { current = false; return response({ drives: [], meta: { total: 0 } }) })
  await expect(analysisApi.getHistory(car, 'drives', { isCurrent: () => current })).rejects.toMatchObject({ code: 'session_changed' })
  let release!: (value: unknown) => void
  platform.request.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const pending = analysisApi.getUpdates(car)
  platform.values.set('matelink.wechat.session.v1', session('b'))
  release(response({ updates: [{ update_id: 9, version: 'old-account' }] }))
  await expect(pending).rejects.toMatchObject({ code: 'session_changed' })
  expect(platform.request).toHaveBeenCalledTimes(3)
})

it('normalizes actual online detail samples with response units and never writes private points', async () => {
  const { car, analysisApi } = await setup()
  const before = JSON.stringify([...platform.values])
  platform.request.mockResolvedValueOnce(response({ units: { unit_of_length: 'mi' }, drive: { drive_id: 9, source: 'teslamate_archive', quality_state: 'observed',
    start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T00:10:00Z', odometer_details: { odometer_distance: 10 }, energy_consumed_net: -0.5,
    drive_details: [
      { date: '2026-10-14T00:01:00Z', speed: 10, power: -2, battery_level: 0, elevation: 0, latitude: 31.123, longitude: 121.123 },
      { date: 'invalid', speed: 20 }, { date: '2026-10-14T00:11:00Z', speed: 99 },
    ] } }))
  const result = await analysisApi.getDriveEvidence(car, '9')
  expect(result.drive?.distanceKm).toBeCloseTo(16.09344)
  expect(result.points).toHaveLength(1)
  expect(result.points[0]).toMatchObject({ speedKmh: 16.09344, powerKw: -2, batteryLevel: 0, elevationM: 0 })
  expect(result.pointsComplete).toBe(false)
  expect(JSON.stringify([...platform.values])).toBe(before)
})

it('quarantined samples and explicit unknown speed units cannot become an observed curve', async () => {
  const { car, analysisApi } = await setup()
  const drive = { drive_id: 9, source: 'telemetry_mqtt', start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T00:10:00Z',
    drive_details: [{ date: '2026-10-14T00:01:00Z', speed: 10, power: 0 }] }
  platform.request.mockResolvedValueOnce(response({ units: { unit_of_length: 'km' }, drive: { ...drive, quality_state: 'quarantined' } }))
  await expect(analysisApi.getDriveEvidence(car, '9')).resolves.toMatchObject({ points: [], reason: 'quarantined_history' })
  platform.request.mockResolvedValueOnce(response({ units: { unit_of_length: 'km' }, drive: { ...drive, speed_unit: 'unsupported' } }))
  const result = await analysisApi.getDriveEvidence(car, '9')
  expect(result.points[0]).toMatchObject({ speedKmh: null, powerKw: 0 })
  platform.request.mockResolvedValueOnce(response({}))
  await expect(analysisApi.getDriveEvidence(car, '9')).rejects.toMatchObject({ code: 'invalid_api_response' })
  platform.request.mockResolvedValueOnce(response({}))
  await expect(analysisApi.getParkedDetail(car, '1', '2')).rejects.toMatchObject({ code: 'invalid_api_response' })
})

it('ignores unqualified parked scalar energy, admits exact no-activity endpoints and retains valid cloud-unavailable response', async () => {
  const { car, analysisApi } = await setup()
  const parked = { older_drive_id: 1, newer_drive_id: 2, start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T01:00:00Z', source: 'telemetry_mqtt', energy_kwh: 99, start_battery_level: 80, end_battery_level: 78, battery_delta: 2 }
  platform.request.mockResolvedValueOnce(response(parked))
  await expect(analysisApi.getParkedDetail(car, '1', '2')).resolves.toMatchObject({ detail: { energyKwh: null, averagePowerW: null, batteryDelta: 2 } })
  const metric = { value_kwh: -0.1, source: 'telemetry_mqtt', source_field: 'EnergyRemaining', unit: 'kWh', quality: 'estimated', method: 'energy_remaining_delta', measurement_point: 'nominal_battery_remaining',
    coverage_kind: 'endpoints', coverage_ratio: 1, start_date: parked.start_date, end_date: parked.end_date, observed_start_at: parked.start_date, observed_end_at: parked.end_date, activity_evidence: 'no_driving_or_charging_during_window' }
  platform.request.mockResolvedValueOnce(response({ ...parked, energy_contract: { version: 1, stored_change: metric } }))
  await expect(analysisApi.getParkedDetail(car, '1', '2')).resolves.toMatchObject({ detail: { energyKwh: -0.1, averagePowerW: -100 } })
  platform.request.mockResolvedValueOnce({ statusCode: 200, data: { data: null, error: 'parked_history_bounds_unavailable' }, header: {} })
  await expect(analysisApi.getParkedDetail(car, '1', '2')).resolves.toMatchObject({ detail: null, meta: { availability: 'unavailable', qualityReason: 'parked_history_bounds_unavailable' } })
})
it('preserves the server evidence of whether overlapping charge sessions are complete', async () => {
  const { car, analysisApi } = await setup()
  const parked = { older_drive_id: 1, newer_drive_id: 2, start_date: '2026-10-14T00:10:00Z', end_date: '2026-10-14T02:00:00Z', source: 'teslamate_archive', charge_sessions_complete: true }
  platform.request.mockResolvedValueOnce(response(parked))
  await expect(analysisApi.getParkedDetail(car, '1', '2')).resolves.toMatchObject({ detail: { chargeSessionsComplete: true } })
})

it('normalizes rated-range/average speed/temperature from the same actual drive response and cache reconstruction', async () => {
  const { car, matelinkApi } = await setup()
  platform.request.mockResolvedValueOnce(response({ units: { unit_of_length: 'mi', unit_of_temperature: 'F' }, drives: [{ drive_id: 1, source: 'teslamate_archive',
    range_rated: { start_range: 100, end_range: 90 }, speed_avg: 30, outside_temp_avg: 32 }] }))
  const drive = (await matelinkApi.getDrives(car.id, 1, 20, car)).items[0]
  expect(drive).toMatchObject({ startRatedRangeKm: 160.9344, endRatedRangeKm: 144.84096, speedAvgKmh: 48.28032, outsideTempC: 0 })
  const { historyCacheKey, writeHistoryCache, readHistoryCache } = await import('./history_cache')
  const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => platform.values.set(key, value) }
  const key = historyCacheKey('drives', 'a', 'uid-a', 'https://api.example.test')
  writeHistoryCache(storage, key, [drive])
  expect(readHistoryCache<typeof drive>(storage, key)[0]).toMatchObject({ startRatedRangeKm: 160.9344, outsideTempC: 0 })
})

it('reads actual nested charge samples once, normalizes temperature and keeps session energy qualified and private arrays online', async () => {
  const { car, analysisApi } = await setup()
  const before = JSON.stringify([...platform.values])
  platform.request.mockResolvedValueOnce(response({ units: { unit_of_temperature: 'F', unit_of_length: 'mi' }, car: { car_id: 7 }, charge: {
    charge_id: 3, source: 'teslamate_archive', quality_state: 'observed', start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T01:00:00Z',
    charge_energy_added: 5, charge_energy_used: 6, cost: 0, currency: 'USD', charger_voltage: 0, charger_actual_current: 0, charger_phases: 3,
    charge_current_request: 16, time_to_full_charge: 0, outside_temp_avg: 32, odometer: 10, range_rated: { start_range: 10, end_range: 20 },
    charge_details: [
      { date: '2026-10-14T00:30:00Z', battery_level: 0, outside_temp: -4, charger_details: { charger_power: 0, charger_voltage: 0, charger_actual_current: 0 } },
      { date: '2026-10-14T00:00:00Z', battery_level: 20, outside_temp: 32, charger_details: { charger_power: -2, charger_voltage: 230, charger_actual_current: -1 } },
      { date: 'invalid', battery_level: 30 }, { date: '2026-10-14T02:00:00Z', battery_level: 99 },
    ],
  } }))
  const evidence = await analysisApi.getChargeEvidence(car, '3')
  expect(platform.request).toHaveBeenCalledTimes(2)
  expect(evidence.charge).toMatchObject({ id: '3', energyAddedKwh: 5, energyUsedKwh: 6, cost: 0, currency: 'USD' })
  expect(evidence.points).toHaveLength(2)
  expect(evidence.points[0]).toMatchObject({ batteryLevel: 20, temperatureC: 0, powerKw: -2, voltageV: 230, currentA: -1 })
  expect(evidence.points[1]).toMatchObject({ batteryLevel: 0, temperatureC: -20, powerKw: 0, voltageV: 0, currentA: 0 })
  expect(evidence.summary).toMatchObject({ chargerVoltageV: 0, currentA: 0, phases: 3, currentRequestA: 16, timeToFullHours: 0, outsideTempC: 0, odometerKm: 16.09344 })
  expect(evidence.pointsComplete).toBe(false)
  expect(JSON.stringify([...platform.values])).toBe(before)
})

it('charge curves cannot revive explicitly unknown session energy or admit quarantined/foreign detail', async () => {
  const { car, analysisApi } = await setup()
  const charge = { charge_id: 3, source: 'telemetry_mqtt', start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T01:00:00Z',
    charge_energy_added: 99, charge_energy_used: 100, energy_contract: { version: 1, battery_input: { quality: 'unknown' }, ac_input: { quality: 'unknown' } },
    charge_details: [{ date: '2026-10-14T00:30:00Z', outside_temp: 32, charger_details: { charger_power: 40 } }] }
  platform.request.mockResolvedValueOnce(response({ units: { unit_of_temperature: 'unsupported' }, charge }))
  const result = await analysisApi.getChargeEvidence(car, '3')
  expect(result.charge).toMatchObject({ energyAddedKwh: null, energyUsedKwh: null })
  expect(result.points[0]).toMatchObject({ powerKw: 40, voltageV: null, currentA: null, temperatureC: null })
  platform.request.mockResolvedValueOnce(response({ charge: { ...charge, quality_state: 'quarantined', charger_voltage: 230 } }))
  await expect(analysisApi.getChargeEvidence(car, '3')).resolves.toMatchObject({ points: [], summary: { chargerVoltageV: null }, reason: 'quarantined_history' })
  platform.request.mockResolvedValueOnce(response({ car: { car_id: 8 }, charge }))
  await expect(analysisApi.getChargeEvidence(car, '3')).rejects.toMatchObject({ code: 'vehicle_not_found' })
  platform.request.mockResolvedValueOnce(response({ charge: { ...charge, charge_id: 4 } }))
  await expect(analysisApi.getChargeEvidence(car, '3')).rejects.toMatchObject({ code: 'invalid_api_response' })
  platform.request.mockResolvedValueOnce(response({ charge: null }))
  await expect(analysisApi.getChargeEvidence(car, '3')).resolves.toMatchObject({ charge: null, points: [], reason: 'detail_unavailable' })
})

it('bounds charge samples and rejects a delayed former account response', async () => {
  const { car, analysisApi } = await setup()
  platform.request.mockResolvedValueOnce(response({ charge: { charge_id: 3, source: 'telemetry_mqtt', start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T01:00:00Z',
    charge_details: Array.from({ length: 20_001 }, () => ({ date: '2026-10-14T00:30:00Z', battery_level: 50 })) } }))
  const result = await analysisApi.getChargeEvidence(car, '3')
  expect(result.points).toHaveLength(20_000)
  expect(result).toMatchObject({ pointsComplete: false, reason: 'charge_sample_limit' })
  let release!: (value: unknown) => void
  platform.request.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const pending = analysisApi.getChargeEvidence(car, '3')
  platform.values.set('matelink.wechat.session.v1', session('b'))
  release(response({ charge: { charge_id: 3 } }))
  await expect(pending).rejects.toMatchObject({ code: 'session_changed' })
})


it('retains per-channel presence and identity, and projects only qualified cross-channel gaps', async () => {
  const { car, analysisApi } = await setup()
  const before = JSON.stringify([...platform.values])
  const date = (minute: number) => `2026-10-14T00:${String(minute).padStart(2, '0')}:00Z`
  platform.request.mockResolvedValueOnce(response({ units: { unit_of_temperature: 'unsupported' }, charge: {
    charge_id: 3, source: 'telemetry_mqtt', source_instance_id: 'collector-a', start_date: date(0), end_date: date(30),
    charge_details: [
      { date: date(0), battery_level: 0 },
      { date: date(1), charger_details: { charger_power: -2 } },
      { date: date(2), battery_level: 50 },
      { date: date(3), battery_level: null, charger_details: { charger_power: 0 } },
      { date: date(4), battery_level: 55 },
      { date: date(5), charger_details: null },
      { date: date(6), battery_level: 'bad', outside_temp: 20, charger_details: { charger_power: 0, charger_voltage: null, charger_actual_current: -1 } },
      { date: date(7), battery_level: 60, source: 'other' },
      { date: date(8), battery_level: 65 },
      { date: date(9), battery_level: 66, source_instance_id: 'collector-b' },
    ],
  } }))
  const evidence = await analysisApi.getChargeEvidence(car, '3')
  expect(evidence.hasUnplaceableSamples).toBe(false)
  expect(evidence.points[0]).toMatchObject({ batteryLevel: 0, powerKw: null, fieldState: { batteryLevel: 'reported', powerKw: 'absent', voltageV: 'absent' } })
  expect(evidence.points[1]).toMatchObject({ batteryLevel: null, powerKw: -2, fieldState: { batteryLevel: 'absent', powerKw: 'reported' } })
  expect(evidence.points[3]).toMatchObject({ batteryLevel: null, powerKw: 0, fieldState: { batteryLevel: 'invalid', powerKw: 'reported' } })
  expect(evidence.points[5].fieldState).toMatchObject({ powerKw: 'invalid', voltageV: 'invalid', currentA: 'invalid' })
  expect(evidence.points[6]).toMatchObject({ batteryLevel: null, powerKw: 0, currentA: -1, temperatureC: null, fieldState: { batteryLevel: 'invalid', powerKw: 'reported', voltageV: 'invalid', currentA: 'reported', temperatureC: 'invalid' } })
  expect(evidence.points[7].sourceConflict).toBe(true)
  expect(evidence.points[9].sourceConflict).toBe(true)
  const { selectCurveSamples } = await import('../domain/analysis')
  const series = evidence.points.map(point => ({ time: Date.parse(point.date), value: point.batteryLevel, fieldState: point.fieldState.batteryLevel,
    otherChannel: Object.entries(point.fieldState).some(([key, state]) => key !== 'batteryLevel' && state === 'reported'), sourceConflict: point.sourceConflict }))
  const plot = selectCurveSamples(series, { inferAcrossOtherChannels: true, forceDisconnected: evidence.hasUnplaceableSamples })
  expect(plot.points.map(p => [p.index, p.value, !!p.inferredBefore, p.breakBefore])).toEqual([
    [0, 0, false, true], [2, 50, true, true], [4, 55, false, true], [8, 65, false, true],
  ])
  expect(JSON.stringify([...platform.values])).toBe(before)
})

it('marks dropped invalid timestamps and truncation as unplaceable for safe plotting', async () => {
  const { car, analysisApi } = await setup()
  const charge = { charge_id: 3, source: 'telemetry_mqtt', start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T01:00:00Z' }
  platform.request.mockResolvedValueOnce(response({ charge: { ...charge, charge_details: [
    { date: '2026-10-14T00:01:00Z', battery_level: 0 }, { date: 'invalid', battery_level: null }, { date: '2026-10-14T00:03:00Z', battery_level: 50 },
  ] } }))
  const invalid = await analysisApi.getChargeEvidence(car, '3')
  expect(invalid.points).toHaveLength(2)
  expect(invalid.hasUnplaceableSamples).toBe(true)
  const { selectCurveSamples } = await import('../domain/analysis')
  expect(selectCurveSamples(invalid.points.map(p => ({ time: Date.parse(p.date), value: p.batteryLevel, fieldState: p.fieldState.batteryLevel })),
    { inferAcrossOtherChannels: true, forceDisconnected: invalid.hasUnplaceableSamples }).points.every(p => p.breakBefore)).toBe(true)
  platform.request.mockResolvedValueOnce(response({ charge: { ...charge, charge_details: Array.from({ length: 20_001 }, () => ({ date: '2026-10-14T00:30:00Z', battery_level: 50 })) } }))
  const bounded = await analysisApi.getChargeEvidence(car, '3')
  expect(bounded.points).toHaveLength(20_000)
  expect(bounded.hasUnplaceableSamples).toBe(true)
})


it('redacts every sample channel on explicit source conflict before consumers aggregate or infer', async () => {
  const { car, analysisApi } = await setup()
  platform.request.mockResolvedValueOnce(response({ units: { unit_of_temperature: 'C' }, charge: {
    charge_id: 3, source: 'telemetry_mqtt', source_instance_id: 'collector-a', start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T01:00:00Z',
    charge_details: [
      { date: '2026-10-14T00:01:00Z', battery_level: 0, charger_details: { charger_power: -2 } },
      { date: '2026-10-14T00:02:00Z', source: 'other', battery_level: 90, outside_temp: 25, charger_details: { charger_power: 99, charger_voltage: 230, charger_actual_current: 30 } },
      { date: '2026-10-14T00:03:00Z', battery_level: 60 },
      { date: '2026-10-14T00:04:00Z', source_instance_id: null, charger_details: { charger_power: 0 } },
      { date: '2026-10-14T00:05:00Z', source_instance_id: 'collector-a', outside_temp: 0, charger_details: { charger_power: 0 } },
    ],
  } }))
  const evidence = await analysisApi.getChargeEvidence(car, '3')
  const conflict = evidence.points[1]
  expect(conflict).toMatchObject({ date: '2026-10-14T00:02:00Z', sourceConflict: true,
    batteryLevel: null, powerKw: null, voltageV: null, currentA: null, temperatureC: null,
    fieldState: { batteryLevel: 'invalid', powerKw: 'invalid', voltageV: 'invalid', currentA: 'invalid', temperatureC: 'invalid' } })
  expect(evidence.points[3]).toMatchObject({ sourceConflict: true, batteryLevel: null, powerKw: null, fieldState: { batteryLevel: 'absent', powerKw: 'invalid' } })
  expect(evidence.points[4]).toMatchObject({ sourceConflict: false, powerKw: 0, temperatureC: 0, fieldState: { powerKw: 'reported', temperatureC: 'reported' } })
  const sum = (values: (number | null)[]) => values.reduce<number>((total, value) => total + (value ?? 0), 0)
  expect(sum(evidence.points.map(p => p.batteryLevel))).toBe(60)
  expect(sum(evidence.points.map(p => p.powerKw))).toBe(-2)
  expect(Object.values(conflict.fieldState)).not.toContain('reported')
  const { selectCurveSamples } = await import('../domain/analysis')
  const series = evidence.points.map(point => ({ time: Date.parse(point.date), value: point.batteryLevel, fieldState: point.fieldState.batteryLevel,
    otherChannel: Object.entries(point.fieldState).some(([key, state]) => key !== 'batteryLevel' && state === 'reported'), sourceConflict: point.sourceConflict }))
  expect(selectCurveSamples(series, { inferAcrossOtherChannels: true }).points.map(p => [p.index, p.breakBefore, !!p.inferredBefore]))
    .toEqual([[0, true, false], [2, true, false]])
})

it('does not conceal explicit account, vehicle or nested source conflicts in charge samples', async () => {
  const { car, analysisApi } = await setup()
  const point = { date: '2026-10-14T00:01:00Z', battery_level: 0, charger_details: { charger_power: -2 } }
  const samples = [point, { ...point, car_id: car.id, vehicle_uid: car.stableId },
    { ...point, car_id: car.id + 1 }, { ...point, vehicle_uid: 'other' }, { ...point, account_id: 'other' },
    { ...point, charger_details: { charger_power: 99, source_instance_id: 'other' } },
    { ...point, charger_details: { charger_power: 99, vin: 'unverified' } }]
  platform.request.mockResolvedValueOnce(response({ charge: { charge_id: 3, source: 'telemetry_mqtt', source_instance_id: 'collector-a',
    start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T01:00:00Z', charge_details: samples } }))
  const result = await analysisApi.getChargeEvidence(car, '3')
  expect(result.points.slice(0, 2).map(p => [p.sourceConflict, p.batteryLevel, p.powerKw])).toEqual([[false, 0, -2], [false, 0, -2]])
  for (const p of result.points.slice(2)) expect(p).toMatchObject({ sourceConflict: true, batteryLevel: null, powerKw: null })
})

it('filters and orders charge samples at nanosecond precision inside the record window', async () => {
  const { car, analysisApi } = await setup()
  const date = (nanos: string) => `2026-10-14T00:00:00.${nanos}Z`
  platform.request.mockResolvedValueOnce(response({ charge: { charge_id: 3, source: 'telemetry_mqtt',
    start_date: date('000000002'), end_date: date('000000004'), charge_details: [
      { date: date('000000005'), battery_level: 5 }, { date: date('000000004'), battery_level: 4 },
      { date: date('000000001'), battery_level: 1 }, { date: date('000000002'), battery_level: 2 },
      { date: date('000000003'), battery_level: 3 },
    ] } }))
  const result = await analysisApi.getChargeEvidence(car, '3')
  expect(result.points.map(point => point.batteryLevel)).toEqual([2, 3, 4])
})

it('parses independent MQTT electrical channels at their own valid times and rejects conflicts', async () => {
  const { car, analysisApi } = await setup()
  platform.request.mockResolvedValueOnce(response({ charge: { charge_id: 3, source: 'telemetry_mqtt', start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T01:00:00Z', charge_details: [
    { date: '2026-10-14T00:01:00Z', ac_input_current: 0, sample_provenance: { field: 'ChargeAmps', unit: 'A', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    { date: '2026-10-14T00:02:00Z', pack_voltage: 398.5, sample_provenance: { field: 'PackVoltage', unit: 'V', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    { date: '2026-10-14T00:03:00Z', pack_current: -12.5, sample_provenance: { field: 'PackCurrent', unit: 'A', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    { date: '2026-10-14T00:04:00Z', source: 'other', ac_input_current: 999, pack_voltage: 999, pack_current: 999, sample_provenance: { field: 'PackCurrent', unit: 'A', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    { date: '2026-10-14T00:05:00Z', ac_input_current: -1, pack_voltage: -1, pack_current: 'bad' },
    { date: '2026-10-14T00:06:00Z', pack_voltage: 350 },
    { date: '2026-10-14T00:07:00Z', pack_current: 15, sample_conflict: true, sample_provenance: { field: 'PackCurrent', unit: 'A', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    { date: '2026-10-14T00:08:00Z', pack_voltage: 360, sample_provenance: { field: 'PackVoltage', unit: 'A', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    { date: '2026-10-14T01:01:00Z', pack_voltage: 999, sample_provenance: { field: 'PackVoltage', unit: 'V', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
  ] } }))
  const result = await analysisApi.getChargeEvidence(car, '3')
  expect(result.points).toHaveLength(8)
  expect(result.points[0]).toMatchObject({ acInputCurrentA: 0, packVoltageV: null, packCurrentA: null, fieldState: { acInputCurrentA: 'reported' } })
  expect(result.points[1]).toMatchObject({ acInputCurrentA: null, packVoltageV: 398.5, packCurrentA: null })
  expect(result.points[2]).toMatchObject({ acInputCurrentA: null, packVoltageV: null, packCurrentA: -12.5 })
  expect(result.points[3]).toMatchObject({ sourceConflict: true, acInputCurrentA: null, packVoltageV: null, packCurrentA: null })
  expect(result.points[4]).toMatchObject({ acInputCurrentA: null, packVoltageV: null, packCurrentA: null, fieldState: { acInputCurrentA: 'invalid', packVoltageV: 'invalid', packCurrentA: 'invalid' } })
  expect(result.points[5]).toMatchObject({ packVoltageV: null, fieldState: { packVoltageV: 'invalid' } })
  expect(result.points[6]).toMatchObject({ packCurrentA: null, sourceConflict: true })
  expect(result.points[7]).toMatchObject({ packVoltageV: null, fieldState: { packVoltageV: 'invalid' } })
})

it('uses the new Celsius provenance for outside temperature while preserving legacy units and rejecting conflicts', async () => {
  const { car, analysisApi } = await setup()
  platform.request.mockResolvedValueOnce(response({ units: { unit_of_temperature: 'F' }, charge: { charge_id: 3, source: 'telemetry_mqtt', start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T01:00:00Z', charge_details: [
    { date: '2026-10-14T00:01:00Z', outside_temp: 32 },
    { date: '2026-10-14T00:02:00Z', outside_temp: -4, sample_provenance: { field: 'OutsideTemp', unit: 'C', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    { date: '2026-10-14T00:03:00Z', outside_temp: 55, sample_provenance: { field: 'OutsideTemp', unit: 'F', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    { date: '2026-10-14T00:04:00Z', outside_temp: 5, sample_conflict: true, sample_provenance: { field: 'OutsideTemp', unit: 'C', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
  ] } }))
  const points = (await analysisApi.getChargeEvidence(car, '3')).points
  expect(points.map(p => p.temperatureC)).toEqual([0, -4, null, null])
  expect(points[2].fieldState.temperatureC).toBe('invalid')
  expect(points[3].sourceConflict).toBe(true)
})


it('uses explicit Celsius for stored climate observations and rejects incomplete provenance', async () => {
  const { car, analysisApi } = await setup()
  platform.request.mockResolvedValueOnce(response({ units: { unit_of_temperature: 'F' }, charge: { charge_id: 3, source: 'telemetry_mqtt', start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T01:00:00Z', charge_details: [
    { date: '2026-10-14T00:01:00Z', outside_temp: 18.25, outside_temp_source: 'climate_samples', outside_temp_quality: 'stored_observation', outside_temp_time_basis: 'stored_observed_at', outside_temp_unit: 'C' },
    { date: '2026-10-14T00:02:00Z', outside_temp: 18.25, outside_temp_source: 'climate_samples' },
    { date: '2026-10-14T00:03:00Z', outside_temp: 18.25, outside_temp_source: 'climate_samples', outside_temp_quality: 'stored_observation', outside_temp_time_basis: 'stored_observed_at', outside_temp_unit: 'F' },
    { date: '2026-10-14T00:04:00Z', outside_temp: 32 },
  ] } }))
  const points = (await analysisApi.getChargeEvidence(car, '3')).points
  expect(points.map(p => p.temperatureC)).toEqual([18.25, null, null, 0])
  expect(points[1].fieldState.temperatureC).toBe('invalid')
})


it('breaks only the temperature channel at a conflicting stored sample', async () => {
  const { car, analysisApi } = await setup()
  platform.request.mockResolvedValueOnce(response({ charge: { charge_id: 3, source: 'telemetry_mqtt', start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T01:00:00Z', charge_details: [
    { date: '2026-10-14T00:01:00Z', outside_temp_conflict: true, charger_details: { charger_power: 7 } },
  ] } }))
  const point = (await analysisApi.getChargeEvidence(car, '3')).points[0]
  expect(point).toMatchObject({ sourceConflict: false, powerKw: 7, temperatureC: null, fieldState: { powerKw: 'reported', temperatureC: 'invalid' } })
})

const batteryPackProof = () => ({ version: 1, net_energy: { value_kwh: -0.25, unit: 'kWh', method: 'pack_power_integral', measurement_point: 'battery_terminal',
  source: 'telemetry_mqtt', source_field: 'PackVoltage*PackCurrent', quality: 'estimated', start_date: sensorStart, end_date: sensorEnd,
  time_basis: 'collector_received_at', coverage_kind: 'time', coverage_seconds: 550, coverage_ratio: 550 / 600, covered_energy_kwh: -0.25,
  max_pair_skew_seconds: 2, integration_max_gap_seconds: 5, current_polarity: 'positive_current_charging', calibration_basis: 'same_vehicle_charge_counter_soc',
  calibration_sample_count: 20, calibration_agreement_ratio: 0.98, calibration_counter_kwh: 1, calibration_integral_ratio: 1,
  calibration_coverage_seconds: 60, calibration_start_date: '2026-10-13T23:58:00Z', calibration_end_date: '2026-10-13T23:59:00Z' } })
const batteryPackDrive = () => ({ ...sensorDrive([]), energy_contract: batteryPackProof(),
  drive_details: [{ date: '2026-10-14T00:01:00.000000001Z', speed: 10, latitude: 31, longitude: 121, power: null },
    { date: '2026-10-14T00:02:00Z', speed: 20, latitude: 31.1, longitude: 121.1, power: null },
    { date: '2026-10-14T00:03:00Z', speed: 30, latitude: 31.2, longitude: 121.2, power: null }],
  battery_power_samples: [
    { date: '2026-10-14T00:01:00.000000001Z', power_kw: -4, current_observed_at: '2026-10-14T00:01:02.000000001Z', voltage_observed_at: '2026-10-14T00:01:00.000000001Z' },
    { date: '2026-10-14T00:02:00Z', power_kw: 0, current_observed_at: '2026-10-14T00:02:00Z', voltage_observed_at: '2026-10-14T00:02:00Z' },
    { date: '2026-10-14T00:03:00Z', power_kw: null, current_observed_at: null, voltage_observed_at: null },
  ] })
it('projects qualified pack power only at exact route instants while retaining route and zero/signed samples', async () => {
  const { car, analysisApi } = await setup(), data = batteryPackDrive()
  platform.request.mockResolvedValueOnce(response({ drive: data }))
  const result = await analysisApi.getDriveEvidence(car, '9')
  expect(result.powerMeasurementPoint).toBe('battery_terminal')
  const { driveSensorSourceText } = await import('./analysis_api')
  expect(driveSensorSourceText(result)).toContain('同车充电记录核验方向')
  expect(driveSensorSourceText(result)).not.toContain('尚未标定')
  expect(result.drive?.energy).toMatchObject({ energyKwh: -0.25, quality: 'estimated' })
  expect(result.points.map(point => point.powerKw)).toEqual([-4, 0, null])
  expect(result.points.map(point => [point.date, point.latitude, point.longitude])).toEqual(data.drive_details.map(point => [point.date, point.latitude, point.longitude]))
  expect(data.drive_details.every(point => point.power === null)).toBe(true)
})

it('keeps validated chart samples when the server estimates energy across missing readings', async () => {
  const { car, analysisApi } = await setup(), data = batteryPackDrive()
  const net_energy = { ...data.energy_contract.net_energy, value_kwh: -0.31,
    coverage_seconds: 180, coverage_ratio: 0.3, covered_energy_kwh: -0.25,
    gap_fill_method: 'last_valid_sample', gap_fill_seconds: 420 }
  platform.request.mockResolvedValueOnce(response({ drive: { ...data, energy_contract: { version: 1, net_energy } } }))
  const result = await analysisApi.getDriveEvidence(car, '9')
  expect(result.drive?.energy).toMatchObject({ energyKwh: -0.31, observedEnergyKwh: -0.25, quality: 'estimated' })
  expect(result.powerMeasurementPoint).toBe('battery_terminal')
  expect(result.points.map(point => point.powerKw)).toEqual([-4, 0, null])
})

it.each([
  (d: any) => { d.drive_details[1].power = 0 },
  (d: any) => { d.energy_contract.net_energy.calibration_agreement_ratio = 0.9 },
  (d: any) => { d.battery_power_samples[0].date = '2026-10-14T00:01:00.000000002Z' },
  (d: any) => { d.battery_power_samples[0].current_observed_at = '2026-10-14T00:01:02.000000002Z' },
  (d: any) => { d.battery_power_samples[0].voltage_observed_at = '2026-10-14T00:00:59.999999999Z' },
  (d: any) => { d.battery_power_samples[0].current_observed_at = '2026-10-13T23:59:59Z' },
  (d: any) => { d.battery_power_samples[0].power_kw = Infinity },
  (d: any) => { d.battery_power_samples[0].owner_id = 'other' },
  (d: any) => { d.battery_power_samples.push(d.battery_power_samples[0]) },
  (d: any) => { d.drive_details.push({ ...d.drive_details[0] }) },
  (d: any) => { d.battery_power_samples = Array(601).fill(d.battery_power_samples[0]) },
])('refuses mixed, unqualified, skewed, foreign or duplicate battery projection', async mutate => {
  const { car, analysisApi } = await setup(), data = batteryPackDrive()
  mutate(data)
  platform.request.mockResolvedValueOnce(response({ drive: data }))
  const result = await analysisApi.getDriveEvidence(car, '9')
  expect(result.powerMeasurementPoint).toBeUndefined()
  expect(result.points.every(point => point.powerKw === null || point.powerKw === 0)).toBe(true)
})
