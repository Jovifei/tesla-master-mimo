import React from 'react'
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const platform = vi.hoisted(() => ({
  request: vi.fn(), showModal: vi.fn(), values: new Map<string, unknown>(),
  show: (() => {}) as () => void, hide: (() => {}) as () => void, unload: (() => {}) as () => void,
}))
vi.mock('@tarojs/components', () => ({ View: 'view', Text: 'text', Button: 'button', Picker: 'picker', Image: 'image', Map: 'map', ScrollView: 'scroll-view', Canvas: 'canvas', Slider: 'slider' }))
vi.mock('@tarojs/taro', () => ({ default: {
  request: platform.request, getStorageSync: (key: string) => platform.values.get(key),
  setStorageSync: (key: string, value: unknown) => platform.values.set(key, value),
  removeStorageSync: (key: string) => platform.values.delete(key),
  getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }),
  hideTabBar: vi.fn(), showTabBar: vi.fn(), navigateTo: vi.fn(), showModal: platform.showModal,
  createSelectorQuery: () => { let all = false; const query = { select: () => { all = false; return query }, selectAll: () => { all = true; return query }, fields: (_options: unknown, callback: (value: unknown) => void) => { callback({ width: 0, height: 0 }); return query }, boundingClientRect: (callback: (value: unknown) => void) => { callback(all ? [] : { left: 0, width: 280 }); return query }, exec: () => {} }; return query },
}, useDidShow: (fn: () => void) => { platform.show = fn }, useDidHide: (fn: () => void) => { platform.hide = fn },
useUnload: (fn: () => void) => { platform.unload = fn }, usePageScroll: () => {} }))

