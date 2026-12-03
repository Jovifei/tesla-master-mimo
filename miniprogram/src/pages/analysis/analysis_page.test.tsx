import React from 'react'
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const platform = vi.hoisted(() => ({ request: vi.fn(), values: new Map<string, unknown>(), params: {} as Record<string, string>, failHistoryStorage: false,
  show: (() => {}) as () => void, hide: (() => {}) as () => void, unload: (() => {}) as () => void,
  navigateTo: vi.fn(), navigateBack: vi.fn(), showModal: vi.fn(), context: { beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), scale: vi.fn(), setLineDash: vi.fn(), clearRect: vi.fn(), arc: vi.fn(), fill: vi.fn(), fillText: vi.fn(), setStrokeStyle: vi.fn() },
}))
Object.defineProperty(platform.context, 'strokeStyle', { set: (value: string) => platform.context.setStrokeStyle(value) })
vi.mock('@tarojs/components', () => ({ View: 'view', Text: 'text', Button: 'button', Picker: 'picker', Canvas: 'canvas', Slider: 'slider', Image: 'image' }))
vi.mock('@tarojs/taro', () => ({ default: {
  request: platform.request, navigateTo: platform.navigateTo, navigateBack: platform.navigateBack, showModal: platform.showModal,
  getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { if (platform.failHistoryStorage && key.startsWith('matelink.history.')) throw new Error('synthetic storage quota'); platform.values.set(key, value) }, removeStorageSync: (key: string) => platform.values.delete(key),
  getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }),
  getWindowInfo: () => ({ pixelRatio: 2 }),
  createSelectorQuery: () => { const query = { select: () => query, fields: (_options: unknown, callback: (result: unknown) => void) => { callback({ width: 280, height: 180, node: { getContext: () => platform.context } }); return query }, boundingClientRect: (callback: (rect: unknown) => void) => { callback({ left: 0, width: 280 }); return query }, exec: () => {} }; return query },
}, useDidShow: (fn: () => void) => { platform.show = fn }, useDidHide: (fn: () => void) => { platform.hide = fn }, useUnload: (fn: () => void) => { platform.unload = fn }, useRouter: () => ({ params: platform.params }) }))

let renderer: ReactTestRenderer | null = null
const countsInEachPaint = (orders: number[]) => platform.context.clearRect.mock.invocationCallOrder.map((start, index, starts) =>
  orders.filter(order => order > start && order < (starts[index + 1] ?? Infinity)).length)
const start = '2026-10-14T00:00:00Z', end = '2026-10-14T00:10:00Z'
const car = { car_id: 7, vehicle_uid: 'analysis-car', name: 'Analysis car' }
const raw = (id: number, kwh: number | null = -0.5) => ({ drive_id: id, session_id: `analysis-${id}`, start_date: start, end_date: end,
  duration_min: 10, source: 'telemetry_mqtt', quality_state: 'observed', odometer_details: { odometer_distance: 10 },
  battery_details: { start_battery_level: 80, end_battery_level: 79 }, energy_contract: { version: 1, net_energy: {
    value_kwh: kwh, unit: 'kWh', method: 'api_reported_net', measurement_point: 'reported_net', source: 'telemetry_mqtt', quality: kwh == null ? 'unknown' : 'reported', start_date: start, end_date: end,
  } } })
it('opens independent sensor curves through the actual detailed curve entry without inventing power or energy', async () => {
  const samples = [
    { observed_at: start, field: 'Soc', value: 0, unit: '%', quality: 'observed' },
    { observed_at: '2026-10-14T00:00:01Z', field: 'PackCurrent', value: -12, unit: 'A', quality: 'observed' },
    { observed_at: '2026-10-14T00:00:02Z', field: 'Soc', value: null, unit: '%', quality: 'invalid' },
    { observed_at: '2026-10-14T00:00:03Z', field: 'PackVoltage', value: 380, unit: 'V', quality: 'observed' },
    { observed_at: end, field: 'Soc', value: 1, unit: '%', quality: 'observed' },
  ].map(s => ({ ...s, source: 'telemetry_mqtt', time_basis: 'collector_received_at', precision: 'nanosecond', origin: 'drive_sensor_observation' }))
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return respond({ cars: [car] })
    if (url.endsWith('/drives/1')) return respond({ drive: { ...raw(1, null), drive_details: [{ date: start, speed: 10, battery_level: 99 }], drive_sensor_samples: samples,
      drive_sensor_samples_meta: { window_start: start, window_end: end, source: 'telemetry_mqtt', time_basis: 'collector_received_at', scope: 'same_owner_car_source_completed_drive_window', partial: true, reason: 'invalid_observations', returned_count: samples.length, rejected_count: 0, conflict_count: 0, cutoff_at: null, missing_channels: [] } } })
    return respond({ drives: [raw(1, null)], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  const page = await mount('curves', { id: '1' })
  await curveTab(page, '电量')
  const soc = page.root.findAllByProps({ id: 'analysis-soc' }).find(node => node.props.points)
  expect(soc?.props.points.map((s: any) => [s.date, s.value])).toEqual([[start, 0], ['2026-10-14T00:00:02Z', null], [end, 1]])
  expect(JSON.stringify(page.toJSON())).toContain('0 %')
  await curveTab(page, '功率')
  const current = page.root.findAllByProps({ id: 'analysis-pack-current' }).find(node => node.props.points)
  expect(current?.props.points).toEqual([{ date: '2026-10-14T00:00:01Z', value: -12 }])
  expect(JSON.stringify(page.toJSON())).toContain('-12 A')
  expect(JSON.stringify(page.toJSON())).toContain('380 V')
  expect(page.root.findAllByType('button').some(node => node.children.join('') === '数据来源')).toBe(false)
  const tip = page.root.findByProps({ ariaLabel: '查看传感采样说明' })
  expect(JSON.stringify(page.toJSON())).not.toContain('尚未标定')
  await act(async () => { tip.props.onClick({ stopPropagation() {} }) })
  expect(platform.showModal.mock.lastCall?.[0].content).toContain('存在无效采样')
  expect(platform.showModal.mock.lastCall?.[0].content).toContain('尚未标定')
  expect(JSON.stringify([...platform.values.values()])).not.toMatch(/drive_sensor_samples|PackCurrent|PackVoltage/)
})
const respond = (data: unknown) => ({ statusCode: 200, data: { data }, header: {} })
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function mount(kind: string, extra: Record<string, string> = {}) {
  platform.params = { kind, ...extra }
  const Page = (await import('./index')).default
  await act(async () => { renderer = TestRenderer.create(<Page />) })
  await act(async () => { platform.show() }); await flush()
  return renderer!
}
async function click(page: ReactTestRenderer, label: string) {
  const button = page.root.findAllByType('button').find(node => node.children.join('') === label)
  expect(button, label).toBeDefined()
  await act(async () => { button!.props.onClick() }); await flush()
}
async function curveTab(page: ReactTestRenderer, label: string) {
  const tab = page.root.findAllByType('button').find(node => String(node.props.className).includes('analysis-curve-tab') && node.children.join('') === label)
  expect(tab, label).toBeDefined()
  await act(async () => { tab!.props.onClick() }); await flush()
}
beforeEach(() => {
  vi.resetModules(); vi.stubEnv('TARO_APP_API_BASE_URL', 'https://api.example.test')
  platform.values.clear(); platform.failHistoryStorage = false; platform.request.mockReset(); platform.navigateTo.mockReset(); platform.showModal.mockReset()
  Object.values(platform.context).forEach(value => { if (vi.isMockFunction(value)) value.mockClear() })
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', accessToken: 'synthetic', refreshToken: null, userId: 'analysis-user', expiresAt: null, linkRequired: false })
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return respond({ cars: [car] })
    if (url.includes('/standby')) return respond({ windows: [], availability: 'collecting', source: 'local_history' })
    if (url.includes('/history-context')) return respond({ car_id: 7, vehicle_uid: 'analysis-car', capability_version: 1 })
    if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
    return respond({ drives: [raw(1), raw(2, null)], meta: { page: 1, show: 20, total_pages: 1 } })
  })
})
afterEach(async () => { if (renderer) await act(async () => { platform.unload(); renderer!.unmount() }); renderer = null; vi.unstubAllEnvs() })

