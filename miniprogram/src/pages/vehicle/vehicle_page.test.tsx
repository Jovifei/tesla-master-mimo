import React from 'react'
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { diagnosticSteps } from '../../domain/diagnostic'
import type { ReadinessItem, TelemetryPairing } from '../../services/types'

const fixture = JSON.parse(readFileSync(resolve(process.cwd(), '../fixtures/safety-stage-v1.json'), 'utf8')) as {
  readiness_cases: Array<{ id: string; scope: { account: string; origin: string; vehicle_uid: string }; rawStatus: Record<string, unknown> | null;
    readiness: { items: ReadinessItem[] }; pairing: TelemetryPairing | null; expected: { receive: string; qualification: string; history: string } }>
}

const platform = vi.hoisted(() => ({ request: vi.fn(), login: vi.fn(), values: new Map<string, unknown>(), quota: false,
  socRenders: [] as boolean[], menuTop: null as number | null, menuLeft: null as number | null, menuBottom: 80,
  deferNextTick: false, nextTicks: [] as (() => void)[],
  navigateTo: vi.fn(), switchTab: vi.fn(), showModal: vi.fn(), pageScrollTo: vi.fn(() => Promise.resolve()), clearAsset: vi.fn(), canvasDraw: vi.fn(),
  show: (() => {}) as () => void, hide: (() => {}) as () => void, unload: (() => {}) as () => void,
  scroll: ((_event: { scrollTop: number }) => {}) as (event: { scrollTop: number }) => void }))
vi.mock('@tarojs/components', () => ({ View: 'view', Text: 'text', Button: 'button', Picker: 'picker', Image: 'image', Map: 'map', ScrollView: 'scroll-view', Input: 'input', Slider: 'slider', Canvas: 'canvas' }))
vi.mock('@tarojs/taro', () => ({ default: {
  request: platform.request, login: platform.login, getStorageSync: (key: string) => platform.values.get(key),
  setStorageSync: (key: string, value: unknown) => { if (platform.quota) throw Error('fixture quota'); platform.values.set(key, value) },
  removeStorageSync: (key: string) => platform.values.delete(key),
  getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }),
  navigateTo: platform.navigateTo, switchTab: platform.switchTab, showModal: platform.showModal, pageScrollTo: platform.pageScrollTo,
  nextTick: (callback: () => void) => { if (platform.deferNextTick) platform.nextTicks.push(callback); else callback() },
  getCurrentInstance: () => ({ page: { selectComponent: () => ({ clearAsset: platform.clearAsset }) } }),
  getMenuButtonBoundingClientRect: () => ({ top: platform.menuTop, left: platform.menuLeft, bottom: platform.menuBottom }),
  createSelectorQuery: () => { const context = { clearRect() {}, scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke: platform.canvasDraw, arc() {}, fill() {}, fillText() {}, setLineDash() {} }
    const query = { select: () => query, fields: (_options: unknown, callback: (result: unknown) => void) => { callback({ width: 280, height: 140, node: { getContext: () => context } }); return query },
      boundingClientRect: (callback: (size: { left: number; width: number; height: number }) => void) => { callback({ left: 0, width: 280, height: 140 }); return query }, exec: () => {} }; return query },
  getWindowInfo: () => ({ pixelRatio: 2 }),
  createCanvasContext: () => ({ clearRect() {}, setStrokeStyle() {}, setLineWidth() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, setFillStyle() {}, arc() {}, fill() {}, draw: platform.canvasDraw }),
}, useDidShow: (fn: () => void) => { platform.show = fn }, useDidHide: (fn: () => void) => { platform.hide = fn },
useUnload: (fn: () => void) => { platform.unload = fn }, usePageScroll: (fn: (event: { scrollTop: number }) => void) => { platform.scroll = fn } }))

vi.mock('../../components/dashboard/DailySocTrend', async importOriginal => {
  const original = await importOriginal<typeof import('../../components/dashboard/DailySocTrend')>()
  return { ...original, default: (props: React.ComponentProps<typeof original.default>) => { platform.socRenders.push(props.loading); return React.createElement(original.default, props) } }
})

let renderer: ReactTestRenderer | null = null
const cars = [{ car_id: 7, vehicle_uid: 'uid7', name: 'Car A' }, { car_id: 8, vehicle_uid: 'uid8', name: 'Car B' }]
const respond = (data: unknown) => ({ statusCode: 200, data: { data }, header: {} })
const nearbyResponse = (sites: unknown[]) => respond({ sites, meta: { source: 'fleet_api' } })
const session = (userId: string) => ({ apiOrigin: process.env.TARO_APP_API_BASE_URL, accessToken: `fixture-${userId}`, refreshToken: null, expiresAt: null, userId, linkRequired: false })
const report = (power: number) => ({ status: { state: 'online', battery_details: { battery_level: 0, rated_battery_range: 0 },
  odometer: 0, car_geodata: { latitude: 0, longitude: 0 }, car_status: { locked: false },
  climate_details: { is_climate_on: false }, driving_details: { speed: 0, power }, charging_details: { charger_power: 0 } } })
const socResponse = (carId: number, days: 7 | 30, soc: number | null) => {
  const end = Date.now(), hour = Math.floor(end / 3600000) * 3600000
  return respond({ car_id: carId, samples: soc == null ? [] : [{ observed_at: new Date(hour).toISOString(), soc_percent: soc, source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality: 'observed', origin: 'telemetry_observation', precision: 'reported_percent' }],
    meta: { days, unit: 'percent', aggregation: 'last_observation_per_utc_hour', window_start: new Date(end - days * 86400000).toISOString(), window_end: new Date(end).toISOString(), conflict_hours: 0, partial: false, rejected_charge_points: 0, rejected_charge_sessions: 0 } })
}

it('uses qualified drive boundaries when independent SOC history has no qualified points', async () => {
  const end = Date.now(), start = new Date(end - 3600000).toISOString(), finish = new Date(end - 1800000).toISOString()
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.includes('/soc-history?days=')) return socResponse(7, 7, null)
    if (url.includes('/drives?')) return respond({ drives: [{ drive_id: 51, start_date: start, end_date: finish, battery_details: { start_battery_level: 12, end_battery_level: 0 }, odometer_details: { odometer_distance: 20 } }] })
    return online(url)
  })
  await mount(false)
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-battery-trend' }).props.onClick() }); await flush()
  expect(renderer!.root.findByProps({ className: 'dashboard-soc-latest' }).children.join('')).toBe('0%')
  await act(async () => { renderer!.root.findByProps({ ariaLabel: '查看电量数据说明' }).props.onClick({ stopPropagation() {} }) })
  expect(platform.showModal.mock.lastCall?.[0].content).toContain('行程边界')
})

