import React from 'react'
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const platform = vi.hoisted(() => ({ request: vi.fn(), values: new Map<string, unknown>(), params: { kind: 'report' } as Record<string, string>,
  show: (() => {}) as () => void, hide: (() => {}) as () => void, unload: (() => {}) as () => void,
  write: vi.fn(), share: vi.fn(), open: vi.fn(), toast: vi.fn(), navigate: vi.fn(), clipboard: vi.fn(), modal: vi.fn() }))
vi.mock('@tarojs/components', () => ({ View: 'view', Text: 'text', Button: 'button', Input: 'input', Picker: 'picker', Map: 'map', Slider: 'slider', Switch: 'switch', Image: 'image' }))
vi.mock('@tarojs/taro', () => ({ default: {
  request: platform.request, getStorageSync: (key: string) => platform.values.get(key), setStorageSync: (key: string, value: unknown) => platform.values.set(key, value),
  getStorageInfoSync: () => ({ keys: [...platform.values.keys()] }), env: { USER_DATA_PATH: '/synthetic' },
  getFileSystemManager: () => ({ writeFileSync: platform.write }), openDocument: platform.open, shareFileMessage: platform.share, showToast: platform.toast, navigateTo: platform.navigate, setClipboardData: platform.clipboard, showModal: platform.modal,
}, useRouter: () => ({ params: platform.params }), useDidShow: (fn: () => void) => { platform.show = fn }, useDidHide: (fn: () => void) => { platform.hide = fn }, useUnload: (fn: () => void) => { platform.unload = fn } }))
vi.mock('../../components/EvidenceCurve', () => ({ default: (props: { title: string; points: unknown[] }) => React.createElement('view', { 'data-title': props.title, 'data-points': props.points.length }, props.title) }))
let renderer: ReactTestRenderer | null = null
const start = '2026-01-01T00:00:00Z', end = '2026-01-01T00:30:00Z'
const response = (data: unknown) => ({ statusCode: 200, data: { data }, header: {} })
beforeEach(() => {
  vi.resetModules(); vi.stubEnv('TARO_APP_API_BASE_URL', 'https://api.example.test'); platform.values.clear(); platform.request.mockReset(); platform.write.mockReset(); platform.share.mockReset(); platform.open.mockReset(); platform.navigate.mockReset(); platform.clipboard.mockReset(); platform.modal.mockReset()
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', accessToken: 'synthetic', userId: 'a', refreshToken: null, expiresAt: null, linkRequired: false })
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'tools-car' }] })
    if (url.endsWith('/drives/1')) return response({ drive: { drive_id: 1, start_date: start, end_date: end, source: 'teslamate_archive', quality_state: 'observed',
      odometer_details: { odometer_distance: 10 }, energy_consumed_net: -.5, drive_details: [{ date: start, latitude: 39.9, longitude: 116.4 }, { date: end, latitude: 39.91, longitude: 116.41 }] } })
    if (url.includes('/drives')) return { ...response({ drives: [{ drive_id: 1, start_date: start, end_date: end, source: 'teslamate_archive', quality_state: 'observed',
      odometer_details: { odometer_distance: 10 }, energy_consumed_net: -.5 }] }), data: { data: { drives: [{ drive_id: 1, start_date: start, end_date: end, source: 'teslamate_archive', quality_state: 'observed', odometer_details: { odometer_distance: 10 }, energy_consumed_net: -.5 }] }, meta: { page: 1, show: 20, total: 1 } } }
    return { ...response({ charges: [] }), data: { data: { charges: [] }, meta: { page: 1, show: 20, total: 0 } } }
  })
})
afterEach(async () => { if (renderer) await act(async () => { platform.unload(); renderer!.unmount() }); renderer = null; vi.unstubAllEnvs() })
async function mount(kind: string, extra: Record<string, string> = {}) {
  platform.params = { kind, ...extra }
  const Page = (await import('./index')).default
  await act(async () => { renderer = TestRenderer.create(<Page />) })
  await act(async () => { platform.show(); await new Promise(resolve => setTimeout(resolve, 0)) })
}
const text = () => JSON.stringify(renderer?.toJSON())
it('restores the scoped temperature report before refresh and keeps it on a cars failure', async () => {
  const { matelinkApi } = await import('../../services/api')
  const { writeVehicleCache } = await import('../../services/vehicle_cache')
  const [car] = await matelinkApi.getCars()
  writeVehicleCache({ getStorageSync: key => platform.values.get(key), setStorageSync: (key, value) => platform.values.set(key, value) }, 'a', 'https://api.example.test', car.stableId,
    { insideTemp: 0, outsideTemp: -2, observedAt: start, source: 'telemetry_mqtt' } as import('../../services/types').CarStatus)
  platform.request.mockRejectedValue(Error('offline'))
  await mount('temperature')
  expect(text()).toContain('上次状态报告')
  expect(text()).toContain(start)
  const current = renderer!.root.findAllByType('text').map(node => node.children.join('')).join(' ')
  expect(current).toContain('-2')
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', accessToken: 'synthetic-b', userId: 'b', refreshToken: null, expiresAt: null, linkRequired: false })
  await act(async () => { platform.show(); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(text()).not.toContain(start)
})

it.each([false, true])('uses a validated last position only when current coordinates were omitted, cleared=%s', async cleared => {
  const previous = platform.request.getMockImplementation()!
  const at = new Date(Date.now() - 3600000).toISOString()
  platform.request.mockImplementation(async (request: { url: string }) => {
    if (request.url.endsWith('/snapshot')) return response({ status: cleared ? { car_geodata: null } : {} })
    if (request.url.endsWith('/last-observations')) return response({ car_id: 7, fields: { location: { value: { latitude: 25.03, longitude: 121.56 }, unit: 'WGS84', source: 'telemetry_mqtt', time_basis: 'collector_received_at', quality: 'last_observed', observed_at: at } } })
    return previous(request)
  })
  await mount('location')
  expect(renderer!.root.findAllByType('map')).toHaveLength(cleared ? 0 : 1)
  if (!cleared) { expect(text()).toContain('上次位置观测'); expect(text()).toContain(at) }
  expect(JSON.stringify([...platform.values.entries()].filter(([key]) => key.startsWith('matelink.status.')))).not.toMatch(/latitude|longitude/)
})

async function click(label: string) { const button = renderer!.root.findAllByType('button').find(node => node.children.join('') === label)!; expect(button).toBeDefined(); await act(async () => { await button.props.onClick(); await new Promise(resolve => setTimeout(resolve, 0)) }) }
it('keeps version history collapsed until requested and retains all version entries', async () => {
  vi.stubEnv('TARO_APP_MINIPROGRAM_VERSION', '0.7.30')
  await mount('about')
  expect(text()).toContain('小程序 ')
  expect(text()).toContain('0.7.30')
  expect(renderer!.root.findAllByProps({ className: 'about-history-row' })).toHaveLength(0)
  expect(text()).not.toContain('1213 测试通过')
  await click('展开版本历史')
  const rows = renderer!.root.findAllByProps({ className: 'about-history-row' })
  expect(rows).toHaveLength(30)
  const versions = rows.map(row => row.findAllByType('text')[0].children.join(''))
  expect(versions.slice(0, 7)).toEqual(['0.7.30', '0.7.29', '0.7.28', '0.7.27', '0.7.26', '0.7.25', '0.7.24'])
    expect(versions[29]).toBe('0.6.7')
  expect(text()).not.toContain('1213 测试通过')
  await click('收起版本历史')
  expect(renderer!.root.findAllByProps({ className: 'about-history-row' })).toHaveLength(0)
  await click('隐私指引')
  await click('服务条款')
  await click('复制问题反馈地址')
  expect(platform.navigate).toHaveBeenCalledWith({ url: '/pages/legal/index?kind=privacy' })
  expect(platform.navigate).toHaveBeenCalledWith({ url: '/pages/legal/index?kind=terms' })
  expect(platform.clipboard).toHaveBeenCalledWith({ data: 'https://github.com/Jovifei/tesla-master-mimo/issues' })
})
it.each(['0123456789abcdef'.repeat(4), '0123456789ABCDEF'.repeat(4)])('shows only the first twelve hex characters of a valid build identity after the original version', async identity => {
  vi.stubEnv('TARO_APP_MINIPROGRAM_VERSION', '0.7.22')
  vi.stubEnv('TARO_APP_BUILD_ID', identity)
  await mount('about')
  const card = renderer!.root.findByProps({ className: 'card about-card' })
  const labels = card.findAllByType('text').map(node => node.children.join(''))
  expect(labels.indexOf(`构建 ${identity.slice(0, 12)}`)).toBe(labels.indexOf('小程序 0.7.22') + 1)
  expect(card.findAllByProps({ className: 'muted' }).some(node => node.children.join('') === `构建 ${identity.slice(0, 12)}`)).toBe(true)
  expect(text()).not.toContain(identity)
  expect(renderer!.root.findAllByProps({ className: 'about-history-row' })).toHaveLength(0)
})
it.each([undefined, '', 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), ' ' + 'a'.repeat(64), 'a'.repeat(64) + '\n'])('omits an absent or invalid build identity %s', async identity => {
  vi.stubEnv('TARO_APP_MINIPROGRAM_VERSION', '0.7.22')
  vi.stubEnv('TARO_APP_BUILD_ID', identity)
  await mount('about')
  expect(renderer!.root.findByProps({ className: 'about-version' }).children.join('')).toBe('小程序 0.7.22')
  expect(text()).not.toContain('构建 ')
})

it('applies TPMS rules only to the current account and stable vehicle', async () => {
  const { tpmsProfileKey } = await import('../../services/tpms_profile')
  const key = tpmsProfileKey({ origin: 'https://api.example.test', userId: 'a', stableId: 'tools-car' })!
  platform.values.set(key, { schema: 1, scope: key, source: 'user_configured', profile: { enabled: true, lowBar: 2.3, targetBar: 2.7, highBar: 3.0, changeEnabled: false, deltaBar: 0.3, windowHours: 24 } })
  let stableId = 'tools-car'
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: stableId }] })
    if (url.endsWith('/snapshot')) return response({ status: { tpms_details: { pressure_unit: 'bar', source: 'telemetry_mqtt', time_basis: 'collector_received_at', tpms_pressure_fl: 2.1, tpms_pressure_fl_observed_at: new Date(Date.now() - 1000).toISOString() } } })
    if (url.includes('/drives')) return response({ drives: [], meta: { page: 1, show: 20, total_pages: 1 } })
    throw new Error('unexpected route')
  })
  await mount('tpms')
  expect(text()).toContain('低于设置下限')
  stableId = 'other-car'
  await act(async () => { platform.show(); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(text()).not.toContain('低于设置下限')
  stableId = 'tools-car'
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', accessToken: 'synthetic-b', userId: 'b', refreshToken: null, expiresAt: null, linkRequired: false })
  await act(async () => { platform.show(); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(text()).not.toContain('低于设置下限')
})
it('uses update pagination metadata even if a raw page includes an invalid item', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'tools-car' }] })
    if (url.includes('/updates?page=1')) return response({ updates: [...Array.from({ length: 19 }, (_, i) => ({ update_id: i + 1, version: `v${i + 1}` })), {}], meta: { page: 1, show: 20, total_pages: 2 } })
    if (url.includes('/updates?page=2')) return response({ updates: [{ update_id: 21, version: 'v21' }], meta: { page: 2, show: 20, total_pages: 2 } })
    throw new Error('unexpected route')
  })
  await mount('updates')
  await click('下一页')
  expect(text()).toContain('v21')
  expect(renderer!.root.findAllByType('button').some(node => node.children.join('') === '上一页')).toBe(true)
  expect(renderer!.root.findAllByType('button').some(node => node.children.join('') === '下一页')).toBe(false)
})
it('annual report uses actual parsed history and exports a local valid PDF, not a fake complete history', async () => {
  await mount('report')
  await act(async () => { renderer!.root.findByType('picker' as React.ElementType).props.onChange({ detail: { value: '2026' } }) })
  expect(text()).toContain('配对平均能耗')
  expect(text()).toContain('-5 kWh/100km')
  await click('导出年度 PDF')
  const data = platform.write.mock.calls[0][1] as ArrayBuffer
  expect(String.fromCharCode(...new Uint8Array(data).slice(0, 8))).toBe('%PDF-1.4')
  expect(platform.open).toHaveBeenCalledOnce()
})
it('unbound/foreign sessions do not create a zero-valued report or export any file', async () => {
  platform.values.set('matelink.wechat.session.v1', { accessToken: 'private', apiOrigin: 'https://other.example.test', userId: 'a' })
  await mount('report')
  expect(platform.request).not.toHaveBeenCalled()
  expect(text()).not.toContain('配对平均能耗')
  expect(platform.write).not.toHaveBeenCalled()
})
it('tariff changes survive reopening only for the exact origin/account and allow zero', async () => {
  await mount('tariff')
  for (let index = 0; index < 4; index++) await act(async () => { renderer!.root.findAllByType('input')[index].props.onInput({ detail: { value: ['USD', '0', '.7', '.3'][index] } }) })
  await click('保存本机电价')
  await act(async () => { platform.unload(); renderer!.unmount() }); renderer = null
  await mount('tariff')
  expect(renderer!.root.findAllByType('input').slice(0, 4).map(node => node.props.value)).toEqual(['USD', '0', '0.7', '0.3'])
  expect(platform.request).not.toHaveBeenCalled()
})
it('an account switch cannot save the previous account tariff draft into the new account', async () => {
  await mount('tariff')
  for (let index = 0; index < 4; index++) await act(async () => { renderer!.root.findAllByType('input')[index].props.onInput({ detail: { value: ['USD', '0', '.7', '.3'][index] } }) })
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', accessToken: 'new', userId: 'b' })
  await click('保存本机电价')
  expect([...platform.values.keys()].some(key => key.startsWith('matelink.tariff.'))).toBe(false)
  expect(text()).toContain('账号已切换')
})
it('a selected historical instant reads authorized route samples and never invents an interpolated location', async () => {
  await mount('whereWasI', { timestamp: '2026-01-01T00:10:00Z' })
  await click('查询这个时刻')
  expect(text()).toContain('最近已有的行程位置采样（非插值）')
  expect(renderer!.root.findByType('map' as React.ElementType).props.latitude).toBeCloseTo(39.901403529849404, 8)
  expect(JSON.stringify([...platform.values.values()])).not.toContain('116.4')
})
it('does not infer a parked location if the server rejects the adjacent bounds', async () => {
  const source = { source: 'teslamate_archive', source_instance_id: 'archive-a', source_vehicle_id: 'vehicle-a', quality_state: 'observed' }
  const older = { ...source, drive_id: 1, start_date: start, end_date: end, odometer_details: { odometer_distance: 10 } }
  const newer = { ...source, drive_id: 2, start_date: '2026-01-01T02:00:00Z', end_date: '2026-01-01T02:30:00Z', odometer_details: { odometer_distance: 10 } }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'tools-car' }] })
    if (url.includes('/parked/1/2')) return { statusCode: 200, data: { data: null, error: 'parked_history_bounds_unavailable' }, header: {} }
    if (url.endsWith('/drives/1')) return response({ drive: { ...older, end_latitude: 39.9, end_longitude: 116.4 } })
    if (url.includes('/drives')) return response({ drives: [newer, older], meta: { page: 1, show: 20, total_pages: 1 } })
    return response({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount('whereWasI', { timestamp: '2026-01-01T01:15:00Z' })
  await click('查询这个时刻')
  expect(platform.request.mock.calls.some(([request]) => request.url.includes('/parked/1/2'))).toBe(true)
  expect(renderer!.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
})
it('does not display historical positions from a different source instance', async () => {
  const row = { drive_id: 1, start_date: start, end_date: end, source: 'teslamate_archive', source_instance_id: 'a', source_vehicle_id: '1', source_record_id: 'd1', quality_state: 'observed', odometer_details: { odometer_distance: 10 } }
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'tools-car' }] })
    if (url.endsWith('/drives/1')) return response({ drive: { ...row, source_instance_id: 'b', drive_details: [{ date: start, latitude: 39.9, longitude: 116.4 }] } })
    if (url.includes('/drives')) return response({ drives: [row], meta: { page: 1, show: 20, total_pages: 1 } })
    return response({ charges: [], meta: { page: 1, show: 20, total_pages: 1 } })
  })
  await mount('whereWasI', { timestamp: '2026-01-01T00:10:00Z' }); await click('查询这个时刻')
  expect(renderer!.root.findAllByType('map' as React.ElementType)).toHaveLength(0)
  expect(text()).toContain('来源信息不一致')
})