it('keeps online energy visible when storage fails and exposes recovery through the information icon', async () => {
  platform.failHistoryStorage = true
  const page = await mount('efficiency')
  const text = JSON.stringify(page.toJSON())
  expect(text).toContain('kWh/100km')
  expect(text).not.toContain('未完整保存到本机')
  expect(text).not.toContain('未完整写入离线记录')
  expect(page.root.findAllByProps({ className: 'error' })).toHaveLength(0)
  await act(async () => { page.root.findByProps({ ariaLabel: '查看离线记录说明' }).props.onClick({ stopPropagation() {} }) })
  expect(platform.showModal.mock.lastCall?.[0].content).toContain('可刷新重试')
})

it.each([true, false])('analysis fixture=%s labels synthetic content without changing real wording', async fixture => {
  vi.stubEnv('TARO_APP_MOCK_FIXTURE', fixture ? 'true' : 'false')
  if (fixture) vi.stubEnv('TARO_APP_API_BASE_URL', 'https://fixture.invalid/')
  const page = await mount('stats')
  const text = JSON.stringify(page.toJSON())
  expect(page.root.findAllByProps({ className: 'card fixture-data-notice' })).toHaveLength(fixture ? 1 : 0)
  expect(text).toContain(fixture ? '当前范围的合成记录，可进入对应行程。' : '当前范围的真实记录，可进入对应行程。')
  if (fixture) {
    expect(text).not.toContain('当前范围的真实记录')
    const records = page.root.findAllByProps({ className: 'analysis-record' })
    expect(records.some(record => record.findAllByType('text' as React.ElementType).some(node => node.children.join('').includes('合成测试数据')))).toBe(true)
    expect(platform.request).not.toHaveBeenCalled()
  }
})

