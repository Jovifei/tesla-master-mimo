import React from 'react'
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const platform = vi.hoisted(() => ({
  request: vi.fn(), showModal: vi.fn(), includePoints: vi.fn(), createMapContext: vi.fn(), values: new Map<string, unknown>(),
  show: (() => {}) as () => void, hide: (() => {}) as () => void, unload: (() => {}) as () => void,
}))
vi.mock('@tarojs/components', () => ({ View: 'view', Text: 'text', Button: 'button', Picker: 'picker', Image: 'image', Map: 'map', ScrollView: 'scroll-view', Canvas: 'canvas', Slider: 'slider' }))
vi.mock('@tarojs/taro', () => ({ default: {
  request: platform.request, getStorageSync: (key: string) => platform.values.get(key),
  setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) },
  removeStorageSync: (key: string) => platform.values.delete(key),
  getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }),
  hideTabBar: vi.fn(), showTabBar: vi.fn(), navigateTo: vi.fn(), showModal: platform.showModal, createMapContext: platform.createMapContext,
}, useDidShow: (fn: () => void) => { platform.show = fn }, useDidHide: (fn: () => void) => { platform.hide = fn },
  useUnload: (fn: () => void) => { platform.unload = fn }, usePageScroll: () => {} }))

let page: ReactTestRenderer | null = null
const origin = 'https://api.example.test'
const response = (data: unknown) => ({ statusCode: 200, data: { data }, header: {} })
const car = { car_id: 7, vehicle_uid: 'drive-audit' }
const base = (() => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12).getTime() })()
const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString()
const drive = (id: number, minutes: number, km: number, quality = 'observed') => ({ drive_id: id, session_id: `drive-${id}`,
  source: 'teslamate_archive', source_instance_id: 'archive-A', source_vehicle_id: 'car-A', source_record_id: `record-${id}`,
  quality_state: quality, start_date: at(minutes), end_date: at(minutes + 10), duration_min: 10,
  odometer_details: { odometer_distance: km }, battery_details: { start_battery_level: 80, end_battery_level: 79 } })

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
beforeEach(() => {
  vi.resetModules(); vi.stubEnv('TARO_APP_API_BASE_URL', origin); platform.values.clear(); platform.request.mockReset(); platform.showModal.mockReset()
  platform.includePoints.mockReset(); platform.includePoints.mockResolvedValue({ errMsg: 'includePoints:ok' })
  platform.createMapContext.mockReset(); platform.createMapContext.mockReturnValue({ includePoints: platform.includePoints })
})
afterEach(async () => { if (page) await act(async () => { platform.unload(); page!.unmount() }); page = null; vi.unstubAllEnvs() })