it('temperature histories load independently while status is pending or fails, with retryable status details', async () => {
  let finishStatus!: (value: unknown) => void
  let statusCalls = 0
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return Promise.resolve(response({ cars: [{ car_id: 7, vehicle_uid: 'tools-car' }] }))
    if (url.endsWith('/snapshot')) { statusCalls++; return new Promise(resolve => { finishStatus = resolve }) }
    if (url.includes('/climate-history')) return Promise.resolve(response({ samples: [{ observed_at: new Date().toISOString(), inside_temp_c: 0, outside_temp_c: -2 }], meta: { source: 'telemetry_mqtt' } }))
    if (url.includes('/drives')) return Promise.resolve(response({ drives: [], meta: { page: 1, show: 20, total_pages: 1 } }))
    return Promise.resolve(response({}))
  })
  await mount('temperature')
  expect(platform.request.mock.calls.filter(([r]) => r.url.includes('/climate-history'))).toHaveLength(2)
  expect(text()).toContain('车内温度历史（持续采样）')
  expect(text()).toContain('车外温度历史（持续采样）')
  await act(async () => { finishStatus({ statusCode: 408, data: { error: 'timeout' }, header: {} }); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(renderer!.root.findAllByProps({ className: 'error' })).toHaveLength(0)
  const info = renderer!.root.findByProps({ 'ariaLabel': '查看温度数据说明' })
  await act(async () => { info.props.onClick() })
  expect(platform.modal).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('当前状态读取失败') }))
  await click('刷新数据')
  expect(statusCalls).toBe(2)
})