let page: ReactTestRenderer | null = null
const origin = 'https://api.example.test'
const car = { car_id: 7, vehicle_uid: 'drive-audit' }
const response = (data: unknown) => ({ statusCode: 200, data: { data }, header: {} })
const localDay = (offset: number) => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12) }
const dayKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
const drive = (id: number, offset: number, minutes = 0) => {
  const start = new Date(localDay(offset).getTime() + minutes * 60_000)
  return { drive_id: id, session_id: `drive-${id}`, source: 'teslamate_archive', source_instance_id: 'archive-A',
    source_vehicle_id: 'car-A', source_record_id: `record-${id}`, quality_state: 'observed',
    start_date: start.toISOString(), end_date: new Date(start.getTime() + 10 * 60_000).toISOString(), duration_min: 10,
    odometer_details: { odometer_distance: 2 }, battery_details: { start_battery_level: 80, end_battery_level: 79 },
    start_address: `合成起点-${id}`, end_address: `合成终点-${id}` }
}
const evidence = (item: Omit<ReturnType<typeof drive>, 'battery_details'> & { battery_details: { start_battery_level?: number; end_battery_level?: number } }) => ({ ...item, drive_details: [
  { date: item.start_date, latitude: 39.9, longitude: 116.4, speed: 10, power: 2 },
  { date: item.end_date, latitude: 39.91, longitude: 116.41, speed: 20, power: -2 },
] })
it('hides the list SOC caption only when neither endpoint is valid', async () => {
  const missing = { ...drive(1, 0), battery_details: {}, energy_consumed_net: 0.4 }
  const oneEndpoint = { ...drive(2, 0, 20), battery_details: { end_battery_level: 0 } }
  const both = drive(3, 0, 40)
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] })
    : response({ drives: [missing, oneEndpoint, both], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  const headings = view.root.findAllByProps({ className: 'history-drive-end' })
  expect(headings).toHaveLength(3)
  expect(headings.flatMap(heading => heading.findAllByProps({ className: 'history-drive-soc' }).map(node => node.props.children))).toEqual(['80% → 79%', '— → 0%'])
  expect(view.root.findAllByProps({ ariaLabel: '平均能耗 20 kWh/100km' })).toHaveLength(1)
})
it('surfaces bounded partial energy as kWh in the list and leaves unsupported rows unknown', async () => {
  const first = drive(1, 0)
  const supported = { ...first, covered_net_energy: { value_kwh: 0.42, unit: 'kWh', method: 'drive_power_integral',
    measurement_point: 'drive_power', source: first.source, coverage_seconds: 420, coverage_ratio: 0.7,
    start_date: first.start_date, end_date: first.end_date } }
  const missing = drive(2, 0, 20)
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] })
    : response({ drives: [supported, missing], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  const readings = view.root.findAllByProps({ className: 'history-record-metrics' })
  expect(readings).toHaveLength(2)
  expect(readings.every(row => row.findAllByProps({ ariaLabel: '平均能耗 暂无数据' }).length === 1)).toBe(true)
  for (const info of view.root.findAllByProps({ ariaLabel: '查看行程能耗说明' })) info.props.onClick({ stopPropagation() {} })
  expect(platform.showModal).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('片段净电耗（估算） 0.42 kWh') }))
})
it.each([3.6, 0, -3.6])('uses the same whole-trip kWh/100km reading in the list and detail for %s kWh', total => {
  const target = { ...drive(5, 0), energy_consumed_net: total, odometer_details: { odometer_distance: 20 } }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] })
    : url.endsWith('/drives/5') ? response({ drive: evidence(target) })
      : response({ drives: [target], meta: { page: 1, show: 20, total_pages: 1 } }))
  return mount().then(async view => {
    const label = `平均能耗 ${total * 5} kWh/100km`
    expect(view.root.findByProps({ className: 'history-record-metrics' }).findAllByProps({ ariaLabel: label })).toHaveLength(1)
    view.root.findByProps({ ariaLabel: '查看行程能耗说明' }).props.onClick({ stopPropagation() {} })
    expect(platform.showModal).toHaveBeenLastCalledWith(expect.objectContaining({ content: expect.stringContaining(`${total.toFixed(2)} kWh`) }))
    await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    const detail = view.root.findByProps({ ariaLabel: '行程详情' })
    expect(detail.findAllByProps({ ariaLabel: label })).toHaveLength(1)
    expect(detail.findAllByProps({ ariaLabel: `行程总电耗 ${total} kWh` })).toHaveLength(1)
  })
})
it('keeps the verified partial value in detail and list after sparse refresh and cache reopen', async () => {
  const initial = { ...drive(1, 0), source: 'telemetry_mqtt', battery_details: {}, energy_contract: {
    version: 1, net_energy: { value_kwh: null, unit: 'kWh', source: 'telemetry_mqtt', quality: 'unknown', reason: 'no_verified_driving_net_energy' },
  } }
  const partial = { value_kwh: 0.218495, unit: 'kWh', source: 'telemetry_mqtt', method: 'pack_power_integral',
    measurement_point: 'battery_terminal', start_date: initial.start_date, end_date: initial.end_date,
    coverage_seconds: 483.396, coverage_ratio: 0.80566 }
  let detailHasPartial = true
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [car] })
    if (url.endsWith('/drives/1')) return response({ drive: { ...initial, ...(detailHasPartial ? { covered_net_energy: partial } : {}) } })
    return response({ drives: [initial], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  let view = await mount()
  expect(view.root.findByProps({ className: 'history-record-metrics' }).findAllByProps({ ariaLabel: '平均能耗 暂无数据' })).toHaveLength(1)
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  const checkDetail = () => {
    const detail = view.root.findByProps({ ariaLabel: '行程详情' })
    expect(detail.findAllByProps({ ariaLabel: '片段净电耗（估算） 0.22 kWh' })).toHaveLength(1)
    expect(detail.findAllByProps({ ariaLabel: '行程时间覆盖 80.6%' })).toHaveLength(0)
    expect(detail.findAllByProps({ ariaLabel: '行程总电耗 暂无数据' })).toHaveLength(1)
    expect(detail.findAllByProps({ ariaLabel: '平均能耗 暂无数据' })).toHaveLength(1)
  }
  checkDetail()
  await act(async () => { view.root.findByProps({ className: 'history-record-back detail-back' }).props.onClick({ stopPropagation() {} }) }); await flush()
  view.root.findByProps({ ariaLabel: '查看行程能耗说明' }).props.onClick({ stopPropagation() {} })
  expect(platform.showModal).toHaveBeenLastCalledWith(expect.objectContaining({ content: expect.stringContaining('片段净电耗（估算） 0.22 kWh') }))

  detailHasPartial = false
  await act(async () => { platform.unload(); view.unmount() })
  page = null
  for (const [key, value] of platform.values) platform.values.set(key, JSON.parse(JSON.stringify(value)))
  view = await mount()
  view.root.findByProps({ ariaLabel: '查看行程能耗说明' }).props.onClick({ stopPropagation() {} })
  expect(platform.showModal).toHaveBeenLastCalledWith(expect.objectContaining({ content: expect.stringContaining('片段净电耗（估算） 0.22 kWh') }))
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  checkDetail()
})
it('uses the detail battery and power tabs for independent sensor timestamps while preserving the GPS map', async () => {
  const original = { ...drive(1, 0), source: 'telemetry_mqtt' }, at = new Date(Date.parse(original.start_date) + 1000).toISOString()
  const samples = [
    { observed_at: at, field: 'Soc', value: 0, unit: '%', quality: 'observed' },
    { observed_at: new Date(Date.parse(at) + 1000).toISOString(), field: 'Soc', value: null, unit: '%', quality: 'conflict' },
    { observed_at: at, field: 'PackCurrent', value: -10, unit: 'A', quality: 'observed' },
    { observed_at: at, field: 'PackVoltage', value: 380, unit: 'V', quality: 'observed' },
  ].map(s => ({ ...s, source: 'telemetry_mqtt', time_basis: 'collector_received_at', precision: 'nanosecond', origin: 'drive_sensor_observation' }))
  const detail = { ...evidence(original), drive_sensor_samples: samples, drive_sensor_samples_meta: { window_start: original.start_date,
    window_end: original.end_date, source: 'telemetry_mqtt', time_basis: 'collector_received_at', scope: 'same_owner_car_source_completed_drive_window',
    partial: true, reason: 'conflicting_observations', returned_count: samples.length, rejected_count: 0, conflict_count: 1, cutoff_at: null, missing_channels: [] } }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [car] })
    if (url.endsWith('/drives/1')) return response({ drive: detail })
    return response({ drives: [original], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  const map = view.root.findByType('map' as React.ElementType).props
  const panels = () => view.root.findAll(node => typeof node.props.className === 'string' && /^detail-tab-panel detail-tab-panel-/.test(node.props.className))
  const canvases = () => view.root.findAllByType('canvas' as React.ElementType)
  const speedPanel = view.root.findByProps({ className: 'detail-tab-panel detail-tab-panel-speed' })
  const speedCanvas = canvases()[0]
  const speedPoints = view.root.findAllByProps({ id: 'drive-inline-speed' }).find(node => node.props.points)!.props.points
  expect(panels()).toHaveLength(1)
  expect(canvases().map(node => node.props.id)).toEqual(['drive-inline-speed'])
  await act(async () => { speedPanel.findByProps({ id: 'drive-inline-speed-plot' }).props.onTouchStart({ touches: [{ clientX: 270 }] }) }); await flush()
  await clickText(view, '电量')
  expect(panels()).toHaveLength(1)
  expect(canvases().map(node => node.props.id)).toEqual(['drive-inline-soc'])
  const soc = view.root.findAllByProps({ id: 'drive-inline-soc' }).find(node => node.props.points)
  expect(soc?.props.points).toEqual([{ date: at, value: 0 }, { date: samples[1].observed_at, value: null }])
  expect(soc?.props.selected).toBe(1)
  expect(view.root.findByProps({ className: 'detail-tab-panel detail-tab-panel-battery' }).findAllByProps({ id: 'drive-inline-soc' }).length).toBeGreaterThan(0)
  await clickText(view, '功率')
  expect(panels()).toHaveLength(1)
  expect(canvases().map(node => node.props.id)).toEqual(['drive-inline-power', 'drive-inline-PackVoltage', 'drive-inline-PackCurrent'])
  const current = view.root.findAllByProps({ id: 'drive-inline-PackCurrent' }).find(node => node.props.points)
  expect(current?.props.points).toEqual([{ date: at, value: -10 }])
  expect(current?.props.selected).toBe(1)
  await clickText(view, '速度')
  expect(panels()).toHaveLength(1)
  expect(panels()[0]).not.toBe(speedPanel)
  expect(canvases().map(node => node.props.id)).toEqual(['drive-inline-speed'])
  expect(canvases()[0]).not.toBe(speedCanvas)
  const remountedSpeed = view.root.findAllByProps({ id: 'drive-inline-speed' }).find(node => node.props.points)!
  expect(remountedSpeed.props.points).toBe(speedPoints)
  expect(remountedSpeed.props.selected).toBe(1)
  expect(panels()[0].findAllByType('slider' as React.ElementType)).toHaveLength(0)
  expect(view.root.findByType('map' as React.ElementType).props.polyline).toEqual(map.polyline)
  expect(view.root.findByType('map' as React.ElementType).props.includePoints).toEqual(map.includePoints)
  expect(platform.request.mock.calls.filter(([options]) => options.url.endsWith('/drives/1'))).toHaveLength(1)
  expect(view.root.findAllByProps({ ariaLabel: '查看行程数据来源' })).toHaveLength(0)
  await clickText(view, '功率')
  const powerPanel = view.root.findByProps({ className: 'detail-tab-panel detail-tab-panel-power' })
  await act(async () => { powerPanel.findByProps({ ariaLabel: '查看采样说明' }).props.onClick({ stopPropagation() {} }) })
  expect(platform.showModal.mock.lastCall?.[0].content).toContain('存在冲突采样，已排除并断开曲线。')
  await act(async () => { powerPanel.findByProps({ ariaLabel: '查看电池侧采样说明' }).props.onClick({ stopPropagation() {} }) })
  expect(platform.showModal.mock.lastCall?.[0].content).toContain('按各自采样时间绘制')
  expect(platform.showModal.mock.lastCall?.[0].content).toContain('电池侧电流保留原符号，尚未标定')
  expect(JSON.stringify([...platform.values.values()])).not.toMatch(/drive_sensor_samples|PackCurrent|PackVoltage/)
})
it('shows independent SOC samples without promoting them to drive endpoints or energy', async () => {
  const original = { ...drive(1, 0), source: 'telemetry_mqtt', battery_details: {} }
  const make = (offset: number, value: number | null, quality: string) => ({ observed_at: new Date(Date.parse(original.start_date) + offset).toISOString(), field: 'Soc', value, unit: '%', quality, source: 'telemetry_mqtt', time_basis: 'collector_received_at', precision: 'nanosecond', origin: 'drive_sensor_observation' })
  const samples = [make(1000, 0, 'observed'), make(2000, null, 'conflict'), make(3000, 2, 'observed')]
  const detail = { ...evidence(original), drive_sensor_samples: samples, drive_sensor_samples_meta: { window_start: original.start_date, window_end: original.end_date, source: 'telemetry_mqtt', time_basis: 'collector_received_at', scope: 'same_owner_car_source_completed_drive_window', partial: true, reason: 'conflicting_observations', returned_count: samples.length, rejected_count: 0, conflict_count: 1, cutoff_at: null, missing_channels: [] } }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) : url.endsWith('/drives/1') ? response({ drive: detail }) : response({ drives: [original], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  await clickText(view, '电量')
  const panel = view.root.findByProps({ className: 'detail-tab-panel detail-tab-panel-battery' })
  expect(panel.findByProps({ ariaLabel: '首次采样电量 0%' })).toBeDefined()
  expect(panel.findByProps({ ariaLabel: '末次采样电量 2%' })).toBeDefined()
  expect(panel.findByProps({ ariaLabel: '采样电量变化 2 百分点' })).toBeDefined()
  expect(panel.findByProps({ ariaLabel: '起始电量 暂无数据' })).toBeDefined()
  expect(panel.findByProps({ ariaLabel: '结束电量 暂无数据' })).toBeDefined()
  expect(panel.findByProps({ ariaLabel: '总电耗 暂无数据' })).toBeDefined()
  await clickText(view, '能耗')
  const curve = view.root.findAllByProps({ id: 'drive-inline-consumption' }).find(node => node.props.points)!
  expect(curve.props.unit).toBe('kWh/100km')
  expect(curve.props.points.map((point: { value: number | null }) => point.value)).toEqual([20, -10])
  expect(curve.props.points.map((point: { date: string }) => point.date)).toEqual([original.start_date, original.end_date])
})
it('shows a concise empty state when no same-point consumption can be computed', async () => {
  const original = { ...drive(1, 0), source: 'telemetry_mqtt' }
  const detail = { ...original, drive_details: [{ date: original.start_date, speed: 0, power: 0 }, { date: original.end_date, speed: 20 }] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) : url.endsWith('/drives/1') ? response({ drive: detail }) : response({ drives: [original], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  await clickText(view, '能耗')
  const panel = view.root.findByProps({ className: 'detail-tab-panel detail-tab-panel-consumption' })
  expect(JSON.stringify(panel.children.map(child => typeof child === 'string' ? child : child.props.children))).toContain('暂无可用能耗采样')
  await act(async () => { panel.findByProps({ ariaLabel: '查看瞬时能耗说明' }).props.onClick({ stopPropagation() {} }) })
  expect(platform.showModal.mock.lastCall?.[0].content).toContain('不是整次行程平均能耗')
})
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function mount() {
  const { writeAppSession } = await import('../../services/session')
  writeAppSession({ setStorageSync: (key, value) => platform.values.set(key, value) },
    { apiOrigin: origin, accessToken: 'synthetic', refreshToken: null, expiresAt: null, userId: 'test-owner', linkRequired: false })
  const Page = (await import('./index')).default
  await act(async () => { page = TestRenderer.create(<Page />) })
  await act(async () => { platform.show() }); await flush(); await flush()
  return page!
}
async function clickText(view: ReactTestRenderer, text: string) {
  const button = view.root.findAllByType('button').find(node => node.children.join('') === text)
  expect(button).toBeDefined()
  await act(async () => { button!.props.onClick() }); await flush()
}
async function chooseSelector(view: ReactTestRenderer, rangeLength: number, value: number) {
  const picker = view.root.findAllByType('picker' as React.ElementType).find(node => node.props.mode === 'selector' && node.props.range?.length === rangeLength)
  expect(picker).toBeDefined()
  await act(async () => { picker!.props.onChange({ detail: { value } }) }); await flush(); await flush()
}
const chooseRange = (view: ReactTestRenderer, value: number) => chooseSelector(view, 6, value)
const chooseDistance = (view: ReactTestRenderer, value: number) => chooseSelector(view, 7, value)
const front = (view: ReactTestRenderer) => view.root.findByProps({ className: 'day-stack-heading-row' }).findByProps({ className: 'section-title' }).children.join('')
beforeEach(() => { vi.resetModules(); vi.stubEnv('TARO_APP_API_BASE_URL', origin); vi.stubEnv('TARO_APP_MOCK_FIXTURE', 'false'); platform.values.clear(); platform.request.mockReset() })
afterEach(async () => { if (page) await act(async () => { platform.unload(); page!.unmount() }); page = null; vi.unstubAllEnvs() })

it('opens the exact December 5 dashboard trip over a remembered December 1 day, once only', async () => {
  const older = { ...drive(1, 0), start_date: '2026-12-01T04:00:00Z', end_date: '2026-12-01T04:10:00Z' }
  const target = { ...drive(5, 0), start_date: '2026-12-05T04:00:00Z', end_date: '2026-12-05T04:10:00Z' }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] })
    : url.endsWith('/drives/5') ? response({ drive: evidence(target) })
      : response({ drives: [target, older], meta: { page: 1, show: 20, total_pages: 1 } }))
  const { historyCacheKey } = await import('../../services/history_cache')
  platform.values.set(`${historyCacheKey('drives', 'test-owner', car.vehicle_uid, origin)}.query`,
    { startDate: '2026-12-01', endDate: '2026-12-06', minDistanceKm: 0 })
  const view = await mount()
  const selectOlder = async () => {
    const button = view.root.findAllByType('button').find(node => String(node.props.ariaLabel).startsWith('查看 ') && String(node.props.ariaLabel).includes('2026-12-01'))!
    expect(button).toBeDefined()
    await act(async () => { button.props.onClick() }); await flush()
  }
  await selectOlder()
  await act(async () => { platform.hide(); platform.show() }); await flush(); await flush()
  expect(front(view)).toContain('2026-12-01')
  const { getApiSessionGeneration, normalizeDrive } = await import('../../services/api')
  await act(async () => { platform.hide() })
  platform.values.set('matelink.ui.drive-detail.v1', { userId: 'test-owner', origin, stableVehicleId: car.vehicle_uid,
    sessionGeneration: getApiSessionGeneration(), at: Date.now(), drive: normalizeDrive(target) })
  await act(async () => { platform.show() }); await flush(); await flush()
  expect(view.root.findAllByProps({ ariaLabel: '行程详情' })).toHaveLength(1)
  expect(front(view)).toContain('2026-12-05')
  expect(platform.request.mock.calls.filter(([request]) => request.url.endsWith('/drives/5'))).toHaveLength(1)
  expect(platform.values.has('matelink.ui.drive-detail.v1')).toBe(false)
  await act(async () => { view.root.findByProps({ className: 'history-record-back detail-back' }).props.onClick({ stopPropagation() {} }) }); await flush()
  await selectOlder()
  await act(async () => { platform.hide(); platform.show() }); await flush(); await flush()
  expect(front(view)).toContain('2026-12-01')
  expect(view.root.findAllByProps({ ariaLabel: '行程详情' })).toHaveLength(0)
})

