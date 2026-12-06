import { historyCacheKey } from '../../services/history_cache'
import { historyDetailDateTime } from '../../domain/history_query'
import React from 'react'
import renderer, { act, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const platform = vi.hoisted(() => ({ request: vi.fn(), login: vi.fn(), values: new Map<string, unknown>(), navigateTo: vi.fn(), showModal: vi.fn(), showToast: vi.fn(),
  show: (() => {}) as () => void, hide: (() => {}) as () => void, unload: (() => {}) as () => void }))
vi.mock('@tarojs/components', () => ({ View: 'view', Text: 'text', Button: 'button', Picker: 'picker', Input: 'input', Image: 'image', Map: 'map', ScrollView: 'scroll-view', Canvas: 'canvas', Slider: 'slider' }))
vi.mock('@tarojs/taro', () => ({ default: {
  request: platform.request, login: platform.login, getStorageSync: (key: string) => platform.values.get(key),
  setStorageSync: (key: string, value: unknown) => { platform.values.set(key, JSON.parse(JSON.stringify(value))) },
  showModal: platform.showModal, showToast: platform.showToast,
  removeStorageSync: (key: string) => { platform.values.delete(key) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }), navigateTo: platform.navigateTo,
  createSelectorQuery: () => { const query = { select: () => query, fields: (_options: unknown, callback: (value: null) => void) => { callback(null); return query }, boundingClientRect: (callback: (value: { left: number; width: number }) => void) => { callback({ left: 0, width: 280 }); return query }, exec: () => {} }; return query },
}, useDidShow: (callback: () => void) => { platform.show = callback }, useDidHide: (callback: () => void) => { platform.hide = callback }, useUnload: (callback: () => void) => { platform.unload = callback }, usePageScroll: () => {} }))
let tree: ReactTestRenderer | null = null
const start = '2026-10-14T00:00:00Z', end = '2026-10-14T00:30:00Z', origin = 'https://api.example.test'
const metric = (value: number, point: string) => ({ value_kwh: value, unit: 'kWh', method: 'session_counter_delta', measurement_point: point, source: 'telemetry_mqtt', quality: 'reported', start_date: start, end_date: end, observed_start_at: start, observed_end_at: end, time_basis: 'collector_received_at', coverage_kind: 'endpoints', coverage_ratio: 1 })
const charge = { charge_id: 1, session_id: 'canonical-charge', start_date: start, end_date: end, source: 'telemetry_mqtt', quality_state: 'observed', duration_min: 30,
  cost: 0, currency_code: 'EUR', charge_type: 'ac', charger_power: 0, charger_voltage: 230, charger_actual_current: 0, outside_temp_avg: 21,
  battery_details: { start_battery_level: 20, end_battery_level: 80 }, energy_contract: { version: 1, charge_mode: 'ac', charge_mode_evidence: 'observed_boundary_modes_no_conflict', battery_input: metric(8, 'battery_input'), ac_input: metric(10, 'ac_charger_input') },
  charge_details: [
    { date: start, battery_level: 20, outside_temp: 20, charger_details: { charger_power: 0, charger_voltage: 230, charger_actual_current: 0 } },
    { date: end, battery_level: 80, outside_temp: 22, charger_details: { charger_power: 10, charger_voltage: 240, charger_actual_current: 16 } },
    { date: '2026-10-14T01:00:00Z', battery_level: 100, outside_temp: 999, charger_details: { charger_power: 999 } },
  ] }
const response = (data: unknown) => ({ statusCode: 200, header: {}, data: { data } })
function session(userId: string) { return { apiOrigin: origin, userId, accessToken: `synthetic-${userId}`, refreshToken: null, expiresAt: null, linkRequired: false } }
let offline = false
beforeEach(() => {
  vi.resetModules(); platform.values.clear(); platform.request.mockReset(); platform.login.mockReset(); platform.navigateTo.mockReset(); platform.showModal.mockReset(); platform.showToast.mockReset(); offline = false
  vi.stubEnv('TARO_APP_API_BASE_URL', origin); platform.values.set('matelink.wechat.session.v1', session('owner'))
  // Fixed October fixtures explicitly request all-time history; they must not age out of a rolling 30-day product default.
  platform.values.set(`${historyCacheKey('charges', 'owner', 'uid7', origin)}.query`, { startDate: '', endDate: '', minDistanceKm: 0 })
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (offline) throw new Error('synthetic offline')
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7', name: '合成车辆' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge, units: { unit_of_length: 'km', unit_of_temperature: 'C' } })
    return response({ charges: [charge], meta: { page: 1, show: 20, total_pages: 1 } })
  })
})
afterEach(async () => { if (tree) { await act(async () => { platform.unload(); tree!.unmount() }); tree = null } vi.unstubAllEnvs() })
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function mount() {
  const Page = (await import('./index')).default
  await act(async () => { tree = renderer.create(<Page />) })
  await act(async () => { platform.show() }); await flush()
  return tree!
}
async function detail() { const row = tree!.root.findByProps({ className: 'history-record' }); await act(async () => { row.props.onClick() }); await flush() }
async function click(label: string) {
  const button = tree!.root.findAllByType('button').find(node => node.children.join('') === label)
  expect(button, label).toBeDefined(); await act(async () => { button!.props.onClick() }); await flush()
}
const shown = () => tree!.root.findAllByType('text').map(node => node.children.join('')).join('\n')
async function expectDataNotes(expected: string) {
  const detail = tree!.root.findByProps({ className: 'history-detail-overlay' })
  expect(detail.findAllByProps({ className: 'detail-notes-panel' })).toHaveLength(0)
  const target = expected.replace('费用来源：', '')
  const text = detail.findAllByType('text').map(node => node.children.join('')).join('\n')
  if (text.includes(target)) return
  for (const button of detail.findAllByType('button').filter(node => /^查看.*说明$/.test(node.props.ariaLabel || ''))) {
    platform.showModal.mockClear()
    await act(async () => { button.props.onClick({ stopPropagation() {} }) })
    if (String(platform.showModal.mock.lastCall?.[0].content).includes(target)) return
  }
  throw new Error(`Explanation not found: ${target}`)
}