it('temperature climate histories remain available when drive history fails', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'tools-car' }] })
    if (url.endsWith('/snapshot')) return response({ status: { inside_temp: 21 } })
    if (url.includes('/climate-history')) return response({ samples: [{ observed_at: new Date().toISOString(), inside_temp_c: 12, outside_temp_c: 8 }] })
    if (url.includes('/drives')) return { statusCode: 503, data: { error: 'unavailable' }, header: {} }
    return response({})
  })
  await mount('temperature')
  expect(text()).toContain('车内温度历史（持续采样）')
  expect(text()).toContain('车外温度历史（持续采样）')
  expect(renderer!.root.findByProps({ 'ariaLabel': '查看温度数据说明' })).toBeDefined()
})


it('temperature late responses do not cross account', async () => {
  let finishClimate!: (value: unknown) => void
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return Promise.resolve(response({ cars: [{ car_id: 7, vehicle_uid: 'tools-car' }] }))
    if (url.endsWith('/snapshot')) return Promise.resolve(response({ status: {} }))
    if (url.includes('/climate-history')) return new Promise(resolve => { finishClimate = resolve })
    if (url.includes('/drives')) return Promise.resolve(response({ drives: [], meta: { page: 1, show: 20, total_pages: 1 } }))
    return Promise.resolve(response({}))
  })
  await mount('temperature')
  platform.values.set('matelink.wechat.session.v1', { apiOrigin: 'https://api.example.test', accessToken: 'new', userId: 'b' })
  await act(async () => { finishClimate(response({ samples: [{ observed_at: new Date().toISOString(), inside_temp_c: 38, outside_temp_c: 37 }] })); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(text()).not.toContain('车内温度历史（持续采样）')
})