async function seedDashboardIntent(target: ReturnType<typeof drive>) {
  const { getApiSessionGeneration, normalizeDrive } = await import('../../services/api')
  platform.values.set('matelink.ui.drive-detail.v1', { userId: 'test-owner', origin, stableVehicleId: car.vehicle_uid,
    sessionGeneration: getApiSessionGeneration(), at: Date.now(), drive: normalizeDrive(target) })
}

it('bypasses saved date and distance filters once without overwriting an ordinary tab visit', async () => {
  const target = drive(5, -1), older = { ...drive(1, -3), odometer_details: { odometer_distance: 20 } }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] })
    : url.endsWith('/drives/5') ? response({ drive: evidence(target) })
      : response({ drives: [target, older], meta: { page: 1, show: 20, total_pages: 1 } }))
  const { historyCacheKey } = await import('../../services/history_cache')
  const queryKey = `${historyCacheKey('drives', 'test-owner', car.vehicle_uid, origin)}.query`
  const saved = { startDate: dayKey(localDay(-3)), endDate: dayKey(localDay(-3)), minDistanceKm: 5 }
  platform.values.set(queryKey, saved)
  await seedDashboardIntent(target)
  const view = await mount()
  expect(view.root.findAllByProps({ ariaLabel: '行程详情' })).toHaveLength(1)
  expect(front(view)).toContain(dayKey(localDay(-1)))
  expect(platform.values.get(queryKey)).toEqual(saved)
  await act(async () => { view.root.findByProps({ className: 'history-record-back detail-back' }).props.onClick({ stopPropagation() {} }) }); await flush()
  await act(async () => { platform.hide(); platform.show() }); await flush(); await flush()
  expect(front(view)).toContain(dayKey(localDay(-3)))
  expect(view.root.findAllByProps({ ariaLabel: '行程详情' })).toHaveLength(0)
})