it.each(['short', 'quarantined'] as const)('does not bridge a hidden %s drive on the real page', async kind => {
  const records = [drive(3, 120, 2), drive(2, 60, kind === 'short' ? 0.1 : 2, kind === 'short' ? 'observed' : 'quarantined'), drive(1, 0, 2)]
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    response({ drives: records, meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  expect(view.root.findAllByProps({ className: 'history-record history-parked' })).toHaveLength(0)
  expect(view.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
  expect(JSON.stringify(view.toJSON())).not.toContain('来源身份未确认的历史记录已保留')
})

it('keeps retained ambiguous legacy history out of display, totals and inline chrome', async () => {
  const current = drive(1, 0, 2)
  const { normalizeDrive } = await import('../../services/api')
  const { historyCacheKey, readHistoryCache, writeHistoryCache } = await import('../../services/history_cache')
  const storage = { getStorageSync: (key: string) => platform.values.get(key),
    setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
  const key = historyCacheKey('drives', 'test-owner', 'drive-audit', origin)
  const legacy = normalizeDrive({ ...current, source_instance_id: undefined, source_vehicle_id: undefined,
    source_record_id: undefined, start_address: 'Old unconfirmed place' })!
  expect(writeHistoryCache(storage, key, [legacy])).toBe(true)
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    response({ drives: [current], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  const text = JSON.stringify(view.toJSON())
  expect(text).not.toContain('来源身份未确认的历史记录已保留，但未计入当前展示或统计')
  expect(text).not.toContain('Old unconfirmed place')
  expect(view.root.findAllByProps({ className: 'history-record' })).toHaveLength(1)
  expect(view.root.findByProps({ ariaLabel: '总行程数 1 次' })).toBeDefined()
  expect(readHistoryCache<{ identityAmbiguous?: boolean }>(storage, key).some(row => row.identityAmbiguous === true)).toBe(true)
  const distancePicker = view.root.findAllByType('picker' as React.ElementType).find(node => node.props.mode === 'selector' && node.props.range?.length === 7)!
  await act(async () => { distancePicker.props.onChange({ detail: { value: 3 } }) }); await flush()
  expect(JSON.stringify(view.toJSON())).not.toContain('来源身份未确认的历史记录已保留，但未计入当前展示或统计')
})

it('shows a parked card when a complete, same-instance history proves two adjacent drives', async () => {
  const records = [drive(3, 120, 2), drive(1, 0, 2)]
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [car] })
    if (url.endsWith('/parked/1/3')) return response({ older_drive_id: 1, newer_drive_id: 3,
      start_date: records[1].end_date, end_date: records[0].start_date, source: 'teslamate_archive' })
    return response({ drives: records, meta: { page: 1, show: 20, total_pages: 1 } })
  })
  const view = await mount()
  expect(platform.request.mock.calls.some(([request]) => request.url.endsWith('/parked/1/3'))).toBe(true)
  expect(view.root.findAllByProps({ className: 'history-record history-parked' })).toHaveLength(1)
  const calls = platform.request.mock.calls.filter(([request]) => request.url.endsWith('/parked/1/3')).length
  await act(async () => { view.root.findByProps({ className: 'history-record history-parked' }).props.onClick() }); await flush()
  expect(view.root.findByProps({ ariaLabel: '驻车详情' })).toBeDefined()
  expect(platform.request.mock.calls.filter(([request]) => request.url.endsWith('/parked/1/3'))).toHaveLength(calls)
})

it('reuses a confirmed proof after filtering the candidate out and back into view', async () => {
  const records = [drive(3, 120, 2), drive(1, 0, 2)]
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [car] })
    if (url.endsWith('/parked/1/3')) return response({ older_drive_id: 1, newer_drive_id: 3,
      start_date: records[1].end_date, end_date: records[0].start_date, source: 'teslamate_archive' })
    return response({ drives: records, meta: { page: 1, show: 20, total_pages: 1 } })
  })
  const view = await mount()
  const chooseDistance = async (value: number) => {
    const picker = view.root.findAllByType('picker' as React.ElementType).find(node => node.props.mode === 'selector' && node.props.range?.length === 7)
    expect(picker).toBeDefined()
    await act(async () => { picker!.props.onChange({ detail: { value } }) }); await flush()
  }
  expect(view.root.findAllByProps({ className: 'history-record history-parked' })).toHaveLength(1)
  await chooseDistance(3)
  expect(view.root.findAllByProps({ className: 'history-record history-parked' })).toHaveLength(0)
  await chooseDistance(1)
  expect(view.root.findAllByProps({ className: 'history-record history-parked' })).toHaveLength(1)
  expect(platform.request.mock.calls.filter(([request]) => request.url.endsWith('/parked/1/3'))).toHaveLength(1)
})

it('uses verified parked SOC boundaries together with the verified delta, not stale list fields', async () => {
  const records = [drive(3, 120, 2), drive(1, 0, 2)]
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [car] })
    if (url.endsWith('/parked/1/3')) return response({ older_drive_id: 1, newer_drive_id: 3,
      start_date: records[1].end_date, end_date: records[0].start_date, source: 'teslamate_archive',
      address: 'Verified stop', start_battery_level: 70, end_battery_level: 68, battery_delta: -2 })
    return response({ drives: records, meta: { page: 1, show: 20, total_pages: 1 } })
  })
  const view = await mount()
  const card = view.root.findByProps({ className: 'history-record history-parked' })
  expect(card.findByProps({ className: 'parked-soc' }).children.join('')).toBe('70% → 68%')
  await act(async () => { card.props.onClick() }); await flush()
  const detail = view.root.findByProps({ ariaLabel: '驻车详情' })
  expect(detail.findByProps({ ariaLabel: '起始电量 70%' })).toBeDefined()
  expect(detail.findByProps({ ariaLabel: '结束电量 68%' })).toBeDefined()
  expect(detail.findByProps({ ariaLabel: '电量变化 -2%' })).toBeDefined()
  expect(detail.findAllByType('text').some(item => item.children.join('').includes('Verified stop'))).toBe(true)
})