it('keeps authenticated summary, disabled filters and unknown heatmap mounted before cars and history resolve', async () => {
  let finishCars!: (value: unknown) => void, finishHistory!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return new Promise(resolve => { finishCars = resolve })
    if (url.includes('/charges?')) return new Promise(resolve => { finishHistory = resolve })
    return Promise.resolve(response({ charge: null }))
  })
  const Page = (await import('./index')).default
  await act(async () => { tree = renderer.create(<Page />) })
  const summary = tree!.root.findByProps({ className: 'card history-interval' })
  const chart = tree!.root.findByProps({ className: 'card charge-month-chart' })
  expect(summary.props.ariaLabel).toBe('正在加载汇总')
  expect(summary.findAll(node => node.type === 'text' && String(node.props.className).split(' ').includes('metric-value')).map(node => node.children.join(''))).toEqual(['—', '—', '—', '—'])
  const filters = tree!.root.findByProps({ className: 'history-charge-filter-row' })
  expect(filters.findAllByType('picker' as React.ElementType).every(node => node.props.disabled)).toBe(true)
  expect(filters.findAllByType('button').every(node => node.props.disabled)).toBe(true)
  expect(summary.findAllByType('picker' as React.ElementType)).toHaveLength(0)
  expect(chart.findAll(node => Array.isArray(node.props.cells))[0].props.cells.every((cell: any) => cell.value === null && cell.display === '正在读取')).toBe(true)
  await act(async () => { platform.show() }); await flush()
  expect(tree!.root.findByProps({ className: 'card history-interval' })).toBe(summary)
  await act(async () => { finishCars(response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })) }); await flush()
  expect(tree!.root.findByProps({ className: 'card charge-month-chart' })).toBe(chart)
  expect(summary.findAll(node => node.type === 'text' && String(node.props.className).split(' ').includes('metric-value')).map(node => node.children.join(''))).toEqual(['—', '—', '—', '—'])
  await act(async () => { finishHistory(response({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })) }); await flush()
  expect(tree!.root.findByProps({ className: 'card history-interval' })).toBe(summary)
  expect(summary.findByProps({ ariaLabel: '充电次数 0 次' })).toBeDefined()
  const cells = chart.findAll(node => Array.isArray(node.props.cells))[0].props.cells
  expect(cells.every((cell: any) => cell.value === null && cell.display === '无记录')).toBe(true)
})
it('does not display authenticated history shells for a logged-out visitor', async () => {
  platform.values.clear()
  const Page = (await import('./index')).default
  await act(async () => { tree = renderer.create(<Page />) })
  expect(tree!.root.findAllByProps({ className: 'card history-interval' })).toHaveLength(0)
  expect(tree!.root.findAllByProps({ className: 'card charge-month-chart' })).toHaveLength(0)
})
it('retains cached summary and heatmap values while refreshed history is pending', async () => {
  await mount()
  const previous = platform.request.getMockImplementation()!
  let finish!: (value: unknown) => void, finishCars!: (value: unknown) => void
  platform.request.mockImplementation((options: { url: string }) => options.url.endsWith('/cars') ? new Promise(resolve => { finishCars = resolve }) :
    options.url.includes('/charges?') ? new Promise(resolve => { finish = resolve }) : previous(options))
  await click('刷新')
  expect(tree!.root.findByProps({ className: 'card history-interval' }).findByProps({ ariaLabel: '充电量 8 kWh' })).toBeDefined()
  const chart = tree!.root.findByProps({ className: 'card charge-month-chart' })
  expect(chart.findAll(node => Array.isArray(node.props.cells))[0].props.cells.some((cell: any) => cell.value === 8)).toBe(true)
  await detail()
  expect(platform.request.mock.calls.some(([options]) => options.url.endsWith('/charges/1'))).toBe(false)
  await act(async () => { finishCars(response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })) }); await flush()
  expect(tree!.root.findByProps({ className: 'card history-interval' }).findByProps({ ariaLabel: '充电量 8 kWh' })).toBeDefined()
  await act(async () => { finish(response({ charges: [charge], meta: { page: 1, show: 20, total_pages: 1 } })) }); await flush()
})
it('shows peak and mean in ended-charge summary while retaining the terminal zero report', async () => {
  const ended = { ...charge, charge_details: [
    { date: start, battery_level: 20, charger_details: { charger_power: 10 } },
    { date: end, battery_level: 80, charger_details: { charger_power: 0 } },
  ] }
  const previous = platform.request.getMockImplementation()!
  platform.request.mockImplementation((options: { url: string }) => options.url.endsWith('/charges/1') ? Promise.resolve(response({ charge: ended })) : previous(options))
  await mount(); await detail()
  const summary = tree!.root.findByProps({ className: 'telemetry-metric-strip charge-detail-summary' })
  expect(summary.findAll(node => node.props.icon != null)).toHaveLength(0)
  expect(summary.findByProps({ ariaLabel: '充电费用 0 EUR' })).toBeDefined()
  expect(summary.findAllByProps({ ariaLabel: '末次功率 0 kW' })).toHaveLength(0)
  expect(summary.findByProps({ ariaLabel: '样本峰值功率 10 kW' })).toBeDefined()
  expect(summary.findByProps({ ariaLabel: '样本平均功率 5 kW' })).toBeDefined()
  await click('功率')
  await expectDataNotes('末次报告功率 0 kW')
  await click('曲线')
  const powerCurve = tree!.root.findAllByProps({ id: 'charge-detail-power' }).find(node => node.props.points)!
  expect(powerCurve.props.unit).toBe('kW')
  expect(powerCurve.props.points.map((point: { powerKw: number | null }) => point.powerKw)).toEqual([10, 0])
  const plot = tree!.root.findByProps({ id: 'charge-detail-power-plot' })
  await act(async () => { plot.props.onTouchStart({ touches: [{ clientX: 270 }] }) })
  const curveCard = plot.parent!
  expect(curveCard.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('0 kW')
  expect(tree!.root.findAllByType('button').some(node => node.children.join('') === '编辑本机费用')).toBe(true)
})
it('aligns the power KPIs without removing the paired battery metrics icons', async () => {
  await mount(); await detail()
  const battery = tree!.root.findByProps({ className: 'detail-tab-panel detail-tab-panel-battery' })
  expect(battery.findAll(node => node.props.icon != null)).toHaveLength(2)
  await click('功率')
  const power = tree!.root.findByProps({ className: 'detail-tab-panel detail-tab-panel-power' })
  expect(power.findAll(node => node.props.icon != null)).toHaveLength(0)
  expect(power.findByProps({ ariaLabel: '报告功率 0 kW' })).toBeDefined()
  expect(power.findByProps({ ariaLabel: '样本平均功率 5 kW' })).toBeDefined()
})
it.each([0, 11])('initializes mixed raw charge samples on the first reported SOC %s and preserves a later selection', async soc => {
  const mixed = { ...charge, charge_details: [
    { date: start, dc_energy_in_kwh: 0.1 },
    { date: '2026-10-14T00:00:01Z', battery_level: null },
    { date: '2026-10-14T00:00:02Z', battery_level: soc },
    { date: '2026-10-14T00:00:03Z', battery_level: 12 },
  ] }
  const previous = platform.request.getMockImplementation()!
  platform.request.mockImplementation((options: { url: string }) => options.url.endsWith('/charges/1') ? Promise.resolve(response({ charge: mixed })) : previous(options))
  await mount(); await detail(); await click('曲线')
  const curve = () => tree!.root.findAllByProps({ id: 'charge-detail-soc' }).find(node => node.props.points)!
  expect(curve().props.points).toHaveLength(4)
  expect(curve().props.points[0].fieldState.batteryLevel).toBe('absent')
  expect(curve().props.points[1].fieldState.batteryLevel).toBe('invalid')
  expect(curve().props.selected).toBe(2)
  expect(tree!.root.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain(`${soc} %`)
  await act(async () => { curve().props.onSelect(3) })
  await click('电量'); await click('曲线')
  expect(curve().props.selected).toBe(3)
})

it('keeps the charge heading to back and places relevant explanations beside metrics', async () => {
  await mount()
  expect(tree!.root.findAllByProps({ ariaLabel: '查看充电数据来源' })).toHaveLength(0)
  await detail()
  const panel = tree!.root.findByProps({ className: 'history-detail-overlay' })
  const heading = panel.findByProps({ className: 'history-detail-heading' })
  expect(heading.findAllByProps({ ariaLabel: '展开数据说明' })).toHaveLength(0)
  expect(heading.findAllByProps({ className: 'section-title' })).toHaveLength(0)
  expect(heading.findAll(node => node.props.className === 'detail-back' || node.props.className === 'detail-back history-back-space')).toHaveLength(1)
  expect(panel.findAllByProps({ ariaLabel: '查看费用说明' })).toHaveLength(1)
  expect(panel.findAllByProps({ className: 'detail-notes-panel' })).toHaveLength(0)
  await expectDataNotes('费用来源：服务端报告0费用')
  await click('功率')
  await expectDataNotes('本次充电有效采样：功率 2 点')
  expect(shown()).not.toContain('来源：车辆遥测')
})

it('uses a short missing metric value while preserving the precise accessible reason', async () => {
  const missing = { ...charge, charge_type: undefined, energy_contract: undefined, charge_energy_used: null, charge_details: [] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] }) :
    url.endsWith('/current') ? response({ charge: null }) : url.endsWith('/charges/1') ? response({ charge: missing }) : response({ charges: [missing], meta: { page: 1, show: 20, total_pages: 1 } }))
  await mount(); await detail()
  const input = tree!.root.findByProps({ ariaLabel: '输入电量（历史报告） 本次未取得记录' })
  expect(input.findByProps({ className: 'metric-value' }).children.join('')).toBe('—')
  await expectDataNotes('本次未取得输入电量记录，不能推断充电模式或补造数值。')
})
async function selectChargeFilter(option: string, value: number) {
  const picker = tree!.root.findAllByType('picker' as React.ElementType).find(node => node.props.range?.includes(option))
  expect(picker, option).toBeDefined()
  await act(async () => { picker!.props.onChange({ detail: { value } }) }); await flush()
}

it('keeps confirmed charge modes consistent between labels and filters without inventing AC', async () => {
  const known = { ...charge, address: '合成站甲' }
  const unknown = { ...charge, charge_id: 2, session_id: 'unknown-mode', address: '合成站乙',
    source: 'teslamate_archive', charge_type: undefined, energy_contract: undefined, charge_energy_added: 8 }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars')
    ? response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] }) : url.endsWith('/current') ? response({ charge: null })
      : response({ charges: [known, unknown], meta: { page: 1, show: 20, total_pages: 1 } }))
  await mount()
  expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
  expect(shown()).toContain('AC 充电')
  expect(shown()).toContain('模式未确认')
  await selectChargeFilter('AC', 1)
  expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
  expect(shown()).toContain('合成站甲')
  expect(shown()).not.toContain('合成站乙')
  await selectChargeFilter('AC', 0)
  expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
})

