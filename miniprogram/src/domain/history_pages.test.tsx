import React from 'react'
import TestRenderer, { act, type ReactTestRenderer, type ReactTestInstance } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Charge, Drive } from '../services/types'
import { historyCacheKey } from '../services/history_cache'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const sharedCases = (JSON.parse(readFileSync(resolve(process.cwd(), '../fixtures/miniprogram-app-parity-v1.json'), 'utf8')) as {
  cases: { name: string; car: Record<string, unknown>; response: unknown; previousResponse?: unknown;
    expected: { distanceKm: number; energyKwh: number | null; averageKwh100km: number | null; quality: string } }[]
}).cases

const platform = vi.hoisted(() => ({
  request: vi.fn(), values: new Map<string, unknown>(), failStorage: false, writes: [] as string[],
  navigateTo: vi.fn(), showModal: vi.fn().mockResolvedValue({ confirm: true, cancel: false }),
  hideTabBar: vi.fn(), showTabBar: vi.fn(), pageScrollTo: vi.fn(), scroll: ((_event: { scrollTop: number }) => {}) as (event: { scrollTop: number }) => void,
  show: (() => {}) as () => void, hide: (() => {}) as () => void, unload: (() => {}) as () => void,
}))
vi.mock('@tarojs/components', () => ({ View: 'view', Text: 'text', Button: 'button', Picker: 'picker', Image: 'image', ScrollView: 'scroll-view' }))
vi.mock('@tarojs/taro', () => ({
  default: {
    request: platform.request,
    navigateTo: platform.navigateTo,
    showModal: platform.showModal,
    hideTabBar: platform.hideTabBar, showTabBar: platform.showTabBar, pageScrollTo: platform.pageScrollTo,
    getStorageSync: (key: string) => platform.values.get(key),
    setStorageSync: (key: string, value: unknown) => { if (platform.failStorage) throw new Error('synthetic quota'); platform.writes.push(key); platform.values.set(key, value) },
    removeStorageSync: (key: string) => platform.values.delete(key),
    getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }),
  },
  useDidShow: (callback: () => void) => { platform.show = callback },
  useDidHide: (callback: () => void) => { platform.hide = callback },
  useUnload: (callback: () => void) => { platform.unload = callback },
  usePageScroll: (callback: (event: { scrollTop: number }) => void) => { platform.scroll = callback },
}))

let renderer: ReactTestRenderer | null = null
beforeEach(() => {
  vi.resetModules(); vi.stubEnv('TARO_APP_API_BASE_URL', 'https://api.example.test')
  platform.values.clear(); platform.writes = []; platform.failStorage = false; platform.request.mockReset()
  platform.navigateTo.mockReset()
  platform.showModal.mockClear()
  platform.hideTabBar.mockReset(); platform.showTabBar.mockReset(); platform.pageScrollTo.mockReset()
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', accessToken: 'synthetic-access', refreshToken: null, expiresAt: null, userId: 'user-a', linkRequired: false })
  // These fixtures describe fixed October 14 history; keep the historical tests
  // on an explicit all-time selection instead of depending on the wall clock.
  for (const kind of ['drives', 'charges'] as const) for (const uid of ['uid7', 'uid8', 'fixture-vehicle']) platform.values.set(`${historyCacheKey(kind, 'user-a', uid, 'https://api.example.test')}.query`, { startDate: '', endDate: '', minDistanceKm: 0 })
})
afterEach(async () => {
  if (renderer) { await act(async () => { platform.unload(); renderer!.unmount() }); renderer = null }
  vi.unstubAllEnvs()
  vi.useRealTimers()
})
const start = '2026-10-14T00:00:00Z', end = '2026-10-14T00:01:00Z'
const summary = { drive_id: 1, session_id: 'session-1', start_date: start, end_date: end,
  source: 'telemetry_mqtt', quality_state: 'observed', duration_min: 1,
  odometer_details: { odometer_distance: 2 }, battery_details: { start_battery_level: 80, end_battery_level: 79 } }