it('keeps the normal tab safe when its API origin cannot be read and no intent exists', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] })
    : response({ drives: [drive(1, 0)], meta: { page: 1, show: 20, total_pages: 1 } }))
  const api = await import('../../services/api')
  const getter = vi.spyOn(api, 'getApiOrigin').mockImplementation(() => { throw Error('invalid origin') })
  try {
    const view = await mount()
    expect(view.root.findAllByProps({ ariaLabel: '行程详情' })).toHaveLength(0)
    expect(view.root.findAllByProps({ className: 'error' }).every(node => !/最近行程定位已失效/.test(node.children.join('')))).toBe(true)
  } finally { getter.mockRestore() }
})

it.each(['missing', 'instance', 'window', 'vehicle', 'detail-instance'] as const)('keeps the list with an explicit message when the dashboard target fails %s verification', async failure => {
  const target = drive(5, 0)
  const candidate = failure === 'missing' ? drive(6, 0) : failure === 'instance' ? { ...target, source_instance_id: 'archive-B' }
    : failure === 'window' ? { ...target, end_date: new Date(Date.parse(target.end_date) + 60_000).toISOString() } : target
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars')
    ? response({ cars: [failure === 'vehicle' ? { car_id: 8, vehicle_uid: 'car-B' } : car] })
    : url.endsWith('/drives/5') ? response({ drive: evidence({ ...target, source_instance_id: 'archive-B' }) })
      : response({ drives: [candidate], meta: { page: 1, show: 20, total_pages: 1 } }))
  await seedDashboardIntent(target)
  const view = await mount()
  expect(view.root.findAllByProps({ ariaLabel: '行程详情' })).toHaveLength(0)
  expect(view.root.findAllByProps({ className: 'history-record' }).length).toBeGreaterThan(0)
  expect(view.root.findAllByProps({ className: 'error' }).some(node => /最近行程/.test(node.children.join('')))).toBe(true)
  expect(platform.values.has('matelink.ui.drive-detail.v1')).toBe(false)
  expect(platform.request.mock.calls.filter(([request]) => request.url.endsWith('/drives/5'))).toHaveLength(failure === 'detail-instance' ? 1 : 0)
})