it('temperature window-specific climate failures are reported independently', async () => {
  platform.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return response({ cars: [{ car_id: 7, vehicle_uid: 'tools-car' }] })
    if (url.endsWith('/snapshot')) return response({ status: {} })
    if (url.includes('climate-history?days=7')) return { statusCode: 503, data: { error: 'unavailable' }, header: {} }
    if (url.includes('climate-history?days=30')) return response({ samples: [{ observed_at: new Date().toISOString(), inside_temp_c: 12, outside_temp_c: 8 }] })
    if (url.includes('/drives')) return response({ drives: [], meta: { page: 1, show: 20, total_pages: 1 } })
    return response({})
  })
  await mount('temperature')
  expect(text()).toContain('车内温度历史（持续采样）')
  await click('近7天')
  expect(text()).toContain('车内温度历史读取失败')
  await act(async () => { renderer!.root.findByProps({ 'ariaLabel': '查看温度数据说明' }).props.onClick() })
  expect(platform.modal).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('近7天气候历史读取失败') }))
})


it('temperature late climate responses do not cross selected vehicles', async () => {
  const pending: Array<(value: unknown) => void> = []
  platform.values.set('matelink.selected.car.v1.a', 'tools-car')
  platform.request.mockImplementation(({ url }: { url: string }) => {
    if (url.endsWith('/cars')) return Promise.resolve(response({ cars: [{ car_id: 7, vehicle_uid: 'tools-car' }] }))
    if (url.endsWith('/snapshot')) return Promise.resolve(response({ status: {} }))
    if (url.includes('/climate-history')) return new Promise(resolve => { pending.push(resolve) })
    if (url.includes('/drives')) return Promise.resolve(response({ drives: [], meta: { page: 1, show: 20, total_pages: 1 } }))
    return Promise.resolve(response({}))
  })
  await mount('temperature')
  expect(pending).toHaveLength(2)
  platform.values.set('matelink.selected.car.v1.a', 'another-car')
  await act(async () => { pending.forEach(resolve => resolve(response({ samples: [{ observed_at: new Date().toISOString(), inside_temp_c: 38, outside_temp_c: 37 }] }))); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(text()).not.toContain('车内温度历史（持续采样）')
})