it('classifies a visible partial estimate as an amount without adding it to the whole-bill total', async () => {
  const partial = { charge_id: 5, session_id: 'partial-charge', source: 'telemetry_mqtt', source_instance_id: 'source-a',
    source_vehicle_id: 'vehicle-a', source_record_id: 'record-a', quality_state: 'incomplete',
    start_date: start, end_date: end, cost: null, currency_code: 'CNY', duration_min: 30,
    energy_contract: { version: 1, battery_input: { method: 'session_counter_delta', measurement_point: 'battery_input',
      source: 'telemetry_mqtt', source_field: 'DCChargingEnergyIn', quality: 'unknown', reason: 'partial_counter_window',
      start_date: start, end_date: end, observed_start_at: '2026-10-14T00:05:00Z', observed_end_at: '2026-10-14T00:25:00Z',
      time_basis: 'collector_received_at', coverage_kind: 'endpoints', coverage_ratio: 2 / 3, covered_energy_kwh: 10 } } }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars')
    ? response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] }) : url.endsWith('/current') ? response({ charge: null })
      : response({ charges: [partial], meta: { page: 1, show: 20, total_pages: 1 } }))
  await mount()
  expect(tree!.root.findByProps({ ariaLabel: '充电费用 ≈¥11.40' })).toBeDefined()
  expect(tree!.root.findByProps({ ariaLabel: '充电次数 1 次' })).toBeDefined()
  expect(tree!.root.findByProps({ ariaLabel: '充电量 暂无数据' })).toBeDefined()
  expect(tree!.root.findByProps({ ariaLabel: '费用 暂无数据' })).toBeDefined()
  await selectChargeFilter('金额未知', 1)
  expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
  expect(tree!.root.findByProps({ ariaLabel: '费用 暂无数据' })).toBeDefined()
  await selectChargeFilter('金额未知', 2)
  expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(0)
})

it.each([{ covered: 46.7, valid: true }, { covered: 0, valid: true }, { covered: 46.7, valid: false }])('renders only qualified partial battery energy (covered=$covered, valid=$valid)', async ({ covered, valid }) => {
  const partial = { charge_id: 5, session_id: 'partial-charge', source: 'telemetry_mqtt', source_instance_id: 'source-a', source_vehicle_id: 'vehicle-a', source_record_id: 'record-a', quality_state: 'incomplete',
    start_date: start, end_date: end, cost: null, currency_code: 'CNY', duration_min: 30,
    energy_contract: { version: 1, battery_input: { method: 'session_counter_delta', measurement_point: 'battery_input', source: 'telemetry_mqtt',
      source_field: valid ? 'DCChargingEnergyIn' : 'untrusted_field', quality: 'unknown', reason: 'partial_counter_window', start_date: start, end_date: end,
      observed_start_at: '2026-10-14T00:05:00Z', observed_end_at: '2026-10-14T00:25:00Z', time_basis: 'collector_received_at', coverage_kind: 'endpoints', coverage_ratio: 2 / 3, covered_energy_kwh: covered } } }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    : url.endsWith('/current') ? response({ charge: null }) : url.endsWith('/charges/5') ? response({ charge: partial })
      : response({ charges: [partial], meta: { page: 1, show: 20, total_pages: 1 } }))
  await mount()
  const row = tree!.root.findByProps({ className: 'history-record' })
  expect(row.findAllByProps({ ariaLabel: `已采集电量 ${covered.toFixed(1)} kWh` })).toHaveLength(valid ? 1 : 0)
  const cached = platform.values.get(historyCacheKey('charges', 'owner', 'uid7', origin)) as { items: { energyAddedKwh: number | null }[] }
  expect(cached.items[0].energyAddedKwh).toBeNull()
  expect(tree!.root.findByProps({ ariaLabel: '充电量 暂无数据' })).toBeDefined()
  await detail()
  const panel = tree!.root.findByProps({ className: 'history-detail-overlay' })
  if (valid) {
    expect(panel.findByProps({ ariaLabel: `电池充入（已采集） ${covered} kWh` })).toBeDefined()
    await expectDataNotes('全程电量未知')
    await expectDataNotes(historyDetailDateTime('2026-10-14T00:05:00Z'))
  } else expect(panel.findByProps({ ariaLabel: '电池充入 未取得详情' })).toBeDefined()
})