it('lazily reads independent SOC history for each selected window without requiring a drive', async () => {
  const end = Date.now(), hour = Math.floor(end / 3600000) * 3600000
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.includes('/soc-history?days=')) {
      const days = url.endsWith('=30') ? 30 : 7
      return respond({ car_id: 7, samples: [0, 69].map((value, index) => ({ observed_at: new Date(hour - (1 - index) * 3600000).toISOString(),
        soc_percent: value, source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality: 'observed', origin: 'telemetry_observation', precision: 'reported_percent' })),
        meta: { days, unit: 'percent', aggregation: 'last_observation_per_utc_hour', window_start: new Date(end - days * 86400000).toISOString(),
          window_end: new Date(end).toISOString(), conflict_hours: 0, partial: false, rejected_charge_points: 0, rejected_charge_sessions: 0 } })
    }
    return online(url)
  })
  await mount(false)
  expect(platform.request.mock.calls.filter(([r]) => r.url.includes('/soc-history'))).toHaveLength(0)
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-battery-trend' }).props.onClick() }); await flush()
  expect(renderer!.root.findAllByType('canvas').filter(node => node.props.id === 'dashboard-soc-trend-canvas')).toHaveLength(1)
  expect(platform.canvasDraw).toHaveBeenCalled()
  expect(renderer!.root.findByProps({ className: 'dashboard-soc-latest' }).children.join('')).toBe('69%')
  await act(async () => { renderer!.root.findByProps({ ariaLabel: '查看电量数据说明' }).props.onClick({ stopPropagation() {} }) })
  expect(platform.showModal.mock.lastCall?.[0].content).toContain('每小时展示最后通过校验的SOC观测')
  expect(platform.request.mock.calls.some(([r]) => r.url.endsWith('/soc-history?days=7'))).toBe(true)
  const month = renderer!.root.findAllByType('button').find(node => node.children.join('') === '近30天')!
  await act(async () => { month.props.onClick() }); await flush()
  expect(platform.request.mock.calls.some(([r]) => r.url.endsWith('/soc-history?days=30'))).toBe(true)
  expect(renderer!.root.findByProps({ className: 'dashboard-soc-latest' }).children.join('')).toBe('69%')
})
beforeEach(() => {
  platform.socRenders.length = 0; vi.resetModules(); vi.stubEnv('TARO_APP_API_BASE_URL', 'https://api.example.test')
  platform.values.clear(); platform.quota = false; platform.menuTop = null; platform.menuLeft = null; platform.menuBottom = 80; platform.request.mockReset(); platform.login.mockReset()
  platform.navigateTo.mockReset(); platform.switchTab.mockReset(); platform.showModal.mockReset(); platform.clearAsset.mockReset(); platform.canvasDraw.mockReset()
  platform.pageScrollTo.mockClear(); platform.deferNextTick = false; platform.nextTicks.length = 0
  platform.values.set('matelink.wechat.session.v1', session('a'))
})
afterEach(async () => {
  if (renderer) { await act(async () => { platform.unload(); renderer!.unmount() }); renderer = null }
  vi.useRealTimers()
  vi.unstubAllEnvs()
})
async function flush() { await act(async () => { if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0); else await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function mount(openDiagnostics = true) {
  const Page = (await import('./index')).default
  await act(async () => { renderer = TestRenderer.create(React.createElement(Page)) })
  if (openDiagnostics) {
    const current = platform.values.get('matelink.wechat.session.v1') as { userId: string; apiOrigin: string }
    platform.values.set('matelink.ui.data-status.v1', { userId: current.userId, origin: current.apiOrigin, at: Date.now() })
  }
  await act(async () => { platform.show() }); await flush()
  return renderer!
}
const visible = () => JSON.stringify(renderer!.toJSON())
it('hands the exact recent trip identity to the drives tab without location or account tokens', async () => {
  const raw = { drive_id: 5, session_id: 'trip-5', source: 'telemetry_mqtt', source_instance_id: 'collector-A',
    source_vehicle_id: 'car-A', source_record_id: 'record-5', quality_state: 'observed',
    start_date: '2026-12-05T04:00:00Z', end_date: '2026-12-05T04:10:00Z',
    start_address: '合成起点', end_address: '合成终点', odometer_details: { odometer_distance: 14.2 } }
  const quarantined = { ...raw, drive_id: 6, session_id: 'quarantined-trip', source_record_id: 'record-6',
    start_date: '2026-12-05T04:20:00Z', end_date: '2026-12-05T04:30:00Z', quality_state: 'quarantined', start_address: '隔离记录' }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.includes('/drives?')
    ? respond({ drives: [quarantined, raw], meta: { page: 1, show: 20, total_pages: 1 } }) : online(url))
  const page = await mount(false)
  expect(visible()).not.toContain('隔离记录')
  await act(async () => { page.root.findByProps({ className: 'dashboard-recent-drive' }).props.onClick() })
  expect(platform.switchTab).toHaveBeenCalledWith({ url: '/pages/drives/index' })
  const { getApiSessionGeneration } = await import('../../services/api')
  expect(platform.values.get('matelink.ui.drive-detail.v1')).toEqual({ userId: 'a', origin: 'https://api.example.test',
    stableVehicleId: 'uid7', sessionGeneration: getApiSessionGeneration(), at: expect.any(Number),
    drive: { id: '5', sessionId: 'trip-5', source: 'telemetry_mqtt', sourceInstanceId: 'collector-A', sourceVehicleId: 'car-A',
      sourceRecordId: 'record-5', startDate: raw.start_date, endDate: raw.end_date } })
})
it('keeps the dashboard visible when a recent trip cannot be safely identified', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.includes('/drives?')
    ? optionalResponse('recent drive', '无可验证时间的摘要') : online(url))
  const page = await mount(false)
  await act(async () => { page.root.findByProps({ className: 'dashboard-recent-drive' }).props.onClick() })
  expect(platform.showModal).toHaveBeenCalledWith(expect.objectContaining({ title: '无法定位最近行程' }))
  expect(platform.switchTab).not.toHaveBeenCalled()
  expect(platform.values.has('matelink.ui.drive-detail.v1')).toBe(false)
})
it('opens the real readiness panel from More for the same signed-in owner', async () => {
  platform.values.set('matelink.ui.data-status.v1', { userId: 'a', origin: 'https://api.example.test', at: Date.now() })
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  await mount(false)
  expect(visible()).toContain('收起数据状态')
  expect(renderer!.root.findByProps({ className: 'dashboard-readiness-panel' })).toBeDefined()
  expect(platform.pageScrollTo).toHaveBeenCalledWith({ selector: '.dashboard-readiness-panel', offsetTop: -84, duration: 250 })
  expect(platform.values.has('matelink.ui.data-status.v1')).toBe(false)
})
it.each([
  { top: 40, bottom: 80, offset: -88 },
  { top: null, bottom: 80, offset: -84 },
  { top: null, bottom: 0, offset: -88 },
])('positions the data source panel below the native safe top $offset after the render tick', async ({ top, bottom, offset }) => {
  platform.menuTop = top; platform.menuBottom = bottom; platform.deferNextTick = true
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  const page = await mount(false)
  platform.nextTicks.length = 0
  await act(async () => { page.root.findByProps({ className: 'dashboard-source-entry' }).props.onClick() })
  expect(page.root.findByProps({ className: 'dashboard-readiness-panel' })).toBeDefined()
  expect(platform.pageScrollTo).not.toHaveBeenCalled()
  expect(platform.nextTicks).toHaveLength(1)
  await act(async () => { platform.nextTicks.splice(0).forEach(callback => callback()) })
  expect(platform.pageScrollTo).toHaveBeenLastCalledWith({ selector: '.dashboard-readiness-panel', offsetTop: offset, duration: 250 })
  await act(async () => { page.root.findByProps({ className: 'dashboard-source-entry' }).props.onClick() })
  expect(platform.nextTicks).toHaveLength(1)
  await act(async () => { platform.nextTicks.splice(0).forEach(callback => callback()) })
  expect(platform.pageScrollTo).toHaveBeenCalledTimes(2)
})
it.each(['hide', 'unload', 'close', 'owner', 'origin', 'vehicle'])('cancels a queued diagnostic focus after %s changes', async change => {
  platform.deferNextTick = true
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  const page = await mount(false)
  platform.nextTicks.length = 0
  await act(async () => { page.root.findByProps({ className: 'dashboard-source-entry' }).props.onClick() })
  expect(platform.nextTicks).toHaveLength(1)
  if (change === 'hide') await act(async () => { platform.hide() })
  if (change === 'unload') await act(async () => { platform.unload() })
  if (change === 'close') await act(async () => { page.root.findAllByType('button').find(node => node.children.join('') === '收起数据状态')!.props.onClick() })
  if (change === 'owner') platform.values.set('matelink.wechat.session.v1', session('b'))
  if (change === 'origin') vi.stubEnv('TARO_APP_API_BASE_URL', 'https://changed.example.test')
  if (change === 'vehicle') await act(async () => { page.root.findByType('picker' as React.ElementType).props.onChange({ detail: { value: 1 } }) })
  await act(async () => { platform.nextTicks.splice(0).forEach(callback => callback()) })
  expect(platform.pageScrollTo).not.toHaveBeenCalled()
})
it('reuses the safe diagnostic focus for the missing-location entry', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  const page = await mount(false)
  const location = page.root.findAllByProps({ className: 'dashboard-info-card' })
    .find(card => card.findByProps({ className: 'dashboard-info-label' }).children.join('') === '位置')!
  await act(async () => { location.props.onClick() })
  expect(page.root.findByProps({ className: 'dashboard-readiness-panel' })).toBeDefined()
  expect(platform.pageScrollTo).toHaveBeenLastCalledWith({ selector: '.dashboard-readiness-panel', offsetTop: -84, duration: 250 })
  expect(platform.navigateTo).not.toHaveBeenCalled()
})
it('rejects a queued focus when the same vehicle load automatically replaces the bound vehicle', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  const page = await mount(false)
  let finishCars!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/cars')
    ? new Promise(resolve => { finishCars = resolve }) : Promise.resolve(online(url)))
  await act(async () => { platform.show() }); await flush()
  platform.deferNextTick = true; platform.nextTicks.length = 0; platform.pageScrollTo.mockClear()
  await act(async () => { page.root.findByProps({ className: 'dashboard-source-entry' }).props.onClick() })
  expect(platform.nextTicks).toHaveLength(1)
  await act(async () => { finishCars(respond({ cars: [cars[1]] })) }); await flush()
  expect(visible()).toContain('Car B')
  await act(async () => { platform.nextTicks.splice(0).forEach(callback => callback()) })
  expect(platform.pageScrollTo).not.toHaveBeenCalled()
})
it('allows an initially unbound More focus to resolve to the first verified vehicle', async () => {
  let finishCars!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/cars')
    ? new Promise(resolve => { finishCars = resolve }) : Promise.resolve(online(url)))
  platform.deferNextTick = true
  platform.values.set('matelink.ui.data-status.v1', { userId: 'a', origin: 'https://api.example.test', at: Date.now() })
  await mount(false)
  expect(renderer!.root.findByProps({ className: 'dashboard-readiness-panel' })).toBeDefined()
  await act(async () => { finishCars(respond({ cars: [cars[1]] })) }); await flush()
  await act(async () => { platform.nextTicks.splice(0).forEach(callback => callback()) })
  expect(platform.pageScrollTo).toHaveBeenCalledTimes(1)
  expect(platform.pageScrollTo).toHaveBeenLastCalledWith({ selector: '.dashboard-readiness-panel', offsetTop: -84, duration: 250 })
})
it('keeps the normal dashboard at the capsule-safe top and moves diagnostics into More', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  const page = await mount(false)
  expect(page.root.findByProps({ className: 'page vehicle-page appearance-neutral' }).props.style.paddingTop).toBe('84px')
  expect(visible()).not.toContain('查看数据状态')
  expect(page.root.findAllByProps({ className: 'dashboard-readiness-panel' })).toHaveLength(0)
})
it('keeps the title beside the capsule and shields the system bar while scrolling', async () => {
  platform.menuTop = 40
  platform.menuLeft = 280
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  const page = await mount(false)
  expect(page.root.findByProps({ className: 'page vehicle-page appearance-neutral' }).props.style.paddingTop).toBe('48px')
  expect(page.root.findAllByProps({ className: 'dashboard-toolbar-right' })).toHaveLength(0)
  await act(async () => { platform.scroll({ scrollTop: 5 }) })
  const coverHeight = page.root.findByProps({ className: 'dashboard-system-bar-cover' }).props.style.height
  expect(coverHeight).toBe('40px')
  expect(parseInt(coverHeight)).toBeLessThan(parseInt(page.root.findByProps({ className: 'page vehicle-page appearance-neutral' }).props.style.paddingTop))
  expect(page.root.findByProps({ className: 'dashboard-capsule-cover' }).props.style).toEqual({ top: '40px', left: '256px', height: '44px' })
  await act(async () => { platform.scroll({ scrollTop: 0 }) })
  expect(page.root.findAllByProps({ className: 'dashboard-system-bar-cover' })).toHaveLength(0)
  expect(page.root.findAllByProps({ className: 'dashboard-capsule-cover' })).toHaveLength(0)
})
it('shows the App odometer and state wording without accepting an unusable zero position', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/snapshot')
    ? respond({ status: { state: 'online', odometer: 19992, car_geodata: { latitude: 0, longitude: 0 }, car_status: { sentry_mode: true } } })
    : online(url))
  await mount(false)
  expect(visible()).toContain('19,992 km')
  expect(visible()).toContain('哨兵已开启')
  expect(renderer!.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
})
it('keeps the App location card concise and leaves raw coordinates to the map page', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/snapshot')
    ? respond({ status: { state: 'online', car_geodata: { latitude: 31.2, longitude: 121.5 } } })
    : online(url))
  await mount(false)
  const location = renderer!.root.findAllByProps({ className: 'dashboard-info-card' })
    .find(card => card.findByProps({ className: 'dashboard-info-label' }).children.join('') === '位置')!
  expect(location.findByProps({ className: 'dashboard-info-value' }).children.join('')).toBe('已获取位置 · 点击查看地图')
  expect(renderer!.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
  await act(async () => { location.props.onClick() })
  expect(platform.navigateTo).toHaveBeenCalledWith({ url: '/pages/tools/index?kind=location' })
})
const snapshotBadge = () => renderer!.root.findAll(node => node.type === 'text' && String(node.props.className ?? '').split(' ').includes('dashboard-snapshot-badge'))[0]
const snapshots = () => platform.request.mock.calls.filter(([request]) => request.url.endsWith('/snapshot'))
const advance = async (milliseconds: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(milliseconds) }) }
it('keeps the status failure diagnostic synchronized with polling recovery without clearing readiness errors', async () => {
  let snapshotCount = 0
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/data-readiness')) throw Error('synthetic readiness failure')
    if (url.endsWith('/snapshot') && (++snapshotCount === 1 || snapshotCount === 3)) throw Error('synthetic status failure')
    return online(url)
  })
  vi.useFakeTimers(); await mount()
  const Checklist = (await import('../../components/ReadinessChecklist')).default
  const failures = () => renderer!.root.findByType(Checklist).props.requestFailures ?? {}
  expect(failures()).toHaveProperty('status')
  expect(failures()).toHaveProperty('readiness')
  await advance(10000)
  expect(failures()).not.toHaveProperty('status')
  expect(failures()).toHaveProperty('readiness')
  await advance(10000)
  expect(failures()).toHaveProperty('status')
  expect(failures()).toHaveProperty('readiness')
  await advance(10000)
  expect(failures()).not.toHaveProperty('status')
  expect(failures()).toHaveProperty('readiness')
})
it('does not add a delayed polling failure to a different owner', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  vi.useFakeTimers(); await mount()
  let rejectOld: (reason: Error) => void = () => {}
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/snapshot') ? new Promise((_resolve, reject) => { rejectOld = reject }) : Promise.resolve(online(url)))
  await advance(10000)
  platform.values.set('matelink.wechat.session.v1', session('b'))
  await advance(1000)
  await act(async () => { rejectOld(Error('old-owner-failure')); await Promise.resolve() })
  expect(visible()).not.toContain('old-owner-failure')
  expect(renderer!.root.findAllByProps({ ariaLabel: '查看请求失败详情' })).toHaveLength(0)
})
it('does not restore a recovered status failure when a slower readiness request fails', async () => {
  let snapshotCount = 0, rejectReadiness: (reason: Error) => void = () => {}
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/data-readiness')) return new Promise((_resolve, reject) => { rejectReadiness = reject })
    if (url.endsWith('/snapshot') && ++snapshotCount === 1) return Promise.reject(Error('initial snapshot failure'))
    return Promise.resolve(online(url))
  })
  vi.useFakeTimers(); await mount()
  expect(renderer!.root.findAllByProps({ ariaLabel: '查看请求失败详情' })).toHaveLength(1)
  await advance(10000)
  expect(renderer!.root.findAllByProps({ ariaLabel: '查看请求失败详情' })).toHaveLength(0)
  await act(async () => { rejectReadiness(Error('slow readiness failure')); await Promise.resolve() })
  const Checklist = (await import('../../components/ReadinessChecklist')).default
  const failures = renderer!.root.findByType(Checklist).props.requestFailures
  expect(failures).toHaveProperty('readiness')
  expect(failures).not.toHaveProperty('status')
})
it('keeps an omitted charging readout historical, replaces it with zero, and honors explicit clearing', async () => {
  const powers = [7, undefined, 0, null, undefined]
  let index = 0
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (!url.endsWith('/snapshot')) return online(url)
    const value = powers[index++]
    return respond({ source: 'fleet_api', observed_at: new Date(Date.now()).toISOString(), status: {
      state: 'charging', charging_details: { charging_state: 'Charging', ...(value === undefined ? {} : { charger_power: value }) },
    } })
  })
  vi.useFakeTimers(); await mount(false)
  const RemoteSections = (await import('../../components/dashboard/VehicleRemoteSections')).default
  const charge = () => renderer!.root.findByProps({ className: 'dashboard-current-charge' })
  expect(charge().findByProps({ ariaLabel: '充电功率 7 kW' })).toBeDefined()
  await advance(15000)
  expect(charge().findByProps({ ariaLabel: '充电功率 7 kW' })).toBeDefined()
  expect(visible()).toContain('含上次观测')
  expect(visible()).not.toContain('上次读数（非当前状态）')
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-source-entry' }).props.onClick() })
  expect(visible()).toContain('上次读数（非当前状态）')
  expect(renderer!.root.findByType(RemoteSections).props.status.chargerPower).toBeNull()
  await advance(15000)
  expect(charge().findByProps({ ariaLabel: '充电功率 0 kW' })).toBeDefined()
  expect(visible()).not.toContain('上次读数（非当前状态）')
  await advance(15000)
  expect(charge().findByProps({ ariaLabel: '充电功率 暂无数据' })).toBeDefined()
  await advance(15000)
  expect(charge().findByProps({ ariaLabel: '充电功率 暂无数据' })).toBeDefined()
})