describe('advanced App entry pages through actual authenticated consumers', () => {
  it('initializes charging SOC at the first actual SOC raw index and selects a real raw index by touching the curve', async () => {
    const charge = { charge_id: 4, source: 'telemetry_mqtt', quality_state: 'observed', start_date: start, end_date: end,
      charge_details: [
        { date: start, charge_energy_added: 0 },
        { date: '2026-10-14T00:01:00Z', battery_level: null },
        { date: '2026-10-14T00:02:00Z', charger_details: { charger_power: 20 } },
        { date: '2026-10-14T00:03:00Z', battery_level: 11 },
        { date: '2026-10-14T00:04:00Z' },
        { date: end, battery_level: 50 },
      ] }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.endsWith('/charges/4')) return respond({ charge })
      if (url.includes('/charges')) return respond({ charges: [{ ...charge, charge_details: undefined }], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('chargeCurves', { chargeId: '4' })
    const curve = () => page.root.findAllByProps({ id: 'charge-soc' }).find(node => node.props.points)!
    expect(curve().props.selected).toBe(3)
    const container = page.root.findByProps({ className: 'card analysis-curve' })
    expect(container.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('11 %')
    expect(container.findAllByType('slider' as React.ElementType)).toHaveLength(0)
    await act(async () => container.findByProps({ id: 'charge-soc-plot' }).props.onTouchStart({ touches: [{ clientX: 270 }] }))
    expect(curve().props.selected).toBe(5)
    expect(page.root.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('50 %')
  })

  it('explains when ambiguous cached history is preserved but excluded from analysis', async () => {
    const { normalizeDrive } = await import('../../services/api')
    const { historyCacheKey, writeHistoryCache } = await import('../../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
    const saved = { ...normalizeDrive(raw(1))!, identityAmbiguous: true }
    expect(writeHistoryCache(storage, historyCacheKey('drives', 'analysis-user', 'analysis-car', 'https://api.example.test'), [saved])).toBe(true)
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      throw new Error('offline history')
    })
    const page = await mount('stats')
    await act(async () => { page.root.findByProps({ ariaLabel: '查看历史记录说明' }).props.onClick({ stopPropagation() {} }) })
    expect(platform.showModal.mock.lastCall?.[0].content).toContain('来源身份未确认的历史记录已保留')
    expect(page.root.findByProps({ ariaLabel: '行程次数 0 次' })).toBeDefined()
  })
  it('counts a charge with conflicting AC and fast-charger evidence as unknown mode', async () => {
    const conflict = { charge_id: 4, source: 'fleet_telemetry', quality_state: 'observed', start_date: start, end_date: end,
      charge_type: 'ac', fast_charger_present: true, cost: 12, currency: 'CNY',
      energy_contract: { version: 1, charge_mode: 'ac', charge_mode_evidence: 'observed_boundary_modes_no_conflict' } }
    const { normalizeCharge } = await import('../../services/api')
    const { historyCacheKey, writeHistoryCache } = await import('../../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
    expect(writeHistoryCache(storage, historyCacheKey('charges', 'analysis-user', 'analysis-car', 'https://api.example.test'), [normalizeCharge(conflict)!])).toBe(true)
    const { fast_charger_present: _omittedFast, energy_contract: _omittedContract, ...sparseRefresh } = conflict
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.includes('/charges')) return respond({ charges: [sparseRefresh], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('stats')
    expect(page.root.findByProps({ ariaLabel: '模式未知 1 次' })).toBeDefined()
    expect(page.root.findByProps({ ariaLabel: 'AC 0 次' })).toBeDefined()
    expect(page.root.findByProps({ ariaLabel: '已知费用 12 CNY' })).toBeDefined()
  })
  it('does not present a parked interval when the server detects a hidden intervening drive', async () => {
    const source = { source: 'teslamate_archive', source_instance_id: 'archive-a', source_vehicle_id: 'vehicle-a' }
    const older = { ...raw(1), ...source, start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T00:10:00Z' }
    const newer = { ...raw(2), ...source, start_date: '2026-10-14T02:00:00Z', end_date: '2026-10-14T02:10:00Z' }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.includes('/parked/1/2')) return { statusCode: 200, data: { data: null, error: 'parked_history_bounds_unavailable' }, header: {} }
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [newer, older], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('timeline'); await flush()
    expect(platform.request.mock.calls.some(([request]) => request.url.includes('/parked/1/2'))).toBe(true)
    expect(page.root.findAllByProps({ className: 'timeline-event' }).some(node => node.findAllByType('text').some(text => text.children.join('') === '驻车窗口'))).toBe(false)
  })
  it.each([
    { invalidCharge: false, shouldShowWindow: true },
    { invalidCharge: true, shouldShowWindow: false },
  ])('uses window proof with known charge time validity (invalid=$invalidCharge)', async ({ invalidCharge, shouldShowWindow }) => {
    const source = { source: 'teslamate_archive', source_instance_id: 'archive-a', source_vehicle_id: 'vehicle-a' }
    const older = { ...raw(1), ...source, start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T00:10:00Z' }
    const newer = { ...raw(2), ...source, start_date: '2026-10-14T02:00:00Z', end_date: '2026-10-14T02:10:00Z' }
    const charge = { charge_id: 3, ...source, quality_state: 'observed',
      start_date: invalidCharge ? '2026-10-14' : '2026-10-13T01:00:00Z', end_date: invalidCharge ? null : '2026-10-13T02:00:00Z' }
    if (!invalidCharge) {
      const { normalizeCharge } = await import('../../services/api')
      const { historyCacheKey, writeHistoryCache } = await import('../../services/history_cache')
      const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
      expect(writeHistoryCache(storage, historyCacheKey('charges', 'analysis-user', 'analysis-car', 'https://api.example.test'), [normalizeCharge(charge)!])).toBe(true)
    }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.includes('/parked/1/2')) return respond({ older_drive_id: 1, newer_drive_id: 2, source: 'teslamate_archive',
        start_date: older.end_date, end_date: newer.start_date, charge_sessions_complete: true })
      if (url.includes('/standby')) return respond({ windows: [], availability: 'collecting', source: 'local_history' })
      if (url.includes('/charges')) return respond({ charges: invalidCharge ? [charge] : [], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [newer, older], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('vampire'); await flush()
    expect(platform.request.mock.calls.some(([request]) => request.url.includes('/parked/1/2'))).toBe(true)
    const links = page.root.findAllByType('button').filter(node => node.children.join('') === '查看驻车详情')
    expect(links.length > 0).toBe(shouldShowWindow)
    if (invalidCharge) expect(JSON.stringify(page.toJSON())).toContain('充电历史覆盖未完整')
  })

  it('orders timeline events by the displayed civil day, with unknown dates last', async () => {
    const at = (day: number, hour: number, minute: number) => new Date(2026, 10, day, hour, minute).toISOString()
    const earlier = { ...raw(1), start_date: at(8, 23, 30) }
    const later = { ...raw(2), start_date: at(9, 0, 10) }
    const charges = [
      { charge_id: 3, source: 'telemetry_mqtt', quality_state: 'observed', start_date: '2026-11-09' },
      { charge_id: 4, source: 'telemetry_mqtt', quality_state: 'observed', start_date: '2026-02-30T12:00:00Z' },
    ]
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.includes('/charges')) return respond({ charges, meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [earlier, later], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('timeline')
    const events = page.root.findAllByProps({ className: 'card timeline-event' })
    expect(events).toHaveLength(4)
    expect(events.map(node => node.findAllByType('button')[0]?.children.join('')))
      .toEqual(['查看行程 2', '查看充电 3', '查看行程 1', '查看充电 4'])
  })
  it('does not display direct parked details that contradict the complete drive boundaries', async () => {
    const source = { source: 'teslamate_archive', source_instance_id: 'archive-a', source_vehicle_id: 'vehicle-a' }
    const older = { ...raw(1), ...source, start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T00:10:00Z' }
    const newer = { ...raw(2), ...source, start_date: '2026-10-14T02:00:00Z', end_date: '2026-10-14T02:10:00Z' }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.includes('/parked/1/2')) return respond({ older_drive_id: 1, newer_drive_id: 2, source: 'teslamate_archive',
        start_date: '2026-10-14T00:20:00Z', end_date: '2026-10-14T02:00:00Z', start_battery_level: 10, end_battery_level: 99, battery_delta: 89 })
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [newer, older], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('parked', { olderId: '1', newerId: '2' }); await flush()
    expect(page.root.findAllByProps({ ariaLabel: '电量变化 89%' })).toHaveLength(0)
    expect(JSON.stringify(page.toJSON())).toContain('驻车边界未能核验')
  })
  it('excludes unknown dates from annual averages without losing their known total distance', async () => {
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [{ ...raw(1), start_date: '2025-01-01T00:00:00Z', odometer_details: { odometer_distance: 10 } },
        { ...raw(2), start_date: null, odometer_details: { odometer_distance: 90 } }], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('mileage')
    expect(page.root.findByProps({ ariaLabel: '已知总里程 100 km' })).toBeDefined()
    expect(page.root.findByProps({ ariaLabel: '年均里程 10 km' })).toBeDefined()
  })
  it('excludes future records from the previous 90-day efficiency window', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-15T00:00:00Z'))
    const futureStart = '2035-10-14T00:00:00Z', futureEnd = '2035-10-14T00:10:00Z', future = raw(2, 9)
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [raw(1, 1), { ...future, start_date: futureStart, end_date: futureEnd, energy_contract: { ...future.energy_contract, net_energy: { ...future.energy_contract.net_energy, start_date: futureStart, end_date: futureEnd } } }], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('efficiency')
    expect(page.root.findByProps({ ariaLabel: '近90天 10 kWh/100km' })).toBeDefined()
    vi.restoreAllMocks()
  })
  it('does not replace current online history with a cached row from another source instance', async () => {
    const { normalizeDrive } = await import('../../services/api')
    const { historyCacheKey, writeHistoryCache } = await import('../../services/history_cache')
    const old = normalizeDrive({ ...raw(1, 9), source_instance_id: 'archive-a', source_record_id: 'record-1', odometer_details: { odometer_distance: 99 } })!
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => platform.values.set(key, value), getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
    expect(writeHistoryCache(storage, historyCacheKey('drives', 'analysis-user', 'analysis-car', 'https://api.example.test'), [old])).toBe(true)
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [{ ...raw(1, 1), source_instance_id: 'archive-b', source_record_id: 'record-1' }], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('stats')
    expect(page.root.findByProps({ ariaLabel: '总距离 10 km' })).toBeDefined()
    expect(page.root.findAllByProps({ ariaLabel: '总距离 99 km' })).toHaveLength(0)
  })
  it('does not infer parking when the online boundary time is missing even if an old cache has it', async () => {
    const { normalizeDrive } = await import('../../services/api')
    const { historyCacheKey, writeHistoryCache } = await import('../../services/history_cache')
    const older = { ...raw(1), source_instance_id: 'archive-a', source_vehicle_id: '1', source_record_id: 'record-1' }
    const newer = { ...raw(2), source_instance_id: 'archive-a', source_vehicle_id: '1', source_record_id: 'record-2', start_date: '2026-10-14T02:00:00Z', end_date: '2026-10-14T02:10:00Z' }
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => platform.values.set(key, value), getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
    expect(writeHistoryCache(storage, historyCacheKey('drives', 'analysis-user', 'analysis-car', 'https://api.example.test'), [normalizeDrive(older)!])).toBe(true)
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [newer, { ...older, end_date: null }], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('timeline')
    expect(page.root.findAllByProps({ className: 'timeline-event' }).some(node => JSON.stringify(node).includes('驻车窗口'))).toBe(false)
  })
  it('draws isolated genuine zero and signed observations as points without bridging unknown power gaps', async () => {
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.endsWith('/drives/1')) return respond({ drive: { ...raw(1), drive_details: [0, null, -5, null, 5].map((power, index) => ({ date: new Date(Date.parse(start) + index * 60000).toISOString(), power })) } })
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [raw(1)], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('curves', { id: '1' })
    expect(page.root.findAllByType('canvas' as React.ElementType)).toHaveLength(1)
    expect(countsInEachPaint(platform.context.arc.mock.invocationCallOrder)).not.toHaveLength(0)
    for (const count of countsInEachPaint(platform.context.arc.mock.invocationCallOrder)) expect(count).toBe(3)
    const context = platform.context
    const index = context.setStrokeStyle.mock.calls.findIndex(args => args[0] === '#157a86')
    expect(index).toBeGreaterThanOrEqual(0)
    const graphStart = context.setStrokeStyle.mock.invocationCallOrder[index]
    const graphEnd = context.stroke.mock.invocationCallOrder.find(order => order > graphStart)!
    expect(context.lineTo.mock.invocationCallOrder.filter(order => order > graphStart && order < graphEnd)).toHaveLength(0)
  })

  it('switches five actual nested charging curves with same-response Fahrenheit conversion and no sample persistence', async () => {
    const charge = { charge_id: 4, source: 'teslamate_archive', quality_state: 'observed', start_date: start, end_date: end, charge_energy_added: 3, cost: null,
      charge_details: [
        { date: start, battery_level: 0, outside_temp: 32, charger_details: { charger_power: -2, charger_voltage: 0, charger_actual_current: 0 } },
        { date: '2026-10-14T00:05:00Z', battery_level: 50, outside_temp: 50, charger_details: { charger_power: 0, charger_voltage: 230, charger_actual_current: 16 } },
        { date: end, battery_level: 100, outside_temp: 68, charger_details: { charger_power: 7, charger_voltage: 230, charger_actual_current: 32 } },
      ] }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.endsWith('/charges/4')) return respond({ units: { unit_of_temperature: 'F' }, charge })
      if (url.includes('/charges')) return respond({ charges: [{ ...charge, charge_details: undefined }], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [raw(1)], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('chargeCurves', { chargeId: '4' })
    const tabs = page.root.findAllByType('button').filter(node => String(node.props.className).includes('analysis-curve-tab'))
    expect(tabs.map(node => node.children.join(''))).toEqual(['电量', '功率', '电压', '电流', '温度'])
    expect(page.root.findAllByType('canvas' as React.ElementType)).toHaveLength(1)
    const curve = () => page.root.findByProps({ className: 'card analysis-curve' })
    expect(curve().findByProps({ className: 'section-title' }).children.join('')).toBe('充电电量变化')
    await curveTab(page, '功率')
    expect(curve().findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('-2 kW')
    await act(async () => { curve().findByProps({ id: 'charge-power-plot' }).props.onTouchStart({ touches: [{ clientX: 161 }] }) })
    expect(curve().findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('0 kW')
    await curveTab(page, '电压')
    expect(curve().findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('230 V')
    await curveTab(page, '电流')
    expect(curve().findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('16 A')
    await curveTab(page, '温度')
    expect(curve().findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('10 °C')
    expect(page.root.findByProps({ ariaLabel: '费用 ≈3.42 CNY' })).toBeDefined()
    await act(async () => { page.root.findByProps({ ariaLabel: '查看充电概览说明' }).props.onClick({ stopPropagation() {} }) })
    expect(platform.showModal.mock.lastCall?.[0].content).toContain('按默认电价估算')
    expect(JSON.stringify([...platform.values.values()])).not.toMatch(/charge_details|charger_actual_current|outside_temp/)
  })
  it('keeps missing charging samples unknown and rejects a late hidden charge waveform', async () => {
    let release: ((value: unknown) => void) | null = null
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.endsWith('/charges/4')) return new Promise(resolve => { release = resolve })
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('chargeCurves', { chargeId: '4' })
    await act(async () => { platform.hide() })
    await act(async () => { release!(respond({ charge: { charge_id: 4, source: 'teslamate_archive', start_date: start, end_date: end, charge_details: [{ date: start, battery_level: 50 }] } })) }); await flush()
    expect(page.root.findAllByType('canvas' as React.ElementType)).toHaveLength(0)
    expect(page.root.findAllByProps({ className: 'card analysis-curve' })).toHaveLength(0)
  })

  it('keeps a charge without time samples explicitly unavailable and clears the current page when its session expires', async () => {
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.endsWith('/charges/4')) return respond({ charge: { charge_id: 4, source: 'teslamate_archive', start_date: start, end_date: end } })
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [raw(1)], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    let page = await mount('chargeCurves', { chargeId: '4' })
    expect(page.root.findAllByType('canvas' as React.ElementType)).toHaveLength(0)
    await act(async () => { page.root.findByProps({ ariaLabel: '查看充电电量变化说明' }).props.onClick({ stopPropagation() {} }) })
    expect(platform.showModal.mock.lastCall?.[0].content).toContain('采样')
    await act(async () => { platform.unload(); renderer!.unmount() }); renderer = null
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      platform.values.delete('matelink.wechat.session.v1')
      throw new Error('synthetic session expired')
    })
    page = await mount('stats')
    expect(JSON.stringify(page.toJSON())).toContain('会话或服务地址已变化')
    expect(page.root.findAllByProps({ className: 'analysis-coverage' })).toHaveLength(0)
    expect(page.root.findAllByProps({ className: 'loading-indicator loading-indicator-compact' })).toHaveLength(0)
  })

  it('uses scoped manual amounts in statistics and timeline while raw cache/detail retain the actual upstream bill', async () => {
    const charge = { charge_id: 9, session_id: 'cost-nine', source: 'teslamate_archive', quality_state: 'observed', start_date: start, end_date: end, charge_energy_added: 3, cost: 0, currency: 'EUR' }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.endsWith('/charges/9')) return respond({ charge })
      if (url.includes('/charges')) return respond({ charges: [charge], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [raw(1)], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    let page = await mount('stats')
    const { writeChargeCostOverride } = await import('../../services/charge_cost')
    const { historyCacheKey, readHistoryCache } = await import('../../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) }, removeStorageSync: (key: string) => { platform.values.delete(key) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
    const key = historyCacheKey('charges', 'analysis-user', 'analysis-car', 'https://api.example.test')
    const original = readHistoryCache<import('../../services/types').Charge>(storage, key)[0]
    expect(writeChargeCostOverride(storage, { userId: 'analysis-user', origin: 'https://api.example.test', stableId: 'analysis-car' }, original, 7, 'CNY', () => true)).toBe(true)
    await click(page, '刷新')
    expect(page.root.findByProps({ ariaLabel: '已知费用 7 CNY' })).toBeDefined()
    expect(readHistoryCache<import('../../services/types').Charge>(storage, key)[0]).toMatchObject({ cost: 0, currency: 'EUR' })
    await act(async () => { platform.unload(); renderer!.unmount() }); renderer = null
    page = await mount('timeline')
    expect(JSON.stringify(page.toJSON())).toContain('7 CNY')
    expect(JSON.stringify(page.toJSON())).toContain('本机手动金额')
    await click(page, '查看充电 9')
    expect(page.root.findByProps({ className: 'card analysis-charge-detail' }).findByProps({ ariaLabel: '费用 7 CNY' })).toBeDefined()
    expect(readHistoryCache<import('../../services/types').Charge>(storage, key)[0]).toMatchObject({ cost: 0, currency: 'EUR' })
  })

  it('caps native bridge drawing for 20,000 source samples while the cursor still reads every original sample', async () => {
    const points = Array.from({ length: 20_000 }, (_, index) => ({ date: new Date(Date.parse(start) + index * 30).toISOString(),
      speed: index % 90, power: index % 3 === 0 ? -12 : index % 3 === 1 ? 0 : 20, battery_level: 80 - index / 20000, elevation: index % 100 }))
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.endsWith('/drives/1')) return respond({ units: { unit_of_length: 'km' }, drive: { ...raw(1), drive_details: points } })
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [raw(1)], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('curves', { id: '1' })
    expect(page.root.findAllByType('canvas' as React.ElementType)).toHaveLength(1)
    const counts = countsInEachPaint([...platform.context.moveTo.mock.invocationCallOrder, ...platform.context.lineTo.mock.invocationCallOrder])
    expect(counts).not.toHaveLength(0)
    for (const count of counts) expect(count).toBeLessThanOrEqual(620)
    const explanation = page.root.findByProps({ ariaLabel: '查看速度曲线说明' })
    await act(async () => { explanation.props.onClick({ stopPropagation() {} }) })
    expect(platform.showModal.mock.lastCall?.[0].content).toContain('真实采样点')
    await curveTab(page, '功率')
    const power = page.root.findByProps({ className: 'card analysis-curve' })
    expect(power.findAllByType('slider' as React.ElementType)).toHaveLength(0)
    await act(async () => { power.findByProps({ id: 'analysis-power-plot' }).props.onTouchStart({ touches: [{ clientX: 52 + 218 * 19000 / 19999 }] }) })
    expect(power.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('0 kW')
    expect(JSON.stringify([...platform.values.values()])).not.toContain('drive_details')
  })
  it('draws actual timestamped curve samples with zero and negative power, allows a sample cursor and never persists locations', async () => {
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.endsWith('/drives/1')) return respond({ units: { unit_of_length: 'km' }, drive: { ...raw(1), drive_details: [
        { date: start, speed: 0, power: -5, battery_level: 80, elevation: 0, latitude: 31.123456, longitude: 121.654321 },
        { date: '2026-10-14T00:05:00Z', speed: 30, power: 0, battery_level: 79.5, elevation: 5 },
        { date: end, speed: 60, power: 5, battery_level: 79, elevation: 10 },
      ] } })
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [raw(1)], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('curves', { id: '1' })
    expect(page.root.findAllByType('canvas' as React.ElementType)).toHaveLength(1)
    expect(platform.context.clearRect).toHaveBeenCalledWith(0, 0, 280, 180)
    const tabs = page.root.findAllByType('button').filter(node => String(node.props.className).includes('analysis-curve-tab'))
    expect(tabs.map(node => node.children.join(''))).toEqual(['速度', '距离', '功率', '能耗', '电量', '海拔'])
    expect(page.root.findByProps({ className: 'card analysis-curve' }).findByProps({ className: 'section-title' }).children.join('')).toBe('速度曲线')
    expect(page.root.findByProps({ ariaLabel: '距离 10 km' })).toBeDefined()
    expect(page.root.findByProps({ ariaLabel: '最大值 60 km/h' })).toBeDefined()
    expect(page.root.findByProps({ ariaLabel: '已用 1%' })).toBeDefined()
    expect(page.root.findByProps({ ariaLabel: '采样均值 0 kW' })).toBeDefined()
    await curveTab(page, '能耗')
    const consumption = page.root.findAllByProps({ id: 'analysis-consumption' }).find(node => node.props.points)!
    expect(consumption.props.unit).toBe('kWh/100km')
    expect(consumption.props.points.map((point: { value: number | null }) => point.value)).toEqual([null, 0, 5 / 60 * 100])
    await curveTab(page, '功率')
    const power = page.root.findByProps({ className: 'card analysis-curve' })
    expect(power.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('-5 kW')
    await act(async () => { power.findByProps({ id: 'analysis-power-plot' }).props.onTouchStart({ touches: [{ clientX: 161 }] }) })
    expect(power.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('0 kW')
    const cursorTimes = page.root.findAllByProps({ className: 'analysis-cursor' }).map(node => node.children.join('').split(' · ')[0])
    expect(new Set(cursorTimes).size).toBe(1)
    expect(cursorTimes[0]).toContain(':05')
    await act(async () => { power.findByProps({ className: 'analysis-curve-expand' }).props.onClick() })
    expect(page.root.findAllByProps({ className: 'card analysis-curve analysis-curve-fullscreen' })).toHaveLength(1)
    await act(async () => { page.root.findByProps({ className: 'card analysis-curve analysis-curve-fullscreen' }).findByProps({ className: 'analysis-curve-expand' }).props.onClick() })
    expect(page.root.findAllByProps({ className: 'card analysis-curve' })).toHaveLength(1)
    expect(JSON.stringify([...platform.values.values()])).not.toMatch(/31\.123456|121\.654321|latitude|longitude|drive_details/)
  })
  it('does not render quarantined curve evidence or turn a failed empty analysis into zero statistics', async () => {
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.endsWith('/drives/1')) return respond({ drive: { ...raw(1), quality_state: 'quarantined', drive_details: [{ date: start, power: 500 }, { date: end, power: 500 }] } })
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [raw(1)], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    let page = await mount('curves', { id: '1' })
    expect(page.root.findAllByType('canvas' as React.ElementType)).toHaveLength(0)
    await act(async () => { platform.unload(); renderer!.unmount() }); renderer = null
    platform.values.clear()
    platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', accessToken: 'synthetic', userId: 'analysis-user', expiresAt: null })
    platform.request.mockImplementation(async ({ url }: { url: string }) => { if (url.endsWith('/cars')) return respond({ cars: [car] }); throw new Error('offline') })
    page = await mount('stats')
    expect(page.root.findByProps({ ariaLabel: '行程次数 暂无数据' })).toBeDefined()
    expect(page.root.findByProps({ ariaLabel: '充电次数 暂无数据' })).toBeDefined()
  })
  it('renders real adjacent parked evidence without capacity guesses and excludes a charging overlap from vampire totals', async () => {
    const drives = [{ ...raw(1), source: 'teslamate_archive', source_instance_id: 'source-a', source_vehicle_id: 'vehicle-a', start_date: '2026-10-14T00:00:00Z', end_date: '2026-10-14T00:10:00Z' },
      { ...raw(2), source: 'teslamate_archive', source_instance_id: 'source-a', source_vehicle_id: 'vehicle-a', start_date: '2026-10-14T02:00:00Z', end_date: '2026-10-14T02:10:00Z', battery_details: { start_battery_level: 78, end_battery_level: 77 } }]
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.includes('/parked/1/2')) return respond({ older_drive_id: 1, newer_drive_id: 2, start_date: '2026-10-14T00:10:00Z', end_date: '2026-10-14T02:00:00Z',
        start_battery_level: 70, end_battery_level: 68, battery_delta: 99, source: 'teslamate_archive', sample_count: 0, energy_kwh: 99,
        linked_charge: { charge_id: 3 }, charge_sessions_complete: true })
      if (url.includes('/standby')) return respond({ windows: [], meta: { availability: 'collecting', source: 'local_history' } })
      if (url.includes('/charges')) return respond({ charges: [{ charge_id: 3, source: 'teslamate_archive', start_date: '2026-10-14T01:00:00Z', end_date: '2026-10-14T01:30:00Z' }], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives, meta: { page: 1, show: 20, total_pages: 1 } })
    })
    let page = await mount('parked', { olderId: '1', newerId: '2' })
    expect(page.root.findByProps({ ariaLabel: '电量变化 -2%' })).toBeDefined()
    expect(page.root.findByProps({ ariaLabel: '合格储能变化 暂无数据' })).toBeDefined()
    expect(JSON.stringify(page.toJSON())).toContain('与充电记录重叠')
    expect(JSON.stringify(page.toJSON())).not.toContain('99 kWh')
    await act(async () => { platform.unload(); renderer!.unmount() }); renderer = null
    page = await mount('timeline'); await flush()
    expect(page.root.findAllByType('text').some(node => node.children.join('').includes('SOC变化 -2 %'))).toBe(true)
    await act(async () => { platform.unload(); renderer!.unmount() }); renderer = null
    page = await mount('vampire')
    expect(JSON.stringify(page.toJSON())).toContain('含充电重叠的窗口已排除损耗计算')
    expect(page.root.findByProps({ ariaLabel: '合格能量变化 暂无数据' })).toBeDefined()
  })

  it('opens a deep-linked actual charge detail outside a bounded history list and preserves fresh cache rows', async () => {
    const charge = (id: number) => ({ charge_id: id, source: 'teslamate_archive', quality_state: 'observed', start_date: start, end_date: end, charge_energy_added: id, cost: 0, currency: 'EUR' })
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.endsWith('/charges/9')) return respond({ charge: charge(9) })
      if (url.includes('/charges')) return respond({ charges: [charge(1)], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [raw(1)], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('timeline', { chargeId: '9' })
    const detail = page.root.findByProps({ className: 'card analysis-charge-detail' })
    expect(detail.findByProps({ ariaLabel: '电池充入 9 kWh' })).toBeDefined()
    expect(detail.findByProps({ ariaLabel: '费用 暂无数据' })).toBeDefined()
    expect(detail.findAllByType('text').map(node => node.children.join('')).join('')).toContain('原始上游账单 0 EUR')
    const { historyCacheKey, readHistoryCache } = await import('../../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync() {} }
    const saved = readHistoryCache(storage, historyCacheKey('charges', 'analysis-user', 'analysis-car', 'https://api.example.test')) as { id: string }[]
    expect(saved.map(row => row.id).sort()).toEqual(['1', '9'])
  })

  it.each([{ kind: 'stats', title: '综合分析' }, { kind: 'efficiency', title: '能耗趋势' }, { kind: 'timeline', title: '行程与充电' }, { kind: 'mileage', title: '年度里程' }])('renders meaningful $kind hierarchy from scoped data', async ({ kind, title }) => {
    const page = await mount(kind)
    expect(JSON.stringify(page.toJSON())).toContain(title)
    expect(platform.request.mock.calls.some(([request]) => request.url.includes('/cars/7/drives'))).toBe(true)
    expect(JSON.stringify(page.toJSON())).not.toContain('FIX_REQUIRED')
    if (kind === 'stats' || kind === 'efficiency') expect(page.root.findByProps({ ariaLabel: '平均能耗 -5 kWh/100km' })).toBeDefined()
  })

  it('uses App quality eligibility for efficiency without removing raw mileage history', async () => {
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car] })
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      return respond({ drives: [raw(1), { ...raw(2, -500), quality_state: 'incomplete', quality_reason: 'missing_api_evidence' }], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('efficiency')
    expect(page.root.findByProps({ ariaLabel: '平均能耗 -5 kWh/100km' })).toBeDefined()
    expect(page.root.findByProps({ ariaLabel: '合格行程 1 次' })).toBeDefined()
    expect(page.root.findAllByProps({ ariaLabel: '查看数据范围说明' })).toHaveLength(0)
    const { historyCacheKey, readHistoryCache } = await import('../../services/history_cache')
    const cached = readHistoryCache<{ id: string }>({ getStorageSync: (key: string) => platform.values.get(key), setStorageSync() {} }, historyCacheKey('drives', 'analysis-user', 'analysis-car', 'https://api.example.test'))
    expect(cached).toHaveLength(2)
  })

  it('drills from annual mileage to month calendar, an actual day and a concrete drive', async () => {
    const page = await mount('mileage')
    await click(page, '2026 年')
    await click(page, '2026-10')
    const recorded = new Date(start)
    const dayKey = `${recorded.getFullYear()}-${String(recorded.getMonth() + 1).padStart(2, '0')}-${String(recorded.getDate()).padStart(2, '0')}`
    const day = page.root.findAllByProps({ className: 'calendar-day' }).find(node => node.props.ariaLabel?.startsWith(dayKey))!
    expect(day).toBeDefined()
    await act(async () => { day.props.onClick() }); await flush()
    expect(page.root.findAllByType('text').some(node => node.children.join('') === `${dayKey} 行程`)).toBe(true)
    await click(page, '查看行程 1')
    expect(platform.navigateTo).toHaveBeenCalledWith({ url: '/pages/analysis/index?kind=curves&id=1' })
  })

  it('reconstructs scoped cached analyses offline and rejects a delayed former owner', async () => {
    let page = await mount('stats')
    await act(async () => { platform.hide(); renderer!.unmount() }); renderer = null
    platform.request.mockRejectedValue(new Error('offline'))
    page = await mount('stats')
    await act(async () => { page.root.findByProps({ ariaLabel: '查看数据范围说明' }).props.onClick({ stopPropagation() {} }) })
    expect(platform.showModal.mock.lastCall?.[0].content).toContain('本机缓存')
    expect(page.root.findByProps({ ariaLabel: '平均能耗 -5 kWh/100km' })).toBeDefined()
    await act(async () => { platform.unload(); renderer!.unmount() }); renderer = null
    let release: ((value: unknown) => void) | null = null
    platform.request.mockImplementation(async () => new Promise(resolve => { release = resolve }))
    page = await mount('stats')
    await act(async () => { platform.hide() })
    await act(async () => { release!(respond({ cars: [car] })) }); await flush()
    expect(platform.request.mock.calls.filter(([request]) => request.url.includes('/drives'))).toHaveLength(1)
  })
  it('keeps the newly selected vehicle after a delayed previous vehicle analysis response', async () => {
    let release: ((value: unknown) => void) | null = null
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: [car, { car_id: 8, vehicle_uid: 'analysis-b', name: 'Second car' }] })
      if (url.includes('/charges')) return respond({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
      if (url.includes('/cars/7/drives')) return new Promise(resolve => { release = resolve })
      return respond({ drives: [{ ...raw(8), start_address: 'Current vehicle route' }], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('timeline')
    const picker = page.root.findAllByType('picker' as React.ElementType).find(node => node.props.range?.includes('Second car'))!
    await act(async () => { picker.props.onChange({ detail: { value: 1 } }) }); await flush()
    expect(JSON.stringify(page.toJSON())).toContain('Current vehicle route')
    await act(async () => { release!(respond({ drives: [{ ...raw(1), start_address: 'Stale vehicle route' }], meta: { page: 1, show: 20, total_pages: 1 } })) }); await flush()
    expect(JSON.stringify(page.toJSON())).toContain('Current vehicle route')
    expect(JSON.stringify(page.toJSON())).not.toContain('Stale vehicle route')
  })
})

it('renders same-owner cached curve summary while verified vehicles are still loading without issuing detail requests', async () => {
  const { writeCarsCache } = await import('../../services/cars_cache')
  const { writeHistoryCache, historyCacheKey } = await import('../../services/history_cache')
  const { normalizeDrive } = await import('../../services/api')
  const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => platform.values.set(key, value), getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
  const cachedCar = { id: 7, stableId: 'analysis-car', name: 'Cached car', model: null, trim: null, exteriorColor: null, wheelType: null, displayName: null }
  expect(writeCarsCache(storage, 'analysis-user', 'https://api.example.test', [cachedCar])).toBe(true)
  expect(writeHistoryCache(storage, historyCacheKey('drives', 'analysis-user', 'analysis-car', 'https://api.example.test'), [normalizeDrive(raw(1))!])).toBe(true)
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/cars') ? new Promise(resolve => { release = resolve }) : Promise.resolve(respond({ drives: [], meta: { page: 1, show: 20, total_pages: 1 } })))
  const page = await mount('curves', { id: '1' })
  expect(page.root.findByProps({ ariaLabel: '距离 10 km' })).toBeDefined()
  expect(JSON.stringify(page.toJSON())).toContain('正在读取行程采样')
  expect(JSON.stringify(page.toJSON())).not.toContain('暂无可验证的行程采样')
  expect(platform.request.mock.calls.some(([request]) => request.url.endsWith('/drives/1'))).toBe(false)
  await act(async () => { platform.hide(); release(respond({ cars: [car] })) }); await flush()
  expect(platform.request.mock.calls.some(([request]) => request.url.endsWith('/drives/1'))).toBe(false)
})

it.each(['curves', 'chargeCurves'] as const)('loads %s detail while historical list is pending', async kind => {
  let release!: (value: unknown) => void
  const charge = { charge_id: 4, source: 'telemetry_mqtt', quality_state: 'observed', start_date: start, end_date: end,
    charge_details: [{ date: start, battery_level: 20 }, { date: end, battery_level: 30 }] }
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return Promise.resolve(respond({ cars: [car] }))
    if (url.endsWith('/drives/1')) return Promise.resolve(respond({ drive: { ...raw(1), drive_details: [{ date: start, speed: 10 }, { date: end, speed: 20 }] } }))
    if (url.endsWith('/charges/4')) return Promise.resolve(respond({ charge }))
    return new Promise(resolve => { release = resolve })
  })
  const page = await mount(kind, kind === 'curves' ? { id: '1' } : { chargeId: '4' })
  expect(page.root.findAllByType('canvas' as React.ElementType)).toHaveLength(1)
  expect(page.root.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain(kind === 'curves' ? '10 km/h' : '20 %')
  expect(release).toBeDefined()
  await act(async () => { platform.hide(); release(respond({ [kind === 'curves' ? 'drives' : 'charges']: [], meta: { page: 1, show: 20, total_pages: 1 } })) }); await flush()
})

it('withdraws a cached curve summary when the verified detail is quarantined', async () => {
  const { writeCarsCache } = await import('../../services/cars_cache')
  const { writeHistoryCache, historyCacheKey } = await import('../../services/history_cache')
  const { normalizeDrive } = await import('../../services/api')
  const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => platform.values.set(key, value), getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
  const cachedCar = { id: 7, stableId: 'analysis-car', name: 'Cached car', model: null, trim: null, exteriorColor: null, wheelType: null, displayName: null }
  expect(writeCarsCache(storage, 'analysis-user', 'https://api.example.test', [cachedCar])).toBe(true)
  expect(writeHistoryCache(storage, historyCacheKey('drives', 'analysis-user', 'analysis-car', 'https://api.example.test'), [normalizeDrive(raw(1))!])).toBe(true)
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return Promise.resolve(respond({ cars: [car] }))
    if (url.endsWith('/drives/1')) return Promise.resolve(respond({ drive: { ...raw(1), quality_state: 'quarantined' } }))
    return new Promise(() => {})
  })
  const page = await mount('curves', { id: '1' })
  expect(JSON.stringify(page.toJSON())).toContain('该行程当前被隔离')
  expect(page.root.findAllByProps({ className: 'card analysis-curve-summary' })).toHaveLength(0)
  expect(page.root.findAllByType('canvas' as React.ElementType)).toHaveLength(0)
})


it('clears a cached curve summary when online verification returns no vehicles', async () => {
  const { writeCarsCache } = await import('../../services/cars_cache')
  const { writeHistoryCache, historyCacheKey } = await import('../../services/history_cache')
  const { normalizeDrive } = await import('../../services/api')
  const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => platform.values.set(key, value), getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
  const cachedCar = { id: 7, stableId: 'analysis-car', name: 'Cached car', model: null, trim: null, exteriorColor: null, wheelType: null, displayName: null }
  expect(writeCarsCache(storage, 'analysis-user', 'https://api.example.test', [cachedCar])).toBe(true)
  expect(writeHistoryCache(storage, historyCacheKey('drives', 'analysis-user', 'analysis-car', 'https://api.example.test'), [normalizeDrive(raw(1))!])).toBe(true)
  platform.request.mockImplementation(({ url }: { url: string }) => Promise.resolve(respond(url.endsWith('/cars') ? { cars: [] } : {})))
  const page = await mount('curves', { id: '1' })
  expect(JSON.stringify(page.toJSON())).toContain('当前账号尚未绑定车辆')
  expect(page.root.findAllByProps({ className: 'card analysis-curve-summary' })).toHaveLength(0)
  expect(platform.request.mock.calls.some(([request]) => request.url.endsWith('/drives/1'))).toBe(false)
})