it('clears charge type, amount, location and date filters together', async () => {
  const known = { ...charge, address: '合成站甲' }
  const other = { ...charge, charge_id: 2, session_id: 'other-mode', address: '合成站乙',
    source: 'teslamate_archive', charge_type: undefined, energy_contract: undefined, charge_energy_added: 8 }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars')
    ? response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] }) : url.endsWith('/current') ? response({ charge: null })
      : response({ charges: [known, other], meta: { page: 1, show: 20, total_pages: 1 } }))
  await mount()
  await selectChargeFilter('AC', 1)
  await selectChargeFilter('金额未知', 1)
  await selectChargeFilter('合成站甲', 1)
  await click('筛选')
  const dates = tree!.root.findAllByType('picker' as React.ElementType).filter(node => node.props.mode === 'date')
  await act(async () => { dates[0].props.onChange({ detail: { value: '2026-10-13' } }) }); await flush()
  expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(0)
  await click('清除筛选')
  expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
  expect(dates.map(node => node.props.value)).toEqual(['', ''])
  for (const option of ['AC', '金额未知', '合成站甲']) {
    const picker = tree!.root.findAllByType('picker' as React.ElementType).find(node => node.props.range?.includes(option))
    expect(picker?.props.value, option).toBe(0)
  }
})
it('keeps today visible when selecting the last 30 days just after local midnight', async () => {
  vi.stubEnv('TZ', 'Asia/Shanghai')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-25T16:30:00.000Z'))
  try {
    expect(new Date().getTimezoneOffset()).toBe(-480)
    const todayCharge = {
      charge_id: 26, session_id: 'qa-date-boundary', source: 'teslamate_archive', quality_state: 'observed',
      start_date: '2026-11-25T16:05:00.000Z', end_date: '2026-11-25T16:20:00.000Z',
      duration_min: 15, charge_energy_added: 10, address: '合成日期测试地点',
    }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7', name: '合成车辆' }] })
      if (url.endsWith('/current')) return response({ charge: null })
      return response({ charges: [todayCharge], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    await mount()
    expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    await click('最近30天')
    const query = platform.values.get(`${historyCacheKey('charges', 'owner', 'uid7', origin)}.query`)
    expect(query).toMatchObject({ startDate: '2026-10-28', endDate: '2026-11-26', relativeDays: 30 })
    expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})
it('keeps an ambiguous cached charge out of the list and totals without inline chrome', async () => {
  const warning = '来源身份未确认的历史记录已保留，但未计入当前展示或统计'
  await mount()
  expect(shown()).not.toContain(warning)
  await act(async () => { platform.hide() })
  const { historyCacheKey, readHistoryCache } = await import('../../services/history_cache')
  const key = historyCacheKey('charges', 'owner', 'uid7', origin)
  const cached = platform.values.get(key) as { items: Record<string, unknown>[] }
  cached.items.push({ ...cached.items[0], id: 'ambiguous', sessionId: 'ambiguous', identityAmbiguous: true, identityAmbiguousReason: 'source_identity_incomplete', energyAddedKwh: 200 })
  offline = true
  await act(async () => { platform.show() }); await flush()
  expect(shown()).not.toContain(warning)
  expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
  expect(tree!.root.findByProps({ ariaLabel: '充电次数 1 次' })).toBeDefined()
  const storage = { getStorageSync: (name: string) => platform.values.get(name), setStorageSync() {} }
  expect(readHistoryCache<Record<string, unknown>>(storage, key)).toHaveLength(2)
})
it('does not call an entirely ambiguous cache a set of short charges', async () => {
  await mount()
  await act(async () => { platform.hide() })
  const { historyCacheKey } = await import('../../services/history_cache')
  const cached = platform.values.get(historyCacheKey('charges', 'owner', 'uid7', origin)) as { items: Record<string, unknown>[] }
  cached.items[0].identityAmbiguous = true
  offline = true
  await act(async () => { platform.show() }); await flush()
  expect(shown()).not.toContain('来源身份未确认的历史记录已保留，但未计入当前展示或统计')
  expect(shown()).not.toContain('当前记录均为短充')
  expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(0)
})
it('applies the short-charge toggle to the same rows in the list, summary and chart', async () => {
  const short = { ...charge, charge_id: 2, session_id: 'short', cost: 12, currency_code: 'CNY',
    energy_contract: { ...charge.energy_contract, battery_input: metric(.05, 'battery_input'), ac_input: metric(.06, 'ac_charger_input') } }
  const normal = { ...charge, cost: 12, currency_code: 'CNY' }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars')
    ? response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] }) : url.endsWith('/current') ? response({ charge: null })
      : response({ charges: [normal, short], meta: { page: 1, show: 20, total_pages: 1 } }))
  await mount()
  expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
  expect(tree!.root.findByProps({ ariaLabel: '充电次数 1 次' })).toBeDefined()
  await click('显示短充')
  expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
  expect(tree!.root.findByProps({ ariaLabel: '充电次数 2 次' })).toBeDefined()
})
it('does not render a stopped current charge while the poll is still pending', async () => {
  let count = 0, release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return Promise.resolve(response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] }))
    if (url.endsWith('/current')) return ++count === 1
      ? Promise.resolve(response({ car: { car_id: 7 }, charge: { ...charge, is_charging: false } }))
      : new Promise(resolve => { release = resolve })
    if (url.endsWith('/snapshot')) return Promise.resolve(response({ status: { charging_details: { charging_state: 'Stopped' } } }))
    return Promise.resolve(response({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } }))
  })
  await mount()
  expect(shown()).not.toContain('正在充电')
  if (release) { await act(async () => { release(response({ car: { car_id: 7 }, charge: null })) }); await flush() }
})
it('does not call a failed current-charge request an unmaterialized session', async () => {
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return Promise.resolve(response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] }))
    if (url.endsWith('/current')) return Promise.reject(new Error('network unavailable'))
    if (url.endsWith('/snapshot')) return Promise.resolve(response({ status: { charging_details: { charging_state: 'Charging' } } }))
    return Promise.resolve(response({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } }))
  })
  await mount(); await flush()
  expect(shown()).not.toContain('充电即将开始')
  expect(shown()).toContain('网络暂时不可用')
  expect(tree!.root.findAllByProps({ ariaLabel: '查看充电数据来源' })).toHaveLength(0)
})
it('renders a qualified live current-charge snapshot without inventing its start time', async () => {
  const live = { charge_id: 7, source: 'fleet_api', quality_state: 'observed', quality_reason: 'live_provider_snapshot',
    start_date: start, is_charging: true, charge_energy_added: 5, charger_power: 0, battery_details: { current_battery_level: 66 } }
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return Promise.resolve(response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] }))
    if (url.endsWith('/current')) return Promise.resolve(response({ car: { car_id: 7 }, charge: live }))
    if (url.endsWith('/snapshot')) return Promise.resolve(response({ status: { charging_details: { charging_state: 'Charging' } } }))
    return Promise.resolve(response({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } }))
  })
  await mount(); await flush()
  expect(tree!.root.findByProps({ ariaLabel: '已充入 5 kWh' })).toBeDefined()
  expect(tree!.root.findByProps({ ariaLabel: '当前电量 66%' })).toBeDefined()
  expect(shown()).toContain('状态观测')
  expect(shown()).not.toContain('开始：2026-10-14')
})
it('does not display charge samples from a different source instance on the same public ID', async () => {
  const list = { ...charge, source_instance_id: 'archive-a', source_record_id: 'record-1' }
  const foreign = { ...list, source_instance_id: 'archive-b', charger_power: 999,
    charge_details: [{ date: start, charger_details: { charger_power: 999 } }] }
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return Promise.resolve(response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] }))
    if (url.endsWith('/current')) return Promise.resolve(response({ charge: null }))
    if (url.endsWith('/charges/1')) return Promise.resolve(response({ charge: foreign }))
    return Promise.resolve(response({ charges: [list], meta: { page: 1, show: 20, total_pages: 1 } }))
  })
  await mount(); await detail()
  expect(shown()).not.toContain('999')
})
it('hides the previous account charge records while a replacement account refresh is pending', async () => {
  await mount()
  expect(tree!.root.findAllByProps({ className: 'history-record' }).length).toBeGreaterThan(0)
  await act(async () => { platform.hide() })
  platform.values.set('matelink.wechat.session.v1', { ...session('other'), refreshToken: 'refresh-other', expiresAt: '2000-01-01T00:00:00Z' })
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/v1/session/refresh')
    ? new Promise(resolve => { release = resolve }) : Promise.resolve(response({ cars: [] })))
  await act(async () => { platform.show() }); await flush()
  expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(0)
  await act(async () => { release({ statusCode: 200, data: { access_token: 'fresh-other', refresh_token: 'next' }, header: {} }) }); await flush()
})
it('clears old charge records after expired refresh rejection until the shared recovery completes', async () => {
  const storage = await import('../../services/session')
  storage.writeWechatRecoveryPreference({ setStorageSync: (name, value) => platform.values.set(name, value) },
    { apiOrigin: origin, boundUserId: 'owner', enabled: true })
  platform.values.set('matelink.wechat.session.v1', { ...session('owner'), refreshToken: 'refresh-owner' })
  await mount()
  expect(tree!.root.findAllByProps({ className: 'history-record' }).length).toBeGreaterThan(0)
  await act(async () => { platform.hide() })
  platform.values.set('matelink.wechat.session.v1', { ...session('owner'), refreshToken: 'refresh-owner', expiresAt: '2000-01-01T00:00:00Z' })
  platform.login.mockResolvedValue({ code: 'fresh-code' })
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/v1/session/refresh')) return Promise.resolve({ statusCode: 401, data: { error: 'session_required' }, header: {} })
    if (url.endsWith('/v1/auth/wechat/restore')) return new Promise(resolve => { release = resolve })
    if (url.endsWith('/cars')) return Promise.resolve(response({ cars: [{ car_id: 7, vehicle_uid: 'uid7', name: '合成车辆' }] }))
    if (url.endsWith('/current')) return Promise.resolve(response({ charge: null }))
    return Promise.resolve(response({ charges: [charge], meta: { page: 1, show: 20, total_pages: 1 } }))
  })
  await act(async () => { platform.show() })
  await vi.waitFor(() => expect(platform.request.mock.calls.some(([request]) => request.url.endsWith('/v1/auth/wechat/restore'))).toBe(true))
  expect(tree!.root.findAllByProps({ className: 'history-record' })).toHaveLength(0)
  await act(async () => { release({ statusCode: 200, data: { access_token: 'restored', user: { id: 'owner' } }, header: {} }) }); await flush()
  expect(tree!.root.findAllByProps({ className: 'history-record' }).length).toBeGreaterThan(0)
  expect(platform.login).toHaveBeenCalledTimes(1)
  const lastCars = platform.request.mock.calls.filter(([request]) => request.url.endsWith('/cars')).slice(-1)[0][0]
  expect(lastCars.header.Authorization).toBe('Bearer restored')
})
it.each(['missing-mode', 'dc-mode', 'uppercase-mode', 'mismatched-basis', 'blank-basis', 'missing-observed', 'submillisecond-shift'])('keeps independently qualified energies but withholds AC efficiency for %s', async reason => {
  const altered = JSON.parse(JSON.stringify(charge))
  if (reason === 'missing-mode') delete altered.charge_type
  if (reason === 'dc-mode') altered.charge_type = 'dc'
  if (reason === 'uppercase-mode') altered.charge_type = 'AC'
  if (reason === 'mismatched-basis') altered.energy_contract.battery_input.time_basis = 'source_sample_time'
  if (reason === 'blank-basis') { altered.energy_contract.battery_input.time_basis = ' '; altered.energy_contract.ac_input.time_basis = ' ' }
  if (reason === 'missing-observed') delete altered.energy_contract.battery_input.observed_start_at
  if (reason === 'submillisecond-shift') altered.energy_contract.battery_input.observed_start_at = '2026-10-14T00:00:00.000000001Z'
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7', name: '合成车辆' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge: altered })
    return response({ charges: [altered], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount(); await detail()
  const panel = tree!.root.findByProps({ className: 'history-detail-overlay' })
  expect(panel.findByProps({ ariaLabel: '电池充入 8 kWh' })).toBeDefined()
  expect(panel.findByProps({ ariaLabel: `${reason === 'dc-mode' ? '输入电量（模式未确认）' : 'AC 输入'} 10 kWh` })).toBeDefined()
  expect(panel.findAllByProps({ ariaLabel: 'AC输入效率 本次未取得记录' }).filter(node => node.type === 'view')).toHaveLength(reason === 'dc-mode' ? 0 : 1)
  if (reason === 'mismatched-basis') {
    await expectDataNotes('缺少合格的同窗')
  }
})
it('shows a normalized AC/fast-charge conflict as unknown without losing reported energy or bill', async () => {
  const conflicting = { ...charge, fast_charger_present: true }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge: conflicting })
    return response({ charges: [conflicting], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount()
  expect(tree!.root.findByProps({ className: 'history-charge-mode history-charge-mode-unknown' }).children.join('')).toBe('模式未确认')
  await detail()
  const panel = tree!.root.findByProps({ className: 'history-detail-overlay' })
  expect(shown()).toContain('模式未确认')
  expect(panel.findByProps({ ariaLabel: '电池充入 8 kWh' })).toBeDefined()
  expect(panel.findByProps({ ariaLabel: '输入电量（模式未确认） 10 kWh' })).toBeDefined()
  expect(panel.findByProps({ ariaLabel: '充电费用 0 EUR' })).toBeDefined()
  expect(panel.findAllByProps({ ariaLabel: 'AC输入效率 本次未取得记录' }).filter(node => node.type === 'view')).toHaveLength(0)
  await expectDataNotes('模式未确认')
  await click('功率')
  expect(panel.findAllByProps({ className: 'section-title' }).map(node => node.children.join(''))).toContain('电压与电流')
})
it.each(['dc', 'unknown'])('shows only identity- and time-qualified voltage/current samples for %s mode without granting AC efficiency', async mode => {
  const variant = { ...charge, source: 'teslamate_archive', charge_type: mode === 'dc' ? 'dc' : undefined,
    energy_contract: null, charge_energy_added: 8,
    charge_details: [
      { date: start, charger_details: { charger_voltage: 230, charger_actual_current: 0 } },
      { date: end, charger_details: { charger_voltage: 240, charger_actual_current: 16 } },
      { date: start, source: 'other', charger_details: { charger_voltage: 999, charger_actual_current: 999 } },
      { date: '2026-10-14T01:00:00Z', charger_details: { charger_voltage: 999, charger_actual_current: 999 } },
    ] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge: variant })
    return response({ charges: [variant], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount(); await detail(); await click('功率')
  const panel = tree!.root.findByProps({ className: 'history-detail-overlay' })
  expect(panel.findByProps({ ariaLabel: '样本平均电压 235 V' })).toBeDefined()
  expect(panel.findByProps({ ariaLabel: '样本平均电流 8 A' })).toBeDefined()
  expect(panel.findAllByProps({ ariaLabel: 'AC输入效率 本次未取得记录' }).filter(node => node.type === 'view')).toHaveLength(0)
  expect(shown()).not.toContain('999')
  await expectDataNotes('电压 2 点、电流 2 点')
})

it('treats a malformed conflict marker in the reopened offline cache as unknown mode', async () => {
  await mount()
  await act(async () => { platform.hide() })
  const { historyCacheKey } = await import('../../services/history_cache')
  const cached = platform.values.get(historyCacheKey('charges', 'owner', 'uid7', origin)) as { items: Record<string, unknown>[] }
  expect(cached.items).toHaveLength(1)
  cached.items[0].chargeModeConflict = 'true'
  offline = true
  await act(async () => { platform.show() }); await flush()
  expect(tree!.root.findAllByProps({ className: 'history-charge-mode' })).toHaveLength(0)
  await detail()
  const panel = tree!.root.findByProps({ className: 'history-detail-overlay' })
  expect(shown()).toContain('模式未确认')
  expect(panel.findByProps({ ariaLabel: '输入电量（模式未确认） 10 kWh' })).toBeDefined()
  expect(panel.findByProps({ ariaLabel: '充电费用 0 EUR' })).toBeDefined()
  expect(panel.findAllByProps({ ariaLabel: 'AC输入效率 本次未取得记录' }).filter(node => node.type === 'view')).toHaveLength(0)
})
it('preserves qualified zero battery input as zero percent efficiency', async () => {
  const altered = { ...charge, energy_contract: { ...charge.energy_contract, battery_input: metric(0, 'battery_input') } }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] }) : url.endsWith('/current') ? response({ charge: null }) : url.endsWith('/charges/1') ? response({ charge: altered }) : response({ charges: [altered], meta: { page: 1, show: 20, total_pages: 1 } }))
  await mount(); await click('显示短充'); await detail()
  expect(tree!.root.findByProps({ className: 'history-detail-overlay' }).findByProps({ ariaLabel: '电池充入 0 kWh' })).toBeDefined()
  expect(tree!.root.findByProps({ ariaLabel: 'AC输入效率 0%' })).toBeDefined()
})
it.each([{ change: 'power', resumeOffline: false }, { change: 'window', resumeOffline: true }, { change: 'weak', resumeOffline: false }, { change: 'cost', resumeOffline: false }])('reconciles $change cached charge evidence and invalidates only superseded summary/samples (offline=$resumeOffline)', async ({ change, resumeOffline }) => {
  await mount(); await detail(); await click('功率')
  expect(tree!.root.findByProps({ className: 'detail-tab-panel detail-tab-panel-power' }).findByProps({ ariaLabel: '样本平均功率 5 kW' })).toBeDefined()
  await act(async () => { platform.hide() })
  const updated = { ...charge, charge_details: undefined,
    ...(change === 'power' ? { charger_power: 225 } : change === 'window' ? { end_date: '2026-10-14T01:00:00Z' } : change === 'weak' ? { energy_contract: undefined, charger_power: undefined } : { cost: 42 }) }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7', name: '合成车辆' }] })
    return response({ charges: [updated], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  const { matelinkApi } = await import('../../services/api')
  const { analysisApi } = await import('../../services/analysis_api')
  const { historyCacheKey, readHistoryCache, writeHistoryCache } = await import('../../services/history_cache')
  const { mergeHistoryByKey, historyRowKey } = await import('../../domain/history')
  const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
  const key = historyCacheKey('charges', 'owner', 'uid7', origin)
  const result = await analysisApi.getHistory((await matelinkApi.getCars())[0], 'charges')
  expect(writeHistoryCache(storage, key, mergeHistoryByKey(readHistoryCache<import('../../services/types').Charge>(storage, key), result.items, historyRowKey).items)).toBe(true)
  if (resumeOffline) platform.request.mockRejectedValue(new Error('synthetic resume offline'))
  await act(async () => { platform.show() }); await flush()
  const panel = tree!.root.findByProps({ className: 'history-detail-overlay' })
  if (change === 'power') expect(panel.findByProps({ ariaLabel: '报告功率 225 kW' })).toBeDefined()
  const powerPanel = panel.findByProps({ className: 'detail-tab-panel detail-tab-panel-power' })
  if (change === 'power' || change === 'window') expect(powerPanel.findByProps({ ariaLabel: '样本平均功率 未取得详情' })).toBeDefined()
  else {
    expect(powerPanel.findByProps({ ariaLabel: '样本平均功率 5 kW' })).toBeDefined()
    await click('电量')
    expect(panel.findByProps({ ariaLabel: '电池充入 8 kWh' })).toBeDefined()
  }
  if (change === 'cost') expect(panel.findByProps({ ariaLabel: '充电费用 42 EUR' })).toBeDefined()
})
it('shows only the chosen charge detail panel after each tab click', async () => {
  await mount(); await detail()
  const panel = tree!.root.findByProps({ className: 'history-detail-overlay' })
  const assertActive = (key: string, title: string) => {
    const panels = panel.findAllByType('view').filter(node => String(node.props.className ?? '').split(' ').includes('detail-tab-panel'))
    expect(panels).toHaveLength(1)
    const visible = panels.filter(node => !String(node.props.className).split(' ').includes('is-panel-hidden'))
    expect(visible).toHaveLength(1)
    expect(visible[0].props.className).toContain(`detail-tab-panel-${key}`)
    expect(visible[0].findAllByType('text').some(node => node.children.join('') === title)).toBe(true)
  }
  assertActive('battery', '电量')
  for (const [label, key, title] of [['功率', 'power', '功率'], ['曲线', 'curves', '充电电量变化'], ['电量', 'battery', '电量']]) {
    const tab = panel.findAllByType('button').find(node => node.children.join('') === label)
    expect(tab).toBeDefined()
    await act(async () => { tab!.props.onClick() })
    assertActive(key, title)
  }
})
it('remounts the active charge panels and all eight canvases without resetting the shared raw cursor', async () => {
  const measured = { ...charge, charge_details: [
    charge.charge_details[0],
    { date: '2026-10-14T00:01:00Z', ac_input_current: 0, sample_provenance: { field: 'ChargeAmps', unit: 'A', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    { date: '2026-10-14T00:02:00Z', pack_voltage: 398, sample_provenance: { field: 'PackVoltage', unit: 'V', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    { date: '2026-10-14T00:03:00Z', pack_current: -12, sample_provenance: { field: 'PackCurrent', unit: 'A', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    charge.charge_details[1],
  ] }
  const previous = platform.request.getMockImplementation()!
  platform.request.mockImplementation((options: { url: string }) => options.url.endsWith('/charges/1') ? Promise.resolve(response({ charge: measured })) : previous(options))
  await mount(); await detail()
  const battery = tree!.root.findByProps({ className: 'detail-tab-panel detail-tab-panel-battery' })
  expect(tree!.root.findAllByType('canvas' as React.ElementType)).toHaveLength(0)
  await click('功率')
  expect(tree!.root.findAllByProps({ className: 'detail-tab-panel detail-tab-panel-battery' })).toHaveLength(0)
  await click('曲线')
  const firstPanel = tree!.root.findByProps({ className: 'detail-tab-panel detail-tab-panel-curves' })
  const firstCanvases = tree!.root.findAllByType('canvas' as React.ElementType)
  expect(firstCanvases).toHaveLength(8)
  const soc = () => tree!.root.findAllByProps({ id: 'charge-detail-soc' }).find(node => node.props.points)!
  const points = soc().props.points
  expect(points[1].acInputCurrentA).toBe(0)
  expect(points[3].packCurrentA).toBe(-12)
  await act(async () => { soc().props.onSelect(4) })
  expect(soc().props.selected).toBe(4)
  await click('功率')
  expect(tree!.root.findAllByType('canvas' as React.ElementType)).toHaveLength(0)
  expect(tree!.root.findAllByProps({ className: 'detail-tab-panel detail-tab-panel-curves' })).toHaveLength(0)
  await click('电量')
  expect(tree!.root.findByProps({ className: 'detail-tab-panel detail-tab-panel-battery' })).not.toBe(battery)
  await click('曲线')
  expect(tree!.root.findByProps({ className: 'detail-tab-panel detail-tab-panel-curves' })).not.toBe(firstPanel)
  const canvases = tree!.root.findAllByType('canvas' as React.ElementType)
  expect(canvases).toHaveLength(8)
  canvases.forEach((canvas, index) => expect(canvas).not.toBe(firstCanvases[index]))
  expect(soc().props.points).toBe(points)
  expect(soc().props.selected).toBe(4)
  expect(platform.request.mock.calls.filter(([request]) => request.url.endsWith('/charges/1'))).toHaveLength(1)
})
it('renders actual parsed charge detail in App section order, real sample extrema/zero and inline five curves', async () => {
  await mount(); await detail()
  const activeTitles = () => {
    return tree!.root.findByProps({ className: 'history-detail-overlay' }).findAllByProps({ className: 'section-title' }).map(node => node.children.join(''))
  }
  expect(activeTitles()).toEqual(['位置与费用', '电量', '电池'])
  for (const label of ['AC输入效率 80%', '起始SOC 20%', '结束SOC 80%']) expect(tree!.root.findAllByProps({ ariaLabel: label }), label).toHaveLength(1)
  await click('功率')
  expect(activeTitles()).toEqual(['位置与费用', '功率', '电压与电流', '温度'])
  for (const label of ['样本最高功率 10 kW', '样本最低功率 0 kW', '样本平均功率 5 kW', '样本平均电压 235 V', '样本平均电流 8 A', '样本平均温度 21 °C']) expect(tree!.root.findByProps({ className: 'detail-tab-panel detail-tab-panel-power' }).findAllByProps({ ariaLabel: label }), label).toHaveLength(1)
  await expectDataNotes('功率 2 点、电压 2 点、电流 2 点、温度 2 点')
  await click('曲线')
  expect(activeTitles()).toEqual(['位置与费用', '充电电量变化', '充电功率', '充电电压', '充电电流', '环境温度'])
  // App parity: the five curves are inline in the detail; there is no
  // jump-to-analysis entry anymore.
  expect(tree!.root.findAllByType('button').some(node => node.children.join('') === '查看SOC、功率、电压、电流、温度曲线')).toBe(false)
  expect(platform.navigateTo.mock.calls.some(([arg]) => String((arg as { url?: string })?.url ?? '').includes('chargeCurves'))).toBe(false)
  for (const id of ['charge-detail-soc', 'charge-detail-power', 'charge-detail-voltage', 'charge-detail-current', 'charge-detail-temperature']) expect(tree!.root.findByProps({ id }), id).toBeDefined()
  expect(platform.request.mock.calls.filter(([request]) => request.url.endsWith('/charges/1'))).toHaveLength(1)
  const serialized = JSON.stringify([...platform.values.values()])
  expect(serialized).not.toContain('charge_details'); expect(serialized).not.toContain('charger_voltage')
})
it('saves and restores a local charge cost without fetching or modifying remote history', async () => {
  await mount(); await detail()
  const requestCount = platform.request.mock.calls.length
  platform.showModal.mockResolvedValueOnce({ confirm: true, content: '15.75' })
  await click('编辑本机费用')
  expect(tree!.root.findByProps({ ariaLabel: '充电详情' }).findByProps({ ariaLabel: '充电费用 15.75 EUR' })).toBeDefined()
  await expectDataNotes('费用来源：本机手动设置')
  platform.showModal.mockResolvedValueOnce({ confirm: false, cancel: true })
  await click('使用原始记录')
  expect(tree!.root.findByProps({ ariaLabel: '充电详情' }).findByProps({ ariaLabel: '充电费用 15.75 EUR' })).toBeDefined()
  platform.showModal.mockResolvedValueOnce({ confirm: true })
  await click('使用原始记录')
  expect(tree!.root.findByProps({ ariaLabel: '充电详情' }).findByProps({ ariaLabel: '充电费用 0 EUR' })).toBeDefined()
  expect(platform.request).toHaveBeenCalledTimes(requestCount)
})

it('drops a delayed manual cost confirmation after the active account has changed', async () => {
  await mount(); await detail()
  let finish!: (result: { confirm: boolean; content: string }) => void
  platform.showModal.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await click('编辑本机费用')
  platform.values.set('matelink.wechat.session.v1', session('other'))
  await act(async () => finish({ confirm: true, content: '30' }))
  expect([...platform.values.keys()].some(key => key.startsWith('matelink.charge-cost.'))).toBe(false)
})

it('keeps the original timeline when the same charge identity returns a different time window', async () => {
  await mount()
  const original = platform.request.getMockImplementation()!
  platform.request.mockImplementation(async (options: { url: string }) => options.url.endsWith('/charges/1')
    ? response({ charge: { ...charge, end_date: '2026-10-14T00:30:00.000000001Z' } }) : original(options))
  await detail()
  await expectDataNotes('充电详情时间与列表不一致')
  expect(tree!.root.findAllByProps({ id: 'charge-detail-power' })).toHaveLength(0)
})

it('shows an App-style short address, marked default-price estimate and only returned-day cell data', async () => {
  const legacy = { ...charge, source: 'teslamate_archive', cost: null, currency_code: null, charge_type: null, energy_contract: null,
    charge_energy_added: 24.0175, address: '合成路, Test District, Test City', latitude: null, longitude: null, charge_details: [] }
  Reflect.deleteProperty(legacy, 'currency_code')
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge: legacy })
    return response({ charges: [legacy], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount()
  const row = tree!.root.findByProps({ className: 'history-record' })
  expect(row.findByProps({ className: 'history-charge-location' }).findAllByType('text')[0].children.join('')).toBe('合成路')
  expect(row.findByProps({ ariaLabel: '充电费用 ≈¥27.38' })).toBeDefined()
  expect(row.findByProps({ ariaLabel: '充电量 24.0 kWh' })).toBeDefined()
  const summary = tree!.root.findByProps({ className: 'card history-interval' })
  expect(summary.findByProps({ ariaLabel: '费用 ≈27.38 CNY' })).toBeDefined()
  expect(summary.findByProps({ ariaLabel: '单次均价 ≈27.38 CNY' })).toBeDefined()
  expect(shown()).toContain('App 默认 ¥1.14/kWh')
  const chart = tree!.root.findByProps({ className: 'card charge-month-chart' })
  const cells = chart.findAllByType('button').filter(node => node.props.className?.includes('charge-activity-cell'))
  expect(cells.filter(node => node.props.ariaLabel.includes('已知 1 / 1 条'))).toHaveLength(1)
  expect(cells.find(node => node.props.ariaLabel.includes('已知 1 / 1 条'))!.props.ariaLabel).toContain('24.02 kWh')
  await act(async () => cells.find(node => node.props.ariaLabel.includes('已知 1 / 1 条'))!.props.onClick())
  expect(chart.findByProps({ className: 'charge-activity-selection' }).children.join('')).toContain('24.02 kWh')
  await detail()
  const panel = tree!.root.findByProps({ className: 'history-detail-overlay' })
  expect(panel.findByProps({ ariaLabel: '充电费用 ≈¥27.38' })).toBeDefined()
  await expectDataNotes('费用来源：按 App 默认 ¥1.14/kWh 与合格电池充入量估算')
  expect(panel.findAllByType('map' as React.ElementType)).toHaveLength(0)
  expect(panel.findAllByProps({ className: 'section-title' }).map(node => node.children.join(''))).not.toContain('电压与电流')
})
it('does not estimate a charge when its currency is explicitly unknown', async () => {
  const unknownCurrency = { ...charge, source: 'teslamate_archive', cost: null, currency_code: null, energy_contract: null, charge_energy_added: 10 }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars')
    ? response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] }) : url.endsWith('/current') ? response({ charge: null })
      : response({ charges: [unknownCurrency], meta: { page: 1, show: 20, total_pages: 1 } }))
  await mount()
  expect(tree!.root.findByProps({ className: 'history-record' }).findByProps({ ariaLabel: '充电费用 暂无数据' })).toBeDefined()
})
it('shows a map only for a valid online detail coordinate', async () => {
  const at = { ...charge, latitude: 31.2, longitude: 121.5 }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge: at })
    return response({ charges: [at], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount(); await detail()
  const map = tree!.root.findByType('map' as React.ElementType)
  expect(map.props.latitude).not.toBe(31.2)
  expect(map.props.longitude).not.toBe(121.5)
  const containsOriginalCoordinate = (value: unknown): boolean => {
    if (typeof value === 'number') return value === 31.2 || value === 121.5
    if (typeof value === 'string') {
      if (value.trim() === '31.2' || value.trim() === '121.5') return true
      if (value.startsWith('{') || value.startsWith('[')) {
        try { return containsOriginalCoordinate(JSON.parse(value)) } catch { return false }
      }
      return false
    }
    return value != null && typeof value === 'object' && Object.values(value).some(containsOriginalCoordinate)
  }
  expect([...platform.values.values()].some(containsOriginalCoordinate)).toBe(false)
})
it.each(['pending', 'failed'] as const)('uses the same online list location while detail is %s without caching coordinates', async state => {
  const at = { ...charge, address: '合成商场充电站', latitude: 31.2, longitude: 121.5 }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) {
      if (state === 'pending') return new Promise(() => {})
      throw new Error('synthetic detail unavailable')
    }
    return response({ charges: [at], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount(); await detail()
  const { mapCoordinate } = await import('../../domain/map_coordinate')
  const map = tree!.root.findByType('map' as React.ElementType)
  expect(map.props).toMatchObject(mapCoordinate(at.latitude, at.longitude)!)
  expect(shown()).toContain('合成商场充电站')
  const cached = platform.values.get(historyCacheKey('charges', 'owner', 'uid7', origin))
  expect(JSON.stringify(cached)).not.toContain('31.2')
  expect(JSON.stringify(cached)).not.toContain('121.5')
})

it('recovers the authoritative detail map after the pending list map failed', async () => {
  const at = { ...charge, latitude: 31.2, longitude: 121.5 }
  const updated = { ...charge, latitude: 31.3, longitude: 121.6 }
  let resolveDetail!: (value: unknown) => void
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return new Promise(resolve => { resolveDetail = resolve })
    return response({ charges: [at], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount(); await detail()
  const oldError = tree!.root.findByType('map' as React.ElementType).props.onError
  await act(async () => { oldError() })
  expect(tree!.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
  await act(async () => { resolveDetail(response({ charge: updated })) }); await flush()
  const { mapCoordinate } = await import('../../domain/map_coordinate')
  expect(tree!.root.findByType('map' as React.ElementType).props).toMatchObject(mapCoordinate(updated.latitude, updated.longitude)!)
  await act(async () => { oldError() })
  expect(tree!.root.findAllByType('map' as React.ElementType)).toHaveLength(1)
})

it('retains the exact charge location in memory when a matching detail omits both coordinate fields', async () => {
  const matching = { ...charge, source_instance_id: 'collector-one', source_vehicle_id: 'vehicle-seven' }
  const at = { ...matching, latitude: 31.2, longitude: 121.5 }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge: matching })
    return response({ charges: [at], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount(); await detail()
  const { mapCoordinate } = await import('../../domain/map_coordinate')
  expect(tree!.root.findByType('map' as React.ElementType).props).toMatchObject(mapCoordinate(at.latitude, at.longitude)!)
  expect(shown()).toContain('上次已知位置')
  expect(JSON.stringify(platform.values.get(historyCacheKey('charges', 'owner', 'uid7', origin)))).not.toContain('121.5')
})

it.each(['unknown-instance', 'partial', 'cleared', 'invalid', 'foreign', 'instance', 'window', 'malformed', 'unavailable'] as const)('does not reuse list coordinates after a %s detail response', async state => {
  const matching = state === 'unknown-instance' ? charge : { ...charge, source_instance_id: 'collector-one', source_vehicle_id: 'vehicle-seven' }
  const at = { ...matching, latitude: 31.2, longitude: 121.5 }
  const detailRow = state === 'unknown-instance' ? charge : state === 'partial' ? { ...matching, latitude: 31.2 }
    : state === 'cleared' ? { ...matching, latitude: null, longitude: null }
    : state === 'invalid' ? { ...matching, latitude: 999, longitude: 121.5 }
    : state === 'foreign' ? { ...at, session_id: 'different-charge' }
    : state === 'instance' ? { ...matching, source_instance_id: 'collector-other' }
    : state === 'window' ? { ...at, end_date: '2026-10-14T01:00:00Z' }
    : state === 'malformed' ? { ...at, charge_id: 999 } : null
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge: detailRow })
    return response({ charges: [at], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount(); await detail()
  expect(tree!.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
})

it('ignores an old map failure after closing and reopening the same charge', async () => {
  const at = { ...charge, latitude: 31.2, longitude: 121.5 }
  const original = platform.request.getMockImplementation()!
  platform.request.mockImplementation(async (options: { url: string }) => options.url.endsWith('/charges/1')
    ? response({ charge: at }) : original(options))
  await mount(); await detail()
  const oldError = tree!.root.findByType('map' as React.ElementType).props.onError
  await act(async () => { tree!.root.findByProps({ className: 'history-record-back detail-back' }).props.onClick({ stopPropagation() {} }) })
  await detail()
  await act(async () => { oldError() })
  expect(tree!.root.findAllByType('map' as React.ElementType)).toHaveLength(1)
  const currentError = tree!.root.findByType('map' as React.ElementType).props.onError
  await act(async () => { currentError() })
  expect(tree!.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
  expect(shown()).toContain('地图暂时无法载入')
})

it.each(['owner', 'vehicle'] as const)('does not let an old map error affect a new %s using the same public charge id', async change => {
  const at = { ...charge, latitude: 31.2, longitude: 121.5 }
  const replacement = { ...charge, session_id: 'replacement-charge', latitude: 31.3, longitude: 121.6 }
  let replaced = false
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }, { car_id: 8, vehicle_uid: 'uid8' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge: replaced ? replacement : at })
    return response({ charges: [replaced ? replacement : at], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount(); await detail()
  const oldError = tree!.root.findByType('map' as React.ElementType).props.onError
  replaced = true
  if (change === 'vehicle') {
    platform.values.set(`${historyCacheKey('charges', 'owner', 'uid8', origin)}.query`, { startDate: '', endDate: '', minDistanceKm: 0 })
    await act(async () => { tree!.root.findByProps({ className: 'history-record-back detail-back' }).props.onClick({ stopPropagation() {} }) })
    await act(async () => { tree!.root.findAllByType('picker' as React.ElementType)[0].props.onChange({ detail: { value: 1 } }) }); await flush()
  } else {
    await act(async () => { platform.hide() })
    platform.values.set('matelink.wechat.session.v1', session('other'))
    platform.values.set(`${historyCacheKey('charges', 'other', 'uid7', origin)}.query`, { startDate: '', endDate: '', minDistanceKm: 0 })
    await act(async () => { platform.show() }); await flush()
  }
  await detail()
  await act(async () => { oldError() })
  const { mapCoordinate } = await import('../../domain/map_coordinate')
  expect(tree!.root.findByType('map' as React.ElementType).props).toMatchObject(mapCoordinate(replacement.latitude, replacement.longitude)!)
})

it('does not keep a map when the session changes to another API origin', async () => {
  const at = { ...charge, latitude: 31.2, longitude: 121.5 }
  const original = platform.request.getMockImplementation()!
  platform.request.mockImplementation(async (options: { url: string }) => options.url.endsWith('/charges/1')
    ? response({ charge: at }) : original(options))
  await mount(); await detail()
  const oldError = tree!.root.findByType('map' as React.ElementType).props.onError
  await act(async () => { platform.hide() })
  platform.values.set('matelink.wechat.session.v1', { ...session('owner'), apiOrigin: 'https://other-api.example.test' })
  await act(async () => { platform.show() }); await flush()
  await act(async () => { oldError() })
  expect(tree!.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
})

it('keeps a missing CNY bill estimate separate from an actual foreign-currency zero in the summary', async () => {
  const legacy = { ...charge, charge_id: 1, session_id: 'legacy-1', source: 'teslamate_archive', cost: null, currency_code: null,
    energy_contract: null, charge_energy_added: 24.0175, charge_details: [] }
  Reflect.deleteProperty(legacy, 'currency_code')
  const free = { ...charge, charge_id: 2, session_id: 'paid-2', cost: 0, currency_code: 'EUR' }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    return response({ charges: [legacy, free], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount()
  const summary = tree!.root.findByProps({ className: 'card history-interval' })
  const summaryText = summary.findAllByType('text').map(node => node.children.join('')).join('\n')
  expect(summaryText).toContain('费用')
  expect(summaryText).not.toContain('实际/手填费用覆盖')
  expect(summary.findByProps({ ariaLabel: '费用 暂无数据' })).toBeDefined()
  const { historyCacheKey, readHistoryCache } = await import('../../services/history_cache')
  const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
  const raw = readHistoryCache<{ cost: number | null }>(storage, historyCacheKey('charges', 'owner', 'uid7', origin))
  expect(raw.find(row => row.cost === null)).toBeDefined()
  expect(raw.find(row => row.cost === 0)).toBeDefined()
})
it.each([
  { currency: 'CNY', defaultPrice: 0, card: '充电费用 ≈¥0.00', chart: '≈¥0.00', source: '已保存默认电价 ¥0/kWh' },
  { currency: 'EUR', defaultPrice: 2, card: '充电费用 ≈20.00 EUR', chart: '≈20.00 EUR', source: '已保存默认电价 2 EUR/kWh' },
])('uses scoped saved $currency default price $defaultPrice before the App fallback, without using TOU rates', async ({ currency, defaultPrice, card, source }) => {
  const { tariffKey } = await import('../../domain/tariff')
  platform.values.set(tariffKey('owner', origin), { currency, defaultPrice, enabled: true, peak: 9, flat: 8, valley: 7, timeZone: 'Asia/Shanghai' })
  const legacy = { ...charge, source: 'teslamate_archive', cost: null, currency_code: null, energy_contract: null, charge_energy_added: 10, charge_details: [] }
  Reflect.deleteProperty(legacy, 'currency_code')
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge: legacy })
    return response({ charges: [legacy], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount()
  const row = tree!.root.findByProps({ className: 'history-record' })
  expect(row.findByProps({ ariaLabel: card })).toBeDefined()
  expect(shown()).toContain(source)
  const cell = tree!.root.findAllByType('button').find(node => node.props.className?.includes('charge-activity-cell') && node.props.ariaLabel.includes('已知 1 / 1 条'))!
  expect(cell.props.ariaLabel).toContain('10.00 kWh')
  expect(tree!.root.findAllByProps({ className: 'charge-chart-tabs' })).toHaveLength(0)
  await detail()
  await expectDataNotes(`费用来源：按 ${source} 与合格电池充入量估算`)
  const { historyCacheKey, readHistoryCache } = await import('../../services/history_cache')
  const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
  expect(readHistoryCache<{ cost: number | null }>(storage, historyCacheKey('charges', 'owner', 'uid7', origin))[0].cost).toBeNull()
})
it('does not adopt a default price saved by another account or origin', async () => {
  const { tariffKey } = await import('../../domain/tariff')
  const wrong = { currency: 'EUR', defaultPrice: 9, enabled: false, peak: 8, flat: 7, valley: 6 }
  platform.values.set(tariffKey('other', origin), wrong)
  platform.values.set(tariffKey('owner', 'https://elsewhere.example.test'), wrong)
  const legacy = { ...charge, source: 'teslamate_archive', cost: null, currency_code: null, energy_contract: null, charge_energy_added: 10, charge_details: [] }
  Reflect.deleteProperty(legacy, 'currency_code')
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    return response({ charges: [legacy], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount()
  expect(tree!.root.findByProps({ className: 'history-record' }).findByProps({ ariaLabel: '充电费用 ≈¥11.40' })).toBeDefined()
  expect(shown()).toContain('App 默认 ¥1.14/kWh')
})
it('shows TeslaMate unfilled raw zero as an estimate until the owner explicitly saves manual zero', async () => {
  const legacy = { ...charge, source: 'teslamate_archive', cost: 0, currency_code: 'CNY', energy_contract: null,
    charge_energy_added: 10, charge_details: [] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge: legacy })
    return response({ charges: [legacy], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount()
  expect(tree!.root.findByProps({ className: 'history-record' }).findByProps({ ariaLabel: '充电费用 ≈¥11.40' })).toBeDefined()
  expect(shown()).toContain('App 默认 ¥1.14/kWh')
  await detail()
  await expectDataNotes('费用来源：按 App 默认 ¥1.14/kWh 与合格电池充入量估算')
  expect(tree!.root.findAllByType('button').some(node => node.children.join('') === '编辑本机费用')).toBe(true)
  expect(shown()).not.toContain('本机手动设置')
})

it('shows separately timed battery pack and AC input current observations with independent curves', async () => {
  const measured = { ...charge, charge_details: [
    { date: start, ac_input_current: 0, sample_provenance: { field: 'ChargeAmps', unit: 'A', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    { date: '2026-10-14T00:10:00Z', pack_voltage: 398, sample_provenance: { field: 'PackVoltage', unit: 'V', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    { date: '2026-10-14T00:20:00Z', pack_current: -12, sample_provenance: { field: 'PackCurrent', unit: 'A', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    { date: end, source: 'other', ac_input_current: 999, pack_voltage: 999, pack_current: 999, sample_provenance: { field: 'PackCurrent', unit: 'A', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
  ] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge: measured })
    return response({ charges: [measured], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount(); await detail(); await click('功率')
  const panel = tree!.root.findByProps({ className: 'history-detail-overlay' })
  expect(panel.findByProps({ ariaLabel: 'AC输入电流均值 0 A' })).toBeDefined()
  expect(panel.findByProps({ ariaLabel: '电池包电压均值 398 V' })).toBeDefined()
  expect(panel.findByProps({ ariaLabel: '电池包电流均值 -12 A' })).toBeDefined()
  expect(shown()).not.toContain('999')
  await click('曲线')
  expect(shown()).toContain('AC输入电流')
  expect(shown()).toContain('电池包电压')
  expect(shown()).toContain('电池包电流')
  await expectDataNotes('部分采样存在来源或数值冲突，已排除并断开曲线。')
})


it.each(['unknown', 'dc', 'conflict'] as const)('does not label an unconfirmed %s session as AC input current', async mode => {
  const measured = { ...charge, charge_type: mode === 'dc' ? 'dc' : undefined, energy_contract: undefined,
    charge_mode_conflict: mode === 'conflict' ? true : undefined, charge_details: [
      { date: start, ac_input_current: 3, sample_provenance: { field: 'ChargeAmps', unit: 'A', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
      { date: end, pack_current: -2, sample_provenance: { field: 'PackCurrent', unit: 'A', source: 'telemetry_mqtt', time_basis: 'collector_received_at' } },
    ] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge: measured })
    return response({ charges: [measured], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount(); await detail(); await click('功率')
  expect(shown()).not.toContain('AC输入电流')
  expect(shown()).toContain('电池包电流均值')
  await click('曲线')
  expect(shown()).not.toContain('AC输入电流')
  expect(shown()).toContain('电池包电流')
})


it('identifies missing input energy and temperature without inventing values', async () => {
  const missing = { ...charge, charge_type: undefined, energy_contract: undefined, outside_temp_avg: null, charge_details: [] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge: missing })
    return response({ charges: [missing], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount(); await detail()
  expect(tree!.root.findByProps({ ariaLabel: '输入电量（历史报告） 本次未取得记录' })).toBeDefined()
  await click('功率')
  expect(tree!.root.findByProps({ ariaLabel: '样本平均温度 本次未取得采样' })).toBeDefined()
  for (const label of ['报告环境温度', '样本平均温度', '样本最高温度', '样本最低温度']) {
    const field = tree!.root.findByProps({ ariaLabel: `${label} 本次未取得采样` })
    expect(field.findByProps({ className: 'metric-value' }).children.join('')).toBe('—')
  }
  await expectDataNotes('本次详情没有返回有效环境温度采样')
})

it('distinguishes detail request failure from an empty successful sample response', async () => {
  const missing = { ...charge, charge_type: undefined, energy_contract: undefined, charge_energy_used: null }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) throw Error('offline')
    return response({ charges: [missing], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount(); await detail(); await click('功率')
  expect(tree!.root.findByProps({ ariaLabel: '样本平均温度 详情读取失败' })).toBeDefined()
  await click('电量')
  await expectDataNotes('详情读取失败')
})


it('keeps a real zero temperature visible rather than showing the missing marker', async () => {
  const zero = { ...charge, outside_temp_avg: 0, charge_details: [] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'uid7' }] })
    if (url.endsWith('/current')) return response({ charge: null })
    if (url.endsWith('/charges/1')) return response({ charge: zero })
    return response({ charges: [zero], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount(); await detail(); await click('功率')
  expect(tree!.root.findByProps({ ariaLabel: '报告环境温度 0 °C' })).toBeDefined()
})