it.each([{ state: 'driving', speed: 0, delay: 8000 }, { state: 'online', speed: 1, delay: 8000 },
  { state: 'charging', speed: 0, delay: 15000 }, { state: 'asleep', speed: 0, delay: 60000 },
  { state: 'online', speed: 0, delay: 10000 }])('polls only snapshots at the App $state/$speed cadence without resetting the image', async ({ state, speed, delay }) => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/snapshot') ? respond({ status: { state, driving_details: { speed } } }) : online(url))
  const assets = await import('../../services/vehicle_assets'), image = vi.spyOn(assets, 'ensureVehicleAsset').mockImplementation(async plan => plan.assetPath!)
  try {
    vi.useFakeTimers(); await mount(false)
    const before = platform.request.mock.calls.length, imageCalls = image.mock.calls.length
    await advance(delay - 1); expect(snapshots()).toHaveLength(1)
    await advance(1); expect(snapshots()).toHaveLength(2)
    expect(platform.request.mock.calls.slice(before).map(([request]) => request.url)).toEqual([snapshots()[1][0].url])
    expect(image).toHaveBeenCalledTimes(imageCalls)
    await act(async () => { platform.hide() }); await advance(delay * 2)
    expect(snapshots()).toHaveLength(2)
    await act(async () => { platform.show() }); await advance(0)
    expect(snapshots()).toHaveLength(3)
    await advance(delay); expect(snapshots()).toHaveLength(4)
  } finally { image.mockRestore() }
})
it('labels a same-model image as an illustration when exterior information is missing', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars')
    ? respond({ cars: [{ ...cars[0], model: 'Y' }] }) : online(url))
  const assets = await import('../../services/vehicle_assets')
  const image = vi.spyOn(assets, 'ensureVehicleAsset').mockImplementation(async plan => plan.assetPath!)
  try {
    await mount(false)
    await flush()
    expect(image.mock.calls.some(([plan]) => plan.assetKey === 'my_PPSW_WY19B')).toBe(true)
    expect(visible()).toContain('车型示意 · 外观待确认')
    expect(renderer!.root.findAllByProps({ className: 'dashboard-vehicle-placeholder dashboard-art-placeholder' })).toHaveLength(0)
  } finally { image.mockRestore() }
})
it('keeps the loaded native vehicle image during a manual refresh of the same vehicle', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  const assets = await import('../../services/vehicle_assets')
  const image = vi.spyOn(assets, 'ensureVehicleAsset').mockImplementation(async plan => plan.assetPath!)
  try {
    const page = await mount(false)
    await flush()
    expect(image).toHaveBeenCalled()
    platform.clearAsset.mockClear()
    const imageCalls = image.mock.calls.length
    await act(async () => { page.root.findByProps({ ariaLabel: '刷新车辆' }).props.onClick() })
    await flush()
    expect(platform.clearAsset).not.toHaveBeenCalled()
    expect(image).toHaveBeenCalledTimes(imageCalls)
    expect(page.root.findAllByProps({ className: 'dashboard-vehicle-placeholder dashboard-art-placeholder' })).toHaveLength(0)
  } finally { image.mockRestore() }
})
it('restarts a pending vehicle image when returning to the same vehicle page', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  const assets = await import('../../services/vehicle_assets')
  const pending: Array<{ path: string; finish: (value: string) => void }> = []
  const image = vi.spyOn(assets, 'ensureVehicleAsset').mockImplementation(plan => new Promise(resolve => {
    pending.push({ path: plan.assetPath!, finish: resolve })
  }))
  try {
    const page = await mount(false)
    await flush()
    expect(pending.length).toBeGreaterThan(0)
    const beforeHide = pending.length
    await act(async () => { platform.hide() })
    await act(async () => { platform.show() })
    await flush()
    expect(pending.length).toBeGreaterThan(beforeHide)
    await act(async () => { pending[0].finish(pending[0].path) })
    await flush()
    expect(page.root.findAllByProps({ className: 'dashboard-vehicle-placeholder dashboard-art-placeholder' })).toHaveLength(1)
    const latest = pending[pending.length - 1]
    await act(async () => { latest.finish(latest.path) })
    await flush()
    expect(page.root.findAllByProps({ className: 'dashboard-vehicle-placeholder dashboard-art-placeholder' })).toHaveLength(0)
  } finally { image.mockRestore() }
})
it('does not overlap a hung snapshot request', async () => {
  const stamp = new Date().toISOString()
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/snapshot') ? respond({ source: 'live_mqtt', observed_at: stamp, status: { state: 'online' } }) : online(url))
  vi.useFakeTimers(); await mount(false)
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/snapshot') ? new Promise(() => {}) : Promise.resolve(online(url)))
  await advance(121000)
  expect(snapshots()).toHaveLength(2)
  expect(visible()).not.toContain('实时数据')
})
it.each(['hide', 'unload', 'car', 'account'])('rejects a late polled snapshot after %s invalidates its scope', async change => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  vi.useFakeTimers(); await mount(false)
  let finish: (value: unknown) => void = () => {}
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/snapshot') ? new Promise(resolve => { finish = resolve }) : Promise.resolve(online(url)))
  await advance(10000); const oldFinish = finish
  if (change === 'hide') await act(async () => { platform.hide() })
  if (change === 'unload') await act(async () => { platform.unload() })
  if (change === 'car') {
    platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
    await act(async () => { renderer!.root.findByType('picker' as React.ElementType).props.onChange({ detail: { value: 1 } }) })
    await advance(0)
  }
  if (change === 'account') { platform.values.set('matelink.wechat.session.v1', session('b')); await advance(1000) }
  await act(async () => { oldFinish(respond(report(98765))) })
  expect(visible()).not.toContain('98765')
  if (change === 'car') expect(visible()).toContain('Car B')
  if (change === 'account') expect(visible()).not.toContain('Car A')
})
it('uses the newly received driving state for the following snapshot interval', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  vi.useFakeTimers(); await mount(false)
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/snapshot') ? respond({ status: { state: 'driving' } }) : online(url))
  await advance(10000); expect(snapshots()).toHaveLength(2)
  await advance(7999); expect(snapshots()).toHaveLength(2)
  await advance(1); expect(snapshots()).toHaveLength(3)
})
async function diagnosticEvidence() {
  const Checklist = (await import('../../components/ReadinessChecklist')).default
  const props = renderer!.root.findByType(Checklist).props
  return diagnosticSteps({ ...props.diagnostics, items: props.items, pairing: props.pairing, sessionReady: props.sessionReady })
}
async function choose(index: number) {
  await act(async () => { renderer!.root.findByType('picker' as React.ElementType).props.onChange({ detail: { value: index } }) })
  await flush()
}
async function editAppearance() {
  await act(async () => { renderer!.root.findByProps({ ariaLabel: '选择车辆外观' }).props.onClick({ stopPropagation() {} }) })
  return renderer!.root.findByProps({ className: 'appearance-dialog' })
}
it('keeps the account model in the manual editor when colour information is missing', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? respond({ cars: [{ ...cars[0], model: 'S' }] }) : online(url))
  await mount(false)
  const dialog = await editAppearance()
  const modelPicker = dialog.findAllByType('picker' as React.ElementType)[0]
  expect(modelPicker.props.range[modelPicker.props.value]).toBe('Model S')
  await act(async () => { dialog.findAllByType('button').find(node => node.children.join('') === '保存外观')!.props.onClick() })
  const { readVehicleAppearance } = await import('../../services/vehicle_appearance')
  expect(readVehicleAppearance({ getStorageSync: key => platform.values.get(key) }, { origin: 'https://api.example.test', userId: 'a', stableId: 'uid7' })).toMatchObject({ model: 'S', variant: 'ms' })
})
it.each(['y', 'Model Y'])('opens and saves the appearance editor for a genuine API model alias %s', async model => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? respond({ cars: [{ ...cars[0], model, car_exterior: { exterior_color: 'PX02', wheel_type: 'WY19P' } }] }) : online(url))
  await mount(false)
  const dialog = await editAppearance()
  expect(dialog.findAllByType('picker' as React.ElementType)[0].props.range).toContain('Model Y')
  await act(async () => { dialog.findAllByType('button').find(node => node.children.join('') === '保存外观')!.props.onClick() })
  const { readVehicleAppearance } = await import('../../services/vehicle_appearance')
  expect(readVehicleAppearance({ getStorageSync: key => platform.values.get(key) }, { origin: 'https://api.example.test', userId: 'a', stableId: 'uid7' })).toMatchObject({ model: 'Y', variant: 'myj', exteriorColor: 'PX02' })
})
it('keeps the default preview mounted across page hide/show', async () => {
  platform.values.delete('matelink.wechat.session.v1')
  const assets = await import('../../services/vehicle_assets')
  const loading = vi.spyOn(assets, 'ensureVehicleAsset').mockImplementation(async plan => plan.assetPath!)
  try {
    await mount(false); await flush()
    expect(loading.mock.calls.some(([plan]) => plan.assetKey === 'myj_PX02_WY19P')).toBe(true)
    expect(renderer!.root.findAllByProps({ className: 'dashboard-vehicle-placeholder dashboard-art-placeholder' })).toHaveLength(0)
    const before = loading.mock.calls.length
    await act(async () => { platform.hide(); platform.show() }); await flush()
    // At most one in-flight retry is acceptable; the preview must never blank.
    expect(loading.mock.calls.length).toBeLessThanOrEqual(before + 1)
    expect(renderer!.root.findAllByProps({ className: 'dashboard-vehicle-placeholder dashboard-art-placeholder' })).toHaveLength(0)
  } finally { loading.mockRestore() }
})
it('starts with an explicitly labelled black refreshed Y preview and never adopts its settings as an authenticated vehicle', async () => {
  platform.values.delete('matelink.wechat.session.v1')
  await mount(false)
  expect(visible()).toContain('默认外观 · 黑色 Model Y 焕新版')
  expect(visible()).toContain('尚未绑定车辆')
  expect(platform.request).not.toHaveBeenCalled()
  const dialog = await editAppearance()
  await act(async () => { dialog.findAllByType('picker' as React.ElementType)[0].props.onChange({ detail: { value: 1 } }) })
  await act(async () => { dialog.findAllByType('picker' as React.ElementType)[3].props.onChange({ detail: { value: 4 } }) })
  await act(async () => { dialog.findAllByType('button').find(node => node.children.join('') === '保存外观')!.props.onClick() })
  const { readVehicleAppearance } = await import('../../services/vehicle_appearance')
  const origin = 'https://api.example.test', storage = { getStorageSync: (key: string) => platform.values.get(key) }
  expect(readVehicleAppearance(storage, { origin, userId: null, stableId: null })).toMatchObject({ model: '3', variant: 'm3h', exteriorColor: 'PPSB' })
  platform.values.set('matelink.wechat.session.v1', session('a'))
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? respond({ cars: [{ ...cars[0], model: 'Y', car_exterior: { exterior_color: 'PMNG', wheel_type: 'Gemini19' } }] }) : online(url))
  await act(async () => { platform.show() }); await flush()
  expect(readVehicleAppearance(storage, { origin, userId: 'a', stableId: 'uid7' })).toBeNull()
  expect(visible()).not.toContain('手动外观')
  expect(renderer!.root.findByType('vehicle-asset' as React.ElementType).props['aria-label']).toContain('Model Y')
})

it('persists manual year and colour for the selected vehicle, isolates switches, and supports restoring automatic matching', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  await mount(false)
  let dialog = await editAppearance()
  const yearPicker = dialog.findAllByType('picker' as React.ElementType)[2]
  await act(async () => { yearPicker.props.onChange({ detail: { value: yearPicker.props.range.indexOf('2025款') } }) })
  await act(async () => { dialog.findAllByType('picker' as React.ElementType)[3].props.onChange({ detail: { value: 4 } }) })
  await act(async () => { dialog.findAllByType('button').find(node => node.children.join('') === '保存外观')!.props.onClick() })
  expect(visible()).toContain('手动外观 · 2025款')
  const { readVehicleAppearance } = await import('../../services/vehicle_appearance')
  const scope = { origin: 'https://api.example.test', userId: 'a', stableId: 'uid7' }, storage = { getStorageSync: (key: string) => platform.values.get(key) }
  expect(readVehicleAppearance(storage, scope)).toMatchObject({ model: 'Y', variant: 'myj', modelYear: 2025, exteriorColor: 'PR01' })
  await choose(1); expect(visible()).not.toContain('手动外观')
  await choose(0); expect(visible()).toContain('手动外观 · 2025款')
  dialog = await editAppearance()
  await act(async () => { dialog.findAllByType('button').find(node => node.children.join('') === '恢复自动识别')!.props.onClick() })
  expect(readVehicleAppearance(storage, scope)).toBeNull()
  expect(visible()).not.toContain('手动外观')
})