it('does not replace missing verified parked SOC with old list values', async () => {
  const records = [drive(3, 120, 2), drive(1, 0, 2)]
  const { normalizeDrive } = await import('../../services/api')
  const { historyCacheKey, writeHistoryCache } = await import('../../services/history_cache')
  const storage = { getStorageSync: (key: string) => platform.values.get(key),
    setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
  expect(writeHistoryCache(storage, historyCacheKey('drives', 'test-owner', 'drive-audit', origin),
    [normalizeDrive({ ...records[1], end_address: 'Old cached address' })!])).toBe(true)
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [car] })
    if (url.endsWith('/parked/1/3')) return response({ older_drive_id: 1, newer_drive_id: 3,
      start_date: records[1].end_date, end_date: records[0].start_date, source: 'teslamate_archive' })
    return response({ drives: records, meta: { page: 1, show: 20, total_pages: 1 } })
  })
  const view = await mount()
  const card = view.root.findByProps({ className: 'history-record history-parked' })
  expect(card.findAllByProps({ className: 'parked-soc' })).toHaveLength(0)
  expect(card.findByProps({ className: 'parked-title' }).children.join('')).toBe('驻车于 未知')
  await act(async () => { card.props.onClick() }); await flush()
  const detail = view.root.findByProps({ ariaLabel: '驻车详情' })
  expect(detail.findByProps({ ariaLabel: '起始电量 暂无数据' })).toBeDefined()
  expect(detail.findByProps({ ariaLabel: '结束电量 暂无数据' })).toBeDefined()
  expect(detail.findByProps({ ariaLabel: '电量变化 暂无数据' })).toBeDefined()
  expect(detail.findByProps({ className: 'parked-detail-hero-title' }).children.join('')).toBe('驻车于 未知位置')
})

it('retains an address from the current proven list when the detail has no address', async () => {
  const records = [drive(3, 120, 2), { ...drive(1, 0, 2), end_address: 'Fresh list address' }]
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [car] })
    if (url.endsWith('/parked/1/3')) return response({ older_drive_id: 1, newer_drive_id: 3,
      start_date: records[1].end_date, end_date: records[0].start_date, source: 'teslamate_archive' })
    return response({ drives: records, meta: { page: 1, show: 20, total_pages: 1 } })
  })
  const view = await mount()
  const card = view.root.findByProps({ className: 'history-record history-parked' })
  expect(card.findByProps({ className: 'parked-title' }).children.join('')).toBe('驻车于 Fresh list address')
  await act(async () => { card.props.onClick() }); await flush()
  expect(view.root.findByProps({ className: 'parked-detail-hero-title' }).children.join('')).toBe('驻车于 Fresh list address')
})

it.each([[71, '电量 +1%'], [70, '电量未变化']] as const)('does not infer charging or consumption from SOC change to %s', async (endSoc, expected) => {
  const records = [drive(3, 120, 2), drive(1, 0, 2)]
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [car] })
    if (url.endsWith('/parked/1/3')) return response({ older_drive_id: 1, newer_drive_id: 3,
      start_date: records[1].end_date, end_date: records[0].start_date, source: 'teslamate_archive',
      start_battery_level: 70, end_battery_level: endSoc, battery_delta: endSoc - 70 })
    return response({ drives: records, meta: { page: 1, show: 20, total_pages: 1 } })
  })
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record history-parked' }).props.onClick() }); await flush()
  const detail = view.root.findByProps({ ariaLabel: '驻车详情' })
  expect(detail.findAllByType('text').some(item => item.children.join('').includes(expected))).toBe(true)
})

it.each(['unavailable', 'forbidden', 'network'] as const)('keeps a full-list candidate hidden when exact parked proof is %s', async status => {
  const records = [drive(3, 120, 2), drive(1, 0, 2)]
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [car] })
    if (url.endsWith('/parked/1/3')) {
      if (status === 'network') throw new Error('offline')
      return { statusCode: status === 'forbidden' ? 403 : 404, data: { error: status === 'forbidden' ? 'forbidden' : 'parked_history_bounds_unavailable' }, header: {} }
    }
    return response({ drives: records, meta: { page: 1, show: 20, total_pages: 1 } })
  })
  const view = await mount()
  expect(view.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
  expect(view.root.findAllByProps({ className: 'history-record history-parked' })).toHaveLength(0)
  expect(platform.request.mock.calls.some(([request]) => request.url.endsWith('/parked/1/3'))).toBe(true)
})