it.each(['hide', 'owner', 'vehicle'] as const)('ignores a late dashboard detail after %s changes', async change => {
  const target = drive(5, 0)
  let finish!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/cars') ? Promise.resolve(response({ cars: [car] }))
    : url.endsWith('/drives/5') ? new Promise(resolve => { finish = resolve })
      : Promise.resolve(response({ drives: [target], meta: { page: 1, show: 20, total_pages: 1 } })))
  await seedDashboardIntent(target)
  const view = await mount()
  expect(finish).toBeTypeOf('function')
  if (change === 'hide') await act(async () => { platform.hide() })
  else if (change === 'owner') {
    const stored = platform.values.get('matelink.wechat.session.v1') as object
    platform.values.set('matelink.wechat.session.v1', { ...stored, userId: 'other-owner' })
  } else {
    const { carSelectionStorageKey } = await import('../../services/types')
    platform.values.set(carSelectionStorageKey('test-owner'), 'car-B')
  }
  await act(async () => { finish(response({ drive: evidence(target) })) }); await flush()
  expect(view.root.findAllByProps({ ariaLabel: '行程详情' })).toHaveLength(0)
})

async function seedOlderMonthCache() {
  const { historyCacheKey, writeHistoryCache } = await import('../../services/history_cache')
  const { normalizeDrive } = await import('../../services/api')
  const key = historyCacheKey('drives', 'test-owner', car.vehicle_uid, origin)
  const storage = { getStorageSync: (name: string) => platform.values.get(name), setStorageSync: (name: string, value: unknown) => platform.values.set(name, value) }
  expect(writeHistoryCache(storage, key, [normalizeDrive(drive(1, -9))!])).toBe(true)
  platform.values.set(`${key}.query`, { startDate: dayKey(localDay(-29)), endDate: dayKey(localDay(0)), minDistanceKm: 0 })
}