it('keeps appearance changes unsaved when storage fails or the owning session changes while the editor is open', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  await mount(false)
  const dialog = await editAppearance(), save = dialog.findAllByType('button').find(node => node.children.join('') === '保存外观')!
  platform.quota = true
  await act(async () => { save.props.onClick() })
  expect(visible()).toContain('外观设置未能保存')
  platform.quota = false; platform.values.set('matelink.wechat.session.v1', session('b'))
  await act(async () => { save.props.onClick() })
  expect([...platform.values.keys()].some(key => key.startsWith('matelink.vehicle-appearance.v1.'))).toBe(false)
})
function online(url: string) {
  if (url.endsWith('/cars')) return respond({ cars })
  if (url.endsWith('/snapshot')) return respond(report(url.includes('/cars/8/') ? -22 : -11))
  if (url.endsWith('/data-readiness')) return respond({ items: [] })
  if (url.includes('/nearby-charging-sites')) return nearbyResponse([])
  return respond({ status: 'available' })
}
it('keeps the charge history entry above the recent drive', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) =>
    url.includes('/drives?') ? optionalResponse('recent drive', '合成行程') : online(url))
  await mount(false)
  const rendered = visible()
  expect(rendered).toContain('dashboard-recent-drive')
  expect(rendered.indexOf('dashboard-battery-trend')).toBeLessThan(rendered.indexOf('dashboard-recent-drive'))
})
it('retries nearby once with a late scoped last position while status is unavailable, without promoting it to vehicle state', async () => {
  const finishes: ((value: unknown) => void)[] = [], nearbyUrls: string[] = []
  const at = new Date(Date.now() - 3600000).toISOString()
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/snapshot')) return Promise.resolve({ statusCode: 503, data: { error: 'tesla_temporarily_unavailable' }, header: {} })
    if (url.endsWith('/last-observations')) return new Promise(resolve => { finishes.push(resolve) })
    if (url.includes('/nearby-charging-sites')) {
      nearbyUrls.push(url)
      return Promise.resolve(url.includes('?lat=') ? respond({ sites: [{ name: '上次位置参考站', type: 'poi', latitude: 30, longitude: 120, distance_km: 1, available_stalls: 5, total_stalls: 8, price_text: '参考价不当实时价' }], meta: { source: 'amap' } }) :
        respond({ sites: [], meta: { source: 'unsupported', reason: 'nearby_requires_vehicle_location' } }))
    }
    return Promise.resolve(online(url))
  })
  await mount(false); await flush()
  expect(nearbyUrls).toHaveLength(1)
  expect(nearbyUrls[0]).not.toContain('?lat=')
  await act(async () => { finishes.splice(0).forEach(finish => finish(respond({ car_id: 7, fields: { location: { value: { latitude: 30, longitude: 120 }, unit: 'WGS84', observed_at: at, source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality: 'last_observed' } } }))) }); await flush(); await flush()
  expect(nearbyUrls).toHaveLength(2)
  const point = (await import('../../domain/map_coordinate')).mapCoordinate(30, 120)!
  expect(nearbyUrls[1]).toContain(`lat=${point.latitude.toFixed(6)}&lng=${point.longitude.toFixed(6)}`)
  expect(visible()).toContain('上次位置附近充电')
  expect(visible()).toContain('上次位置参考站')
  expect(visible()).not.toContain('1.0 km')
  expect(visible()).not.toContain('参考价不当实时价')
  expect(visible()).not.toContain('空闲')
  const Remote = (await import('../../components/dashboard/VehicleRemoteSections')).default
  expect(renderer!.root.findAllByType(Remote)).toHaveLength(0)
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-source-entry' }).props.onClick() })
  expect(visible()).toContain('附近查询参考：上次观测位置')
  expect(visible()).toContain(at)
  await act(async () => { platform.show() }); await flush()
  await act(async () => { finishes.splice(0).forEach(finish => finish(respond({ car_id: 7, fields: {} }))) }); await flush()
  expect(nearbyUrls).toHaveLength(2)
})
it('prefers an actual status position over a different valid historical reference', async () => {
  const urls: string[] = [], at = new Date(Date.now() - 3600000).toISOString()
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/snapshot')) return respond({ status: { ...report(-11).status, car_geodata: { latitude: 31.2, longitude: 121.5 } } })
    if (url.endsWith('/last-observations')) return respond({ car_id: 7, fields: { location: { value: { latitude: 30, longitude: 120 }, unit: 'WGS84', observed_at: at, source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality: 'last_observed' } } })
    if (url.includes('/nearby-charging-sites')) { urls.push(url); return respond({ sites: [], meta: { source: 'amap' } }) }
    return online(url)
  })
  await mount(false); await flush()
  const point = (await import('../../domain/map_coordinate')).mapCoordinate(31.2, 121.5)!
  expect(urls).toHaveLength(1)
  expect(urls[0]).toContain(`lat=${point.latitude.toFixed(6)}&lng=${point.longitude.toFixed(6)}`)
  expect(visible()).not.toContain('上次位置附近充电')
  const Remote = (await import('../../components/dashboard/VehicleRemoteSections')).default
  expect(renderer!.root.findByType(Remote).props.status.location).toMatchObject({ latitude: 31.2, longitude: 121.5 })
})
it.each(['expired', 'future', 'zero', 'out_of_range'])('does not query with an invalid %s historical position', async kind => {
  const urls: string[] = [], at = new Date(Date.now() + (kind === 'future' ? 3600000 : kind === 'expired' ? -25 * 3600000 : -3600000)).toISOString()
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/snapshot')) return { statusCode: 503, data: { error: 'tesla_temporarily_unavailable' }, header: {} }
    if (url.endsWith('/last-observations')) return respond({ car_id: 7, fields: { location: { value: { latitude: kind === 'zero' ? 0 : kind === 'out_of_range' ? 91 : 30, longitude: kind === 'zero' ? 0 : 120 }, unit: 'WGS84', observed_at: at, source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality: 'last_observed' } } })
    if (url.includes('/nearby-charging-sites')) { urls.push(url); return respond({ sites: [], meta: { source: 'unsupported', reason: 'nearby_requires_vehicle_location' } }) }
    return online(url)
  })
  await mount(false); await flush(); await flush()
  expect(urls).toHaveLength(1)
  expect(urls[0]).not.toContain('?lat=')
  expect(visible()).not.toContain('上次位置附近充电')
})
it('does not revive a same-instant conflicting cached location as a nearby reference', async () => {
  const at = new Date(Date.now() - 3600000).toISOString(), urls: string[] = []
  const { writeLastObservations } = await import('../../services/last_observations')
  expect(writeLastObservations({ setStorageSync: (key, value) => { platform.values.set(key, value) }, getStorageSync: key => platform.values.get(key),
    removeStorageSync: key => { platform.values.delete(key) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) },
    { id: 7, stableId: 'uid7' } as import('../../services/types').Car, 'a', 'https://api.example.test', { car_id: 7, fields: {}, conflicts: { location: at } })).toBe(true)
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/snapshot')) return { statusCode: 503, data: { error: 'tesla_temporarily_unavailable' }, header: {} }
    if (url.endsWith('/last-observations')) return respond({ car_id: 7, fields: { location: { value: { latitude: 30, longitude: 120 }, unit: 'WGS84', observed_at: at, source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality: 'last_observed' } } })
    if (url.includes('/nearby-charging-sites')) { urls.push(url); return respond({ sites: [], meta: { source: 'unsupported', reason: 'nearby_requires_vehicle_location' } }) }
    return online(url)
  })
  await mount(false); await flush(); await flush()
  expect(urls).toHaveLength(1)
  expect(urls[0]).not.toContain('?lat=')
  expect(visible()).not.toContain('上次位置附近充电')
})

function commandReady(url: string) {
  if (url.endsWith('/snapshot')) return respond({ status: { ...report(-11).status, command_authorization: { ready: true } } })
  return online(url)
}

it.each([
  { result: null, verified: null, expected: '指令结果未确认' },
  { result: 'other', verified: true, expected: '指令结果未确认' },
  { result: 'accepted', verified: false, expected: '车辆已接受指令，但状态回读未确认' },
  { result: 'accepted', verified: true, expected: '已执行并确认' },
])('shows only qualified command feedback for $result / $verified', async ({ result, verified, expected }) => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => commandReady(url))
  const { matelinkApi } = await import('../../services/api')
  vi.spyOn(matelinkApi, 'executeVehicleCommand').mockResolvedValue({ command: 'flash', result, verified })
  await mount(false)
  const Remote = (await import('../../components/dashboard/VehicleRemoteSections')).default
  await act(async () => { await renderer!.root.findByType(Remote).props.onExecuteCommand('flash') }); await flush()
  expect(visible()).toContain(expected)
  if (result !== 'accepted') expect(visible()).not.toContain('车辆已接受指令')
})

it.each(['car', 'account', 'hide'])('ignores a command result after $change changes the page scope', async change => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => commandReady(url))
  const { matelinkApi } = await import('../../services/api')
  let release!: (value: { command: string; result: string; verified: boolean }) => void
  vi.spyOn(matelinkApi, 'executeVehicleCommand').mockImplementation(() => new Promise(resolve => { release = resolve }))
  await mount(false)
  const Remote = (await import('../../components/dashboard/VehicleRemoteSections')).default
  await act(async () => { void renderer!.root.findByType(Remote).props.onExecuteCommand('flash') })
  if (change === 'car') await choose(1)
  if (change === 'account') {
    platform.values.set('matelink.wechat.session.v1', session('b'))
    await act(async () => { platform.show() }); await flush()
  }
  if (change === 'hide') await act(async () => { platform.hide() })
  await act(async () => { release({ command: 'flash', result: 'accepted', verified: true }) }); await flush()
  expect(visible()).not.toContain('已执行并确认')
  expect(visible()).not.toContain('车辆已接受指令')
  if (change !== 'hide') expect(renderer!.root.findByType(Remote).props.busyCommand).toBeNull()
})

it('clears a completed command result on account switch', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => commandReady(url))
  const { matelinkApi } = await import('../../services/api')
  vi.spyOn(matelinkApi, 'executeVehicleCommand').mockResolvedValue({ command: 'flash', result: 'accepted', verified: true })
  await mount(false)
  const Remote = (await import('../../components/dashboard/VehicleRemoteSections')).default
  await act(async () => { await renderer!.root.findByType(Remote).props.onExecuteCommand('flash') }); await flush()
  expect(visible()).toContain('已执行并确认')
  platform.values.set('matelink.wechat.session.v1', session('b'))
  await act(async () => { platform.show() }); await flush()
  expect(visible()).not.toContain('已执行并确认')
})

const optionalLanes = [
  { kind: 'recent drive', path: '/drives?' },
  { kind: 'readiness', path: '/data-readiness' },
  { kind: 'pairing', path: '/telemetry/pairing' },
] as const
type OptionalKind = typeof optionalLanes[number]['kind']
function optionalResponse(kind: OptionalKind, label: string) {
  if (kind === 'recent drive') return respond({ drives: [{ drive_id: 1, start_address: label, end_address: label }] })
  if (kind === 'readiness') return respond({ items: [{ key: label, status: 'ready', message: null, action: null }] })
  return respond({ status: label, virtual_key_url: null, config_synced: null, updated_at: null, error_class: null })
}
async function optionalValue(kind: OptionalKind): Promise<string | null> {
  if (kind === 'recent drive') {
    const Recent = (await import('../../components/dashboard/DashboardParts')).DashboardRecentDrive
    return renderer!.root.findAllByType(Recent)[0]?.props.drive.startAddress ?? null
  }
  const Checklist = (await import('../../components/ReadinessChecklist')).default
  const props = renderer!.root.findByType(Checklist).props
  return kind === 'readiness' ? props.items[0]?.key ?? null : props.pairing?.status ?? null
}

it.each(optionalLanes)('shows the snapshot and finishes loading while $kind is pending', async ({ path }) => {
  platform.request.mockImplementation(({ url }: { url: string }) => url.includes(path) ? new Promise(() => {}) : Promise.resolve(online(url)))
  const page = await mount()
  expect(platform.request.mock.calls.some(([request]) => request.url.includes(path))).toBe(true)
  expect(page.root.findByProps({ className: 'dashboard-soc-value' }).children.join('')).toBe('0%')
  expect(page.root.findByProps({ ariaLabel: '刷新车辆' }).props.disabled).toBe(false)
})

it.each(optionalLanes)('applies a late $kind result to the current dashboard', async ({ kind, path }) => {
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.includes(path)
    ? new Promise(resolve => { release = resolve }) : Promise.resolve(online(url)))
  await mount()
  expect(visible()).toContain('0%')
  expect(await optionalValue(kind)).toBeNull()
  await act(async () => { release(optionalResponse(kind, '当前合成数据')) }); await flush()
  expect(await optionalValue(kind)).toBe('当前合成数据')
})

it.each(optionalLanes)('retains an early $kind result when the snapshot finishes later', async ({ kind, path }) => {
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/snapshot')) return new Promise(resolve => { release = resolve })
    return Promise.resolve(url.includes(path) ? optionalResponse(kind, '先到合成数据') : online(url))
  })
  const page = await mount()
  expect(page.root.findByProps({ ariaLabel: '刷新车辆' }).props.disabled).toBe(true)
  if (kind !== 'recent drive') expect(await optionalValue(kind)).toBe('先到合成数据')
  await act(async () => { release(respond(report(-11))) }); await flush()
  expect(page.root.findByProps({ ariaLabel: '刷新车辆' }).props.disabled).toBe(false)
  expect(await optionalValue(kind)).toBe('先到合成数据')
})

it.each(optionalLanes.flatMap(lane => ['car', 'account', 'hide', 'unload', 'origin', 'generation'].map(change => ({ ...lane, change }))))(
  'discards late $kind after $change changes the request scope', async ({ kind, path, change }) => {
    let release!: (value: unknown) => void
    platform.request.mockImplementation(({ url, header }: { url: string; header: { Authorization?: string } }) => {
      if (url.endsWith('/cars') && header.Authorization === 'Bearer fixture-b') return Promise.resolve(respond({ cars: [cars[1]] }))
      if (url.includes('/cars/7/') && url.includes(path)) return new Promise(resolve => { release = resolve })
      if (url.includes('/cars/8/') && url.includes(path)) return Promise.resolve(optionalResponse(kind, '新合成数据'))
      return Promise.resolve(online(url))
    })
    await mount()
    expect(visible()).toContain('0%')
    const api = await import('../../services/api')
    let origin: ReturnType<typeof vi.spyOn> | undefined
    try {
      if (change === 'car') await choose(1)
      if (change === 'account') {
        platform.values.set('matelink.wechat.session.v1', session('b'))
        await act(async () => { platform.show() }); await flush()
      }
      if (change === 'hide') await act(async () => { platform.hide() })
      if (change === 'unload') await act(async () => { platform.unload() })
      if (change === 'origin') origin = vi.spyOn(api, 'getApiOrigin').mockReturnValue('https://other.example.test')
      if (change === 'generation') {
        await api.matelinkApi.logout()
        platform.values.set('matelink.wechat.session.v1', session('a'))
      }
      const expected = change === 'car' || change === 'account' ? '新合成数据' : null
      expect(await optionalValue(kind)).toBe(expected)
      await act(async () => { release(optionalResponse(kind, '旧合成数据')) }); await flush()
      expect(await optionalValue(kind)).toBe(expected)
      expect(visible()).not.toContain('旧合成数据')
    } finally {
      origin?.mockRestore()
    }
  },
)