it('does not show a late old-vehicle parked proof after changing vehicles', async () => {
  const records = [drive(3, 120, 2), drive(1, 0, 2)]
  let release!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return Promise.resolve(response({ cars: [car, { car_id: 8, vehicle_uid: 'drive-other' }] }))
    if (url.endsWith('/cars/7/parked/1/3')) return new Promise(resolve => { release = resolve })
    if (url.includes('/cars/8/drives')) return Promise.resolve(response({ drives: [], meta: { page: 1, show: 20, total_pages: 1 } }))
    return Promise.resolve(response({ drives: records, meta: { page: 1, show: 20, total_pages: 1 } }))
  })
  const view = await mount()
  expect(release).toBeTypeOf('function')
  const picker = view.root.findAllByType('picker' as React.ElementType).find(item => item.props.mode === 'selector' && item.props.range?.length === 2)
  expect(picker).toBeDefined()
  await act(async () => { picker!.props.onChange({ detail: { value: 1 } }) }); await flush()
  await act(async () => { release(response({ older_drive_id: 1, newer_drive_id: 3,
    start_date: records[1].end_date, end_date: records[0].start_date, source: 'teslamate_archive' })) }); await flush()
  expect(view.root.findAllByProps({ className: 'history-record history-parked' })).toHaveLength(0)
  expect(JSON.stringify(view.toJSON())).toContain('暂无可展示的行程')
})

it('withholds parked inference while later history pages have not yet been received', async () => {
  const records = [drive(3, 120, 2), drive(1, 0, 2)]
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [car] })
    if (url.includes('page=2')) return new Promise(() => {})
    return response({ drives: records, meta: { page: 1, show: 20, total_pages: 2 } })
  })
  const view = await mount()
  expect(view.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
  expect(view.root.findAllByProps({ className: 'history-record history-parked' })).toHaveLength(0)
})

it('does not retain online parking proof after reopening the detail offline', async () => {
  const records = [drive(3, 120, 2), drive(1, 0, 2)]
  let offline = false
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (offline) throw new Error('offline')
    if (url.endsWith('/cars')) return response({ cars: [car] })
    if (url.endsWith('/drives/3')) return response({ drive: records[0] })
    if (url.endsWith('/parked/1/3')) return response({ older_drive_id: 1, newer_drive_id: 3,
      start_date: records[1].end_date, end_date: records[0].start_date, source: 'teslamate_archive' })
    return response({ drives: records, meta: { page: 1, show: 20, total_pages: 1 } })
  })
  const view = await mount()
  expect(view.root.findAllByProps({ className: 'history-record history-parked' })).toHaveLength(1)
  await act(async () => { view.root.findAllByProps({ className: 'history-record' })[0].props.onClick() }); await flush()
  offline = true
  await act(async () => { platform.hide(); platform.show() }); await flush(); await flush()
  expect(JSON.stringify(view.toJSON())).toContain('在线车辆暂时无法重新验证')
  expect(view.root.findAllByProps({ className: 'history-record history-parked' })).toHaveLength(0)
})