it('replaces a provisional older cached day with the latest day in the same accepted history response', async () => {
  await seedOlderMonthCache()
  let historyReady!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/cars') ? Promise.resolve(response({ cars: [car] })) : new Promise(resolve => { historyReady = resolve }))
  const view = await mount()
  expect(front(view)).toContain(dayKey(localDay(-9)))
  await act(async () => { historyReady(response({ drives: [drive(2, 0), drive(1, -9)], meta: { page: 1, show: 20, total_pages: 1 } })) }); await flush(); await flush()
  expect(front(view)).toContain(dayKey(localDay(0)))
  expect(view.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
  expect(view.root.findAllByProps({ className: 'card history-interval' })).toHaveLength(1)
  expect(view.root.findAllByProps({ className: 'card drive-charts-card' })).toHaveLength(1)
})

it.each([0, -5])('keeps explicitly chosen day %s while newer authoritative history replaces the cache', async offset => {
  await seedOlderMonthCache()
  let historyReady!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/cars') ? Promise.resolve(response({ cars: [car] })) : new Promise(resolve => { historyReady = resolve }))
  const view = await mount()
  const date = view.root.findAllByType('button').find(node => String(node.props.ariaLabel).startsWith('查看 ') && String(node.props.ariaLabel).includes(dayKey(localDay(offset))))!
  expect(date).toBeDefined()
  await act(async () => { date.props.onClick() }); await flush()
  const freshDay = offset === 0 ? -1 : 0
  await act(async () => { historyReady(response({ drives: [drive(2, freshDay), drive(1, -9)], meta: { page: 1, show: 20, total_pages: 1 } })) }); await flush(); await flush()
  expect(front(view)).toContain(dayKey(localDay(offset)))
  expect(view.root.findByProps({ className: 'day-stack-empty' }).children.join('')).toBe('当天无记录')
})

it('allows an offline cache default to be replaced after a later successful history read', async () => {
  await seedOlderMonthCache()
  let unavailable = true
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [car] })
    if (unavailable) throw new Error('synthetic unavailable history')
    return response({ drives: [drive(2, 0), drive(1, -9)], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  const view = await mount()
  expect(front(view)).toContain(dayKey(localDay(-9)))
  unavailable = false
  await act(async () => { platform.show() }); await flush(); await flush()
  expect(front(view)).toContain(dayKey(localDay(0)))
})

it('refreshes an automatic default from the latest accepted page without overriding an explicit selection', async () => {
  let refreshed = false
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    response({ drives: [drive(1, refreshed ? 0 : -1)], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  expect(front(view)).toContain(dayKey(localDay(-1)))
  await clickText(view, '筛选')
  refreshed = true
  await clickText(view, '刷新')
  expect(front(view)).toContain(dayKey(localDay(0)))
})

it('reserves summary and chart before cars or history arrive without selecting an empty default day', async () => {
  let carsReady!: (value: unknown) => void, historyReady!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/cars') ? new Promise(resolve => { carsReady = resolve }) : new Promise(resolve => { historyReady = resolve }))
  const view = await mount()
  expect(view.root.findAllByProps({ className: 'card history-interval' })).toHaveLength(1)
  expect(view.root.findAllByProps({ className: 'card drive-charts-card' })).toHaveLength(1)
  expect(view.root.findAllByProps({ className: 'day-stack-heading-row' })).toHaveLength(0)
  await act(async () => { carsReady(response({ cars: [car] })) }); await flush()
  expect(view.root.findAllByProps({ className: 'day-stack-heading-row' })).toHaveLength(0)
  await act(async () => { historyReady(response({ drives: [drive(1, -1)], meta: { page: 1, show: 20, total_pages: 1 } })) }); await flush(); await flush()
  expect(front(view)).toContain(dayKey(localDay(-1)))
  expect(view.root.findAllByProps({ className: 'card history-interval' })).toHaveLength(1)
  expect(view.root.findAllByProps({ className: 'card drive-charts-card' })).toHaveLength(1)
})

it('keeps a user-picked day while refreshed car and history responses arrive late', async () => {
  let refresh = false, carsReady!: (value: unknown) => void, historyReady!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return refresh ? new Promise(resolve => { carsReady = resolve }) : Promise.resolve(response({ cars: [car] }))
    return refresh ? new Promise(resolve => { historyReady = resolve }) : Promise.resolve(response({ drives: [drive(1, -1)], meta: { page: 1, show: 20, total_pages: 1 } }))
  })
  const view = await mount()
  expect(front(view)).toContain(dayKey(localDay(-1)))
  await act(async () => { view.root.findByProps({ ariaLabel: '较新日期' }).props.onClick() }); await flush()
  expect(front(view)).toContain(dayKey(localDay(0)))
  await clickText(view, '筛选')
  refresh = true
  await clickText(view, '刷新')
  expect(view.root.findAllByProps({ className: 'day-stack-heading-row' })).toHaveLength(1)
  expect(front(view)).toContain(dayKey(localDay(0)))
  expect(view.root.findAllByProps({ className: 'card history-interval' })).toHaveLength(1)
  expect(view.root.findAllByProps({ className: 'card drive-charts-card' })).toHaveLength(1)
  await act(async () => { carsReady(response({ cars: [car] })) }); await flush()
  await act(async () => { historyReady(response({ drives: [drive(1, -1)], meta: { page: 1, show: 20, total_pages: 1 } })) }); await flush(); await flush()
  expect(front(view)).toContain(dayKey(localDay(0)))
  expect(view.root.findByProps({ className: 'day-stack-empty' }).children.join('')).toBe('当天无记录')
})

it('uses one response for corrected detail, route samples and the persisted record', async () => {
  const original = drive(1, 0), corrected = { ...drive(1, 0, 30), start_address: '同响应起点', end_address: '同响应终点' }
  const pending: ((value: unknown) => void)[] = []
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return Promise.resolve(response({ cars: [car] }))
    if (url.endsWith('/drives/1')) return new Promise(resolve => { pending.push(resolve) })
    return Promise.resolve(response({ drives: [original], meta: { page: 1, show: 20, total_pages: 1 } }))
  })
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  expect(pending).toHaveLength(1)
  await act(async () => { pending[0](response({ drive: evidence(corrected) })) }); await flush()
  const detail = view.root.findByProps({ ariaLabel: '行程详情' })
  expect(detail.findByProps({ className: 'history-route-start' }).children.join('')).toBe('同响应起点')
  expect(detail.findByProps({ className: 'history-route-end' }).children.join('')).toBe('同响应终点')
  expect(detail.findAllByType('map' as React.ElementType)).toHaveLength(1)
  expect(detail.findAllByProps({ id: 'drive-inline-speed' }).length).toBeGreaterThan(0)
  const { historyCacheKey, readHistoryCache } = await import('../../services/history_cache')
  const cached = readHistoryCache<{ startDate: string; endDate: string; startAddress: string }>({ getStorageSync: key => platform.values.get(key), setStorageSync: (key, value) => platform.values.set(key, value) }, historyCacheKey('drives', 'test-owner', car.vehicle_uid, origin))
  expect(cached[0]).toMatchObject({ startDate: corrected.start_date, endDate: corrected.end_date, startAddress: '同响应起点' })
  expect(platform.request.mock.calls.filter(([request]) => request.url.endsWith('/drives/1'))).toHaveLength(1)
})