it.each(optionalLanes)('preserves snapshot and existing error behavior when $kind fails', async ({ kind, path }) => {
  platform.request.mockImplementation(({ url }: { url: string }) => url.includes(path)
    ? Promise.reject(Error('private synthetic upstream detail')) : Promise.resolve(online(url)))
  const page = await mount()
  expect(page.root.findByProps({ className: 'dashboard-soc-value' }).children.join('')).toBe('0%')
  expect(page.root.findByProps({ ariaLabel: '刷新车辆' }).props.disabled).toBe(false)
  expect(await optionalValue(kind)).toBeNull()
  expect(visible()).not.toContain('private synthetic upstream detail')
  expect(visible()).not.toContain('网络暂时不可用，请稍后重试')
  if (kind !== 'recent drive') {
    await act(async () => { page.root.findByProps({ ariaLabel: '查看请求失败详情' }).props.onClick() })
    expect(platform.showModal).toHaveBeenLastCalledWith(expect.objectContaining({ content: expect.stringContaining('network_error') }))
  }
})

it.each(optionalLanes.filter(lane => lane.kind !== 'recent drive'))('ignores a late $kind failure after switching cars', async ({ path }) => {
  let reject!: (reason: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.includes('/cars/7/') && url.includes(path)
    ? new Promise((_resolve, fail) => { reject = fail }) : Promise.resolve(online(url)))
  await mount()
  await choose(1)
  expect(visible()).toContain('Car B')
  await act(async () => { reject(Error('old failure')) }); await flush()
  expect(visible()).not.toContain('网络暂时不可用，请稍后重试')
})

it.each(optionalLanes)('restores the scoped snapshot cache when snapshot fails and $kind hangs', async ({ path }) => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  await mount()
  expect(visible()).toContain('-11 kW')
  platform.request.mockImplementation(({ url }: { url: string }) => url.includes(path) ? new Promise(() => {})
    : url.endsWith('/snapshot') ? Promise.reject(Error('offline')) : Promise.resolve(online(url)))
  await act(async () => { platform.show() }); await flush()
  expect(visible()).toContain('-11 kW')
  expect(renderer!.root.findAllByProps({ className: 'dashboard-snapshot-badge' })).toHaveLength(0)
  expect(renderer!.root.findByProps({ ariaLabel: '刷新车辆' }).props.disabled).toBe(false)
  expect(visible()).toContain('网络暂时不可用，请稍后重试')
})

it('preserves snapshot error priority when optional failures arrive out of order', async () => {
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/snapshot')) return new Promise(resolve => { release = resolve })
    if (url.endsWith('/data-readiness')) return Promise.resolve({ statusCode: 403, data: { error: 'telemetry_not_configured' }, header: {} })
    if (url.endsWith('/telemetry/pairing')) return Promise.resolve({ statusCode: 403, data: { error: 'permission_required' }, header: {} })
    return Promise.resolve(online(url))
  })
  await mount()
  expect(visible()).not.toContain('持续采集尚未配置')
  await act(async () => { renderer!.root.findByProps({ ariaLabel: '查看请求失败详情' }).props.onClick() })
  expect(platform.showModal).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('telemetry_not_configured') }))
  await act(async () => { release({ statusCode: 403, data: { error: 'vehicle_not_found' }, header: {} }) }); await flush()
  expect(visible()).toContain('当前账号没有这辆车的访问权限')
  expect(visible()).not.toContain('持续采集尚未配置')
})

it('does not replace a snapshot failure when readiness fails later', async () => {
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/data-readiness')) return new Promise(resolve => { release = resolve })
    if (url.endsWith('/snapshot')) return Promise.resolve({ statusCode: 403, data: { error: 'vehicle_not_found' }, header: {} })
    return Promise.resolve(online(url))
  })
  await mount()
  expect(visible()).toContain('当前账号没有这辆车的访问权限')
  await act(async () => { release({ statusCode: 403, data: { error: 'telemetry_not_configured' }, header: {} }) }); await flush()
  expect(visible()).toContain('当前账号没有这辆车的访问权限')
  expect(visible()).not.toContain('持续采集尚未配置')
})

it('keeps healthy vehicle data while reporting the exact failed optional request separately', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/data-readiness') || url.endsWith('/telemetry/pairing')) return { statusCode: 503, data: { error: 'tesla_temporarily_unavailable' }, header: {} }
    return online(url)
  })
  await mount()
  expect(visible()).not.toContain('Tesla 服务暂时不可用')
  expect(renderer!.root.findAllByProps({ className: 'dashboard-hero' })).toHaveLength(1)
  await act(async () => { renderer!.root.findByProps({ ariaLabel: '查看请求失败详情' }).props.onClick() })
  expect(platform.showModal).toHaveBeenLastCalledWith(expect.objectContaining({ content: expect.stringContaining('HTTP 503') }))
  expect(platform.showModal.mock.calls[platform.showModal.mock.calls.length - 1]?.[0].content).toContain('配对状态')
})

it('loads the dashboard after a delayed launch restore, even after a hide and show', async () => {
  platform.values.delete('matelink.wechat.session.v1')
  const storage = await import('../../services/session')
  storage.writeWechatRecoveryPreference({ setStorageSync: (key, value) => platform.values.set(key, value) },
    { apiOrigin: 'https://api.example.test', boundUserId: 'a', enabled: true })
  platform.login.mockResolvedValue({ code: 'synthetic-code' })
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/v1/auth/wechat/restore')
    ? new Promise(resolve => { release = resolve }) : Promise.resolve(online(url)))
  await mount(false)
  expect(platform.login).toHaveBeenCalledTimes(1)
  expect(platform.request.mock.calls.some(([request]) => request.url.endsWith('/cars'))).toBe(false)
  await act(async () => { platform.hide(); platform.show() })
  await act(async () => { release({ statusCode: 200, data: { access_token: 'restored', user: { id: 'a' } }, header: {} }) }); await flush()
  expect(platform.request.mock.calls.filter(([request]) => request.url.endsWith('/cars'))).toHaveLength(1)
  expect(visible()).toContain('Car A')
})

it('consumes the data-status navigation hint only after the owner is restored', async () => {
  platform.values.delete('matelink.wechat.session.v1')
  const storage = await import('../../services/session'), intents = await import('../../services/data_status_intent')
  const adapter = { setStorageSync: (key: string, value: unknown) => platform.values.set(key, value) }
  storage.writeWechatRecoveryPreference(adapter, { apiOrigin: 'https://api.example.test', boundUserId: 'a', enabled: true })
  intents.requestDataStatus(adapter, 'a', 'https://api.example.test')
  platform.login.mockResolvedValue({ code: 'fresh-code' })
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/v1/auth/wechat/restore')
    ? new Promise(resolve => { release = resolve }) : Promise.resolve(online(url)))
  await mount(false)
  expect(platform.values.has('matelink.ui.data-status.v1')).toBe(true)
  await act(async () => { release({ statusCode: 200, data: { access_token: 'restored', user: { id: 'a' } }, header: {} }) }); await flush()
  expect(visible()).toContain('收起数据状态')
  expect(platform.values.has('matelink.ui.data-status.v1')).toBe(false)
})

it('hides the previous account vehicle while a replacement account refresh is pending', async () => {
  platform.request.mockImplementation(({ url }: { url: string }) => Promise.resolve(online(url)))
  await mount(false)
  expect(visible()).toContain('Car A')
  await act(async () => { platform.hide() })
  platform.values.set('matelink.wechat.session.v1', { ...session('b'), refreshToken: 'refresh-b', expiresAt: '2000-01-01T00:00:00Z' })
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/v1/session/refresh')
    ? new Promise(resolve => { release = resolve }) : Promise.resolve(online(url)))
  await act(async () => { platform.show() }); await flush()
  expect(visible()).not.toContain('Car A')
  await act(async () => { release({ statusCode: 200, data: { access_token: 'fresh-b', refresh_token: 'next-b' }, header: {} }) }); await flush()
})

it('clears the old dashboard after expired refresh rejection and preserves the data-status intent during recovery', async () => {
  const storage = await import('../../services/session'), intents = await import('../../services/data_status_intent')
  const adapter = { setStorageSync: (key: string, value: unknown) => platform.values.set(key, value) }
  storage.writeWechatRecoveryPreference(adapter, { apiOrigin: 'https://api.example.test', boundUserId: 'a', enabled: true })
  platform.values.set('matelink.wechat.session.v1', { ...session('a'), refreshToken: 'refresh-a' })
  platform.request.mockImplementation(({ url }: { url: string }) => Promise.resolve(online(url)))
  await mount(false)
  expect(visible()).toContain('Car A')
  await act(async () => { platform.hide() })
  platform.values.set('matelink.wechat.session.v1', { ...session('a'), refreshToken: 'refresh-a', expiresAt: '2000-01-01T00:00:00Z' })
  intents.requestDataStatus(adapter, 'a', 'https://api.example.test')
  platform.login.mockResolvedValue({ code: 'fresh-code' })
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/v1/session/refresh')) return Promise.resolve({ statusCode: 401, data: { error: 'session_required' }, header: {} })
    if (url.endsWith('/v1/auth/wechat/restore')) return new Promise(resolve => { release = resolve })
    return Promise.resolve(online(url))
  })
  await act(async () => { platform.show() })
  await vi.waitFor(() => expect(platform.request.mock.calls.some(([request]) => request.url.endsWith('/v1/auth/wechat/restore'))).toBe(true))
  expect(visible()).not.toContain('Car A')
  expect(visible()).toContain('正在恢复会话')
  expect(platform.values.has('matelink.ui.data-status.v1')).toBe(true)
  await act(async () => { release({ statusCode: 200, data: { access_token: 'restored', user: { id: 'a' } }, header: {} }) }); await flush()
  expect(visible()).toContain('Car A')
  expect(visible()).toContain('收起数据状态')
  expect(platform.values.has('matelink.ui.data-status.v1')).toBe(false)
  expect(platform.login).toHaveBeenCalledTimes(1)
  const lastCars = platform.request.mock.calls.filter(([request]) => request.url.endsWith('/cars')).slice(-1)[0][0]
  expect(lastCars.header.Authorization).toBe('Bearer restored')
})

it('reloads the visible dashboard after an access and refresh rejection triggers recovery', async () => {
  const storage = await import('../../services/session')
  storage.writeWechatRecoveryPreference({ setStorageSync: (key, value) => platform.values.set(key, value) },
    { apiOrigin: 'https://api.example.test', boundUserId: 'a', enabled: true })
  platform.values.set('matelink.wechat.session.v1', { ...session('a'), refreshToken: 'refresh-a' })
  platform.login.mockResolvedValue({ code: 'fresh-code' })
  let phase = 'initial', release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (phase === 'expired' && url.endsWith('/cars')) return Promise.resolve({ statusCode: 401, data: { error: 'session_required' }, header: {} })
    if (url.endsWith('/v1/session/refresh')) return Promise.resolve({ statusCode: 401, data: { error: 'session_required' }, header: {} })
    if (url.endsWith('/v1/auth/wechat/restore')) return new Promise(resolve => { release = resolve })
    return Promise.resolve(online(url))
  })
  const page = await mount(false)
  expect(visible()).toContain('Car A')
  phase = 'expired'
  await act(async () => { page.root.findByProps({ ariaLabel: '刷新车辆' }).props.onClick() }); await flush()
  await vi.waitFor(() => expect(platform.login).toHaveBeenCalledTimes(1))
  expect(visible()).not.toContain('Car A')
  phase = 'restored'
  await act(async () => { release({ statusCode: 200, data: { access_token: 'restored', refresh_token: 'next', user: { id: 'a' } }, header: {} }) }); await flush()
  expect(visible()).toContain('Car A')
  const lastCars = platform.request.mock.calls.filter(([request]) => request.url.endsWith('/cars')).slice(-1)[0][0]
  expect(lastCars.header.Authorization).toBe('Bearer restored')
})

it('matches the actual Dashboard hierarchy, App InfoCard ordering, four state chips, target line and real map placement', async () => {
  const stamp = new Date().toISOString()
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return respond({ cars })
    if (url.endsWith('/snapshot')) return respond({ source: 'live_mqtt', observed_at: stamp, field_sources: { Soc: 'live_mqtt' }, status: {
      state: 'online', battery_details: { battery_level: 80, rated_battery_range: 0, ideal_battery_range: 300 },
      charging_details: { charge_limit_soc: 90, plugged_in: true }, car_status: { locked: false, sentry_mode: false, doors_open: true },
      climate_details: { is_climate_on: false, inside_temp: 20, outside_temp: -5 }, odometer: 1234,
      car_geodata: { latitude: 31.2, longitude: 121.5, geofence: '合成地点' },
    } })
    if (url.endsWith('/data-readiness')) return respond({ items: [] })
    return respond({})
  })
  const page = await mount(false)
  const hero = page.root.findByProps({ className: 'dashboard-hero' })
  expect(hero.findByProps({ className: 'dashboard-soc-value' }).children.join('')).toBe('80%')
  expect(hero.findByProps({ className: 'dashboard-soc-label' }).children.join('')).toBe('电量 · 健康 ›')
  expect(hero.findByProps({ ariaLabel: '续航 0 km' })).toBeDefined()
  expect(hero.findAllByType('text').some(node => node.children.join('') === '当前 80% · 充电目标 90%')).toBe(true)
  const chips = hero.findAllByProps({ className: 'dashboard-state-chip' })
  expect(chips.map(node => node.findByProps({ className: 'dashboard-chip-label' }).children.join(''))).toEqual(['未锁', '已插枪', '空调关闭', '哨兵关闭'])
  expect(hero.findByProps({ className: 'dashboard-opening-alert' })).toBeDefined()
  const info = page.root.findAllByProps({ className: 'dashboard-info-card' })
  expect(info.slice(0, 4).map(node => node.findByProps({ className: 'dashboard-info-label' }).children.join(''))).toEqual(['里程', '位置', '车内', '车外'])
  for (const card of info) expect(card.children.map(child => typeof child === 'string' ? '' : child.props.className).slice(0, 2)).toEqual(['dashboard-info-heading', 'dashboard-info-value'])
  expect(page.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
  const sections = page.root.findByProps({ className: 'page vehicle-page appearance-neutral' }).findAllByType('view').map(node => node.props.className)
  expect(sections.indexOf('dashboard-location-row')).toBeGreaterThan(-1)
  expect(sections.indexOf('dashboard-location-row')).toBeLessThan(sections.indexOf('dashboard-temperature-row'))
  expect(sections.indexOf('dashboard-temperature-row')).toBeLessThan(sections.indexOf('dashboard-tpms'))
  expect(sections).toContain('dashboard-battery-trend')
  expect(sections).not.toContain('dashboard-quick-nav')
  expect(page.root.findAllByProps({ className: 'dashboard-snapshot-badge' })).toHaveLength(0)
})