it('withholds parked inference if a malformed raw history row was dropped', async () => {
  const records = [drive(3, 120, 2), {}, drive(1, 0, 2)]
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    response({ drives: records, meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  expect(view.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
  expect(view.root.findAllByProps({ className: 'history-record history-parked' })).toHaveLength(0)
})

it('does not use a cached end time to prove adjacency when the current server row omits it', async () => {
  const older = drive(1, 0, 2), newer = drive(3, 120, 2)
  const { end_date: _omitted, ...sparseOlder } = older
  const { normalizeDrive } = await import('../../services/api')
  const { historyCacheKey, writeHistoryCache } = await import('../../services/history_cache')
  const storage = { getStorageSync: (key: string) => platform.values.get(key),
    setStorageSync: (key: string, value: unknown) => { platform.values.set(key, value) }, getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }) }
  expect(writeHistoryCache(storage, historyCacheKey('drives', 'test-owner', 'drive-audit', origin), [normalizeDrive(older)!])).toBe(true)
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    response({ drives: [newer, sparseOlder], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  expect(view.root.findAllByProps({ className: 'history-record' })).toHaveLength(2)
  expect(view.root.findAllByProps({ className: 'history-record history-parked' })).toHaveLength(0)
})

it('requires a known shared source instance and source vehicle before pairing', async () => {
  const original = [drive(3, 120, 2), drive(1, 0, 2)]
  for (const records of [original.map(({ source_instance_id: _instance, ...row }) => row),
    original.map(({ source_vehicle_id: _vehicle, ...row }) => row),
    [original[0], { ...original[1], source_vehicle_id: 'another-source-car' }]]) {
    platform.values.clear()
    platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
      response({ drives: records, meta: { page: 1, show: 20, total_pages: 1 } }))
    const view = await mount()
    expect(view.root.findAllByProps({ className: 'history-record history-parked' })).toHaveLength(0)
    await act(async () => { platform.unload(); view.unmount() }); page = null
  }
})

it('does not bridge route samples when only isolated coordinates exist', async () => {
  const item = drive(1, 0, 2)
  const detail = { ...item, drive_details: [
    { date: at(0), latitude: 39.9, longitude: 116.4 },
    { date: at(5), latitude: null, longitude: null },
    { date: at(10), latitude: 39.91, longitude: 116.41 },
  ] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: detail }) : response({ drives: [item], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush(); await flush()
  const map = view.root.findByType('map' as React.ElementType)
  expect(map.props.polyline).toEqual([])
})

it('does not show route evidence returned for a different source instance with the same public ID', async () => {
  const item = drive(1, 0, 2)
  const other = { ...item, source_instance_id: 'archive-B', drive_details: [
    { date: at(0), latitude: 39.9, longitude: 116.4 }, { date: at(10), latitude: 39.91, longitude: 116.41 },
  ] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: other }) : response({ drives: [item], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush(); await flush()
  expect(view.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
})

it('colors the actual detail map from measured speeds and shows a shared legend', async () => {
  const item = drive(1, 0, 2)
  const detail = { ...item, speed_unit: 'km/h', drive_details: [0, 20, 60, 100, null].map((speed, index) => ({
    date: at(index), latitude: 39.9, longitude: 116.4 + index * .001, speed,
  })) }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: detail }) : response({ drives: [item], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush(); await flush()
  const map = view.root.findByType('map' as React.ElementType)
  expect(map.props.polyline.map((line: { color: string }) => line.color)).toEqual(['#2563eb', '#16a34a', '#d97706', '#6b7280'])
  expect(map.props.markers.map((marker: { title: string }) => marker.title)).toEqual(['起点', '终点'])
  expect(map.props.includePoints).toEqual(map.props.polyline.flatMap((line: { points: unknown[] }) => line.points).filter((point: unknown, index: number, points: unknown[]) => index === 0 || JSON.stringify(point) !== JSON.stringify(points[index - 1])))
  expect(map.props.markers.every((marker: { width: number; height: number; callout?: unknown }) => marker.width === 14 && marker.height === 14 && marker.callout == null)).toBe(true)
  expect(view.root.findByProps({ ariaLabel: '路段速度图例，单位公里每小时' })).toBeDefined()
})

it('labels both route endpoints without disguising a missing address as a place', async () => {
  const item = { ...drive(1, 0, 2), start_address: '文一西路', end_address: null }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: item }) : response({ drives: [item], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  expect(view.root.findByProps({ className: 'history-route-start' }).children.join('')).toBe('文一西路')
  expect(view.root.findByProps({ className: 'history-route-end' }).children.join('')).toBe('未知地点')
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush(); await flush()
  const detail = view.root.findByProps({ ariaLabel: '行程详情' })
  expect(detail.findByProps({ className: 'history-route-start' }).children.join('')).toBe('文一西路')
  expect(detail.findByProps({ className: 'history-route-end' }).children.join('')).toBe('未知地点')
})

it('keeps compact map endpoints while retaining both complete addresses in the route card', async () => {
  const item = { ...drive(1, 0, 2), start_address: '合成长街道 合成测试园区总部经济园二期', end_address: '合成终点街道 合成广场入口' }
  const detail = { ...item, drive_details: [{ date: at(0), latitude: 39.9, longitude: 116.4 }, { date: at(10), latitude: 39.91, longitude: 116.41 }] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: detail }) : response({ drives: [item], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  const panel = view.root.findByProps({ ariaLabel: '行程详情' })
  expect(panel.findByType('map' as React.ElementType).props.markers.every((marker: { callout?: unknown }) => marker.callout == null)).toBe(true)
  expect(panel.findByProps({ className: 'history-route-start' }).children.join('')).toBe(item.start_address)
  expect(panel.findByProps({ className: 'history-route-end' }).children.join('')).toBe(item.end_address)
})

it('fits all real map points with endpoint headroom once without refitting after unrelated updates', async () => {
  const item = drive(1, 0, 2), detail = { ...item, drive_details: [
    { date: at(0), latitude: 39.9, longitude: 116.4 }, { date: at(10), latitude: 39.91, longitude: 116.41 },
  ] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: detail }) : response({ drives: [item], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  const map = view.root.findByType('map' as React.ElementType), points = map.props.includePoints
  expect(map.props.onUpdated).toBeTypeOf('function')
  await act(async () => { map.props.onUpdated() })
  expect(platform.createMapContext).toHaveBeenCalledWith('drive-detail-map')
  expect(platform.includePoints).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ points, padding: [12, 12, 12, 12] }))
  const power = view.root.findByProps({ ariaLabel: '行程详情' }).findAllByType('button').find(button => button.children.join('') === '功率')!
  await act(async () => { power.props.onClick() }); await flush()
  const updated = view.root.findByType('map' as React.ElementType)
  expect(updated.props.includePoints).toBe(points)
  await act(async () => { updated.props.onUpdated(); updated.props.onUpdated() })
  expect(platform.includePoints).toHaveBeenCalledTimes(1)
  await act(async () => { updated.props.onError() })
  await act(async () => { view.root.findByProps({ ariaLabel: '重试路线地图' }).props.onClick() }); await flush()
  await act(async () => { view.root.findByType('map' as React.ElementType).props.onUpdated() })
  expect(platform.includePoints).toHaveBeenCalledTimes(2)
  expect(platform.includePoints).toHaveBeenLastCalledWith(expect.objectContaining({ points, padding: [12, 12, 12, 12] }))
})

it('does not duplicate a pending fit and retries after a rejected fit', async () => {
  const item = drive(1, 0, 2), detail = { ...item, drive_details: [
    { date: at(0), latitude: 39.9, longitude: 116.4 }, { date: at(10), latitude: 39.91, longitude: 116.41 },
  ] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: detail }) : response({ drives: [item], meta: { page: 1, show: 20, total_pages: 1 } }))
  let rejectFit!: (error: Error) => void
  platform.includePoints.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFit = reject }))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  const map = view.root.findByType('map' as React.ElementType)
  await act(async () => { map.props.onUpdated(); map.props.onUpdated() })
  expect(platform.includePoints).toHaveBeenCalledTimes(1)
  await act(async () => { rejectFit(new Error('synthetic fit failure')) })
  await act(async () => { map.props.onUpdated(); map.props.onUpdated() })
  expect(platform.includePoints).toHaveBeenCalledTimes(2)
  await act(async () => { map.props.onUpdated() })
  expect(platform.includePoints).toHaveBeenCalledTimes(2)
  expect(platform.includePoints).toHaveBeenLastCalledWith(expect.objectContaining({ points: map.props.includePoints, padding: [12, 12, 12, 12] }))
})

