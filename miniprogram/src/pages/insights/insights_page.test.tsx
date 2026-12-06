import React from 'react'
import renderer, { act, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const platform = vi.hoisted(() => ({ request: vi.fn(), values: new Map<string, unknown>(), params: { kind: 'battery' } as Record<string, string>,
  show: (() => {}) as () => void, hide: (() => {}) as () => void, unload: (() => {}) as () => void, switchTab: vi.fn(), navigateTo: vi.fn(), modal: vi.fn() }))
vi.mock('@tarojs/components', () => ({ Text: 'text', View: 'view', Button: 'button', Picker: 'picker', Input: 'input', Image: 'image', Canvas: 'canvas', Slider: 'slider' }))
vi.mock('@tarojs/taro', () => ({ default: {
  request: platform.request, getStorageSync: (key: string) => platform.values.get(key),
  setStorageSync: (key: string, value: unknown) => { platform.values.set(key, JSON.parse(JSON.stringify(value))) },
  removeStorageSync: (key: string) => { platform.values.delete(key) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }), switchTab: platform.switchTab, navigateTo: platform.navigateTo, showModal: platform.modal,
}, useRouter: () => ({ params: platform.params }), useDidShow: (callback: () => void) => { platform.show = callback }, useDidHide: (callback: () => void) => { platform.hide = callback }, useUnload: (callback: () => void) => { platform.unload = callback } }))
let tree: ReactTestRenderer | null = null
const start = '2026-10-14T00:00:00Z', end = '2026-10-14T00:30:00Z'
const rawDrive = (id: number, value: number | null = 2, km = 10) => ({ drive_id: id, start_date: start, end_date: end, source: 'telemetry_mqtt', quality_state: 'observed', duration_min: 30,
  odometer_details: { odometer_distance: km }, range_rated: { start_range: 100, end_range: 80 }, speed_avg: 60, outside_temp_avg: 20,
  energy_contract: { version: 1, net_energy: { value_kwh: value, unit: 'kWh', source: 'telemetry_mqtt', quality: value == null ? 'unknown' : 'reported', method: 'api_reported_net', measurement_point: 'reported_net', start_date: start, end_date: end } } })
const rawCharge = (id: number, cost: number | null, currency: string | null) => ({ charge_id: id, start_date: start, end_date: end, source: 'telemetry_mqtt', quality_state: 'observed', cost, currency_code: currency,
  charger_power: 0, duration_min: 30, charge_energy_added: 2, energy_contract: { version: 1, battery_input: { value_kwh: 2, unit: 'kWh', source: 'telemetry_mqtt', quality: 'reported', method: 'session_counter_delta', measurement_point: 'battery_input', start_date: start, end_date: end, coverage_kind: 'endpoints', coverage_ratio: 1 } } })