it('shows an explicitly bar-valued Tesla report without turning undated tires into alerts or history', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return respond({ cars })
    if (url.endsWith('/snapshot')) return respond({ source: 'fleet_api', units: { unit_of_pressure: 'bar' }, status: {
      state: 'online', tpms_details: { tpms_pressure_fl: 2.6, tpms_pressure_fr: 2.7, tpms_pressure_rl: 2.8, tpms_pressure_rr: 2.9 },
    } })
    if (url.endsWith('/data-readiness')) return respond({ items: [] })
    return respond({})
  })
  const page = await mount(false)
  const tires = page.root.findByProps({ className: 'dashboard-tpms' })
  const cards = tires.findAllByProps({ className: 'dashboard-info-card' })
  expect(cards.map(card => card.findByProps({ className: 'dashboard-info-value' }).children.join(''))).toEqual(['2.6 bar', '2.7 bar', '2.8 bar', '2.9 bar'])
  expect(tires.findAllByProps({ className: 'dashboard-info-hint' })).toHaveLength(0)
  const { readTpmsCache } = await import('../../services/tpms_cache')
  expect(readTpmsCache({ getStorageSync: (key: string) => platform.values.get(key) }, 'a', 'https://api.example.test', 'uid7').points).toEqual([])
})

it('uses the full charging HUD and lower three-column card without replacing missing current/energy with zero', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return respond({ cars })
    if (url.endsWith('/snapshot')) return respond({ source: 'fleet_api', observed_at: null, status: { state: 'charging',
      battery_details: { battery_level: 0, rated_battery_range: null, ideal_battery_range: 0, est_battery_range: 99 },
      charging_details: { charging_state: 'Charging', charger_power: 0, charger_voltage: 230, charger_actual_current: null, charge_energy_added: null, time_to_full_charge: 1.5, charge_limit_soc: 0 } } })
    if (url.endsWith('/data-readiness')) return respond({ items: [] })
    return respond({})
  })
  const page = await mount(false)
  const hud = page.root.findByProps({ className: 'dashboard-hud dashboard-hud-charging' })
  expect(hud.findAllByType('text').map(node => node.children.join('')).join(' ')).not.toContain('0 kWh')
  expect(hud.findByProps({ ariaLabel: '充电电压电流 230 V / 暂无数据' })).toBeDefined()
  const lower = page.root.findByProps({ className: 'dashboard-current-charge' })
  expect(lower.findByProps({ ariaLabel: '剩余时间 1.5h' })).toBeDefined()
  expect(lower.findByProps({ ariaLabel: '已充入 暂无数据' })).toBeDefined()
  expect(page.root.findAllByProps({ className: 'dashboard-snapshot-badge' })).toHaveLength(0)
  const dismiss = hud.findAllByType('button').find(node => node.children.join('') === '关闭浮窗')!
  await act(async () => { dismiss.props.onClick({ stopPropagation() {} }) })
  expect(page.root.findAllByProps({ className: 'dashboard-hud dashboard-hud-charging' })).toHaveLength(0)
  expect(page.root.findByProps({ className: 'dashboard-hud-collapsed' })).toBeDefined()
})
it('shows a real zero charging current even when voltage is missing', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return respond({ cars })
    if (url.endsWith('/snapshot')) return respond({ source: 'fleet_api', status: { state: 'charging', charging_details: { charging_state: 'Charging', charger_voltage: null, charger_actual_current: 0 } } })
    if (url.endsWith('/data-readiness')) return respond({ items: [] })
    return respond({})
  })
  const page = await mount(false)
  expect(page.root.findByProps({ ariaLabel: '充电电压电流 暂无数据 / 0 A' })).toBeDefined()
})

it.each(fixture.readiness_cases)('shared synthetic $id runs through the API normalizer and actual diagnostic component', async row => {
  vi.stubEnv('TARO_APP_API_BASE_URL', row.scope.origin)
  platform.values.set('matelink.wechat.session.v1', session(row.scope.account))
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return respond({ cars: [{ car_id: 7, vehicle_uid: row.scope.vehicle_uid }] })
    if (url.endsWith('/snapshot')) return respond({ status: row.rawStatus ?? {}, observed_at: row.rawStatus?.observed_at, source: row.rawStatus?.source })
    if (url.endsWith('/data-readiness')) return respond(row.readiness)
    return respond(row.pairing ?? {})
  })
  await mount()
  const steps = await diagnosticEvidence()
  const byKey = Object.fromEntries(steps.map(step => [step.key, step]))
  expect(byKey.qualification.state).toBe(row.expected.qualification)
  expect(byKey.history.state).toBe(row.expected.history)
  expect(byKey.receive.state).toBe(row.expected.receive)
  if (row.id === 'old_timestamp') expect(byKey.receive.freshness).toBe('stale_or_skewed')
  expect(visible()).toContain('订阅通知尚未接入（UNSUPPORTED）')
  expect(visible()).toContain('胎压为有界本机前台观测历史')
  const requestedPaths = platform.request.mock.calls.map(([request]) => new URL(request.url).pathname)
  expect(requestedPaths.sort()).toEqual([
    '/api/v1/cars',
    '/api/v1/cars/7/data-readiness',
    '/api/v1/cars/7/drives',
    '/api/v1/cars/7/last-observations',
    '/api/v1/cars/7/last-observations',
    '/api/v1/cars/7/nearby-charging-sites',
    '/api/matelink/v1/cars/7/snapshot',
    '/api/v1/cars/7/telemetry/pairing',
  ].sort())
  expect(requestedPaths).not.toContain('/api/v1/cars/7/places')
})

it('actual scoped local cache proves saved summaries independently of current quality or receipt', async () => {
  const { writeHistoryCache, historyCacheKey } = await import('../../services/history_cache')
  const origin = 'https://api.example.test'
  writeHistoryCache({ setStorageSync: (key, value) => platform.values.set(key, value) }, historyCacheKey('drives', 'other-account', 'uid7', origin), [{ id: 'private', qualityState: 'observed' }])
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  await mount()
  expect((await diagnosticEvidence())[4].state).toBe('UNKNOWN')
  writeHistoryCache({ setStorageSync: (key, value) => platform.values.set(key, value) }, historyCacheKey('drives', 'a', 'uid7', origin), [
    { id: 'incomplete', qualityState: 'incomplete' }, { id: 'quarantined', qualityState: 'quarantined' },
  ])
  await act(async () => { platform.show() }); await flush()
  const steps = await diagnosticEvidence()
  expect(steps[3].state).toBe('WARNING')
  expect(steps[4].state).toBe('PASS')
  expect(steps[4].summary).toContain('2 条历史摘要')
  expect(visible()).not.toContain('private')
  await choose(1)
  expect((await diagnosticEvidence())[4].state).toBe('UNKNOWN')
})

it('drops a delayed response after API origin changes without writing its status cache', async () => {
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/cars/7/snapshot')
    ? new Promise(resolve => { release = resolve }) : Promise.resolve(online(url)))
  await mount()
  const api = await import('../../services/api')
  const origin = vi.spyOn(api, 'getApiOrigin').mockReturnValue('https://other.example.test')
  await act(async () => { release(respond(report(-99))) }); await flush()
  expect(visible()).not.toContain('-99 kW')
  expect([...platform.values.keys()].some(key => key.startsWith('matelink.status.'))).toBe(false)
  origin.mockRestore()
})

it('rejects late evidence across a same-account logout and new session generation', async () => {
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/cars/7/snapshot')
    ? new Promise(resolve => { release = resolve }) : Promise.resolve(online(url)))
  await mount()
  const api = await import('../../services/api')
  await api.matelinkApi.logout()
  platform.values.set('matelink.wechat.session.v1', session('a'))
  await act(async () => { release(respond(report(-99))) }); await flush()
  expect(visible()).not.toContain('-99 kW')
  expect([...platform.values.keys()].some(key => key.startsWith('matelink.status.'))).toBe(false)
})

it('clears old account selection before a stale picker can expose another account vehicle', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  await mount()
  platform.values.set('matelink.wechat.session.v1', session('b'))
  const before = platform.request.mock.calls.length
  await choose(1)
  expect(visible()).not.toContain('Car A')
  expect(visible()).not.toContain('Car B')
  expect(visible()).not.toContain('-22 kW')
  expect(platform.request).toHaveBeenCalledTimes(before)
})

/** Real React page and API/cache layers; only the Taro platform is replaced. */
it('renders genuine zero, false and negative power without changing their meaning', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  await mount()
  expect(visible()).toContain('0%')
  expect(visible()).toContain('0 km')
  expect(visible()).toContain('0 km/h')
  expect(visible()).toContain('-11 kW')
  expect(visible()).toContain('未锁')
  expect(visible()).toContain('关闭')
  expect(renderer!.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
  expect(visible()).not.toContain('0.0000, 0.0000')
})

it('offline cached cars support only scoped display and selection, never numeric-ID requests', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  await mount()
  await choose(1)
  await choose(0)
  await act(async () => { platform.unload(); renderer!.unmount() }); renderer = null
  platform.request.mockReset().mockRejectedValue(Error('PRIVATE_UPSTREAM_DETAIL'))
  await mount()
  expect(visible()).toContain('-11 kW')
  expect(visible()).not.toContain('PRIVATE_UPSTREAM_DETAIL')
  expect(platform.request).toHaveBeenCalledTimes(1)
  await choose(1)
  expect(visible()).toContain('-22 kW')
  expect(platform.request).toHaveBeenCalledTimes(1)
})

it('keeps the cached report during a deferred refresh and rejects its late response after vehicle switch', async () => {
  let defer = false, release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (defer && url.endsWith('/cars/7/snapshot')) return new Promise(resolve => { release = resolve })
    return Promise.resolve(online(url))
  })
  await mount()
  expect(visible()).toContain('-11 kW')
  defer = true
  await act(async () => { platform.show() }); await flush()
  expect(visible()).toContain('-11 kW')
  await choose(1)
  expect(visible()).toContain('-22 kW')
  await act(async () => { release(respond(report(-99))) }); await flush()
  expect(visible()).toContain('-22 kW')
  expect(visible()).not.toContain('-99 kW')
})

it('clears account A data and drops its delayed status when account B becomes current', async () => {
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url, header }: { url: string; header: { Authorization?: string } }) => {
    if (url.endsWith('/cars') && header.Authorization === 'Bearer fixture-b') return Promise.resolve(respond({ cars: [cars[1]] }))
    if (url.endsWith('/cars/7/snapshot')) return new Promise(resolve => { release = resolve })
    return Promise.resolve(online(url))
  })
  await mount()
  platform.values.set('matelink.wechat.session.v1', session('b'))
  await act(async () => { platform.show() }); await flush()
  expect(visible()).toContain('Car B')
  expect(visible()).not.toContain('Car A')
  await act(async () => { release(respond(report(-99))) }); await flush()
  expect(visible()).toContain('-22 kW')
  expect(visible()).not.toContain('-99 kW')
})

it('invalid API configuration produces a safe page error without an unhandled fallback failure', async () => {
  vi.stubEnv('TARO_APP_API_BASE_URL', 'https://user:password@api.example.test')
  await mount()
  expect(visible()).toContain('服务地址尚未配置')
  expect(visible()).not.toContain('password')
  expect(platform.request).not.toHaveBeenCalled()
})

it('selection storage quota does not block online reports, vehicle images or an in-memory vehicle choice', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => online(url))
  platform.quota = true
  const assets = await import('../../services/vehicle_assets')
  const image = vi.spyOn(assets, 'ensureVehicleAsset').mockImplementation(async (plan, options) => {
    expect(options?.isCurrent?.()).toBe(true)
    return plan.assetPath!
  })
  try {
    await mount()
    await flush()
    expect(visible()).toContain('-11 kW')
    expect(image).toHaveBeenCalled()
    await choose(1)
    expect(visible()).toContain('Car B')
    expect(visible()).toContain('-22 kW')
    expect(platform.request.mock.calls.some(([value]) => value.url.endsWith('/cars/8/snapshot'))).toBe(true)
    expect(renderer!.root.findAllByProps({ className: 'dashboard-vehicle-placeholder dashboard-art-placeholder' })).toHaveLength(0)
  } finally { image.mockRestore() }
})