it('accepts a native success callback when the host returns no Promise', async () => {
  const item = drive(1, 0, 2), detail = { ...item, drive_details: [
    { date: at(0), latitude: 39.9, longitude: 116.4 }, { date: at(10), latitude: 39.91, longitude: 116.41 },
  ] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: detail }) : response({ drives: [item], meta: { page: 1, show: 20, total_pages: 1 } }))
  platform.includePoints.mockImplementationOnce((options: { success: () => void }) => { options.success(); return undefined })
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  const map = view.root.findByType('map' as React.ElementType)
  await act(async () => { map.props.onUpdated(); map.props.onUpdated() })
  expect(platform.includePoints).toHaveBeenCalledTimes(1)
})

it('retries a native fail callback on the next map update', async () => {
  const item = drive(1, 0, 2), detail = { ...item, drive_details: [
    { date: at(0), latitude: 39.9, longitude: 116.4 }, { date: at(10), latitude: 39.91, longitude: 116.41 },
  ] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: detail }) : response({ drives: [item], meta: { page: 1, show: 20, total_pages: 1 } }))
  platform.includePoints.mockImplementationOnce((options: { fail: () => void }) => { options.fail(); return undefined })
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  const map = view.root.findByType('map' as React.ElementType)
  await act(async () => { map.props.onUpdated() })
  expect(platform.includePoints).toHaveBeenCalledTimes(1)
  await act(async () => { map.props.onUpdated() })
  expect(platform.includePoints).toHaveBeenCalledTimes(2)
})