const reported = { ...summary, energy_contract: { version: 1, net_energy: { value_kwh: -0.25, unit: 'kWh', method: 'api_reported_net', measurement_point: 'reported_net', source: 'telemetry_mqtt', source_field: 'energy_consumed_net', quality: 'reported', start_date: start, end_date: end, time_basis: 'source_report', coverage_kind: 'provider_report' } } }
const unknown = { ...reported, energy_contract: { version: 1, net_energy: { ...reported.energy_contract.net_energy, value_kwh: null, quality: 'unknown', reason: 'no_verified_driving_net_energy' } } }
const cars = [{ car_id: 7, vehicle_uid: 'uid7', name: 'Car A' }, { car_id: 8, vehicle_uid: 'uid8', name: 'Car B' }]
function respond(data: unknown) { return { statusCode: 200, data: { data }, header: {} } }
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
function fixtureDay() {
  const date = new Date(start)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
async function selectFixtureDay(page: ReactTestRenderer) {
  const key = fixtureDay()
  const button = page.root.findAllByProps({ className: 'day-stack-date' }).find(node => String(node.props.ariaLabel || '').includes(key))
  if (button) { await act(async () => { button.props.onClick() }); await flush() }
}
async function mount(kind: 'drives' | 'charges') {
  const Page = (kind === 'drives' ? await import('../pages/drives/index') : await import('../pages/charges/index')).default
  await act(async () => { renderer = TestRenderer.create(React.createElement(Page)) })
  await act(async () => { platform.show() }); await flush()
  if (kind === 'drives') await selectFixtureDay(renderer!)
  return renderer!
}

async function click(record: ReactTestRenderer, text: string) {
  const button = record.root.findAllByType('button').find(node => node.children.join('') === text)
  expect(button, text).toBeDefined()
  await act(async () => { button!.props.onClick({ stopPropagation: vi.fn() }) }); await flush()
}

async function expectSummaryNotice(page: ReactTestRenderer, expected: string, kind: 'drives' | 'charges' = 'drives') {
  expect(JSON.stringify(page.toJSON())).not.toContain(expected)
  await act(async () => { page.root.findByProps({ ariaLabel: '查看汇总说明' }).props.onClick({ stopPropagation() {} }) })
  expect(platform.showModal.mock.lastCall?.[0].content).toContain(expected)
  expect(page.root.findAllByProps({ ariaLabel: kind === 'drives' ? '查看行程数据来源' : '查看充电数据来源' })).toHaveLength(0)
}

/** Actual pages -> actual API adapter -> fake Taro transport -> actual controllers/scoped storage.
 * No controller, API, energy projection or React page is mocked. */
describe('history pages consume canonical data across layers', () => {
  it('shows same-owner cached drives while vehicle verification is delayed', async () => {
    let delayCars = false
    let releaseCars: ((response: unknown) => void) | undefined
    platform.request.mockImplementation(({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return delayCars ? new Promise(resolve => { releaseCars = resolve }) : Promise.resolve(respond({ cars }))
      return Promise.resolve(respond({ drives: [reported], meta: { page: 1, show: 20, total_pages: 1 } }))
    })
    const page = await mount('drives')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    delayCars = true
    await act(async () => { page.root.findAllByType('button').find(node => node.children.join('') === '刷新')!.props.onClick() }); await flush()
    expect(releaseCars).toBeDefined()
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    const before = platform.request.mock.calls.length
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    expect(platform.request.mock.calls.slice(before).some(([request]) => (request as { url: string }).url.includes('/drives/1'))).toBe(false)
    delayCars = false
    await act(async () => { releaseCars!(respond({ cars })) }); await flush()
  })

  it.each(['drives', 'charges'] as const)('writes a one-page $kind response only once', async kind => {
    const row = kind === 'drives' ? reported : { charge_id: 1, session_id: 'single-charge', start_date: start, end_date: end, source: 'teslamate_archive', quality_state: 'observed', charge_energy_added: 2 }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      return respond({ [kind]: [row], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    await mount(kind)
    const key = historyCacheKey(kind, 'user-a', 'uid7', 'https://api.example.test')
    expect(platform.writes.filter(item => item === key)).toHaveLength(1)
  })

  it.each(['drives', 'charges'] as const)('persists accepted background $kind pages without advancing visible list', async kind => {
    const raw = (id: number) => kind === 'drives' ? { ...reported, drive_id: id, session_id: `persist-${id}` } :
      { charge_id: id, session_id: `persist-${id}`, start_date: start, end_date: end, source: 'teslamate_archive', quality_state: 'observed', charge_energy_added: id }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      const page = Number(new URL(url).searchParams.get('page') || 1)
      return respond({ [kind]: [raw(page)], meta: { page, show: 20, total_pages: 2 } })
    })
    const page = await mount(kind)
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    const { readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
    const cached = readHistoryCache<Drive | Charge>(storage, historyCacheKey(kind, 'user-a', 'uid7', 'https://api.example.test'))
    expect(cached.map(row => row.id).sort()).toEqual(['1', '2'])
  })

  it.each(['drives', 'charges'] as const)('keeps online $kind results when background cache persistence fails', async kind => {
    let releasePage: ((response: unknown) => void) | undefined
    const raw = (id: number) => kind === 'drives' ? { ...reported, drive_id: id, session_id: `quota-${id}` } :
      { charge_id: id, session_id: `quota-${id}`, start_date: start, end_date: end, source: 'teslamate_archive', quality_state: 'observed', charge_energy_added: id }
    platform.request.mockImplementation(({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return Promise.resolve(respond({ cars }))
      if (url.endsWith('/current')) return Promise.resolve(respond({ charge: null }))
      const page = Number(new URL(url).searchParams.get('page') || 1)
      return page === 2 ? new Promise(resolve => { releasePage = resolve }) : Promise.resolve(respond({ [kind]: [raw(1)], meta: { page, show: 20, total_pages: 2 } }))
    })
    const page = await mount(kind)
    expect(releasePage).toBeDefined()
    platform.failStorage = true
    await act(async () => { releasePage!(respond({ [kind]: [raw(2)], meta: { page: 2, show: 20, total_pages: 2 } })) }); await flush()
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    const label = kind === 'drives' ? '总行程数 2 次' : '充电次数 2 次'
    expect(page.root.findByProps({ ariaLabel: label })).toBeDefined()
    platform.failStorage = false
  })

  it.each(['drives', 'charges'] as const)('does not persist delayed $kind pages after hide', async kind => {
    let releasePage: ((response: unknown) => void) | undefined
    const raw = (id: number) => kind === 'drives' ? { ...reported, drive_id: id, session_id: `stale-${id}` } :
      { charge_id: id, session_id: `stale-${id}`, start_date: start, end_date: end, source: 'teslamate_archive', quality_state: 'observed', charge_energy_added: id }
    platform.request.mockImplementation(({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return Promise.resolve(respond({ cars }))
      if (url.endsWith('/current')) return Promise.resolve(respond({ charge: null }))
      const page = Number(new URL(url).searchParams.get('page') || 1)
      return page === 2 ? new Promise(resolve => { releasePage = resolve }) : Promise.resolve(respond({ [kind]: [raw(1)], meta: { page, show: 20, total_pages: 2 } }))
    })
    await mount(kind)
    expect(releasePage).toBeDefined()
    await act(async () => { platform.hide() })
    await act(async () => { releasePage!(respond({ [kind]: [raw(2)], meta: { page: 2, show: 20, total_pages: 2 } })) }); await flush()
    const { readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
    expect(readHistoryCache<Drive | Charge>(storage, historyCacheKey(kind, 'user-a', 'uid7', 'https://api.example.test')).map(row => row.id)).toEqual(['1'])
  })

  it.each(['drives', 'charges'] as const)('keeps the scoped $kind cache visible during a delayed refresh', async kind => {
    let delayed = false
    let release: ((value: unknown) => void) | undefined
    const rows = kind === 'drives' ? [reported] : [{
      charge_id: 1, session_id: 'charge-1', source: 'teslamate_archive', quality_state: 'observed',
      start_date: start, end_date: end, charge_energy_added: 2,
    }]
    const history = () => respond({ [kind]: rows, meta: { page: 1, show: 20, total_pages: 1 } })
    platform.request.mockImplementation(({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return Promise.resolve(respond({ cars }))
      if (url.endsWith('/current')) return Promise.resolve(respond({ charge: null }))
      if (delayed && url.includes(`/${kind}?page=1`)) return new Promise(resolve => { release = resolve })
      return Promise.resolve(history())
    })
    const page = await mount(kind)
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    delayed = true
    await act(async () => { platform.show() }); await flush()
    const content = JSON.stringify(page.toJSON())
    await expectSummaryNotice(page, '本机缓存 · 更新中', kind)
    expect(content).not.toContain(kind === 'drives' ? '正在读取行程…' : '正在读取充电记录…')
    expect(page.root.findByProps({ className: 'card history-interval' })).toBeDefined()
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    expect(release).toBeDefined()
    delayed = false
    await act(async () => { release!(history()) }); await flush()
  })

  it.each(['drives', 'charges'] as const)('labels partial $kind totals while later pages are pending', async kind => {
    let refreshing = false
    let release: ((value: unknown) => void) | undefined
    const record = (id: number) => kind === 'drives'
        ? { ...reported, drive_id: id, session_id: `drive-${id}` }
        : { charge_id: id, session_id: `charge-${id}`, source: 'teslamate_archive', quality_state: 'observed',
            start_date: start, end_date: end, charge_energy_added: 2 }
    const history = (page: number) => {
      const rows = refreshing ? [record(page)] : [record(1), record(99)]
      return respond({ [kind]: rows, meta: { page, show: 20, total_pages: refreshing ? 2 : 1 } })
    }
    platform.request.mockImplementation(({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return Promise.resolve(respond({ cars }))
      if (url.endsWith('/current')) return Promise.resolve(respond({ charge: null }))
      const page = Number(new URL(url).searchParams.get('page') || 1)
      if (refreshing && page === 2) return new Promise(resolve => { release = resolve })
      return Promise.resolve(history(page))
    })
    const page = await mount(kind)
    refreshing = true
    await act(async () => { platform.show() }); await flush()
    const content = JSON.stringify(page.toJSON())
    await expectSummaryNotice(page, '部分记录 · 汇总中', kind)
    expect(content).not.toContain('正在读取汇总')
    const interval = page.root.findByProps({ className: 'card history-interval' })
    expect(interval.findByProps({ ariaLabel: `${kind === 'drives' ? '总行程数' : '充电次数'} 1 次` })).toBeDefined()
    expect(release).toBeDefined()
    const chart = kind === 'drives' ? page.root.findByProps({ className: 'card drive-charts-card' }) : null
    if (chart) {
      expect(content).not.toContain('单位：次 · 部分数据')
      const notice = page.root.findByProps({ ariaLabel: '查看图表汇总说明' })
      await act(async () => { notice.props.onClick() })
      expect(platform.showModal).toHaveBeenLastCalledWith(expect.objectContaining({ content: '正在汇总已读取的行程。', showCancel: false }))
    }
    await act(async () => { release!(history(2)) }); await flush()
    if (chart) expect(page.root.findByProps({ className: 'card drive-charts-card' })).toBe(chart)
  })

  it.each(['drives', 'charges'] as const)('retains the $kind cache label after an invalid first page', async kind => {
    let invalid = false
    const row = kind === 'drives' ? reported : {
      charge_id: 1, session_id: 'charge-1', source: 'teslamate_archive', quality_state: 'observed',
      start_date: start, end_date: end, charge_energy_added: 2,
    }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      return respond({ [kind]: [row], meta: { page: invalid ? 2 : 1, show: 20, total_pages: 2 } })
    })
    const page = await mount(kind)
    invalid = true
    await act(async () => { platform.show() }); await flush()
    const content = JSON.stringify(page.toJSON())
    await expectSummaryNotice(page, '本机缓存 · 未在线验证', kind)
    expect(content).toContain('分页响应不完整')
    expect(page.root.findByProps({ className: 'card history-interval' })).toBeDefined()
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
  })

  it('keeps missing drive detail metrics and a back-only heading', async () => {
    const sparse = { ...summary, battery_details: null, energy_contract: null }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.includes('/drives/1')) return respond({ drive: sparse })
      return respond({ drives: [sparse], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('drives')
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    const detail = page.root.findByProps({ className: 'history-detail-overlay' })
    for (const [tab, label] of [['速度', '最高速度'], ['功率', '峰值输出'], ['电量', '起始电量'], ['电量', '总电耗']]) {
      await click(page, tab)
      const metric = detail.findByProps({ ariaLabel: `${label} 暂无数据` })
      expect(metric.findByProps({ className: 'metric-value' }).children.join('')).toBe('—')
    }
    const buttons = detail.findAllByType('button' as React.ElementType).map(node => node.children.join(''))
    expect(buttons).not.toContain('详细曲线')
    expect(buttons).not.toContain('行程曲线 ›')
    const heading = detail.findByProps({ className: 'history-detail-heading' })
    expect(heading.findAllByProps({ className: 'section-title' })).toHaveLength(0)
    expect(heading.findAllByProps({ ariaLabel: '查看行程数据来源' })).toHaveLength(0)
    expect(detail.findAllByProps({ className: 'muted drive-energy-explanation' })).toHaveLength(0)
    expect(detail.findByProps({ title: '行程能耗' }).props.content).toContain('当前记录尚无合格的整程电耗结果')
    expect(JSON.stringify(page.toJSON())).not.toContain('本次响应未提供')
  })

  it.each([null, 0])('explains missing efficiency with valid energy when detail distance is %s', async distance => {
    const detailRecord = { ...reported, odometer_details: { odometer_distance: distance } }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.includes('/drives/1')) return respond({ drive: detailRecord })
      return respond({ drives: [distance === null ? detailRecord : reported], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('drives')
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    const detail = page.root.findByProps({ className: 'history-detail-overlay' })
    expect(detail.findAllByProps({ className: 'muted drive-energy-explanation' })).toHaveLength(0)
    expect(detail.findByProps({ title: '行程能耗' }).props.content).toContain(distance === 0 ? '行程里程为零' : '缺少有效行程里程')
    expect(detail.findByProps({ ariaLabel: '行程总电耗 -0.25 kWh' })).toBeDefined()
    expect(detail.findByProps({ ariaLabel: '平均能耗 暂无数据' })).toBeDefined()
    await click(page, '电量')
    expect(detail.findByProps({ ariaLabel: '总电耗 -0.25 kWh' })).toBeDefined()
  })

  it('shows route locations once with a direction arrow and a back-only detail heading', async () => {
    const trip = { ...reported, start_address: '起始公园', end_address: '终点广场' }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.includes('/drives/1')) return respond({ drive: trip })
      return respond({ drives: [trip], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('drives')
    const row = page.root.findByProps({ className: 'history-record' })
    expect(row.findByProps({ className: 'history-route-start' }).children.join('')).toBe('起始公园')
    expect(row.findByProps({ className: 'history-route-end' }).children.join('')).toBe('终点广场')
    expect(row.findByProps({ className: 'route-indicator-dots' }).findAllByProps({ className: 'dot-start' })).toHaveLength(1)
    expect(row.findByProps({ className: 'route-indicator-dots' }).findAllByProps({ className: 'dot-end' })).toHaveLength(1)
    await act(async () => { row.props.onClick() }); await flush()
    const detail = page.root.findByProps({ className: 'history-detail-overlay' })
    expect(detail.findByProps({ className: 'history-route-start' }).children.join('')).toBe('起始公园')
    expect(detail.findByProps({ className: 'history-route-end' }).children.join('')).toBe('终点广场')
    expect(detail.findByProps({ className: 'route-indicator-dots' }).findAllByProps({ className: 'dot-start' })).toHaveLength(1)
    expect(detail.findByProps({ className: 'route-indicator-dots' }).findAllByProps({ className: 'dot-end' })).toHaveLength(1)
    expect(detail.findByProps({ ariaLabel: '行程总电耗 -0.25 kWh' })).toBeDefined()
    expect(detail.findByProps({ ariaLabel: '平均能耗 -12.5 kWh/100km' })).toBeDefined()
    const heading = detail.findByProps({ className: 'history-detail-heading' })
    expect(heading.findAllByProps({ className: 'section-title' })).toHaveLength(0)
    expect(heading.findAll(node => node.props.className === 'detail-back' || node.props.className === 'detail-back history-back-space')).toHaveLength(1)
  })

  it.each(['drives', 'charges'] as const)('exposes and preserves the $kind advanced filters when expanded and collapsed', async kind => {
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      return respond({ [kind]: kind === 'drives' ? [summary] : [{ charge_id: 1, source: 'teslamate_archive', quality_state: 'observed', start_date: start, end_date: end, charge_energy_added: 2 }], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount(kind)
    expect(page.root.findByProps({ className: 'history-actions history-actions-hidden' })).toBeDefined()
    await click(page, '筛选')
    const controls = page.root.findByProps({ className: 'history-actions' })
    const dates = controls.findAllByType('picker' as React.ElementType).filter(node => node.props.mode === 'date')
    await act(async () => { dates[0].props.onChange({ detail: { value: '2026-10-30' } }) })
    await act(async () => { dates[1].props.onChange({ detail: { value: '2026-10-29' } }) })
    expect(dates.map(node => node.props.value)).toEqual(['2026-10-29', '2026-10-29'])
    await click(page, '收起筛选')
    expect(page.root.findByProps({ className: 'history-actions history-actions-hidden' })).toBeDefined()
    await click(page, '筛选')
    expect(page.root.findByProps({ className: 'history-actions' }).findAllByType('picker' as React.ElementType).filter(node => node.props.mode === 'date').map(node => node.props.value)).toEqual(['2026-10-29', '2026-10-29'])
    await click(page, '清除筛选')
    expect(page.root.findByProps({ className: 'history-actions' }).findAllByType('picker' as React.ElementType).filter(node => node.props.mode === 'date').map(node => node.props.value)).toEqual(['', ''])
  })
  it.each([
    { name: 'time and duration', startDate: start as string | null, duration: 61 as number | null },
    { name: 'time without duration', startDate: start as string | null, duration: null as number | null },
    { name: 'date only', startDate: '2026-10-14' as string | null, duration: null as number | null },
    { name: 'unknown date', startDate: null as string | null, duration: null as number | null },
    { name: 'unknown date with duration', startDate: null as string | null, duration: 61 as number | null },
  ])('keeps charge row $name text intact when grouping time and duration', async ({ startDate, duration }) => {
    const row = { charge_id: 91, session_id: 'date-row', source: 'teslamate_archive', quality_state: 'observed',
      start_date: startDate, end_date: null, duration_min: duration, charge_energy_added: 2 }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      return respond({ charges: [row], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const { historyEditorialDate } = await import('./history_query')
    const page = await mount('charges')
    const meta = page.root.findByProps({ className: 'charge-row-meta' })
    const text = (node: ReactTestInstance | string): string => typeof node === 'string'
      ? node : node.children.map(text).join('')
    const date = historyEditorialDate(startDate, false)
    const durationLabel = duration == null ? '' : ' · 01:01'
    expect(text(meta)).toBe(date + durationLabel)
    const grouped = meta.findAllByProps({ className: 'charge-row-time' })
    const groupText = (startDate === start ? ' · ' + date.split(' · ').pop() : '') + durationLabel
    expect(grouped).toHaveLength(groupText ? 1 : 0)
    if (groupText) expect(text(grouped[0])).toBe(groupText)
  })

  it.each((['drives', 'charges'] as const).flatMap(kind => (['unchanged', 'otherRow', 'missing'] as const).map(cacheChange => ({ kind, cacheChange }))))('keeps current $kind public ID after quota failure with $cacheChange old disk evidence', async ({ kind, cacheChange }) => {
    let phase: 'old' | 'current' | 'otherOnly' = 'old'
    const record = (id: number, canonical = true) => kind === 'drives' ? { ...reported, drive_id: id, session_id: canonical ? 'selected-canonical' : `orphan-${id}`, energy_contract: { version: 1, net_energy: { ...reported.energy_contract.net_energy, value_kwh: 2 } } }
      : { charge_id: id, session_id: canonical ? 'selected-canonical' : `orphan-${id}`, source: 'telemetry_mqtt', quality_state: 'observed', start_date: start, end_date: end,
        energy_contract: { version: 1, battery_input: { value_kwh: 2, unit: 'kWh', method: 'session_counter_delta', measurement_point: 'battery_input', source: 'telemetry_mqtt', quality: 'reported', coverage_kind: 'endpoints', coverage_ratio: 1, start_date: start, end_date: end } } }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      if (url.endsWith(`/${kind}/2`)) return respond({ [kind === 'drives' ? 'drive' : 'charge']: record(2) })
      return respond({ [kind]: [phase === 'otherOnly' ? record(99, false) : record(phase === 'old' ? 1 : 2)], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount(kind)
    phase = 'current'; platform.failStorage = true
    await click(page, '刷新')
    {
      await expectSummaryNotice(page, '在线数据已读取，但尚未保存到本机。', kind)
      expect(page.root.findAllByProps({ ariaLabel: kind === 'drives' ? '查看行程数据来源' : '查看充电数据来源' })).toHaveLength(0)
    }
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    {
      const detail = page.root.findByProps({ className: 'history-detail-overlay' })
      expect(detail.findAllByType('text').map(node => node.children.join('')).join('\n')).not.toContain('数据尚未保存到本机。')
      expect(detail.findAllByProps({ className: 'detail-notes-panel' })).toHaveLength(0)
    }
    const { historyCacheKey, readHistoryCache, writeHistoryCache } = await import('../services/history_cache')
    const { mergeHistoryByKey, historyRowKey } = await import('../domain/history')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
    const key = historyCacheKey(kind, 'user-a', 'uid7', 'https://api.example.test')
    expect(readHistoryCache<Drive | Charge>(storage, key)[0].id).toBe('1')
    await act(async () => { platform.hide() })
    platform.failStorage = false
    if (cacheChange === 'missing') platform.values.delete(key)
    if (cacheChange === 'otherRow') {
      phase = 'otherOnly'
      const { matelinkApi } = await import('../services/api')
      const { analysisApi } = await import('../services/analysis_api')
      const incoming = await analysisApi.getHistory((await matelinkApi.getCars())[0], kind)
      expect(writeHistoryCache(storage, key, mergeHistoryByKey(readHistoryCache<Drive | Charge>(storage, key), incoming.items, historyRowKey).items)).toBe(true)
    }
    await act(async () => { platform.show() }); await flush()
    if (kind === 'drives') await click(page, '电量')
    expect(page.root.findByProps({ className: 'history-detail-overlay' }).findByProps({ ariaLabel: `${kind === 'drives' ? '总电耗' : '电池充入'} 2 kWh` })).toBeDefined()
    if (kind === 'drives') {
      expect(page.root.findAllByType('button' as React.ElementType).some(node => node.children.join('') === '详细曲线')).toBe(false)
      expect(platform.request.mock.calls.some(([request]) => (request as { url: string }).url.endsWith('/drives/2'))).toBe(true)
    } else {
      // Charge curves render inline in the detail now (App parity); the
      // old jump-to-analysis entry no longer exists.
      expect(page.root.findAllByType('button' as React.ElementType).some(node => node.children.join('') === '查看SOC、功率、电压、电流、温度曲线')).toBe(false)
    }
    await click(page, '‹ 返回')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
  })

  it.each((['drives', 'charges'] as const).flatMap(kind => (['unknown', 'quarantine', 'correction', 'weak', 'aliasUnknown'] as const).map(change => ({ kind, change }))))('reconciles $kind $change cache evidence written by the curve consumer before restoring detail', async ({ kind, change }) => {
    let changed = false
    const raw = (id: number) => {
      const amount = id === 1 ? changed && change === 'correction' ? 3 : 2 : 0
      const grade = changed && id === 1 && change === 'quarantine' ? 'quarantined' : 'observed'
      const metric = { value_kwh: changed && id === 1 && (change === 'unknown' || change === 'aliasUnknown') ? null : amount, unit: 'kWh',
        method: kind === 'drives' ? 'api_reported_net' : 'session_counter_delta', measurement_point: kind === 'drives' ? 'reported_net' : 'battery_input', source: 'telemetry_mqtt',
        quality: changed && id === 1 && (change === 'unknown' || change === 'aliasUnknown') ? 'unknown' : 'reported', start_date: start, end_date: end, coverage_kind: kind === 'drives' ? 'provider_report' : 'endpoints', coverage_ratio: 1 }
      const publicId = changed && id === 1 && change === 'aliasUnknown' ? 11 : id
      const base = kind === 'drives' ? { ...summary, drive_id: publicId, session_id: `resume-${id}`, quality_state: grade,
        odometer_details: { odometer_distance: changed && id === 1 && change === 'correction' ? 4 : 2 }, energy_contract: { version: 1, net_energy: metric } }
        : { charge_id: publicId, session_id: `resume-${id}`, source: 'telemetry_mqtt', quality_state: grade, start_date: start, end_date: end,
          cost: changed && id === 1 && change === 'correction' ? 4 : 0, currency: 'EUR', energy_contract: { version: 1, battery_input: metric } }
      return changed && id === 1 && change === 'weak' ? { ...base, energy_contract: undefined } : base
    }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      if (url.endsWith(`/${kind}/1`)) return respond({ [kind === 'drives' ? 'drive' : 'charge']: raw(1) })
      const page = Number(new URL(url).searchParams.get('page') || 1)
      return respond({ [kind]: page === 1 && changed ? [raw(1), raw(99)] : [raw(page)], meta: { page, show: 20, total_pages: 3 } })
    })
    const page = await mount(kind)
    if (kind === 'charges') await click(page, '显示短充')
    await click(page, '加载更多')
    const date = page.root.findAllByType('picker' as React.ElementType).find(node => node.props.mode === 'date')!
    await act(async () => { date.props.onChange({ detail: { value: fixtureDay() } }); platform.scroll({ scrollTop: 640 }) })
    await act(async () => { page.root.findAllByProps({ className: 'history-record' })[0].props.onClick() }); await flush()
    if (kind === 'drives') await click(page, '电量')
    expect(page.root.findByProps({ className: 'history-detail-overlay' }).findByProps({ ariaLabel: `${kind === 'drives' ? '总电耗' : '电池充入'} 2 kWh` })).toBeDefined()
    await act(async () => { page.root.findByProps({ className: 'history-detail-overlay' }).props.onScroll({ detail: { scrollTop: 180 } }); platform.hide() })
    changed = true
    const { matelinkApi } = await import('../services/api')
    const { analysisApi } = await import('../services/analysis_api')
    const { mergeHistoryByKey, historyRowKey } = await import('../domain/history')
    const { historyCacheKey, readHistoryCache, writeHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
    const key = historyCacheKey(kind, 'user-a', 'uid7', 'https://api.example.test')
    const vehicle = (await matelinkApi.getCars())[0]
    const result = await analysisApi.getHistory(vehicle, kind)
    expect(writeHistoryCache(storage, key, mergeHistoryByKey(readHistoryCache<Drive | Charge>(storage, key), result.items, historyRowKey).items)).toBe(true)
    await act(async () => { platform.show() }); await flush()
    if (change === 'quarantine') {
      expect(page.root.findAllByProps({ className: 'history-detail-overlay' })).toHaveLength(0)
      expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    } else {
      const panel = page.root.findByProps({ className: 'history-detail-overlay' })
      const amount = change === 'unknown' || change === 'aliasUnknown' ? '暂无数据' : change === 'correction' ? '3' : '2'
       expect(panel.findByProps({ ariaLabel: `${kind === 'drives' ? '总电耗' : '电池充入'} ${amount === '暂无数据' ? kind === 'drives' ? amount : '未取得详情' : `${amount} kWh`}` })).toBeDefined()
      expect(panel.props.scrollTop).toBe(180)
      if (change === 'aliasUnknown') {
        if (kind === 'drives') {
          expect(panel.findAllByType('button' as React.ElementType).some(node => node.children.join('') === '详细曲线')).toBe(false)
          expect(panel.findByProps({ ariaLabel: '总电耗 暂无数据' })).toBeDefined()
        } else {
          expect(page.root.findAllByType('button' as React.ElementType).some(node => node.children.join('') === '查看SOC、功率、电压、电流、温度曲线')).toBe(false)
        }
      }
      await click(page, '‹ 返回')
      expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
      expect(platform.pageScrollTo).toHaveBeenCalledWith({ scrollTop: 640, duration: 0 })
    }
    expect(page.root.findAllByType('picker' as React.ElementType).some(node => node.props.mode === 'date' && node.props.value === fixtureDay())).toBe(true)
    const statistics = page.root.findByProps({ className: 'card history-interval' })
    if (kind === 'drives') expect(statistics.findByProps({ ariaLabel: `总行程数 ${change === 'quarantine' ? 2 : 3} 次` })).toBeDefined()
    else expect(statistics.findByProps({ ariaLabel: `充电量 ${change === 'unknown' || change === 'aliasUnknown' || change === 'quarantine' ? 0 : change === 'correction' ? 3 : 2} kWh` })).toBeDefined()
    await click(page, '加载更多')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(change === 'quarantine' ? 2 : 3)
  })

  it.each(['drives', 'charges'] as const)('opens %s in a visible viewport panel and restores detail/list context after curves and return', async kind => {
    const record = (id: number) => kind === 'drives' ? { ...reported, drive_id: id, session_id: `panel-${id}` } : { charge_id: id, session_id: `panel-${id}`, source: 'teslamate_archive', quality_state: 'observed', start_date: start, end_date: end, charge_energy_added: id }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      if (url.endsWith(`/${kind}/1`)) return respond({ [kind === 'drives' ? 'drive' : 'charge']: record(1) })
      const page = Number(new URL(url).searchParams.get('page') || 1)
      return respond({ [kind]: [record(page)], meta: { page, show: 20, total_pages: 3 } })
    })
    const page = await mount(kind)
    await click(page, '加载更多')
    const filter = page.root.findAllByType('picker' as React.ElementType).find(node => node.props.mode === 'date')!
    await act(async () => { filter.props.onChange({ detail: { value: fixtureDay() } }); platform.scroll({ scrollTop: 640 }) })
    const recordAction = page.root.findAllByProps({ className: 'history-record-action' })[0]
    await act(async () => { recordAction.props.onClick({ stopPropagation: vi.fn() }) }); await flush()
    expect(recordAction.props.className).toBe('history-record-back detail-back')
    expect(page.root.findAllByProps({ className: 'history-list-under-detail' })).toHaveLength(1)
    const panel = page.root.findByProps({ className: 'history-detail-overlay' })
    expect(panel.props.scrollY).toBe(true)
    expect(panel.props.style).toMatchObject({ position: 'fixed', top: 0 })
    expect(platform.hideTabBar).toHaveBeenCalled()
    await act(async () => { panel.props.onScroll({ detail: { scrollTop: 180 } }); platform.hide() })
    expect(page.root.findAllByProps({ className: 'history-detail-overlay' })).toHaveLength(0)
    const historyCalls = platform.request.mock.calls.filter(([request]) => /\/(drives|charges)\?/.test(request.url)).length
    await act(async () => { platform.show() }); await flush()
    expect(page.root.findByProps({ className: 'history-detail-overlay' }).props.scrollTop).toBe(180)
    expect(platform.request.mock.calls.filter(([request]) => /\/(drives|charges)\?/.test(request.url))).toHaveLength(historyCalls)
    await click(page, '‹ 返回')
    expect(page.root.findAllByProps({ className: 'history-detail-overlay' })).toHaveLength(0)
    expect(recordAction.props.className).toBe('history-record-action')
    expect(page.root.findAllByProps({ className: 'history-list-under-detail' })).toHaveLength(0)
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
    expect(page.root.findAllByType('picker' as React.ElementType).some(node => node.props.mode === 'date' && node.props.value === fixtureDay())).toBe(true)
    expect(platform.pageScrollTo).toHaveBeenCalledWith({ scrollTop: 640, duration: 0 })
    expect(platform.showTabBar).toHaveBeenCalled()
    await click(page, '加载更多')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(3)
  })

  it.each(['drives', 'charges'] as const)('never restores a suspended %s detail into another vehicle or a new same-account session generation', async kind => {
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      const record = kind === 'drives' ? { ...reported, start_address: url.includes('/cars/8/') ? 'New vehicle route' : 'Original vehicle route' }
        : { charge_id: 1, source: 'teslamate_archive', start_date: start, end_date: end, address: url.includes('/cars/8/') ? 'New vehicle site' : 'Original vehicle site' }
      if (url.endsWith(`/${kind}/1`)) return respond({ [kind === 'drives' ? 'drive' : 'charge']: record })
      return respond({ [kind]: [record], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount(kind)
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    await act(async () => { platform.hide() })
    const { carSelectionStorageKey } = await import('../services/types')
    platform.values.set(carSelectionStorageKey('user-a'), 'uid8')
    await act(async () => { platform.show() }); await flush()
    expect(page.root.findAllByProps({ className: 'history-detail-overlay' })).toHaveLength(0)
    expect(JSON.stringify(page.toJSON())).not.toContain('Original vehicle')
    if (kind === 'drives') await selectFixtureDay(page)
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    await act(async () => { platform.hide() })
    const { matelinkApi } = await import('../services/api')
    await act(async () => { await matelinkApi.logout() })
    platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', accessToken: 'new-generation-synthetic', refreshToken: null, userId: 'user-a', expiresAt: null })
    await act(async () => { platform.show() }); await flush()
    expect(page.root.findAllByProps({ className: 'history-detail-overlay' })).toHaveLength(0)
  })

  it('keeps history readable when the durable notice journal is saturated', async () => {
    platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? respond({ cars })
      : respond({ drives: [reported], meta: { page: 1, show: 20, total_pages: 1 } }))
    const page = await mount('drives')
    const { foregroundEventsKey } = await import('../services/foreground_events')
    const key = foregroundEventsKey({ origin: 'https://api.example.test', userId: 'user-a', stableId: 'uid7' }, 'drives')
    platform.values.set(key, { schema: 1, scope: key, sources: { telemetry_mqtt: {
      baseline: Date.parse(end), watermark: Date.parse(end), seen: Array.from({ length: 500 }, (_, id) => `session:old-${id}`),
    } } })
    await click(page, '刷新')
    expect(JSON.stringify(page.toJSON())).not.toContain('本机前台提示记录不可写或已达上限，后续提示暂停；历史仍可查看')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
  })

  it.each(sharedCases)('consumes shared Android/Mini fixture $name through actual parsing, scoped persistence, offline reconstruction and page', async fixture => {
    let offline = false, corrected = !fixture.previousResponse
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (offline) throw new Error('synthetic offline')
      if (url.endsWith('/cars')) return respond({ cars: [fixture.car] })
      return { statusCode: 200, data: corrected ? fixture.response : fixture.previousResponse, header: {} }
    })
    let page = await mount('drives')
    if (fixture.previousResponse) { corrected = true; await click(page, '刷新') }
    const { historyCacheKey, readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
    const key = historyCacheKey('drives', 'user-a', 'fixture-vehicle', 'https://api.example.test')
    const assertConsumer = () => {
      const saved = readHistoryCache<Drive>(storage, key)[0]
      expect(saved.distanceKm).toBeCloseTo(fixture.expected.distanceKm, 8)
      if (fixture.expected.energyKwh == null) expect(saved.energy?.energyKwh).toBeNull()
      else expect(saved.energy?.energyKwh).toBeCloseTo(fixture.expected.energyKwh, 8)
      expect(saved.energy?.quality).toBe(fixture.expected.quality)
      const card = page.root.findByProps({ className: 'history-record' })
      const avg = fixture.expected.averageKwh100km
      expect(card.findByProps({ ariaLabel: `平均能耗 ${avg == null ? '暂无数据' : `${Number(avg.toFixed(1))} kWh/100km`}` })).toBeDefined()
    }
    assertConsumer()
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    offline = true
    page = await mount('drives')
    assertConsumer()
    await expectSummaryNotice(page, '本机缓存')
  })

  it('consumes normalized miles, qualified negative net and genuine zero in independent and paired interval totals', async () => {
    const raw = (id: number, distance: number, kwh: number | null) => ({ ...reported,
      drive_id: id, session_id: `semantic-${id}`, odometer_details: { odometer_distance: distance },
      energy_contract: { version: 1, net_energy: { ...reported.energy_contract.net_energy, value_kwh: kwh, quality: kwh == null ? 'unknown' : 'reported' } } })
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      return respond({ units: { unit_of_length: 'mi' }, drives: [raw(1, 10, 2), raw(2, 10 / 1.609344, -0.5), raw(3, 0, 0), raw(4, 10 / 1.609344, null)],
        meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('drives')
    const cards = page.root.findAllByProps({ className: 'history-record' })
    expect(cards[0].findByProps({ ariaLabel: '平均能耗 12.4 kWh/100km' })).toBeDefined()
    expect(cards[1].findByProps({ ariaLabel: '平均能耗 -5 kWh/100km' })).toBeDefined()
    expect(cards).toHaveLength(3) // The App hides the zero-distance parking manoeuvre.
    expect(cards.some(card => card.findAllByProps({ ariaLabel: '里程 0 km' }).length > 0)).toBe(false)
    const interval = page.root.findByProps({ className: 'card history-interval' })
    expect(interval.findByProps({ ariaLabel: '总距离 36.09 km' })).toBeDefined()
    expect(interval.findByProps({ ariaLabel: '总行程数 3 次' })).toBeDefined()
  })

  it.each(['drives', 'charges'] as const)('places %s summary and record cells in the actual Android App hierarchy', async kind => {
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      return respond({ [kind]: kind === 'drives' ? [reported] : [{ charge_id: 1, source: 'teslamate_archive', start_date: start, end_date: end,
        start_battery_level: 20, end_battery_level: 80, charge_energy_added: 10, cost: 5, currency: 'EUR', address: '真实地点' }],
        meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount(kind)
    const summary = page.root.findByProps({ className: 'history-summary-strip' })
    expect(summary.findAllByProps({ className: 'metric-label' }).map(node => node.children.join(''))).toEqual(
      kind === 'drives' ? ['总行程数', '总距离', '总时间', '最高速度'] : ['充电次数', '能量', '费用', '单次均价'])
    const record = page.root.findByProps({ className: 'history-record' })
    const sections = record.children.filter(child => typeof child !== 'string').map(child => child.props.className)
    if (kind === 'drives') {
      expect(sections.slice(0, 2)).toEqual(['history-drive-top', 'history-record-metrics'])
      expect(record.findByProps({ className: 'history-record-metrics' }).findAllByProps({ className: 'metric-label' }).map(node => node.children.join('')))
        .toEqual(['平均能耗', '最高速度', '里程', '时长'])
    } else {
      expect(sections.slice(0, 4)).toEqual(['charge-row-icon', 'history-charge-location', 'charge-row-right', 'history-chevron'])
      const text = record.findAllByType('text' as React.ElementType).map(node => node.children.join('')).join(' ')
      expect(text).toContain('真实地点')
      expect(text).toContain('+10.0 度')
      expect(text).toContain('€5.00')
    }
    const body = page.root.findByProps({ className: kind === 'drives' ? 'page history-page drives-page appearance-neutral' : 'page history-page charges-page appearance-neutral' })
    const headerClasses = body.findAllByType('view').map(child => child.props.className).filter(Boolean)
    expect(headerClasses).toContain('card history-interval')
  })

  it('counts visible incomplete sessions while keeping incomplete energy out of summary and chart', async () => {
    const charge = (id: number, energy: number | null | undefined, quality = 'observed', reason?: string) => ({
      charge_id: id, session_id: `projection-${id}`, source: 'teslamate_archive', quality_state: quality,
      quality_reason: reason, start_date: start, end_date: end, cost: 0, currency: 'CNY',
      ...(energy === undefined ? {} : { charge_energy_added: energy }),
    })
    const rows = [charge(1, 2), charge(2, 0), charge(3, 0.1), charge(4, null),
      charge(5, 0, 'incomplete', 'missing_charge_measurement'),
      charge(6, 0, 'incomplete', 'remote_quality_unavailable'), charge(7, 5, 'quarantined')]
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      return respond({ charges: rows, meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('charges')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(3)
    const interval = page.root.findByProps({ className: 'card history-interval' })
    expect(interval.findByProps({ ariaLabel: '充电次数 3 次' })).toBeDefined()
    expect(interval.findByProps({ ariaLabel: '充电量 2 kWh' })).toBeDefined()
    expect(page.root.findAllByProps({ className: 'charge-chart-tabs' })).toHaveLength(0)
    expect(page.root.findAllByType('button').some(node => node.props.ariaLabel?.includes('2.00 kWh'))).toBe(true)
    const { historyCacheKey, readHistoryCache } = await import('../services/history_cache')
    const key = historyCacheKey('charges', 'user-a', 'uid7', 'https://api.example.test')
    const stored = readHistoryCache<Charge>({ getStorageSync: (name: string) => platform.values.get(name), setStorageSync: (name: string, value: unknown) => { platform.values.set(name, value) } }, key)
    expect(stored).toHaveLength(7)
    expect(stored.find(row => row.id === '2')).toMatchObject({ energyAddedKwh: 0, cost: 0 })
    const list = page.root.findByProps({ className: 'history-list charge-history-list' })
    expect(list.findByProps({ className: 'section-title charge-history-heading' }).children.join('')).toBe('充电历史')
    expect(list.findAllByProps({ className: 'history-record' })).toHaveLength(3)
    expect(list.props.className).not.toContain('card')
    await click(page, '显示短充')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(6)
    expect(interval.findByProps({ ariaLabel: '充电次数 6 次' })).toBeDefined()
  })

  it('shows each newly detected event as a normal row and leaves new-trip notices to the dashboard', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-14T00:02:00Z'))
    let fresh = false
    const raw = (id: number) => ({ ...reported, drive_id: id, session_id: `batch-${id}`, end_date: `2026-10-14T00:0${id}:00Z` })
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      return respond({ drives: fresh ? [raw(4), raw(3), raw(1)] : [raw(1)], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('drives')
    fresh = true; vi.setSystemTime(new Date('2026-10-14T00:05:00Z'))
    await click(page, '刷新')
    expect(page.root.findAllByProps({ className: 'card history-notice' })).toHaveLength(0)
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(3)
    expect(platform.request.mock.calls.some(([request]) => request.url.endsWith('/drives/3'))).toBe(false)
  })

  it.each(['drives', 'charges'] as const)('keeps %s history free of foreground notice chrome across refreshes and remounts', async kind => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-14T00:02:00Z'))
    let phase: 'initial' | 'new' | 'correction' = 'initial'
    const raw = (id: number) => kind === 'drives' ? { ...reported, drive_id: id, session_id: `new-${id}`,
      end_date: id === 1 ? end : phase === 'correction' ? '2026-10-14T00:03:30Z' : '2026-10-14T00:03:00Z' }
      : { charge_id: id, session_id: `new-${id}`, start_date: start, end_date: id === 1 ? end : phase === 'correction' ? '2026-10-14T00:03:30Z' : '2026-10-14T00:03:00Z', source: 'teslamate_archive', quality_state: 'observed', charge_energy_added: id }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      return respond({ [kind]: phase === 'initial' ? [raw(1)] : [raw(2), raw(1)], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    let page = await mount(kind)
    expect(page.root.findAllByProps({ className: 'card history-notice' })).toHaveLength(0)
    phase = 'new'; vi.setSystemTime(new Date('2026-10-14T00:04:00Z'))
    await click(page, '刷新')
    expect(page.root.findAllByProps({ className: 'card history-notice' })).toHaveLength(0)
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
    phase = 'correction'
    await click(page, '刷新')
    expect(page.root.findAllByProps({ className: 'card history-notice' })).toHaveLength(0)
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    page = await mount(kind)
    expect(page.root.findAllByProps({ className: 'card history-notice' })).toHaveLength(0)
  })

  it('automatically collects a bounded interval without advancing manual paging and keeps paired energy coverage independent', async () => {
    const row = (id: number, kwh: number | null) => ({ ...reported, drive_id: id, session_id: `interval-${id}`,
      odometer_details: { odometer_distance: 10 }, energy_contract: { version: 1,
        net_energy: { ...reported.energy_contract.net_energy, value_kwh: kwh, quality: kwh == null ? 'unknown' : 'reported' } } })
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      const page = Number(new URL(url).searchParams.get('page') || 1)
      return respond({ drives: [row(page, page === 1 ? 2 : null)], meta: { page, show: 20, total_pages: 2 } })
    })
    const page = await mount('drives')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    const interval = page.root.findByProps({ className: 'card history-interval' })
    expect(interval.findByProps({ ariaLabel: '总距离 20 km' })).toBeDefined()
    expect(interval.findByProps({ ariaLabel: '总行程数 2 次' })).toBeDefined()
    expect(interval.findAllByType('text').some(node => node.children.join('').includes('已完成服务器分页'))).toBe(false)
    await click(page, '加载更多')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
  })

  it('does not restore revoked detail energy when a delayed statistics page finishes', async () => {
    let release: ((response: unknown) => void) | null = null
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/drives/1')) return respond({ drive: unknown })
      const page = Number(new URL(url).searchParams.get('page') || 1)
      if (page === 2) return new Promise(resolve => { release = resolve })
      return respond({ drives: [reported], meta: { page, show: 20, total_pages: 2 } })
    })
    const page = await mount('drives')
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    await act(async () => { release!(respond({ drives: [], meta: { page: 2, show: 20, total_pages: 2 } })) }); await flush()
    const interval = page.root.findByProps({ className: 'card history-interval' })
    expect(interval.findByProps({ ariaLabel: '总距离 2 km' })).toBeDefined()
    const { readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
    expect(readHistoryCache<Drive>(storage, historyCacheKey('drives', 'user-a', 'uid7', 'https://api.example.test'))[0].energy?.energyKwh).toBeNull()
  })

  it('renders all-unknown interval totals as unknown and stops automatic statistics at 25 pages while manual paging remains', async () => {
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      const page = Number(new URL(url).searchParams.get('page') || 1)
      return respond({ drives: [{ ...unknown, drive_id: page, session_id: `bound-${page}`, duration_min: null, odometer_details: null }],
        meta: { page, show: 20, total_pages: 30 } })
    })
    const page = await mount('drives')
    const interval = page.root.findByProps({ className: 'card history-interval' })
    expect(interval.findByProps({ ariaLabel: '总距离 暂无数据' })).toBeDefined()
    expect(interval.findAllByType('text').some(node => node.children.join('').includes('数据覆盖'))).toBe(false)
    const fetched = platform.request.mock.calls.map(([request]) => request.url).filter(url => /\/drives\?/.test(url))
    expect(fetched).toHaveLength(25)
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    await click(page, '加载更多')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
  })

  it('keeps long trips in total minutes with explicit units on the actual card and detail', async () => {
    const row = { ...reported, duration_min: 130, odometer_details: { odometer_distance: 2.04 } }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.includes('/drives/1')) return respond({ drive: row })
      return respond({ drives: [row], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('drives')
    expect(JSON.stringify(page.toJSON())).toContain('时长 130 分钟')
    expect(JSON.stringify(page.toJSON())).not.toContain('小时')
    expect(JSON.stringify(page.toJSON())).toContain('里程 2 km')
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    expect(page.root.findAllByProps({ ariaLabel: '时长 130 分钟' })).toHaveLength(2)
    await click(page, '电量')
    expect(JSON.stringify(page.toJSON())).toContain('总电耗 -0.25 kWh')
    expect(page.root.findAllByType('button' as React.ElementType).some(node => node.children.join('') === '详细曲线')).toBe(false)
    expect(platform.request.mock.calls.some(([request]) => (request as { url: string }).url.includes('/drives/1'))).toBe(true)
  })
  it('renders the four qualified trip metrics and actual partial chart, retains proof on weak refresh and rejects incompatible peak units', async () => {
    let phase: 'initial' | 'weak' | 'mph' | 'unsupported' | 'zero' = 'initial'
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.includes('/drives/1')) return respond({ drive: { ...reported, speed_max: 0, speed_sample_count: 1, speed_metrics_source: 'observed_route_samples', speed_unit: 'km/h' } })
      const page = Number(new URL(url).searchParams.get('page') || '1')
      const row = phase === 'weak' ? { ...reported, speed_max: null, speed_sample_count: null, speed_metrics_source: null, speed_unit: null } :
        { ...reported, speed_max: phase === 'zero' ? 0 : 82, speed_sample_count: 2, speed_metrics_source: 'observed_route_samples', speed_unit: phase === 'mph' ? 'mph' : phase === 'unsupported' ? 'knots' : 'km/h' }
      return respond({ drives: [{ ...row, drive_id: page, session_id: `session-${page}` }], meta: { page, show: 20, total_pages: 2 } })
    })
    let page = await mount('drives')
    const card = () => page.root.findAllByProps({ className: 'history-record' })[0]
    const assertCard = (speed: string) => {
      const labels = card().findAllByProps({ className: 'metric-label' }).map(node => node.children.join(''))
      expect(labels).toEqual(['平均能耗', '最高速度', '里程', '时长'])
      const semantics = card().findAllByProps({ className: 'metric' }).map(node => node.props.ariaLabel)
      expect(semantics).toContain('时长 1 分钟')
       expect(semantics).toContain(`最高速度 ${speed === '暂无数据' ? speed : `${speed} km/h`}`)
      expect(semantics).toContain('平均能耗 -12.5 kWh/100km')
      expect(semantics).not.toContain('总电耗 -0.25 kWh')
    }
    assertCard('82')
    expect(JSON.stringify(page.toJSON())).toContain('drive-charts-card')
    expect(JSON.stringify(page.toJSON())).not.toContain('已完成服务器分页')
    phase = 'weak'; await click(page, '刷新'); assertCard('82')
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    page = await mount('drives'); assertCard('82')
    // mph has an explicit conversion contract; an unsupported unit still revokes the displayed peak.
    phase = 'mph'; await click(page, '刷新'); assertCard('132')
    phase = 'unsupported'; await click(page, '刷新'); assertCard('暂无数据')
    phase = 'zero'; await click(page, '刷新'); assertCard('0')
    await click(page, '加载更多')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
    expect(JSON.stringify(page.toJSON())).toContain('drive-charts-card')
    await act(async () => { card().props.onClick() }); await flush()
    await click(page, '电量')
    expect(JSON.stringify(page.toJSON())).toContain('总电耗 -0.25 kWh')
    await click(page, '‹ 返回')
    expect(JSON.stringify(page.toJSON())).not.toContain('总电耗 -0.25 kWh')
  })
  it.each((['drives', 'charges'] as const).flatMap(kind => (['derived', 'incomplete'] as const).flatMap(grade =>
    [2, 0].map(value => ({ kind, grade, value })))))('keeps observed $kind value $value instead of laundering lower-grade $grade 99 through actual detail/page/cache/reopen', async ({ kind, grade, value }) => {
    let lowerPage = false
    const makeRaw = (amount: number, quality: string) => kind === 'drives' ? {
      ...reported, quality_state: quality, energy_contract: { version: 1, net_energy: { ...reported.energy_contract.net_energy, value_kwh: amount } },
    } : {
      charge_id: 4, session_id: 'quality-charge-session', start_date: start, end_date: end, source: 'telemetry_mqtt', quality_state: quality,
      cost: amount, currency: amount === 99 ? 'USD' : 'EUR', energy_contract: { version: 1, battery_input: {
        value_kwh: amount, unit: 'kWh', method: 'session_counter_delta', measurement_point: 'battery_input', source: 'telemetry_mqtt',
        quality: 'reported', coverage_kind: 'endpoints', coverage_ratio: 1, start_date: start, end_date: end,
      } },
    }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      if (url.includes('/drives/1')) return respond({ drive: makeRaw(99, grade) })
      if (url.includes('/charges/4')) return respond({ charge: makeRaw(99, grade) })
      return respond({ [kind]: [makeRaw(lowerPage ? 99 : value, lowerPage ? grade : 'observed')], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const { historyCacheKey, readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, data: unknown) => { platform.values.set(key, data) } }
    const key = historyCacheKey(kind, 'user-a', 'uid7', 'https://api.example.test')
    let page = await mount(kind)
    if (kind === 'charges' && value === 0) await click(page, '显示短充')
    const assertWinner = () => {
      const winner = readHistoryCache<Drive | Charge>(storage, key)[0]
      expect(winner.qualityState).toBe('observed')
      if (kind === 'drives') expect((winner as Drive).energy?.energyKwh).toBe(value)
      else {
        expect((winner as Charge).energy?.batteryInputKwh).toBe(value)
        expect((winner as Charge).cost).toBe(value)
        expect((winner as Charge).currency).toBe('EUR')
      }
      expect(JSON.stringify(page.toJSON())).toContain(kind === 'drives' ? `${value * 50} kWh/100km` : `${value} kWh`)
      expect(JSON.stringify(page.toJSON())).not.toContain(kind === 'drives' ? '4950 kWh/100km' : '99 kWh')
      expect(JSON.stringify(page.toJSON())).not.toContain('99 USD')
    }
    assertWinner()
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    assertWinner()
    await click(page, '‹ 返回')
    lowerPage = true
    await click(page, '刷新')
    assertWinner()
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    page = await mount(kind)
    if (kind === 'charges' && value === 0) await click(page, '显示短充')
    assertWinner()
  })

  it.each(['drives', 'charges'] as const)('does not upgrade a prior derived proof into a higher-grade empty whole %s record in actual cache/reopen', async kind => {
    let upgraded = false
    const metric = { value_kwh: 2, unit: 'kWh', method: 'session_counter_delta', measurement_point: 'battery_input', source: 'telemetry_mqtt',
      quality: 'reported', coverage_kind: 'endpoints', coverage_ratio: 1, start_date: start, end_date: end }
    const base = kind === 'drives' ? { ...reported, quality_state: 'derived', energy_contract: { version: 1,
      net_energy: { ...reported.energy_contract.net_energy, value_kwh: 2 } } } : {
      charge_id: 4, session_id: 'quality-charge-session', start_date: start, end_date: end, source: 'telemetry_mqtt', quality_state: 'derived',
      energy_contract: { version: 1, battery_input: metric },
    }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      return respond({ [kind]: [upgraded ? { ...base, quality_state: 'observed', energy_contract: null,
        ...(kind === 'drives' ? { battery_details: null } : {}) } : base],
        meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const { historyCacheKey, readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, data: unknown) => { platform.values.set(key, data) } }
    const key = historyCacheKey(kind, 'user-a', 'uid7', 'https://api.example.test')
    let page = await mount(kind)
    expect(JSON.stringify(page.toJSON())).toContain(kind === 'drives' ? '100 kWh/100km' : '2 kWh')
    upgraded = true
    await click(page, '刷新')
    const assertNoGraft = () => {
      const current = readHistoryCache<Drive | Charge>(storage, key)[0]
      expect(current.qualityState).toBe('observed')
      if (kind === 'drives') expect((current as Drive).energy?.energyKwh).toBeNull()
      else expect((current as Charge).energy?.batteryInputKwh).toBeNull()
      expect(JSON.stringify(page.toJSON())).not.toContain(kind === 'drives' ? '100 kWh/100km' : '2 kWh')
    }
    assertNoGraft()
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    page = await mount(kind)
    assertNoGraft()
  })

  it('does not expose isolated current/detail charges, preserves quarantine on reopen, and keeps next-page recovery', async () => {
    const charge = { charge_id: 4, session_id: 'charge-q', source: 'teslamate_archive', start_date: start, end_date: end,
      quality_state: 'observed', charge_energy_added: 6 }
    let weak = false
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current') || url.endsWith('/charges/4')) return respond({ charge: { ...charge, quality_state: 'quarantined' } })
      const page = Number(new URL(url).searchParams.get('page') || 1)
      return respond({ charges: [page === 1 ? { ...charge, quality_state: weak ? undefined : 'observed' } :
        { ...charge, charge_id: 5, session_id: 'charge-valid', charge_energy_added: 0 }], meta: { page, show: 20, total_pages: 2 } })
    })
    let page = await mount('charges')
    const staleOpen = page.root.findByProps({ className: 'history-record' }).props.onClick
    expect(JSON.stringify(page.toJSON())).not.toContain('正在充电')
    await act(async () => { staleOpen() }); await flush()
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(0)
    expect(JSON.stringify(page.toJSON())).not.toContain('充电详情')
    const calls = platform.request.mock.calls.length
    await act(async () => { staleOpen() }); await flush()
    expect(platform.request.mock.calls).toHaveLength(calls)
    weak = true; await click(page, '刷新')
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    page = await mount('charges')
    await click(page, '显示短充')
    // The safe second page is now persisted by background collection.
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    expect(JSON.stringify(page.toJSON())).not.toContain('6 kWh')
    expect(JSON.stringify(page.toJSON())).toContain('0 kWh')
    await click(page, '加载更多')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    expect(JSON.stringify(page.toJSON())).not.toContain('6 kWh')
    expect(JSON.stringify(page.toJSON())).toContain('0 kWh')
  })
  it('stores actual normalized drive details without precise coordinates and preserves energy/address after reopen', async () => {
    const raw = { ...reported, start_address: 'Genuine start site', end_address: 'Genuine end site',
      start_latitude: 31.123456, start_longitude: 121.123456, end_latitude: 31.654321, end_longitude: 121.654321 }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.includes('/drives/1')) return respond({ drive: raw })
      return respond({ drives: [summary], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    let page = await mount('drives')
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    const { historyCacheKey, readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
    const key = historyCacheKey('drives', 'user-a', 'uid7', 'https://api.example.test')
    const saved = JSON.stringify(platform.values.get(key))
    for (const coordinate of ['Latitude', 'Longitude', 'latitude', 'longitude', '31.123456', '121.654321']) expect(saved).not.toContain(coordinate)
    expect(readHistoryCache<Drive>(storage, key)[0].energy?.energyKwh).toBe(-0.25)
    expect(readHistoryCache<Drive>(storage, key)[0].startAddress).toBe('Genuine start site')
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    page = await mount('drives')
    expect(JSON.stringify(page.toJSON())).toContain('Genuine start site')
    expect(JSON.stringify(page.toJSON())).toContain('-12.5 kWh/100km')
    expect(JSON.stringify(readHistoryCache<Drive>(storage, key))).not.toContain('Latitude')
  })

  it('excludes quarantined records with otherwise valid contracts from the trusted list and cache reopen view', async () => {
    const isolated = { ...reported, quality_state: 'quarantined', quality_reason: 'ambiguous_source' }
    const valid = { ...reported, drive_id: 2, session_id: 'session-2', energy_contract: { version: 1,
      net_energy: { ...reported.energy_contract.net_energy, value_kwh: 0 } } }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      return respond({ drives: [isolated, valid], meta: { page: 1, show: 20, total: 2, total_pages: 1 } })
    })
    let page = await mount('drives')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    expect(JSON.stringify(page.toJSON())).toContain('行程历史')
    expect(JSON.stringify(page.toJSON())).not.toContain('-12.5 kWh/100km')
    expect(JSON.stringify(page.toJSON())).toContain('0 kWh')
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    page = await mount('drives')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    expect(JSON.stringify(page.toJSON())).not.toContain('-12.5 kWh/100km')
    expect(JSON.stringify(page.toJSON())).toContain('0 kWh')
  })

  it('keeps a quarantined-only first page loadable without counting it as a trusted drive', async () => {
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      const page = Number(new URL(url).searchParams.get('page') || '1')
      return respond({ drives: [page === 1 ? { ...reported, quality_state: 'quarantined' } :
        { ...reported, drive_id: 2, session_id: 'session-2', energy_contract: { version: 1,
          net_energy: { ...reported.energy_contract.net_energy, value_kwh: 0 } } }],
        meta: { page, show: 20, total: 2, total_pages: 2 } })
    })
    const page = await mount('drives')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(0)
    expect(JSON.stringify(page.toJSON())).not.toContain('-12.5 kWh/100km')
    await click(page, '加载更多')
    await selectFixtureDay(page)
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
    expect(JSON.stringify(page.toJSON())).toContain('行程历史')
    expect(JSON.stringify(page.toJSON())).toContain('0 kWh')
  })

  it('authoritative quarantine refresh hides prior proof, blocks stale detail actions, and stays quarantined through weak refresh/reopen', async () => {
    let phase: 'valid' | 'quarantined' | 'weak' = 'valid'
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.includes('/drives/1')) return respond({ drive: reported })
      const row = phase === 'valid' ? reported : phase === 'quarantined' ? { ...reported, quality_state: 'quarantined' } : summary
      return respond({ drives: [row], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    let page = await mount('drives')
    const staleOpenDetail = page.root.findByProps({ className: 'history-record' }).props.onClick
    expect(JSON.stringify(page.toJSON())).toContain('-12.5 kWh/100km')
    phase = 'quarantined'
    await click(page, '刷新')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(0)
    expect(JSON.stringify(page.toJSON())).not.toContain('-12.5 kWh/100km')
    const before = platform.request.mock.calls.length
    await act(async () => { staleOpenDetail() }); await flush()
    expect(platform.request.mock.calls).toHaveLength(before)
    expect(JSON.stringify(page.toJSON())).not.toContain('行程详情')
    phase = 'weak'
    await click(page, '刷新')
    const { historyCacheKey, readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
    const key = historyCacheKey('drives', 'user-a', 'uid7', 'https://api.example.test')
    expect(readHistoryCache<Drive>(storage, key)[0].qualityState).toBe('quarantined')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(0)
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    page = await mount('drives')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(0)
    expect(JSON.stringify(page.toJSON())).not.toContain('-12.5 kWh/100km')
    expect(readHistoryCache<Drive>(storage, key)[0].qualityState).toBe('quarantined')
  })

  it('quarantined actual detail downgrades a trusted row and never opens an energy drawer', async () => {
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.includes('/drives/1')) return respond({ drive: { ...reported, quality_state: 'quarantined' } })
      return respond({ drives: [reported], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('drives')
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(0)
    expect(JSON.stringify(page.toJSON())).not.toContain('行程详情')
    expect(JSON.stringify(page.toJSON())).not.toContain('-12.5 kWh/100km')
    const { historyCacheKey, readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
    expect(readHistoryCache<Drive>(storage, historyCacheKey('drives', 'user-a', 'uid7', 'https://api.example.test'))[0].qualityState).toBe('quarantined')
  })

  it.each([
    ['drive_power_integral', '行驶功率积分估算', 'drive_power', 'time'],
    ['energy_remaining_delta', '电量端点估算', 'nominal_battery_remaining', 'endpoints'],
  ])('keeps qualified %s as estimated without a provenance panel', async (method, label, point, coverage) => {
    const detail = { ...reported, energy_contract: { version: 1, net_energy: {
      ...reported.energy_contract.net_energy, quality: 'estimated', method, measurement_point: point,
      coverage_kind: coverage, coverage_ratio: 1, coverage_seconds: 60, source_field: 'EnergyRemaining',
      time_basis: 'collector_received_at', observed_start_at: start, observed_end_at: end,
      activity_evidence: 'continuous_drive_no_charging_with_valid_endpoints',
    } } }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.includes('/drives/1')) return respond({ drive: detail })
      return respond({ drives: [summary], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('drives')
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    expect(JSON.stringify(page.toJSON())).toContain('-12.5 kWh/100km')
    expect(page.root.findAllByProps({ ariaLabel: '平均能耗 ≈-12.5 kWh/100km' })).toHaveLength(2)
    expect(page.root.findAllByProps({ ariaLabel: '行程总电耗 ≈-0.25 kWh' })).toHaveLength(1)
    expect(JSON.stringify(page.toJSON())).not.toContain(label)
    const { historyCacheKey, readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
    const cached = readHistoryCache<Drive>(storage, historyCacheKey('drives', 'user-a', 'uid7', 'https://api.example.test'))[0]
    expect(cached.energy?.evidence?.method).toBe(method)
    expect(JSON.stringify(page.toJSON())).not.toContain('尚无合格能耗依据')
  })
  it('writes detail to list/cache, preserves it through weak refresh/reopen, and revokes explicit unknown', async () => {
    let detail: unknown = { ...reported, quality_reason: 'SERVER_INTERNAL_CREDENTIAL' }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: cars.map(car => ({ ...car, current_capacity: 60 })) })
      if (url.includes('/drives/1')) return respond({ car_id: 7, vehicle_uid: 'uid7', drive: detail })
      return respond({ car_id: 7, vehicle_uid: 'uid7', drives: [{ ...summary, energy_contract: null,
        odometer_details: { odometer_distance: null }, battery_details: { start_battery_level: null, end_battery_level: null } }], meta: { page: 1, show: 20, total: 1, total_pages: 1,
        availability: 'SERVER_INTERNAL_CREDENTIAL', source: 'SERVER_INTERNAL_CREDENTIAL' } })
    })
    let page = await mount('drives')
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    expect(JSON.stringify(page.toJSON())).toContain('-12.5 kWh/100km')
    expect(JSON.stringify(page.toJSON())).not.toContain('SERVER_INTERNAL_CREDENTIAL')
    expect(page.root.findAll(node => String(node.props.className || '').includes('history-energy-negative')).length).toBeGreaterThan(0)
    const { historyCacheKey, readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
    const key = historyCacheKey('drives', 'user-a', 'uid7', 'https://api.example.test')
    const assertReportedInputs = () => {
      const cached = readHistoryCache<Drive>(storage, key)[0]
      expect(cached.distanceKm).toBe(2)
      expect(cached.startBatteryLevel).toBe(80)
      expect(cached.endBatteryLevel).toBe(79)
      expect(cached.energy?.efficiencyWhKm).toBe(-125)
      expect(JSON.stringify(page.toJSON())).toContain('2 km')
      expect(JSON.stringify(page.toJSON())).toContain('-12.5 kWh/100km')
      expect(page.root.findAllByType('text').some(node => node.children.join('') === '80% → 79%')).toBe(true)
    }
    expect(readHistoryCache<{ energy: { energyKwh: number } }>(storage, key)[0].energy.energyKwh).toBe(-0.25)
    assertReportedInputs()
    await click(page, '‹ 返回'); expect(JSON.stringify(page.toJSON())).not.toContain('行程详情')
    await click(page, '刷新'); expect(JSON.stringify(page.toJSON())).toContain('-12.5 kWh/100km')
    assertReportedInputs()
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    page = await mount('drives'); expect(JSON.stringify(page.toJSON())).toContain('-12.5 kWh/100km')
    assertReportedInputs()
    detail = unknown
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    expect(JSON.stringify(page.toJSON())).not.toContain('-12.5 kWh/100km')
    expect(readHistoryCache<{ energy: { energyKwh: number | null } }>(storage, key)[0].energy.energyKwh).toBeNull()
    await click(page, '‹ 返回')
    await click(page, '刷新')
    expect(JSON.stringify(page.toJSON())).not.toContain('30 kWh/100km')
    expect(JSON.stringify(page.toJSON())).not.toContain('-12.5 kWh/100km')
    expect(readHistoryCache<{ energy: { energyKwh: number | null } }>(storage, key)[0].energy.energyKwh).toBeNull()
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    page = await mount('drives')
    expect(JSON.stringify(page.toJSON())).not.toContain('30 kWh/100km')
    expect(JSON.stringify(page.toJSON())).not.toContain('-12.5 kWh/100km')
    expect(readHistoryCache<{ energy: { energyKwh: number | null } }>(storage, key)[0].energy.energyKwh).toBeNull()
    expect(JSON.stringify(page.toJSON())).not.toContain('SERVER_INTERNAL_CREDENTIAL')
    detail = { ...reported, energy_contract: { version: 1, net_energy: { ...reported.energy_contract.net_energy, value_kwh: 0 } } }
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    expect(readHistoryCache<Drive>(storage, key)[0].energy?.energyKwh).toBe(0)
    expect(JSON.stringify(page.toJSON())).toContain('0 kWh')
    await click(page, '‹ 返回')
    await click(page, '刷新')
    expect(readHistoryCache<Drive>(storage, key)[0].energy?.energyKwh).toBe(0)
  })

  it('preserves real SOC and distance on compatible weak null refresh/reopen, but applies non-null corrections and zeros', async () => {
    let phase: 'original' | 'weak-null' | 'corrected' | 'zero' | 'reported-zero' = 'original'
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars: cars.map(car => ({ ...car, current_capacity: 78.4 })) })
      const raw = phase === 'weak-null' ? { ...summary, energy_contract: null,
        odometer_details: { odometer_distance: null }, battery_details: { start_battery_level: null, end_battery_level: null } } :
        phase === 'corrected' ? { ...summary, odometer_details: { odometer_distance: 4 },
          battery_details: { start_battery_level: 80, end_battery_level: 78 } } :
        phase === 'zero' || phase === 'reported-zero' ? { ...summary, odometer_details: { odometer_distance: 0 },
          battery_details: { start_battery_level: 0, end_battery_level: 0 },
          ...(phase === 'reported-zero' ? { energy_contract: { version: 1,
            net_energy: { ...reported.energy_contract.net_energy, value_kwh: 0 } } } : {}) } : summary
      return respond({ drives: [raw], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const { historyCacheKey, readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
    const key = historyCacheKey('drives', 'user-a', 'uid7', 'https://api.example.test')
    let page = await mount('drives')
    const assertOriginal = () => {
      const cached = readHistoryCache<Drive>(storage, key)[0]
      expect(cached.energy?.energyKwh).toBeCloseTo(0.784)
      expect(cached.energy?.efficiencyWhKm).toBeCloseTo(392)
      expect(cached.distanceKm).toBe(2)
      expect(cached.startBatteryLevel).toBe(80)
      expect(cached.endBatteryLevel).toBe(79)
      expect(page.root.findAllByType('text').some(node => node.children.join('') === '80% → 79%')).toBe(true)
    }
    assertOriginal()
    phase = 'weak-null'
    await click(page, '刷新')
    assertOriginal()
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    page = await mount('drives')
    assertOriginal()
    phase = 'corrected'
    await click(page, '刷新')
    const corrected = readHistoryCache<Drive>(storage, key)[0]
    expect(corrected.energy?.energyKwh).toBeCloseTo(1.568)
    expect(corrected.distanceKm).toBe(4)
    expect(corrected.endBatteryLevel).toBe(78)
    expect(page.root.findAllByType('text').some(node => node.children.join('') === '80% → 78%')).toBe(true)
    phase = 'zero'
    await click(page, '刷新')
    const zero = readHistoryCache<Drive>(storage, key)[0]
    expect(zero.distanceKm).toBe(0)
    expect(zero.startBatteryLevel).toBe(0)
    expect(zero.endBatteryLevel).toBe(0)
    expect(zero.energy?.energyKwh).toBeNull() // Equal integer SOC does not prove zero kWh.
    expect(zero.energy?.efficiencyWhKm).toBeNull()
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(0)
    phase = 'reported-zero'
    await click(page, '刷新')
    expect(readHistoryCache<Drive>(storage, key)[0].energy?.energyKwh).toBe(0)
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(0) // Zero-distance correction remains in cache, outside App route history.
  })

  it('restores scoped date/distance filters and offline cars authorize only cache reads', async () => {
    let offline = false
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (offline) throw new Error('private upstream diagnostic that must not be rendered')
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.includes('/drives/1')) return respond({ drive: reported })
      return respond({ drives: [summary], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    let page = await mount('drives')
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    const distance = page.root.findAllByType('picker' as React.ElementType).find(node => node.props.range?.includes('至少 5 km'))!
    await act(async () => { distance.props.onChange({ detail: { value: 2 } }) })
    expect(JSON.stringify(page.toJSON())).toContain('没有符合筛选的行程')
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    offline = true
    page = await mount('drives')
    expect(JSON.stringify(page.toJSON())).toContain('至少 5 km')
    await expectSummaryNotice(page, '未在线验证')
    expect(JSON.stringify(page.toJSON())).not.toContain('private upstream diagnostic')
    await click(page, '清除筛选')
    await selectFixtureDay(page)
    const before = platform.request.mock.calls.length
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    expect(platform.request.mock.calls).toHaveLength(before)
    expect(JSON.stringify(page.toJSON())).toContain('行程详情')
    expect(page.root.findAllByType('button').some(node => node.children.join('') === '加载更多')).toBe(false)
  })

  it('closes a detail before delayed HTTP delivery without reopening it', async () => {
    let release: ((value: unknown) => void) | null = null
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.includes('/drives/1')) return new Promise(resolve => { release = resolve })
      return respond({ drives: [summary], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('drives')
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    await click(page, '‹ 返回')
    expect(release).not.toBeNull()
    await act(async () => { release!(respond({ drive: reported })) }); await flush()
    expect(JSON.stringify(page.toJSON())).not.toContain('行程详情')
    expect(JSON.stringify(page.toJSON())).not.toContain('-12.5 kWh/100km')
  })

  it('persists actual charge details into history and survives cache quota failures online', async () => {
    const charge = { charge_id: 4, session_id: 'charge-session', start_date: start, end_date: end, source: 'teslamate_archive', quality_state: 'observed' }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      if (url.endsWith('/charges/4')) return respond({ charge: { ...charge, address: 'Genuine detail site', charge_energy_added: 0, cost: 0, currency: 'EUR' } })
      return respond({ charges: [charge], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const page = await mount('charges')
    platform.failStorage = true
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    expect(JSON.stringify(page.toJSON())).toContain('Genuine detail site')
    expect(page.root.findByProps({ ariaLabel: '充电费用 本次未取得记录' })).toBeDefined()
    const detail = page.root.findByProps({ className: 'history-detail-overlay' })
    const explanations = detail.findAllByType('text').map(node => node.children.join('')).join('\n')
    expect(explanations).not.toContain('数据尚未保存到本机。')
    expect(explanations).not.toContain('TeslaMate 原始0表示未填，当前无合格估算')
    await act(async () => { detail.findByProps({ ariaLabel: '查看费用说明' }).props.onClick({ stopPropagation() {} }) })
    expect(platform.showModal.mock.lastCall?.[0].content).toContain('TeslaMate 原始0表示未填，当前无合格估算')
    expect(detail.findAllByProps({ className: 'detail-notes-panel' })).toHaveLength(0)
    await click(page, '‹ 返回')
    await expectSummaryNotice(page, '在线数据已读取，但尚未保存到本机。', 'charges')
    await click(page, '显示短充')
    expect(JSON.stringify(page.toJSON())).toContain('Genuine detail site')
  })

  it.each([5, 0])('keeps genuine legacy charge %s kWh through absent/null summaries and reopen, then revokes explicit unknown', async batteryKwh => {
    const charge = { charge_id: 4, session_id: 'charge-session', start_date: start, end_date: end,
      source: 'teslamate_archive', quality_state: 'observed' }
    let summaryMode: 'absent' | 'null' = 'absent'
    let detail: unknown = { ...charge, address: 'Genuine archived charge site', charge_energy_added: batteryKwh, cost: 2, currency: 'EUR' }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      if (url.endsWith('/charges/4')) return respond({ car_id: 7, vehicle_uid: 'uid7', charge: detail })
      return respond({ car_id: 7, vehicle_uid: 'uid7', charges: [summaryMode === 'null' ? { ...charge, charge_energy_added: null } : charge],
        meta: { page: 1, show: 20, total: 1, total_pages: 1 } })
    })
    const { historyCacheKey, readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
    const key = historyCacheKey('charges', 'user-a', 'uid7', 'https://api.example.test')
    let page = await mount('charges')
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    expect(JSON.stringify(page.toJSON())).toContain(`${batteryKwh} kWh`)
    expect(JSON.stringify(page.toJSON())).toContain('2 EUR')
    expect(readHistoryCache<Charge>(storage, key)[0].energyAddedKwh).toBe(batteryKwh)
    await click(page, '‹ 返回')
    if (batteryKwh === 0) await click(page, '显示短充')
    await click(page, '刷新')
    expect(JSON.stringify(page.toJSON())).toContain(`${batteryKwh} kWh`)
    expect(readHistoryCache<Charge>(storage, key)[0].energyAddedKwh).toBe(batteryKwh)
    summaryMode = 'null'
    await click(page, '刷新')
    expect(JSON.stringify(page.toJSON())).toContain(`${batteryKwh} kWh`)
    expect(readHistoryCache<Charge>(storage, key)[0].energyAddedKwh).toBe(batteryKwh)
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    page = await mount('charges')
    if (batteryKwh === 0) await click(page, '显示短充')
    expect(JSON.stringify(page.toJSON())).toContain(`${batteryKwh} kWh`)
    expect(readHistoryCache<Charge>(storage, key)[0].energyAddedKwh).toBe(batteryKwh)
    detail = { ...charge, address: 'Genuine archived charge site', cost: 2, currency: 'EUR', energy_contract: { version: 1,
      battery_input: { value_kwh: null, unit: 'kWh', source: 'teslamate_archive', quality: 'unknown',
        start_date: start, end_date: end, reason: 'charging_detail_unavailable' } } }
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    expect(readHistoryCache<Charge>(storage, key)[0].energyAddedKwh).toBeNull()
    expect(readHistoryCache<Charge>(storage, key)[0].energyUsedKwh).toBeNull()
    expect(JSON.stringify(page.toJSON())).not.toContain(`${batteryKwh} kWh`)
    expect(JSON.stringify(page.toJSON())).toContain('2 EUR')
    await click(page, '‹ 返回')
    await click(page, '刷新')
    expect(readHistoryCache<Charge>(storage, key)[0].energyAddedKwh).toBeNull()
    expect(JSON.stringify(page.toJSON())).not.toContain(`${batteryKwh} kWh`)
  })

  it.each(['dc', undefined])('keeps archive input 6 kWh with mode %s separate from qualified AC through cache/reopen and unknown revocation', async mode => {
    const raw = { charge_id: 4, session_id: 'charge-session', start_date: start, end_date: end,
      source: 'teslamate_archive', quality_state: 'observed', charge_mode: mode, charge_energy_used: 6,
      charge_energy_added: 5, cost: 2, currency: 'EUR' }
    let detail: unknown = raw
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      if (url.endsWith('/charges/4')) return respond({ charge: detail })
      return respond({ charges: [raw], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    const { historyCacheKey, readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
    const key = historyCacheKey('charges', 'user-a', 'uid7', 'https://api.example.test')
    let page = await mount('charges')
    expect(readHistoryCache<Charge>(storage, key)[0].energy?.inputEnergyKwh).toBe(6)
    expect(readHistoryCache<Charge>(storage, key)[0].energy?.acInputKwh).toBeNull()
    expect(JSON.stringify(page.toJSON())).toContain('输入电量（历史报告）')
    expect(JSON.stringify(page.toJSON())).toContain('6 kWh')
    expect(JSON.stringify(page.toJSON())).not.toContain('AC 输入')
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    expect(JSON.stringify(page.toJSON())).toContain('输入电量（历史报告）')
    expect(page.root.findAllByProps({ ariaLabel: 'AC 输入 6 kWh' })).toHaveLength(0)
    await click(page, '‹ 返回')
    await click(page, '刷新')
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    page = await mount('charges')
    expect(readHistoryCache<Charge>(storage, key)[0].energy?.inputEnergyKwh).toBe(6)
    expect(readHistoryCache<Charge>(storage, key)[0].energy?.acInputKwh).toBeNull()
    expect(JSON.stringify(page.toJSON())).toContain('6 kWh')
    expect(JSON.stringify(page.toJSON())).not.toContain('AC 输入')
    detail = { ...raw, energy_contract: { version: 1, battery_input: { quality: 'unknown', value_kwh: null },
      ac_input: { quality: 'unknown', value_kwh: null } } }
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    expect(readHistoryCache<Charge>(storage, key)[0].energy?.inputEnergyKwh).toBeNull()
    expect(readHistoryCache<Charge>(storage, key)[0].energy?.acInputKwh).toBeNull()
    expect(JSON.stringify(page.toJSON())).not.toContain('6 kWh')
    expect(JSON.stringify(page.toJSON())).toContain('2 EUR')
  })

  it('labels input as AC only for an independently qualified AC contract in the actual charge page and cache', async () => {
    const battery = { value_kwh: 5, unit: 'kWh', method: 'session_counter_delta', measurement_point: 'battery_input',
      source: 'telemetry_mqtt', quality: 'reported', coverage_kind: 'endpoints', coverage_ratio: 1, start_date: start, end_date: end }
    const raw = { charge_id: 4, session_id: 'charge-session', start_date: start, end_date: end,
      source: 'telemetry_mqtt', quality_state: 'observed', energy_contract: { version: 1, battery_input: battery,
        ac_input: { ...battery, value_kwh: 6, measurement_point: 'ac_charger_input' },
        charge_mode: 'ac', charge_mode_evidence: 'observed_boundary_modes_no_conflict' } }
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.endsWith('/current')) return respond({ charge: null })
      if (url.endsWith('/charges/4')) return respond({ charge: raw })
      return respond({ charges: [raw], meta: { page: 1, show: 20, total_pages: 1 } })
    })
    let page = await mount('charges')
    expect(JSON.stringify(page.toJSON())).toContain('AC 输入')
    expect(JSON.stringify(page.toJSON())).toContain('AC 充电')
    expect(JSON.stringify(page.toJSON())).toContain('6 kWh')
    expect(JSON.stringify(page.toJSON())).not.toContain('输入电量（历史报告）')
    await act(async () => { page.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
    expect(JSON.stringify(page.toJSON())).toContain('AC 输入')
    await act(async () => { platform.unload(); page.unmount() }); renderer = null
    page = await mount('charges')
    expect(JSON.stringify(page.toJSON())).toContain('AC 输入')
    expect(JSON.stringify(page.toJSON())).toContain('AC 充电')
    const { historyCacheKey, readHistoryCache } = await import('../services/history_cache')
    const storage = { getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) } }
    expect(readHistoryCache<Charge>(storage, historyCacheKey('charges', 'user-a', 'uid7', 'https://api.example.test'))[0].energy?.acInputKwh).toBe(6)
  })

  it('commits real pagination only after a valid page and keeps newer vehicle scope on delayed delivery', async () => {
    let release: ((value: unknown) => void) | null = null
    platform.request.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith('/cars')) return respond({ cars })
      if (url.includes('/cars/7/drives/1')) return new Promise(resolve => { release = resolve })
      const carId = url.includes('/cars/8/') ? 8 : 7
      const page = Number(new URL(url).searchParams.get('page') || '1')
      return respond({ car_id: carId, vehicle_uid: `uid${carId}`, drives: [{ ...summary, drive_id: page,
        session_id: page === 1 ? 'session-1' : `session-${page}`, start_address: carId === 8 ? 'Car B history' : `Page ${page}` }],
        meta: { page, show: 20, total: carId === 8 ? 1 : 2, total_pages: carId === 8 ? 1 : 2 } })
    })
    const page = await mount('drives')
    await click(page, '加载更多')
    expect(page.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
    const first = page.root.findAllByProps({ className: 'history-record' }).find(node => node.findAllByType('text').some(text => text.children.join('').includes('Page 1')))!
    await act(async () => { first.props.onClick() }); await flush()
    const selector = page.root.findAllByType('picker' as React.ElementType).find(node => node.props.range?.includes('Car A'))!
    await act(async () => { selector.props.onChange({ detail: { value: 1 } }) }); await flush()
    await selectFixtureDay(page)
    expect(JSON.stringify(page.toJSON())).toContain('Car B history')
    await act(async () => { release!(respond({ car_id: 7, vehicle_uid: 'uid7', drive: reported })) }); await flush()
    expect(JSON.stringify(page.toJSON())).toContain('Car B history')
    expect(JSON.stringify(page.toJSON())).not.toContain('行程详情')
    expect(JSON.stringify(page.toJSON())).not.toContain('-12.5 kWh/100km')
    expect(platform.values.get('matelink.selected.car.v1.user-a')).toBe('uid8')
  })
})