it('driving values follow App speed, recovery and gear order after actual unit parsing; no guessed gear', async () => {
 platform.request.mockImplementation(async ({ url }: { url: string }) => {
  if (url.endsWith('/cars')) return respond({ cars: [{ ...cars[0], model: '3', car_details: { trim_badging: '74D' } }] })
  if (url.endsWith('/snapshot')) return respond({ source: 'fleet_api', observed_at: 'bad', units: { unit_of_length: 'mi', unit_of_temperature: 'F' }, status: {
   state: 'driving', battery_details: { battery_level: 0, rated_battery_range: null, ideal_battery_range: 10 },
   driving_details: { speed: 10, power: -11, shift_state: ' d ' }, climate_details: { inside_temp: 32, outside_temp: -4 },
  } })
  return url.endsWith('/data-readiness') ? respond({ items: [] }) : respond({})
 })
 const page = await mount(false)
 const strip = page.root.findByProps({ className: 'dashboard-driving-strip' })
 expect(strip.children.map(node => typeof node === 'string' ? node : node.props.ariaLabel)).toEqual(['速度 16 km/h', '回收 11 kW，原始功率 -11 kW', '挡位 D'])
 expect(page.root.findByProps({ ariaLabel: '续航 16 km' })).toBeDefined()
 expect(page.root.findByProps({ ariaLabel: '车内 0.0°C' })).toBeDefined()
 expect(page.root.findByProps({ ariaLabel: '车外 -20.0°C' })).toBeDefined()
 expect(visible()).toContain('电量')
 expect(page.root.findAllByProps({ className: 'dashboard-snapshot-badge' })).toHaveLength(0)
 const Hero = (await import('../../components/dashboard/DashboardParts')).DashboardHero
 expect(page.root.findByType(Hero).props.status.power).toBe(-11)
 expect(page.root.findByType(Hero).props.status.batteryLevel).toBe(0)
 expect(page.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
 await act(async () => { page.root.findByProps({ ariaLabel: '位置 暂无数据' }).props.onClick() })
 expect(page.root.findAllByProps({ className: 'diagnostic-steps' }).length || visible().includes('数据接收')).toBeTruthy()
 expect(platform.navigateTo).not.toHaveBeenCalled()
})

it('fresh source metadata cannot become LIVE without time and cached reopen never restores private location', async () => {
 const stamp = new Date().toISOString()
 platform.request.mockImplementation(async ({ url }: { url: string }) => {
  if (url.endsWith('/cars')) return respond({ cars: [{ ...cars[0], model: 'y' }] })
  if (url.endsWith('/snapshot')) return respond({ source: 'live_mqtt', observed_at: stamp, status: { state: 'online', battery_details: { battery_level: 0, rated_battery_range: 0 }, car_geodata: { latitude: 31.2, longitude: 121.5, geofence: 'Private live position' } } })
  return url.endsWith('/data-readiness') ? respond({ items: [] }) : respond({})
 })
 await mount(false)
 expect(visible()).not.toContain('实时数据')
 await act(async () => { platform.hide(); renderer!.unmount() }); renderer = null
 platform.request.mockReset().mockRejectedValue(Error('offline'))
 const page = await mount(false)
 expect(page.root.findAllByProps({ className: 'dashboard-snapshot-badge' })).toHaveLength(0)
 expect(page.root.findByProps({ className: 'dashboard-soc-value' }).children.join('')).toBe('0%')
 expect(page.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
 expect(visible()).not.toContain('Private live position')
 expect(platform.request).toHaveBeenCalledTimes(1)
 expect(page.root.findByType('vehicle-asset' as React.ElementType)).toBeDefined()
})

it('status failure uses the App partial dashboard and real car configuration, without fake totals, while appearance selection stays usable', async () => {
 platform.request.mockImplementation(async ({ url }: { url: string }) => {
  if (url.endsWith('/cars')) return respond({ cars: [{ ...cars[0], model: 'Y', car_details: { trim_badging: 'P' }, car_exterior: { exterior_color: 'White', wheel_type: 'Gemini19' } }] })
  if (url.endsWith('/snapshot')) throw Error('offline')
  return url.endsWith('/data-readiness') ? respond({ items: [] }) : respond({})
 })
 const page = await mount(false)
 expect(page.root.findByProps({ className: 'dashboard-partial' })).toBeDefined()
 expect(page.root.findByType('vehicle-asset' as React.ElementType)).toBeDefined()
 expect(visible()).not.toContain('总行程')
 expect(visible()).not.toContain('总充电')
 expect(visible()).toContain('Model Y · 性能版')
 const camera = page.root.findByProps({ ariaLabel: '选择车辆外观' })
 expect(camera.props.disabled).toBe(false)
 await act(async () => { camera.props.onClick({ stopPropagation() {} }) })
 expect(page.root.findByProps({ className: 'appearance-dialog' })).toBeDefined()
 expect(visible()).not.toContain('待接入')
})

it('keeps the dashboard map-free and opens the dedicated location page', async () => {
 platform.request.mockImplementation(async ({ url }: { url: string }) => {
  if (url.endsWith('/cars')) return respond({ cars })
  if (url.endsWith('/snapshot')) return respond({ status: { car_geodata: { latitude: 31.2, longitude: 121.5 } } })
  return url.endsWith('/data-readiness') ? respond({ items: [] }) : respond({})
 })
 const page = await mount(false)
 expect(page.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
 const location = page.root.findAllByProps({ className: 'dashboard-info-card' })
   .find(card => card.findByProps({ className: 'dashboard-info-label' }).children.join('') === '位置')!
 expect(location.findByProps({ className: 'dashboard-info-value' }).children.join('')).toBe('已获取位置 · 点击查看地图')
 await act(async () => { location.props.onClick() })
 expect(platform.navigateTo).toHaveBeenCalledWith({ url: '/pages/tools/index?kind=location' })
 expect(page.root.findAllByType('button').some(node => node.children.join('') === '重试地图')).toBe(false)
})
it('does not invent P or put a driving strip on an online status from speed alone', async () => {
 platform.request.mockImplementation(async ({url}: {url:string}) => {
  if(url.endsWith('/cars')) return respond({cars})
  if(url.endsWith('/snapshot')) return respond({status:{ state:'online',driving_details:{speed:10,power:0,shift_state:'unknown'} }})
  return url.endsWith('/data-readiness') ? respond({items:[]}) : respond({})
 })
 const page=await mount(false)
 expect(page.root.findByProps({className:'dashboard-hud dashboard-hud-driving'})).toBeDefined()
 expect(page.root.findAllByProps({className:'dashboard-driving-strip'})).toHaveLength(0)
 expect(page.root.findAllByProps({className:'dashboard-hud-gear'})).toHaveLength(0)
})

it('[QA nearby] ignores an old vehicle nearby response after switching vehicles', async () => {
  let releaseOld!: (value: unknown) => void
  const site = (name: string) => ({ name, type: 'supercharger', latitude: 30.28, longitude: 120.16, distance_km: 1.2, available_stalls: 1, total_stalls: 2, site_closed: false })
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.includes('/cars/7/nearby-charging-sites')) return new Promise(resolve => { releaseOld = resolve })
    if (url.includes('/cars/8/nearby-charging-sites')) return Promise.resolve(respond({ sites: [site('合成B站')], meta: { source: 'fleet_api' } }))
    return Promise.resolve(online(url))
  })
  await mount(false)
  expect(releaseOld).toBeTypeOf('function')
  await choose(1)
  await flush()
  expect(visible()).toContain('Car B')
  expect(visible()).toContain('合成B站')
  await act(async () => { releaseOld(respond({ sites: [site('合成A旧站')], meta: { source: 'fleet_api' } })) })
  await flush()
  expect(visible()).toContain('合成B站')
  expect(visible()).not.toContain('合成A旧站')
})

it('[QA nearby] shows a retryable error when the first nearby request fails', async () => {
  let fail = true
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.includes('/nearby-charging-sites')) return fail
      ? Promise.reject(Error('synthetic nearby failure'))
      : Promise.resolve(nearbyResponse([{ name: '重试后的合成站', type: 'supercharger', latitude: 30.28, longitude: 120.16 }]))
    return Promise.resolve(online(url))
  })
  await mount(false)
  await flush()
  expect(platform.request.mock.calls.some(([request]) => request.url.includes('/nearby-charging-sites'))).toBe(true)
  expect(visible()).toContain('附近充电站加载失败，请重试。')
  expect(visible()).toContain('重试')
  fail = false
  const error = renderer!.root.findByProps({ className: 'nearby-error' })
  await act(async () => { error.findByType('button' as React.ElementType).props.onClick() }); await flush()
  expect(visible()).toContain('重试后的合成站')
  expect(visible()).not.toContain('附近充电站加载失败，请重试。')
})
it('keeps the new vehicle nearby loading state when an old request finishes', async () => {
  let oldFinish!: (value: unknown) => void, newFinish!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.includes('/cars/7/nearby-charging-sites')) return new Promise(resolve => { oldFinish = resolve })
    if (url.includes('/cars/8/nearby-charging-sites')) return new Promise(resolve => { newFinish = resolve })
    return Promise.resolve(online(url))
  })
  await mount(false)
  await choose(1)
  expect(newFinish).toBeTypeOf('function')
  await act(async () => { oldFinish(nearbyResponse([])) }); await flush()
  expect(visible()).toContain('正在搜索附近充电站')
  await act(async () => { newFinish(nearbyResponse([])) }); await flush()
  expect(visible()).not.toContain('正在搜索附近充电站')
})

it('retries an interrupted nearby request when returning to the page', async () => {
  let firstFinish!: (value: unknown) => void
  let calls = 0
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.includes('/nearby-charging-sites')) {
      calls += 1
      if (calls === 1) return new Promise(resolve => { firstFinish = resolve })
      return Promise.resolve(nearbyResponse([{ name: '返回后的合成站', type: 'supercharger', latitude: 30.28, longitude: 120.16 }]))
    }
    return Promise.resolve(online(url))
  })
  await mount(false)
  expect(firstFinish).toBeTypeOf('function')
  await act(async () => { platform.hide(); platform.show() }); await flush()
  expect(calls).toBe(2)
  expect(visible()).toContain('返回后的合成站')
  await act(async () => { firstFinish(nearbyResponse([{ name: '离开前的旧站', type: 'supercharger', latitude: 30.28, longitude: 120.16 }])) }); await flush()
  expect(visible()).toContain('返回后的合成站')
  expect(visible()).not.toContain('离开前的旧站')
})
it('rejects an old account nearby result after another account loads', async () => {
  let oldFinish!: (value: unknown) => void
  platform.request.mockImplementation(({ url, header }: { url: string; header: { Authorization?: string } }) => {
    if (url.includes('/nearby-charging-sites')) {
      if (header.Authorization === 'Bearer fixture-a') return new Promise(resolve => { oldFinish = resolve })
      return Promise.resolve(nearbyResponse([{ name: '新账号合成站', type: 'supercharger', latitude: 30.28, longitude: 120.16 }]))
    }
    return Promise.resolve(online(url))
  })
  await mount(false)
  expect(oldFinish).toBeTypeOf('function')
  platform.values.set('matelink.wechat.session.v1', session('b'))
  await act(async () => { platform.show() }); await flush()
  expect(visible()).toContain('新账号合成站')
  await act(async () => { oldFinish(nearbyResponse([{ name: '旧账号合成站', type: 'supercharger', latitude: 30.28, longitude: 120.16 }])) }); await flush()
  expect(visible()).toContain('新账号合成站')
  expect(visible()).not.toContain('旧账号合成站')
})
it('clears old nearby sites when automatic vehicle fallback shows a cached snapshot', async () => {
  let fallback = false, finishSnapshot!: (value: unknown) => void
  const site = (name: string) => ({ name, type: 'supercharger', latitude: 30.28, longitude: 120.16 })
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (fallback && url.endsWith('/cars')) return Promise.resolve(respond({ cars: [cars[1]] }))
    if (fallback && url.endsWith('/cars/8/snapshot')) return new Promise(resolve => { finishSnapshot = resolve })
    if (url.endsWith('/cars/8/snapshot')) return Promise.resolve(respond({ status: { ...report(-22).status, battery_details: { battery_level: 68 } } }))
    if (url.includes('/cars/7/nearby-charging-sites')) return Promise.resolve(nearbyResponse([site('上一辆车合成站')]))
    if (url.includes('/cars/8/nearby-charging-sites')) return Promise.resolve(nearbyResponse([site('另一辆车合成站')]))
    return Promise.resolve(online(url))
  })
  await mount(false)
  await choose(1)
  await choose(0)
  expect(visible()).toContain('上一辆车合成站')
  fallback = true
  await act(async () => { platform.show() }); await flush()
  expect(finishSnapshot).toBeTypeOf('function')
  expect(visible()).toContain('Car B')
  expect(visible()).toContain('68%')
  expect(visible()).not.toContain('上一辆车合成站')
  await act(async () => { finishSnapshot(respond(report(-22))) }); await flush()
  expect(visible()).toContain('另一辆车合成站')
})

it('does not carry cached nearby refresh metadata into an offline different vehicle', async () => {
  let failNearby = false, offline = false
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (offline) return Promise.reject(Error('synthetic offline'))
    if (url.includes('/nearby-charging-sites')) {
      if (failNearby) return Promise.reject(Error('synthetic nearby failure'))
      return Promise.resolve(nearbyResponse([]))
    }
    if (url.endsWith('/cars/8/snapshot')) return Promise.resolve(respond({ status: { ...report(-22).status, battery_details: { battery_level: 68 } } }))
    return Promise.resolve(online(url))
  })
  await mount(false)
  await choose(1)
  await choose(0)
  failNearby = true
  const header = renderer!.root.findByProps({ className: 'nearby-card-header' })
  await act(async () => { header.findByProps({ className: 'dashboard-icon-button' }).props.onClick() }); await flush()
  expect(renderer!.root.findAllByProps({ className: 'nearby-error' })).toHaveLength(0)
  expect(renderer!.root.findByProps({ className: 'dashboard-source-entry' }).props.ariaLabel).toContain('部分数据读取失败')
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-source-entry' }).props.onClick() })
  expect(visible()).toContain('network_error')
  offline = true
  await act(async () => { platform.show() }); await flush()
  await choose(1)
  expect(visible()).toContain('Car B')
  expect(visible()).toContain('68%')
  expect(visible()).not.toContain('附近充电站加载失败，请重试。')
  expect(visible()).not.toContain('附近站点本次刷新失败')
})