let drives = [rawDrive(1), rawDrive(2, null)], charges = [rawCharge(1, 0, 'EUR'), rawCharge(2, 5, 'USD'), rawCharge(3, 8, null)]
let health: unknown = null, healthMeta: unknown = { availability: 'unsupported', source: 'fleet_telemetry_native' }, current: unknown = null
let capacityHistory: unknown = {}
let trendObservations: unknown[] = []
const response = (data: unknown) => ({ statusCode: 200, header: {}, data: { data } })
beforeEach(() => {
  vi.resetModules(); platform.values.clear(); platform.request.mockReset(); platform.switchTab.mockReset(); platform.navigateTo.mockReset(); platform.modal.mockResolvedValue({ confirm: true })
  platform.params = { kind: 'battery' }; drives = [rawDrive(1), rawDrive(2, null)]; charges = [rawCharge(1, 0, 'EUR'), rawCharge(2, 5, 'USD'), rawCharge(3, 8, null)]
  health = null; healthMeta = { availability: 'unsupported', source: 'fleet_telemetry_native' }; current = null; capacityHistory = {}; trendObservations = []
  vi.stubEnv('TARO_APP_API_BASE_URL', 'https://api.example.test')
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-15T00:00:00Z'))
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', userId: 'owner', accessToken: 'synthetic', refreshToken: null, expiresAt: null, linkRequired: false })
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7', name: '合成车辆' }] })
    if (url.includes('/battery-health')) return response({ battery_health: health, meta: healthMeta, ...(capacityHistory as object) })
    if (url.includes('/battery-trend/evidence')) return response({ schema_version: 1, units: { rated_range: 'km', temperature: 'C', soc: 'percent' }, snapshot_max_seq: trendObservations.length, complete: true, next_cursor: null, observations: trendObservations })
    if (url.endsWith('/snapshot')) return response({ status: { battery_details: { battery_level: 99, rated_battery_range: 123 }, driving_details: { speed: 60 }, climate_details: { outside_temp: 20 } }, units: { unit_of_length: 'km', unit_of_temperature: 'C' }, observed_at: start, source: 'telemetry_mqtt' })
    if (url.includes('/charges/current')) return response({ car: { car_id: 7 }, charge: current })
    if (url.includes('/drives?')) return response({ drives, units: { unit_of_length: 'km', unit_of_temperature: 'C' }, meta: { page: 1, show: 20, total: drives.length, total_pages: 1 } })
    if (url.includes('/charges?')) return response({ charges, meta: { page: 1, show: 20, total: charges.length, total_pages: 1 } })
    throw new Error('unexpected synthetic route')
  })
})
afterEach(async () => {
  if (tree) { await act(async () => { platform.unload(); tree!.unmount() }); tree = null }
  vi.restoreAllMocks(); vi.unstubAllEnvs()
})
async function mount(kind: string) {
  platform.params = { kind }
  const Page = (await import('./index')).default
  await act(async () => { tree = renderer.create(<Page />) })
  await act(async () => { platform.show(); await new Promise(resolve => setTimeout(resolve, 0)) })
  return tree!
}
const shown = () => tree!.root.findAllByType('text').map(node => node.children.join('')).join('\n')
it('retains same-scope health while refresh fails without persisting health or leaking it to another account', async () => {
  health = { current_capacity: 72, max_capacity: 80, battery_health_percentage: 90 }
  healthMeta = { availability: 'available', source: 'teslamate_archive', observed_at: start }
  const page = await mount('battery')
  expect(shown()).toContain('72')
  const previous = platform.request.getMockImplementation()!
  let finishCars!: (value: unknown) => void
  platform.request.mockImplementation(async (request: { url: string }) => {
    if (request.url.endsWith('/cars')) return new Promise(resolve => { finishCars = resolve })
    if (request.url.includes('/battery-health')) throw Error('refresh unavailable')
    return previous(request)
  })
  await act(async () => { page.root.findByProps({ className: 'button-secondary insight-refresh' }).props.onClick(); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(shown()).toContain('72')
  expect(shown()).toContain('上次分析结果')
  await act(async () => { finishCars(response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(shown()).toContain('72')
  expect(JSON.stringify([...platform.values.values()])).not.toContain('current_capacity')
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', userId: 'other', accessToken: 'synthetic-other', refreshToken: null, expiresAt: null, linkRequired: false })
  await act(async () => { platform.show(); await new Promise(resolve => setTimeout(resolve, 0)) })
  await act(async () => { finishCars(response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(shown()).not.toContain('72')
  expect(shown()).not.toContain('上次分析结果')
})

it('keeps failed-cache details on demand and preserves existing local records', async () => {
  const protectedValue = 'x'.repeat(900 * 1024)
  platform.values.set('matelink.manual-trips.owner.uid7', protectedValue)
  const page = await mount('range')
  expect(shown()).not.toContain('本机缓存预算不足')
  const info = page.root.findByProps({ ariaLabel: '查看本地保存提示' })
  await act(async () => { info.props.onClick() })
  expect(platform.modal).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('本机缓存预算不足') }))
  expect(platform.values.get('matelink.manual-trips.owner.uid7')).toBe(protectedValue)
})
it('renders qualified capacity history as estimated kWh and reveals its source on demand', async () => {
  capacityHistory = { capacity_history_meta: { unit: 'kWh', source: 'teslamate_archive', method: 'charge_energy_delta_over_soc_delta', quality_state: 'derived', time_basis: 'session_started_at' },
    capacity_history: [{ started_at: '2026-10-14T00:00:00Z', capacity_kwh: 58 }] }
  await mount('battery')
  expect(shown()).toContain('充电记录估算容量')
  expect(shown()).not.toContain('采样范围 58 至 58 kWh')
  const curve = tree!.root.findAllByProps({ id: 'battery-capacity-history' }).find(node => node.props.points)!
  expect(curve.props.rangeMode).toBe('observed')
  expect(curve.props.points.map((point: { capacityKwh: number }) => point.capacityKwh)).toEqual([58])
  expect(JSON.stringify(tree!.toJSON())).toContain('58 kWh')
  const info = tree!.root.findByProps({ ariaLabel: '查看容量趋势说明' })
  await act(async () => { info.props.onClick() })
  expect(platform.modal).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('估算') }))
})
it('uses the observed range for normalized rated-range evidence', async () => {
  const at = '2026-10-14T00:00:00Z'
  trendObservations = [{ source_instance_id:'instance', source_vehicle_id:'vehicle', payload_sha256:'a'.repeat(64), observation:{ source_record_id:'teslamate:drive:1', started_at:at, ended_at:at,
    start:{soc_percent:80, soc_position_observed_at:at, soc_position_id:1, rated_range_km:320, rated_range_source:'teslamate_drive_start_summary', rated_range_observed_at:null}, end:null,
    outside_temp_avg_c:20, temperature_source:'teslamate_drive_average' } }]
  await mount('battery')
  expect(shown()).toContain('归一化额定续航趋势')
  expect(shown()).not.toContain('采样范围 400 至 400 km')
  const curve = tree!.root.findAllByProps({ id: 'battery-range-trend' }).find(node => node.props.points)!
  expect(curve.props.rangeMode).toBe('observed')
  expect(curve.props.points.map((point: { normalizedRangeKm: number }) => point.normalizedRangeKm)).toEqual([400])
})
it.each([true, false])('battery insight fixture=%s labels its source without changing real reports', async fixture => {
  vi.stubEnv('TARO_APP_MOCK_FIXTURE', fixture ? 'true' : 'false')
  if (fixture) vi.stubEnv('TARO_APP_API_BASE_URL', 'https://fixture.invalid/')
  else {
    health = { current_capacity: 50, max_capacity: 60, battery_health_percentage: 85, rated_efficiency: 140 }
    healthMeta = { availability: 'available', source: 'fleet_telemetry_native' }
  }
  const page = await mount('battery')
  expect(page.root.findAllByProps({ className: 'card fixture-data-notice' })).toHaveLength(fixture ? 1 : 0)
  const explanation = fixture ? '容量与健康为合成测试数据，不使用当前SOC猜测。' : '容量和健康为服务端估算，不使用当前SOC猜测。'
  expect(shown()).not.toContain(explanation)
  expect(shown()).not.toContain('健康比例为服务端估算，缺失时不猜测。')
  await act(async () => { page.root.findByProps({ ariaLabel: '查看电池与续航说明' }).props.onClick({ stopPropagation: () => {} }) })
  expect(platform.modal).toHaveBeenLastCalledWith(expect.objectContaining({ content: explanation }))
  await act(async () => { page.root.findByProps({ ariaLabel: '查看健康与趋势说明' }).props.onClick({ stopPropagation: () => {} }) })
  expect(platform.modal).toHaveBeenLastCalledWith(expect.objectContaining({ content: '健康比例为服务端估算，缺失时不猜测。' }))
  expect(shown()).toContain(fixture ? '合成容量报告' : '服务端容量报告')
  expect(shown()).toContain(fixture ? '合成测试数据' : 'Fleet')
  expect(page.root.findAllByProps({ className: 'metric' }).some(node => String(node.props.ariaLabel).startsWith(fixture ? '合成健康比例' : '服务端健康比例'))).toBe(true)
  if (fixture) { expect(shown()).not.toContain('来源未标明'); expect(platform.request).not.toHaveBeenCalled() }
})
it('normalizes the independently selected date interval before filtering costs', async () => {
  await mount('cost')
  const dates = tree!.root.findByProps({ className: 'history-filter-row' }).findAllByType('picker' as React.ElementType)
  await act(async () => { dates[0].props.onChange({ detail: { value: '2026-10-16' } }) })
  await act(async () => { dates[1].props.onChange({ detail: { value: '2026-10-13' } }) })
  expect(shown()).toContain('暂无可合计的费用')
  await act(async () => { dates[1].props.onChange({ detail: { value: '2026-10-16' } }) })
  expect(shown()).toContain('EUR 费用')
  expect(JSON.stringify(tree!.toJSON())).toContain('2026-10-13')
  expect(JSON.stringify(tree!.toJSON())).toContain('2026-10-16')
})
it('hides the previous account metrics while a replacement account refresh is pending', async () => {
  await mount('battery')
  expect(tree!.root.findAllByProps({ className: 'metric' }).some(node => String(node.props.ariaLabel).includes('123 km'))).toBe(true)
  await act(async () => { platform.hide() })
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', userId: 'other', accessToken: 'other-access', refreshToken: 'other-refresh', expiresAt: '2000-01-01T00:00:00Z', linkRequired: false })
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/v1/session/refresh')
    ? new Promise(resolve => { release = resolve }) : Promise.resolve(response({ cars: [] })))
  await act(async () => { platform.show(); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(tree!.root.findAllByProps({ className: 'metric' }).some(node => String(node.props.ariaLabel).includes('123 km'))).toBe(false)
  await act(async () => { release({ statusCode: 200, data: { access_token: 'fresh-other', refresh_token: 'next' }, header: {} }); await new Promise(resolve => setTimeout(resolve, 0)) })
})
async function click(label: string) {
  const button = tree!.root.findAllByType('button').find(node => node.children.join('') === label)
  expect(button, label).toBeDefined()
  await act(async () => { button!.props.onClick(); await new Promise(resolve => setTimeout(resolve, 0)) })
}
it('actual battery endpoint unsupported response keeps capacity unknown despite current SOC 99', async () => {
  await mount('battery')
  expect(shown()).toContain('此数据源尚未提供电池健康合同')
  expect(tree!.root.findAllByProps({ className: 'metric' }).find(node => node.props.ariaLabel.startsWith('当前容量'))!.props.ariaLabel).toContain('暂无数据')
  expect(tree!.root.findAllByProps({ className: 'metric' }).find(node => node.props.ariaLabel.startsWith('当前报告续航'))!.props.ariaLabel).toContain('123 km')
})
it('actual parsed charge histories render separate currencies and genuine zero without a default currency', async () => {
  await mount('cost')
  const rendered = shown()
  expect(rendered).toContain('EUR 费用'); expect(rendered).toContain('USD 费用')
  expect(tree!.root.findAllByProps({ className: 'metric' }).some(node => node.props.ariaLabel === '已记录／手动费用 0 EUR')).toBe(true)
  expect(rendered).not.toContain('CNY')
  expect(rendered).not.toContain('数据读取完成')
  expect(tree!.root.findAllByProps({ ariaLabel: '查看统计范围说明' })).toHaveLength(0)
})
it('warns about an ambiguous cached charge without counting it in offline cost coverage or totals', async () => {
  const warning = '来源身份未确认的历史记录已保留，但未计入当前展示或统计'
  await mount('cost')
  expect(shown()).not.toContain(warning)
  await act(async () => { platform.hide() })
  const { historyCacheKey, readHistoryCache } = await import('../../services/history_cache')
  const key = historyCacheKey('charges', 'owner', 'uid7', 'https://api.example.test')
  const cached = platform.values.get(key) as { items: Record<string, unknown>[] }
  cached.items.push({ ...cached.items[0], id: 'ambiguous', sessionId: 'ambiguous', identityAmbiguous: true, identityAmbiguousReason: 'source_identity_incomplete', cost: 999, currency: 'EUR', currencyCode: 'EUR' })
  platform.request.mockRejectedValue(new Error('offline'))
  await act(async () => { platform.show(); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(shown()).toContain(warning)
  expect(tree!.root.findByProps({ ariaLabel: '已记录／手动费用 0 EUR' })).toBeDefined()
  expect(readHistoryCache<Record<string, unknown>>({ getStorageSync: (name: string) => platform.values.get(name), setStorageSync() {} }, key)).toHaveLength(4)
})
it('actual range proof and capacity response reach personalized range and rated endpoint consumers', async () => {
  drives = Array.from({ length: 5 }, (_, i) => rawDrive(i + 1, 4, 20))
  health = { current_capacity: 60, max_capacity: 65, max_range: 450, current_range: 420, battery_health_percentage: 92 }
  healthMeta = { availability: 'available', source: 'teslamate', quality_state: 'observed', observed_at: start }
  await mount('range')
  expect(tree!.root.findAllByProps({ className: 'metric' }).some(node => node.props.ariaLabel === '合格能耗与容量估算 300 km')).toBe(true)
  expect(shown()).toContain('按合格能耗与容量估算')
  await click('今天')
  expect(tree!.root.findAllByProps({ className: 'metric' }).some(node => node.props.ariaLabel === '合格能耗与容量估算 300 km')).toBe(true)
})
it('excludes incomplete history from App range and cost analysis while keeping source receipts', async () => {
  drives = [...Array.from({ length: 5 }, (_, i) => rawDrive(i + 1, 4, 20)), { ...rawDrive(6, 300, 20), quality_state: 'incomplete' }]
  health = { current_capacity: 60, max_capacity: 65, max_range: 450, current_range: 420, battery_health_percentage: 92 }
  healthMeta = { availability: 'available', source: 'teslamate', quality_state: 'observed', observed_at: start }
  await mount('range')
  expect(tree!.root.findByProps({ ariaLabel: '合格能耗与容量估算 300 km' })).toBeDefined()
  expect(shown()).toContain('按合格能耗与容量估算')
  await act(async () => { platform.unload(); tree!.unmount() }); tree = null

  charges = [rawCharge(1, 0, 'EUR'), { ...rawCharge(2, 500, 'EUR'), quality_state: 'incomplete' }]
  await mount('cost')
  expect(tree!.root.findByProps({ ariaLabel: '已记录／手动费用 0 EUR' })).toBeDefined()
  const { historyCacheKey, readHistoryCache } = await import('../../services/history_cache')
  const cached = readHistoryCache<{ id: string }>({ getStorageSync: (key: string) => platform.values.get(key), setStorageSync() {} }, historyCacheKey('charges', 'owner', 'uid7', 'https://api.example.test'))
  expect(cached).toHaveLength(2)
})
it('actual manual selection saves a scoped bounded trip and rebuilds detail offline without inventing energy for missing leg', async () => {
  await mount('longTrips'); await click('创建长途旅程')
  await act(async () => { tree!.root.findByType('input').props.onInput({ detail: { value: '合成手动长途' } }) })
  for (let i = 0; i < 2; i++) {
    const button = tree!.root.findAllByType('button').find(node => node.children.join('').startsWith('选择 行驶'))!
    await act(async () => { button.props.onClick() })
  }
  await click('保存本机长途旅程')
  expect(shown()).toContain('合成手动长途')
  await click('查看原始行驶详情')
  expect(platform.navigateTo).toHaveBeenCalledWith({ url: '/pages/analysis/index?kind=curves&id=1' })
  expect(tree!.root.findAllByProps({ className: 'metric' }).some(node => node.props.ariaLabel === '配对平均能耗 20 kWh/100km')).toBe(true)
  expect([...platform.values.keys()].some(key => key.startsWith('matelink.manual-trips.v1.'))).toBe(true)
  await act(async () => { platform.unload(); tree!.unmount() }); tree = null
  platform.request.mockRejectedValue(new Error('synthetic offline'))
  await mount('longTrips')
  expect(shown()).toContain('合成手动长途')
  expect(shown()).not.toContain('本机缓存')
  const coverage = tree!.root.findAllByProps({ ariaLabel: '查看统计范围说明' })
  expect(coverage.length).toBeGreaterThan(0)
  await act(async () => { coverage[0].props.onClick({ stopPropagation() {} }) })
  expect(platform.modal.mock.lastCall?.[0].content).toContain('本机缓存')
  const row = tree!.root.findAllByProps({ className: 'card' }).find(node => node.props.onClick)
  await act(async () => { row!.props.onClick() })
  expect(shown()).toContain('行程时间线')
})
it('labels only usable estimated segment efficiency in manual trip details', async () => {
  const estimated = (id: number, energy: number, distance = 10) => {
    const drive = rawDrive(id, energy, distance)
    return { ...drive, energy_contract: { version: 1, net_energy: { ...drive.energy_contract.net_energy,
      quality: 'estimated', method: 'drive_power_integral', measurement_point: 'drive_power', coverage_kind: 'time', coverage_ratio: 1 } } }
  }
  drives = [estimated(1, 2), rawDrive(2, 2), rawDrive(3, null), estimated(4, 2, 0), estimated(5, 0)]
  await mount('longTrips'); await click('创建长途旅程')
  await act(async () => { tree!.root.findByType('input').props.onInput({ detail: { value: '合成质量标识' } }) })
  for (let i = 0; i < drives.length; i++) {
    const button = tree!.root.findAllByType('button').find(node => node.children.join('').startsWith('选择 行驶'))!
    await act(async () => { button.props.onClick() })
  }
  await click('保存本机长途旅程')
  const labels = tree!.root.findAllByProps({ className: 'insight-table-row' })
    .map(row => row.findByProps({ className: 'metric' }).props.ariaLabel)
  expect(labels).toHaveLength(5)
  expect(labels).toContain('段平均能耗（估算） 20 kWh/100km')
  expect(labels).toContain('段平均能耗（估算） 0 kWh/100km')
  expect(labels).toContain('段平均能耗 20 kWh/100km')
  expect(labels.filter(label => label === '段平均能耗 暂无数据')).toHaveLength(2)
})
it('reads actual current-charge endpoint with genuine zero power and routes to charge history', async () => {
  current = rawCharge(1, 0, 'EUR')
  await mount('currentCharge')
  expect(tree!.root.findAllByProps({ className: 'metric' }).some(node => node.props.ariaLabel === '当前充电功率 0 kW')).toBe(true)
  await click('查看充电历史')
  expect(platform.switchTab).toHaveBeenCalledWith({ url: '/pages/charges/index' })
})
it('shows a live charging snapshot and rejects a stopped current session', async () => {
  current = { charge_id: 7, source: 'fleet_api', quality_state: 'observed', quality_reason: 'live_provider_snapshot', start_date: start,
    is_charging: true, charge_energy_added: 5, charger_power: 0, battery_details: { current_battery_level: 66 } }
  await mount('currentCharge')
  expect(tree!.root.findByProps({ ariaLabel: '电池充入 5 kWh' })).toBeDefined()
  expect(tree!.root.findByProps({ ariaLabel: '当前电量 66%' })).toBeDefined()
  expect(shown()).toContain('状态观测')
  await act(async () => { platform.unload(); tree!.unmount() }); tree = null
  current = { ...(current as object), is_charging: false }
  await mount('currentCharge')
  expect(shown()).toContain('当前没有服务端报告的充电记录')
  expect(tree!.root.findAllByProps({ ariaLabel: '当前充电功率 0 kW' })).toHaveLength(0)
})
it('does not expose a quarantined current charging session', async () => {
  current = { charge_id: 7, source: 'fleet_api', quality_state: 'quarantined', start_date: start,
    is_charging: true, charge_energy_added: 5, charger_power: 2, battery_details: { current_battery_level: 66 } }
  await mount('currentCharge')
  expect(tree!.root.findAllByProps({ ariaLabel: '电池充入 5 kWh' })).toHaveLength(0)
  expect(tree!.root.findAllByProps({ ariaLabel: '当前电量 66%' })).toHaveLength(0)
})
it('refuses a late range response after hide and account change, without rendering or persisting it', async () => {
  let finish: (value: unknown) => void = () => {}
  const normal = platform.request.getMockImplementation()!
  platform.request.mockImplementation((options: { url: string }) => options.url.includes('/drives?') ? new Promise(resolve => { finish = resolve }) : normal(options))
  await mount('range')
  await act(async () => { platform.hide(); platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', userId: 'other', accessToken: 'synthetic-other', expiresAt: null }) })
  await act(async () => { finish(response({ drives, meta: { page: 1, show: 20, total_pages: 1 } })); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect([...platform.values.keys()].some(key => key.startsWith('matelink.history.'))).toBe(false)
  expect(shown()).not.toContain('共 2 段')
})
it('keeps actual zero bills and labels the separate saved tariff estimate only for a missing bill', async () => {
  const proof = { version: 1, charge_mode: 'ac', charge_mode_evidence: 'observed_boundary_modes_no_conflict', ac_input: {
    value_kwh: 2, unit: 'kWh', source: 'telemetry_mqtt', quality: 'reported', method: 'session_counter_delta', measurement_point: 'ac_charger_input', start_date: start, end_date: end, coverage_kind: 'endpoints', coverage_ratio: 1 } }
  charges = [rawCharge(1, 0, 'EUR'), rawCharge(2, null, 'EUR')].map(row => ({ ...row, energy_contract: { ...row.energy_contract, ...proof } }))
  platform.values.set('matelink.tariff.v1.https%3A%2F%2Fapi%2Eexample%2Etest.owner', { currency: 'EUR', peak: 1, flat: 1, valley: 1, timeZone: 'Asia/Shanghai' })
  await mount('cost')
  expect(tree!.root.findAllByProps({ className: 'metric' }).filter(node => node.props.ariaLabel === '费率估算 2 EUR')).toHaveLength(1)
  expect(tree!.root.findAllByProps({ className: 'metric' }).some(node => node.props.ariaLabel === '已记录／手动费用 0 EUR')).toBe(true)
  expect(shown()).toContain('不写回实际费用')
})
it('edits and explicitly deletes one saved manual trip while preserving original scoped drive history', async () => {
  await mount('longTrips'); await click('创建长途旅程')
  await act(async () => { tree!.root.findByType('input').props.onInput({ detail: { value: '原名称' } }) })
  const leg = tree!.root.findAllByType('button').find(node => node.children.join('').startsWith('选择 行驶'))!
  await act(async () => { leg.props.onClick() }); await click('保存本机长途旅程'); await click('编辑长途旅程')
  await act(async () => { tree!.root.findByType('input').props.onInput({ detail: { value: '修改名称' } }) })
  await click('保存本机长途旅程')
  expect(shown()).toContain('修改名称')
  const historyBefore = [...platform.values.entries()].filter(([key]) => key.startsWith('matelink.history.'))
  await click('删除本机长途旅程')
  expect(platform.modal).toHaveBeenCalledWith(expect.objectContaining({ title: '删除本机长途旅程' }))
  expect(shown()).toContain('尚无手动长途旅程')
  expect([...platform.values.entries()].filter(([key]) => key.startsWith('matelink.history.'))).toEqual(historyBefore)
})
it('clears previous account insight immediately before a delayed new account car lookup', async () => {
  await mount('cost'); expect(shown()).toContain('EUR 费用')
  let finish: (value: unknown) => void = () => {}
  platform.request.mockImplementation(() => new Promise(resolve => { finish = resolve }))
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', userId: 'other', accessToken: 'synthetic-other', expiresAt: null })
  await act(async () => { platform.show(); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(shown()).not.toContain('EUR 费用')
  expect(tree!.root.findAllByProps({ className: 'metric' })).toHaveLength(0)
  await act(async () => { finish(response({ cars: [] })); await new Promise(resolve => setTimeout(resolve, 0)) })
})
it('uses the same manual cost overlay in analysis while preserving the raw parsed charge cache', async () => {
  const { normalizeCharge } = await import('../../services/api'), { writeChargeCostOverride } = await import('../../services/charge_cost')
  const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) }, removeStorageSync: (key: string) => { platform.values.delete(key) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
  expect(writeChargeCostOverride(storage, { userId: 'owner', origin: 'https://api.example.test', stableId: 'uid7' }, normalizeCharge(charges[0])!, 7, 'USD', () => true)).toBe(true)
  await mount('cost')
  expect(tree!.root.findAllByProps({ className: 'metric' }).some(node => node.props.ariaLabel === '已记录／手动费用 12 USD')).toBe(true)
  const { historyCacheKey, readHistoryCache } = await import('../../services/history_cache')
  expect(readHistoryCache<{ cost: number; currencyCode: string }>(storage, historyCacheKey('charges', 'owner', 'uid7', 'https://api.example.test'))[0]).toMatchObject({ cost: 0, currencyCode: 'EUR' })
})
it('shows manual price in selected trip previews/details while the saved leg retains its upstream bill', async () => {
  const { normalizeCharge } = await import('../../services/api'), { writeChargeCostOverride } = await import('../../services/charge_cost')
  const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) }, removeStorageSync: (key: string) => { platform.values.delete(key) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
  expect(writeChargeCostOverride(storage, { userId: 'owner', origin: 'https://api.example.test', stableId: 'uid7' }, normalizeCharge(charges[0])!, 7, 'USD', () => true)).toBe(true)
  await mount('longTrips'); await click('创建长途旅程')
  await act(async () => { tree!.root.findByType('input').props.onInput({ detail: { value: '手动价格组合' } }) })
  const drive = tree!.root.findAllByType('button').find(node => node.children.join('').startsWith('选择 行驶'))!, charge = tree!.root.findAllByType('button').find(node => node.children.join('').startsWith('选择 充电') && node.children.join('').includes('7 USD'))!
  expect(charge).toBeDefined()
  await act(async () => { drive.props.onClick(); charge.props.onClick() }); await click('保存本机长途旅程')
  expect(tree!.root.findAllByProps({ className: 'metric' }).some(node => node.props.ariaLabel === '段费用 7 USD')).toBe(true)
  const { readManualTrips } = await import('../../domain/insights')
  const saved = readManualTrips(storage, { userId: 'owner', origin: 'https://api.example.test', stableId: 'uid7' })[0]
  const raw = saved.legs.find(leg => leg.kind === 'charge')
  expect(raw && raw.kind === 'charge' ? raw.charge : null).toMatchObject({ cost: 0, currencyCode: 'EUR' })
})
it('uses the newest loaded bill for a saved trip even when the date filter excludes that charge', async () => {
  charges = [rawCharge(1, 5, 'USD')]
  await mount('longTrips'); await click('创建长途旅程')
  await act(async () => { tree!.root.findByType('input' as React.ElementType).props.onInput({ detail: { value: '合成行程' } }) })
  for (const prefix of ['选择 行驶', '选择 充电']) {
    const leg = tree!.root.findAllByType('button').find(node => node.children.join('').startsWith(prefix))!
    await act(async () => { leg.props.onClick() })
  }
  await click('保存本机长途旅程')
  expect(tree!.root.findByProps({ ariaLabel: '所选充电费用 5 USD' })).toBeDefined()
  charges = [rawCharge(1, 12, 'USD')]
  await click('刷新数据')
  const dates = tree!.root.findByProps({ className: 'history-filter-row' }).findAllByType('picker' as React.ElementType)
  await act(async () => { dates[0].props.onChange({ detail: { value: '2026-10-16' } }) })
  expect(tree!.root.findByProps({ ariaLabel: '所选充电费用 12 USD' })).toBeDefined()
})