it.each(['derived', 'incomplete'] as const)('keeps weaker same-window %s detail samples out of a retained observed record', async quality => {
  const original = drive(1, 0), weaker = { ...evidence(original), quality_state: quality, start_address: '较弱详情起点' }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: weaker }) : response({ drives: [original], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  const detail = view.root.findByProps({ ariaLabel: '行程详情' })
  expect(detail.findByProps({ className: 'history-route-start' }).children.join('')).toBe('合成起点-1')
  expect(detail.findAllByType('map' as React.ElementType)).toHaveLength(0)
  expect(detail.findAllByProps({ id: 'drive-inline-speed' })).toHaveLength(0)
  const { historyCacheKey } = await import('../../services/history_cache')
  const cached = platform.values.get(historyCacheKey('drives', 'test-owner', car.vehicle_uid, origin)) as { items: { qualityState: string; startAddress: string }[] }
  expect(cached.items[0]).toMatchObject({ qualityState: 'observed', startAddress: '合成起点-1' })
  expect(platform.request.mock.calls.filter(([request]) => request.url.endsWith('/drives/1'))).toHaveLength(1)
})

it('does not reuse samples outside the corrected single-response detail window', async () => {
  const original = drive(1, 0), corrected = drive(1, 0, 30)
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: { ...corrected, drive_details: evidence(original).drive_details } }) :
      response({ drives: [original], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  expect(view.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
  expect(view.root.findAllByProps({ id: 'drive-inline-speed' })).toHaveLength(0)
  expect(view.root.findByProps({ className: 'muted drive-map-status' }).children.join('')).toBe('暂无完整路线')
  expect(platform.request.mock.calls.filter(([request]) => request.url.endsWith('/drives/1'))).toHaveLength(1)
})

it.each(['timezone', 'nanosecond'] as const)('adopts one qualified %s detail window without rounding the stored boundary', async kind => {
  const original = drive(1, 0)
  const offset = (value: string) => new Date(Date.parse(value) + 8 * 3_600_000).toISOString().replace('Z', '+08:00')
  const corrected = kind === 'timezone' ? { ...evidence(original), start_date: offset(original.start_date), end_date: offset(original.end_date) }
    : { ...evidence(original), end_date: original.end_date.replace('.000Z', '.000000001Z') }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: corrected }) : response({ drives: [original], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  expect(view.root.findAllByType('map' as React.ElementType)).toHaveLength(1)
  const { historyCacheKey } = await import('../../services/history_cache')
  const cached = platform.values.get(historyCacheKey('drives', 'test-owner', car.vehicle_uid, origin)) as { items: { endDate: string }[] }
  expect(cached.items[0].endDate).toBe(corrected.end_date)
  expect(platform.request.mock.calls.filter(([request]) => request.url.endsWith('/drives/1'))).toHaveLength(1)
})

it.each(['source', 'vehicle'] as const)('does not adopt %s-mismatched single-response detail or persist its samples', async kind => {
  const original = drive(1, 0), invalid = { ...evidence(drive(1, 0, 30)),
    ...(kind === 'source' ? { source_instance_id: 'archive-B' } : { car_id: 999 }) }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: invalid }) : response({ drives: [original], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  const { historyCacheKey } = await import('../../services/history_cache')
  const key = historyCacheKey('drives', 'test-owner', car.vehicle_uid, origin), before = JSON.stringify(platform.values.get(key))
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  expect(view.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
  expect(JSON.stringify(platform.values.get(key))).toBe(before)
})

it.each(['hide', 'close', 'account'] as const)('ignores the sole pending detail response after %s without changing its cache', async action => {
  const original = drive(1, 0), pending: ((value: unknown) => void)[] = []
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return Promise.resolve(response({ cars: [car] }))
    if (url.endsWith('/drives/1')) return new Promise(resolve => { pending.push(resolve) })
    return Promise.resolve(response({ drives: [original], meta: { page: 1, show: 20, total_pages: 1 } }))
  })
  const view = await mount()
  const { historyCacheKey } = await import('../../services/history_cache')
  const key = historyCacheKey('drives', 'test-owner', car.vehicle_uid, origin), before = JSON.stringify(platform.values.get(key))
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  expect(pending).toHaveLength(1)
  if (action === 'hide') await act(async () => { platform.hide() })
  else if (action === 'close') await act(async () => { view.root.findByProps({ className: 'history-record-back detail-back' }).props.onClick({ stopPropagation() {} }) })
  else {
    const { writeAppSession } = await import('../../services/session')
    writeAppSession({ setStorageSync: (key, value) => platform.values.set(key, value) },
      { apiOrigin: origin, accessToken: 'other-owner', refreshToken: null, expiresAt: null, userId: 'other-owner', linkRequired: false })
  }
  await act(async () => { pending[0](response({ drive: evidence(drive(1, 0, 30)) })) }); await flush()
  if (action !== 'account') expect(view.root.findAllByProps({ className: 'history-detail-overlay' })).toHaveLength(0)
  expect(view.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
  expect(JSON.stringify(platform.values.get(key))).toBe(before)
})

it('starts all-time history on the latest recorded day while keeping today, future and unknown records reachable', async () => {
  const future = drive(1, 1), old = drive(2, -1), unknown = { ...drive(3, 0), start_date: null, end_date: null }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    response({ drives: [future, old, unknown], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await chooseRange(view, 4)
  expect(front(view)).toContain(dayKey(localDay(-1)))
  expect(view.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
  expect(view.root.findByProps({ className: 'day-stack-body' }).props.onTouchEnd).toBeUndefined()
  await act(async () => { view.root.findByProps({ ariaLabel: '较新日期' }).props.onClick() }); await flush()
  expect(front(view)).toContain(dayKey(localDay(0)))
  expect(view.root.findAllByProps({ className: 'history-record' })).toHaveLength(0)
  await act(async () => { view.root.findByProps({ ariaLabel: '较新日期' }).props.onClick() }); await flush()
  expect(front(view)).toContain(dayKey(localDay(1)))
  await act(async () => { view.root.findByProps({ className: 'day-stack-close' }).props.onClick() }); await flush()
  expect(front(view)).toContain(dayKey(localDay(-1)))
  await clickText(view, '查看日期待确认')
  expect(front(view)).toBe('日期待确认')
})

it('retains a selected date through an empty-cache refresh and clears it when the filter changes', async () => {
  const old = drive(1, -1), recent = drive(2, 0)
  let delayed = false
  let release: ((value: unknown) => void) | undefined
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return Promise.resolve(response({ cars: [car] }))
    if (delayed && url.includes('/drives?')) return new Promise(resolve => { release = resolve })
    return Promise.resolve(response({ drives: [recent, old], meta: { page: 1, show: 20, total_pages: 1 } }))
  })
  const view = await mount()
  await chooseRange(view, 4)
  const before = [...platform.values.entries()]
  await act(async () => { view.root.findByProps({ ariaLabel: '较旧日期' }).props.onClick() }); await flush()
  expect(front(view)).toContain(dayKey(localDay(-1)))
  expect([...platform.values.entries()]).toEqual(before)
  const { historyCacheKey } = await import('../../services/history_cache')
  platform.values.delete(historyCacheKey('drives', 'test-owner', 'drive-audit', origin))
  delayed = true
  await act(async () => { platform.show() }); await flush()
  expect(release).toBeDefined()
  await act(async () => { release!(response({ drives: [recent, old], meta: { page: 1, show: 20, total_pages: 1 } })) }); await flush()
  expect(front(view)).toContain(dayKey(localDay(-1)))
  await chooseDistance(view, 1)
  expect(front(view)).toContain(dayKey(localDay(0)))
  await chooseDistance(view, 0)
  expect(front(view)).toContain(dayKey(localDay(0)))
})

it('does not restore a selected date after switching vehicle and back', async () => {
  const other = { car_id: 8, vehicle_uid: 'drive-other' }, old = drive(1, -1), recent = drive(2, 0)
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car, other] }) :
    response({ drives: [recent, old], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await chooseRange(view, 4)
  await act(async () => { view.root.findByProps({ ariaLabel: '较旧日期' }).props.onClick() }); await flush()
  expect(front(view)).toContain(dayKey(localDay(-1)))
  const picker = () => view.root.findAllByType('picker' as React.ElementType).find(node => node.props.mode === 'selector' && node.props.range?.length === 2)!
  await act(async () => { picker().props.onChange({ detail: { value: 1 } }) }); await flush(); await flush()
  expect(front(view)).toContain(dayKey(localDay(0)))
  await act(async () => { picker().props.onChange({ detail: { value: 0 } }) }); await flush(); await flush()
  expect(front(view)).toContain(dayKey(localDay(0)))
})

it('does not reuse a selected date when the account changes and later changes back', async () => {
  const old = drive(1, -1), recent = drive(2, 0)
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    response({ drives: [recent, old], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await chooseRange(view, 4)
  await act(async () => { view.root.findByProps({ ariaLabel: '较旧日期' }).props.onClick() }); await flush()
  expect(front(view)).toContain(dayKey(localDay(-1)))
  const { writeAppSession } = await import('../../services/session')
  for (const userId of ['other-user', 'test-owner']) {
    writeAppSession({ setStorageSync: (key, value) => platform.values.set(key, value) },
      { apiOrigin: origin, accessToken: 'synthetic', refreshToken: null, expiresAt: null, userId, linkRequired: false })
    await act(async () => { platform.show() }); await flush(); await flush()
    expect(front(view)).toContain(dayKey(localDay(0)))
  }
})

it('does not reuse a selected date after the session generation changes', async () => {
  const old = drive(1, -1), recent = drive(2, 0)
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    response({ drives: [recent, old], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await chooseRange(view, 4)
  await act(async () => { view.root.findByProps({ ariaLabel: '较旧日期' }).props.onClick() }); await flush()
  expect(front(view)).toContain(dayKey(localDay(-1)))
  const { matelinkApi } = await import('../../services/api')
  await act(async () => { await matelinkApi.logout() })
  const { writeAppSession } = await import('../../services/session')
  writeAppSession({ setStorageSync: (key, value) => platform.values.set(key, value) },
    { apiOrigin: origin, accessToken: 'synthetic-new-generation', refreshToken: null, expiresAt: null, userId: 'test-owner', linkRequired: false })
  await act(async () => { platform.show() }); await flush(); await flush()
  expect(front(view)).toContain(dayKey(localDay(0)))
})

it('labels fixture-only drive data without changing the normal-mode page', async () => {
  vi.stubEnv('TARO_APP_MOCK_FIXTURE', 'true')
  vi.resetModules()
  const { historyCacheKey } = await import('../../services/history_cache')
  const key = historyCacheKey('drives', 'mock-fixture-user', 'mock-vehicle-uid-7', origin)
  platform.values.set(`${key}.query`, { startDate: '', endDate: '', minDistanceKm: 0 })
  const view = await mount()
  await vi.waitFor(() => expect(view.root.findAllByProps({ className: 'card fixture-data-notice' })).toHaveLength(1))
  expect(JSON.stringify(view.toJSON())).toContain('合成测试数据，未连接真实车辆')
  await vi.waitFor(() => {
    const older = view.root.findAllByProps({ ariaLabel: '较旧日期' })[0]
    expect(view.root.findAllByProps({ className: 'history-record' }).length > 0 || Boolean(older && !older.props.disabled)).toBe(true)
  })
  for (let i = 0; i < 20 && view.root.findAllByProps({ className: 'history-record' }).length === 0; i++) {
    const older = view.root.findByProps({ ariaLabel: '较旧日期' })
    if (older.props.disabled) break
    await act(async () => { older.props.onClick() }); await flush()
  }
  const record = view.root.findAllByProps({ className: 'history-record' })[0]
  expect(record).toBeDefined()
  await act(async () => { record.props.onClick() }); await flush()
  expect(view.root.findByProps({ className: 'history-detail-overlay' }).findAllByProps({ className: 'card fixture-data-notice' })).toHaveLength(1)
  expect(platform.request).not.toHaveBeenCalled()
})