it('ignores completion of a fit from a closed map while the reopened map is pending', async () => {
  const item = drive(1, 0, 2), detail = { ...item, drive_details: [
    { date: at(0), latitude: 39.9, longitude: 116.4 }, { date: at(10), latitude: 39.91, longitude: 116.41 },
  ] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: detail }) : response({ drives: [item], meta: { page: 1, show: 20, total_pages: 1 } }))
  let resolveOld!: (value: unknown) => void, rejectNew!: (error: Error) => void
  platform.includePoints.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectNew = reject }))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  await act(async () => { view.root.findByType('map' as React.ElementType).props.onUpdated() })
  await act(async () => { view.root.findByProps({ className: 'history-record-back detail-back' }).props.onClick({ stopPropagation() {} }) })
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  const current = view.root.findByType('map' as React.ElementType)
  await act(async () => { current.props.onUpdated() })
  expect(platform.includePoints).toHaveBeenCalledTimes(2)
  await act(async () => { resolveOld({ errMsg: 'includePoints:ok' }) })
  await act(async () => { current.props.onUpdated() })
  expect(platform.includePoints).toHaveBeenCalledTimes(2)
  await act(async () => { rejectNew(new Error('synthetic fit failure')) })
  await act(async () => { current.props.onUpdated() })
  expect(platform.includePoints).toHaveBeenCalledTimes(3)
})

it.each(['hide', 'unload', 'close', 'owner', 'origin'])('rejects a stale native map callback after %s', async action => {
  const item = drive(1, 0, 2), detail = { ...item, drive_details: [
    { date: at(0), latitude: 39.9, longitude: 116.4 }, { date: at(10), latitude: 39.91, longitude: 116.41 },
  ] }
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: detail }) : response({ drives: [item], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  const updated = view.root.findByType('map' as React.ElementType).props.onUpdated
  expect(updated).toBeTypeOf('function')
  if (action === 'hide') await act(async () => { platform.hide() })
  if (action === 'unload') await act(async () => { platform.unload() })
  if (action === 'close') await act(async () => { view.root.findByProps({ className: 'history-record-back detail-back' }).props.onClick({ stopPropagation() {} }) })
  if (action === 'owner') platform.values.set('matelink.wechat.session.v1', { apiOrigin: origin, userId: 'other-owner', accessToken: 'synthetic-other' })
  if (action === 'origin') vi.stubEnv('TARO_APP_API_BASE_URL', 'https://other.example.test')
  await act(async () => { updated() })
  expect(platform.includePoints).not.toHaveBeenCalled()
})

it('does not apply a previous record map callback to the current record', async () => {
  const first = { ...drive(1, 0, 2), start_address: '合成记录一' }, second = { ...drive(2, -60, 2), start_address: '合成记录二' }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [car] })
    if (/\/drives\/[12]$/.test(url)) {
      const item = url.endsWith('/1') ? first : second
      return response({ drive: { ...item, drive_details: [{ date: item.start_date, latitude: 39.9, longitude: 116.4 }, { date: item.end_date, latitude: 39.91, longitude: 116.41 }] } })
    }
    return response({ drives: [first, second], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  const view = await mount()
  const open = async (name: string) => {
    const row = view.root.findAllByProps({ className: 'history-record' }).find(node => node.findByProps({ className: 'history-route-start' }).children.join('').includes(name))!
    await act(async () => { row.props.onClick() }); await flush()
  }
  await open('合成记录一')
  const oldMap = view.root.findByType('map' as React.ElementType), oldUpdated = oldMap.props.onUpdated, oldError = oldMap.props.onError
  expect(oldUpdated).toBeTypeOf('function')
  await act(async () => { view.root.findByProps({ className: 'history-record-back detail-back' }).props.onClick({ stopPropagation() {} }) })
  await open('合成记录二')
  await act(async () => { oldError(); oldUpdated() })
  expect(platform.includePoints).not.toHaveBeenCalled()
  const current = view.root.findByType('map' as React.ElementType)
  await act(async () => { current.props.onUpdated() })
  expect(platform.includePoints).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ points: current.props.includePoints, padding: [12, 12, 12, 12] }))
})