it('retains the nearby provider error code for the explanation', async () => {
  platform.request.mockImplementation(({ url }: { url: string }) => url.includes('/nearby-charging-sites')
    ? Promise.resolve({ statusCode: 429, data: { error: 'tesla_rate_limited' }, header: {} }) : Promise.resolve(online(url)))
  await mount(false); await flush()
  expect(visible()).toContain('附近充电站加载失败')
  expect(visible()).toContain('重试')
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-source-entry' }).props.onClick() })
  expect(visible()).toContain('tesla_rate_limited')
})


it('shows last observed values without turning them into live state or commands', async () => {
  const old = (value: number, unit: string) => ({ value, unit, observed_at: '2026-11-01T00:00:00Z', source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality: 'last_observed' })
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/last-observations')) return respond({ car_id: 7, fields: { battery_level: old(0, '%'), odometer_km: old(100, 'km'), inside_temp_c: old(-5, 'C') } })
    if (url.endsWith('/snapshot')) return respond({ status: { state: 'offline', battery_details: {}, climate_details: {}, odometer: null } })
    return online(url)
  })
  await mount(false); await flush()
  expect(visible()).toContain('上次观测')
  expect(visible()).toContain('0%')
  expect(visible()).toContain('-5.0°C')
  expect(renderer!.root.findAllByProps({ className: 'dashboard-source-entry' })).toHaveLength(1)
  expect(renderer!.root.findAllByProps({ ariaLabel: '查看上次观测说明' })).toHaveLength(0)
  expect(visible()).not.toContain('2026-11-01T00:00:00Z')
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-source-entry' }).props.onClick() })
  expect(visible()).toContain('不代表实时状态')
  expect(visible()).toContain('2026-11-01T00:00:00Z')
  expect(visible()).toContain('telemetry_mqtt')
  expect(visible()).toContain('collector_received_at')
  const Remote = (await import('../../components/dashboard/VehicleRemoteSections')).default
  expect(renderer!.root.findByType(Remote).props.status.batteryLevel).toBeNull()
})


it('discards late old-car last observations without writing that cache', async () => {
  let finishOld!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.includes('/cars/7/last-observations')) return new Promise(resolve => { finishOld = resolve })
    if (url.includes('/cars/8/last-observations')) return Promise.resolve(respond({ car_id: 8, fields: {} }))
    return Promise.resolve(online(url))
  })
  await mount(false); expect(finishOld).toBeTypeOf('function')
  await choose(1); await flush()
  await act(async () => { finishOld(respond({ car_id: 7, fields: { battery_level: { value: 78, unit: '%', observed_at: '2026-11-01T00:00:00Z', source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality: 'last_observed' } } })) }); await flush()
  expect([...platform.values.keys()].some(key => key.startsWith('matelink.last-observations.v1.') && key.endsWith('.uid7'))).toBe(false)
  expect(visible()).not.toContain('78%')
})


it('renders SOC loading on the first expanded frame before the request settles', async () => {
  let finish!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => url.includes('/soc-history?days=')
    ? new Promise(resolve => { finish = resolve }) : Promise.resolve(online(url)))
  await mount(false)
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-battery-trend' }).props.onClick() })
  expect(finish).toBeTypeOf('function')
  expect(platform.socRenders[0]).toBe(true)
  expect(visible()).toContain('正在读取电量记录')
  await act(async () => { finish({ statusCode: 503, data: { error: 'soc_history_unavailable' }, header: {} }) }); await flush()
  expect(visible()).not.toContain('正在读取电量记录')
  expect(visible()).toContain('电量历史读取失败')
  expect(visible()).not.toContain('HTTP 503')
  await act(async () => { renderer!.root.findByProps({ ariaLabel: '查看电量数据说明' }).props.onClick({ stopPropagation() {} }) })
  expect(platform.showModal.mock.lastCall?.[0].content).toContain('HTTP 503')
  platform.socRenders.length = 0
  await act(async () => { renderer!.root.findByProps({ ariaLabel: '重试电量历史' }).props.onClick() })
  expect(platform.socRenders[0]).toBe(true)
  expect(visible()).toContain('正在读取电量记录')
  const end = Date.now()
  await act(async () => { finish(respond({ car_id: 7, samples: [], meta: { days: 7, unit: 'percent', aggregation: 'last_observation_per_utc_hour', window_start: new Date(end - 7 * 86400000).toISOString(), window_end: new Date(end).toISOString(), conflict_hours: 0, partial: false, rejected_charge_points: 0, rejected_charge_sessions: 0 } })) }); await flush()
  expect(visible()).not.toContain('正在读取电量记录')
  expect(visible()).toContain('该时间窗未返回通过校验的电量观测')
  await act(async () => { renderer!.root.findByProps({ ariaLabel: '查看电量数据说明' }).props.onClick({ stopPropagation() {} }) })
  expect(platform.showModal.mock.lastCall?.[0].content).toContain('独立SOC历史尚无合格观测')
  expect(platform.showModal.mock.lastCall?.[0].content).not.toContain('HTTP 503')
  expect(visible()).not.toContain('电量历史读取失败')
  expect(renderer!.root.findAllByProps({ ariaLabel: '重试电量历史' })).toHaveLength(0)
  expect(platform.request.mock.calls.filter(([request]) => request.url.endsWith('/soc-history?days=7'))).toHaveLength(2)
})

it('keeps tire cards free of duplicate dates and opens complete evidence from the single source entry', async () => {
  const observed_at = '2026-11-01T00:00:00Z'
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/last-observations')) return respond({ car_id: 7, fields: { tpms_pressure_fl: { value: 2.5, unit: 'bar', observed_at, source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality: 'last_observed' } } })
    if (url.endsWith('/snapshot')) return respond({ status: { state: 'offline', battery_details: {}, climate_details: {} } })
    return online(url)
  })
  await mount(false); await flush()
  const tire = renderer!.root.findByProps({ ariaLabel: '左前轮 2.5 bar' })
  expect(tire.findAllByType('button')).toHaveLength(0)
  expect(visible()).not.toContain(observed_at)
  expect(renderer!.root.findByProps({ className: 'dashboard-source-entry' }).props.ariaLabel).toContain('含上次观测')
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-source-entry' }).props.onClick() })
  expect(visible()).toContain(observed_at)
  expect(visible()).toContain('telemetry_mqtt')
  expect(visible()).toContain('last_observed')
  expect(visible()).toContain('不参与车辆控制或胎压告警')
})


it('prefers a current genuine zero over old observations and keeps the original evidence in source details', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/last-observations')
    ? respond({ car_id: 7, fields: { battery_level: { value: 78, unit: '%', observed_at: '2026-11-01T00:00:00Z', source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality: 'last_observed' } } }) : online(url))
  await mount(false); await flush()
  expect(visible()).toContain('0%')
  expect(visible()).not.toContain('78%')
  expect(visible()).not.toContain('2026-11-01T00:00:00Z')
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-source-entry' }).props.onClick() })
  const fields = renderer!.root.findAllByProps({ className: 'dashboard-source-field' })
  expect(fields[0]!.findAllByType('text')[0]!.children.join('')).toBe('电量 · 本次状态报告')
  expect(visible()).toContain('2026-11-01T00:00:00Z')
})

it('retains the matching SOC cache through a failed refresh and retries the same window without hiding the chart', async () => {
  let mode: 'ok' | 'pending' = 'ok', finish!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.includes('/soc-history?days=')) {
      if (mode === 'pending') return new Promise(resolve => { finish = resolve })
      return Promise.resolve(socResponse(7, 7, 67))
    }
    return Promise.resolve(online(url))
  })
  await mount(false)
  const heading = renderer!.root.findByProps({ className: 'dashboard-battery-trend' })
  await act(async () => { heading.props.onClick() }); await flush()
  expect(renderer!.root.findByProps({ className: 'dashboard-soc-latest' }).children.join('')).toBe('67%')
  await act(async () => { heading.props.onClick() })
  mode = 'pending'
  await act(async () => { heading.props.onClick() })
  expect(visible()).not.toContain('本机缓存 · 正在显示上次电量记录')
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-source-entry' }).props.onClick() })
  expect(visible()).toContain('当前展示本机缓存')
  expect(renderer!.root.findByProps({ className: 'dashboard-soc-latest' }).children.join('')).toBe('67%')
  await act(async () => { finish({ statusCode: 503, data: { error: 'soc_history_unavailable' }, header: {} }) }); await flush()
  expect(visible()).toContain('电量历史读取失败')
  expect(renderer!.root.findByProps({ className: 'dashboard-soc-latest' }).children.join('')).toBe('67%')
  expect(renderer!.root.findAllByType('canvas').filter(node => node.props.id === 'dashboard-soc-trend-canvas')).toHaveLength(1)
  mode = 'ok'
  await act(async () => { renderer!.root.findByProps({ ariaLabel: '重试电量历史' }).props.onClick() }); await flush()
  expect(visible()).not.toContain('电量历史读取失败')
  expect(visible()).not.toContain('本机缓存 · 正在显示上次电量记录')
})

it('reopens independently persisted 7/30-day SOC histories offline after module state is discarded', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/soc-history?days=7')) return socResponse(7, 7, 61)
    if (url.endsWith('/soc-history?days=30')) return socResponse(7, 30, 63.25)
    return online(url)
  })
  await mount(false)
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-battery-trend' }).props.onClick() }); await flush()
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-soc-window dashboard-soc-window-30 ' }).props.onClick() }); await flush()
  expect(renderer!.root.findByProps({ className: 'dashboard-soc-latest' }).children.join('')).toBe('63.25%')
  await act(async () => { platform.unload(); renderer!.unmount() }); renderer = null
  const persisted = JSON.parse(JSON.stringify([...platform.values])) as [string, unknown][]
  platform.values.clear(); persisted.forEach(([key, value]) => platform.values.set(key, value))
  vi.resetModules()
  platform.request.mockReset().mockRejectedValue(Error('offline'))
  await mount(false)
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-battery-trend' }).props.onClick() }); await flush()
  expect(renderer!.root.findByProps({ className: 'dashboard-soc-latest' }).children.join('')).toBe('61%')
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-soc-window dashboard-soc-window-30 ' }).props.onClick() }); await flush()
  expect(renderer!.root.findByProps({ className: 'dashboard-soc-latest' }).children.join('')).toBe('63.25%')
  expect(platform.request.mock.calls.some(([request]) => request.url.includes('/soc-history'))).toBe(false)
})

it('renders loading for 30 days and rejects a delayed 7-day result after the window changes', async () => {
  let finishWeek!: (value: unknown) => void, finishMonth!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/soc-history?days=7')) return new Promise(resolve => { finishWeek = resolve })
    if (url.endsWith('/soc-history?days=30')) return new Promise(resolve => { finishMonth = resolve })
    return Promise.resolve(online(url))
  })
  await mount(false)
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-battery-trend' }).props.onClick() })
  platform.socRenders.length = 0
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-soc-window dashboard-soc-window-30 ' }).props.onClick() })
  expect(platform.socRenders[0]).toBe(true)
  expect(visible()).toContain('正在读取电量记录')
  await act(async () => { finishWeek(socResponse(7, 7, 91)) }); await flush()
  expect(renderer!.root.findAllByProps({ className: 'dashboard-soc-latest' })).toHaveLength(0)
  expect(visible()).toContain('正在读取电量记录')
  await act(async () => { finishMonth(socResponse(7, 30, 62)) }); await flush()
  expect(renderer!.root.findByProps({ className: 'dashboard-soc-latest' }).children.join('')).toBe('62%')
  expect(platform.canvasDraw).toHaveBeenCalled()
  expect(visible()).not.toContain('正在读取电量记录')
})

it('rejects a delayed SOC result after switching vehicles without writing the old vehicle cache', async () => {
  let finishOld!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.includes('/cars/7/soc-history')) return new Promise(resolve => { finishOld = resolve })
    if (url.includes('/cars/8/soc-history')) return Promise.resolve(socResponse(8, 7, 53))
    return Promise.resolve(online(url))
  })
  await mount(false)
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-battery-trend' }).props.onClick() })
  await choose(1); await flush()
  expect(renderer!.root.findByProps({ className: 'dashboard-soc-latest' }).children.join('')).toBe('53%')
  await act(async () => { finishOld(socResponse(7, 7, 91)) }); await flush()
  expect(renderer!.root.findByProps({ className: 'dashboard-soc-latest' }).children.join('')).toBe('53%')
  expect([...platform.values.keys()].some(key => key.startsWith('matelink.soc-history.v1.') && key.includes('.uid7.'))).toBe(false)
})

it('exposes the exact snapshot failure through the top source entry without a false online claim', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/snapshot')
    ? { statusCode: 408, data: { error: 'tesla_timeout' }, header: {} } : online(url))
  await mount(false)
  expect(renderer!.root.findByProps({ className: 'dashboard-source-entry' }).props.ariaLabel).toBe('查看数据来源：状态读取失败')
  await act(async () => { renderer!.root.findByProps({ className: 'dashboard-source-entry' }).props.onClick() })
  expect(visible()).toContain('HTTP 408')
  expect(visible()).toContain('tesla_timeout')
})