it('distinguishes pending route evidence from empty data and lets a failed native map retry', async () => {
  const item = drive(1, 0, 2), pending: ((value: unknown) => void)[] = []
  platform.request.mockImplementation(({ url }: { url: string }) => url.endsWith('/cars') ? Promise.resolve(response({ cars: [car] })) :
    url.endsWith('/drives/1') ? new Promise(resolve => { pending.push(resolve) }) : Promise.resolve(response({ drives: [item], meta: { page: 1, show: 20, total_pages: 1 } })))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush()
  expect(view.root.findByProps({ className: 'muted drive-map-status' }).children.join('')).toBe('正在读取路线…')
  const ordered = () => JSON.stringify(view.toJSON()).indexOf('route-header-card') < JSON.stringify(view.toJSON()).indexOf('drive-map-card')
  expect(ordered()).toBe(true)
  expect(pending).toHaveLength(1)
  await act(async () => { pending[0](response({ drive: { ...item, drive_details: [
    { date: at(0), latitude: 39.9, longitude: 116.4 }, { date: at(10), latitude: 39.91, longitude: 116.41 },
  ] } })) }); await flush(); await flush()
  expect(ordered()).toBe(true)
  await act(async () => { view.root.findByType('map' as React.ElementType).props.onError() })
  expect(view.root.findByProps({ className: 'muted drive-map-status' }).children.join('')).toBe('地图暂时无法显示')
  const retry = view.root.findByProps({ ariaLabel: '重试路线地图' })
  await act(async () => { retry.props.onClick() }); await flush()
  expect(view.root.findAllByType('map' as React.ElementType)).toHaveLength(1)
})

it('keeps a failed evidence request recoverable instead of claiming an empty route', async () => {
  const item = drive(1, 0, 2)
  let requests = 0
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [car] })
    if (url.endsWith('/drives/1')) {
      if (++requests === 1) throw new Error('synthetic offline')
      return response({ drive: item })
    }
    return response({ drives: [item], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush(); await flush()
  expect(view.root.findByProps({ className: 'muted drive-map-status' }).children.join('')).toBe('路线读取失败')
  expect(requests).toBe(1)
  await act(async () => { view.root.findByProps({ ariaLabel: '重试路线地图' }).props.onClick() }); await flush(); await flush()
  expect(view.root.findByProps({ className: 'muted drive-map-status' }).children.join('')).toBe('暂无完整路线')
  expect(requests).toBe(2)
  expect(view.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
})

it('shows incomplete route coverage without a source action', async () => {
  const item = drive(1, 0, 2)
  platform.request.mockImplementation(async ({ url }: { url: string }) => url.endsWith('/cars') ? response({ cars: [car] }) :
    url.endsWith('/drives/1') ? response({ drive: item }) : response({ drives: [item], meta: { page: 1, show: 20, total_pages: 1 } }))
  const view = await mount()
  await act(async () => { view.root.findByProps({ className: 'history-record' }).props.onClick() }); await flush(); await flush()
  const detail = view.root.findByProps({ ariaLabel: '行程详情' })
  const actions = detail.findAllByProps({ ariaLabel: '查看行程数据来源' })
  expect(actions).toHaveLength(0)
  expect(detail.findAllByProps({ className: 'muted drive-route-coverage-note' })).toHaveLength(0)
  await act(async () => { detail.findByProps({ ariaLabel: '查看路线说明' }).props.onClick({ stopPropagation() {} }) })
  expect(platform.showModal.mock.lastCall?.[0].content).toContain('路线仅包含已保存的采样。')
})
