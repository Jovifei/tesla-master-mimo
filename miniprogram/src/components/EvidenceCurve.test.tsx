import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'

const platform = vi.hoisted(() => {
  const context = { clearRect: vi.fn(), setStrokeStyle: vi.fn(), setLineWidth: vi.fn(), setFillStyle: vi.fn(), scale: vi.fn(),
    beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), setLineDash: vi.fn(), arc: vi.fn(), fill: vi.fn(), fillText: vi.fn() }
  Object.defineProperties(context, {
    strokeStyle: { set: (value: string) => context.setStrokeStyle(value) },
    lineWidth: { set: (value: number) => context.setLineWidth(value) },
    fillStyle: { set: (value: string) => context.setFillStyle(value) },
  })
  const width = vi.fn(), height = vi.fn()
  const node = { getContext: vi.fn(() => context) }
  const exportBitmap = vi.fn(() => 'data:image/png;base64,c3ludGhldGlj')
  Object.defineProperty(node, 'toDataURL', { get: () => platform.exportEnabled ? exportBitmap : undefined })
  Object.defineProperties(node, { width: { set: width }, height: { set: height } })
  return { exportEnabled: false, exportBitmap, deferNativeTick: false, nativeReady: true, missingNode: false, deferQuery: false, pixelRatio: 2,
    nativeTicks: [] as (() => void)[], queries: [] as (() => void)[], measure: vi.fn(), width, height, node, context }
})
vi.mock('@tarojs/components', () => ({ View: 'view', Text: 'text', Button: 'button', Canvas: 'canvas', Image: 'image', Slider: 'slider' }))
vi.mock('@tarojs/taro', () => ({ default: {
  getWindowInfo: () => ({ pixelRatio: platform.pixelRatio }),
  nextTick: (callback: () => void) => { if (platform.deferNativeTick) platform.nativeTicks.push(callback); else callback() },
  createSelectorQuery: () => { let callback: (result: unknown) => void
    const query = { select: () => query,
      fields: (_fields: unknown, cb: (result: unknown) => void) => { platform.measure(); callback = cb; return query },
      boundingClientRect: (cb: (result: unknown) => void) => { callback = () => cb({ left: 20, width: 280, height: 180 }); return query },
      exec: () => { const answer = () => callback(platform.nativeReady ? { width: 280, height: 180, node: platform.missingNode ? null : platform.node } : { width: 0, height: 0, node: platform.node }); if (platform.deferQuery) platform.queries.push(answer); else answer() } }; return query },
} }))
vi.mock('../services/nav_geometry', () => ({ getAppNavGeometry: () => ({ headerTotalHeight: 112 }) }))

import EvidenceCurve, { chargeCurveProvenance, initialChargeCurveIndex } from './EvidenceCurve'
import { historyDateTime } from '../domain/history_query'
import type { ChargeEvidencePoint, ChargeSampleChannel } from '../services/analysis_types'

type Sample = { date: string; value: number | null }
const select = vi.fn()
const curve = (points: Sample[], selected = 0) => <EvidenceCurve id="example" title="充电功率" unit="kW"
  points={points} valueOf={point => point.value} selected={selected} onSelect={select} isCurrent={() => true} />
const graphCalls = () => {
  const context = platform.context
  const styleIndex = context.setStrokeStyle.mock.calls.findIndex(args => args[0] === '#157a86')
  expect(styleIndex).toBeGreaterThanOrEqual(0)
  const start = context.setStrokeStyle.mock.invocationCallOrder[styleIndex]
  const end = context.stroke.mock.invocationCallOrder.find(order => order > start)!
  return {
    moves: context.moveTo.mock.calls.filter((_, i) => context.moveTo.mock.invocationCallOrder[i] > start && context.moveTo.mock.invocationCallOrder[i] < end),
    lines: context.lineTo.mock.calls.filter((_, i) => context.lineTo.mock.invocationCallOrder[i] > start && context.lineTo.mock.invocationCallOrder[i] < end),
  }
}
const samples: Sample[] = [
  { date: '2026-10-14T00:00:00Z', value: 0 },
  { date: '2026-10-14T00:05:00Z', value: null },
  { date: '2026-10-14T00:10:00Z', value: -5 },
]
const chargeSample = (channel?: ChargeSampleChannel, value: number | null = null): ChargeEvidencePoint => ({
  date: '2026-10-14T00:00:00Z', batteryLevel: null, powerKw: null, voltageV: null, currentA: null, temperatureC: null,
  acInputCurrentA: null, packVoltageV: null, packCurrentA: null,
  fieldState: { batteryLevel: 'absent', powerKw: 'absent', voltageV: 'absent', currentA: 'absent', temperatureC: 'absent', acInputCurrentA: 'absent', packVoltageV: 'absent', packCurrentA: 'absent', ...(channel ? { [channel]: value === null ? 'invalid' : 'reported' } : {}) },
  sourceConflict: false, ...(channel ? { [channel]: value } : {}),
})
let tree: TestRenderer.ReactTestRenderer | null = null
afterEach(async () => { if (tree) await act(async () => tree!.unmount()); tree = null; platform.exportEnabled = false; platform.exportBitmap.mockImplementation(() => 'data:image/png;base64,c3ludGhldGlj'); platform.deferNativeTick = false; platform.nativeReady = true; platform.missingNode = false; platform.deferQuery = false; platform.pixelRatio = 2; platform.nativeTicks.length = 0; platform.queries.length = 0; vi.clearAllMocks() })

describe('EvidenceCurve presentation', () => {
  it('presents the completed native drawing as an image that remains in the scroll layout', async () => {
    platform.exportEnabled = true
    await act(async () => { tree = TestRenderer.create(curve(samples)) })
    expect(platform.exportBitmap).toHaveBeenCalledWith('image/png')
    expect(platform.exportBitmap.mock.invocationCallOrder[0]).toBeGreaterThan(Math.max(...platform.context.stroke.mock.invocationCallOrder))
    expect(tree!.root.findByProps({ className: 'analysis-canvas-image' }).props).toMatchObject({ src: 'data:image/png;base64,c3ludGhldGlj', mode: 'scaleToFill' })
    expect(tree!.root.findByType('canvas' as React.ElementType).props.style.display).toBe('none')
    await act(async () => tree!.root.findByProps({ className: 'analysis-canvas-image' }).props.onError())
    expect(tree!.root.findAllByType('image' as React.ElementType)).toHaveLength(0)
    expect(tree!.root.findByType('canvas' as React.ElementType).props.style.display).toBe('block')
  })

  it('never displays a bitmap from a previous record or invalid scope while the new native drawing is pending', async () => {
    platform.exportEnabled = true
    let current = true
    const valueOf = (point: Sample) => point.value, isCurrent = () => current
    const render = (points: Sample[]) => <EvidenceCurve id="bitmap" title="电量" unit="%" points={points} valueOf={valueOf} selected={0} onSelect={select} isCurrent={isCurrent} />
    await act(async () => { tree = TestRenderer.create(render(samples)) })
    expect(tree!.root.findAllByType('image' as React.ElementType)).toHaveLength(1)
    platform.deferQuery = true
    const next = [{ date: samples[0].date, value: 12 }]
    await act(async () => tree!.update(render(next)))
    expect(tree!.root.findAllByType('image' as React.ElementType)).toHaveLength(0)
    await act(async () => platform.queries.splice(0).forEach(callback => callback()))
    expect(tree!.root.findAllByType('image' as React.ElementType)).toHaveLength(1)
    current = false
    await act(async () => tree!.update(render(next)))
    expect(tree!.root.findAllByType('image' as React.ElementType)).toHaveLength(0)
    expect(tree!.root.findByType('canvas' as React.ElementType).props.style.display).toBe('none')
  })

  it.each(['invalid URI', 'export failure'])('retains direct canvas fallback on %s', async failure => {
    platform.exportEnabled = true
    platform.exportBitmap.mockImplementation(() => { if (failure === 'export failure') throw Error('unavailable'); return 'data:,' })
    await act(async () => { tree = TestRenderer.create(curve(samples)) })
    expect(tree!.root.findAllByType('image' as React.ElementType)).toHaveLength(0)
    expect(tree!.root.findByType('canvas' as React.ElementType).props.style.display).toBe('block')
  })
  it('owns native canvas dimensions on each mount and fullscreen change', async () => {
    await act(async () => { tree = TestRenderer.create(curve(samples)) })
    expect(tree!.root.findByType('canvas' as React.ElementType).props).toMatchObject({ type: '2d', id: 'example' })
    expect(tree!.root.findByProps({ className: 'analysis-canvas' }).props.style.height).toBe('400rpx')
    expect(tree!.root.findByType('canvas' as React.ElementType).props.style).toMatchObject({ display: 'block', width: '100%', height: '100%' })
    await act(async () => tree!.root.findByProps({ className: 'analysis-curve-expand' }).props.onClick())
    expect(tree!.root.findByProps({ className: 'analysis-canvas' }).props.style.height).toBe('60vh')
    await act(async () => tree!.unmount())
    await act(async () => { tree = TestRenderer.create(curve(samples)) })
    expect(tree!.root.findByProps({ className: 'analysis-canvas' }).props.style.height).toBe('400rpx')
  })

  it('measures and draws only after the queued native update makes dimensions available', async () => {
    platform.deferNativeTick = true; platform.nativeReady = false
    await act(async () => { tree = TestRenderer.create(curve(samples)) })
    expect(platform.measure).not.toHaveBeenCalled()
    expect(platform.context.clearRect).not.toHaveBeenCalled()
    expect(platform.nativeTicks).toHaveLength(1)
    await act(async () => { platform.nativeReady = true; platform.nativeTicks.splice(0).forEach(tick => tick()) })
    expect(platform.measure).toHaveBeenCalledTimes(1)
    expect(platform.context.clearRect).toHaveBeenCalledTimes(1)
  })

  it.each(['unmount', 'scope'] as const)('does not query or draw when %s invalidates a queued native update', async invalidation => {
    platform.deferNativeTick = true; platform.nativeReady = false
    let current = true
    await act(async () => { tree = TestRenderer.create(<EvidenceCurve id="queued" title="电量" unit="%" points={samples} valueOf={p => p.value} selected={0} onSelect={select} isCurrent={() => current} />) })
    expect(platform.nativeTicks).toHaveLength(1)
    if (invalidation === 'unmount') await act(async () => tree!.unmount())
    else current = false
    await act(async () => { platform.nativeReady = true; platform.nativeTicks.splice(0).forEach(tick => tick()) })
    expect(platform.measure).not.toHaveBeenCalled()
    expect(platform.context.clearRect).not.toHaveBeenCalled()
  })

  it('drops obsolete queued fullscreen renders and draws only the final native size', async () => {
    platform.deferNativeTick = true; platform.nativeReady = false
    await act(async () => { tree = TestRenderer.create(curve(samples)) })
    await act(async () => tree!.root.findByProps({ className: 'analysis-curve-expand' }).props.onClick())
    await act(async () => tree!.root.findByProps({ className: 'analysis-curve-expand' }).props.onClick())
    expect(platform.nativeTicks).toHaveLength(3)
    expect(platform.measure).not.toHaveBeenCalled()
    await act(async () => { platform.nativeReady = true; platform.nativeTicks.splice(0).forEach(tick => tick()) })
    expect(platform.measure).toHaveBeenCalledTimes(1)
    expect(platform.context.clearRect).toHaveBeenCalledTimes(1)
    expect(tree!.root.findByProps({ className: 'analysis-canvas' }).props.style.height).toBe('400rpx')
  })

  it('sizes the backing store for the device and resets its transform on redraw and remount', async () => {
    await act(async () => { tree = TestRenderer.create(curve(samples)) })
    expect(platform.width).toHaveBeenLastCalledWith(560)
    expect(platform.height).toHaveBeenLastCalledWith(360)
    expect(platform.context.scale).toHaveBeenCalledWith(2, 2)
    await act(async () => tree!.root.findByProps({ className: 'analysis-curve-expand' }).props.onClick())
    expect(platform.width).toHaveBeenCalledTimes(2)
    expect(platform.height).toHaveBeenCalledTimes(2)
    expect(platform.context.scale).toHaveBeenCalledTimes(2)
    await act(async () => tree!.unmount())
    platform.pixelRatio = 3
    await act(async () => { tree = TestRenderer.create(curve(samples)) })
    expect(platform.width).toHaveBeenLastCalledWith(840)
    expect(platform.height).toHaveBeenLastCalledWith(540)
    expect(platform.context.scale).toHaveBeenLastCalledWith(3, 3)
  })

  it.each(['missing node', 'zero size', 'stale callback'] as const)('does not draw with %s', async failure => {
    platform.missingNode = failure === 'missing node'
    platform.nativeReady = failure !== 'zero size'
    platform.deferQuery = failure === 'stale callback'
    let current = true
    await act(async () => { tree = TestRenderer.create(<EvidenceCurve id="scope" title="电量" unit="%" points={samples} valueOf={p => p.value} selected={0} onSelect={select} isCurrent={() => current} />) })
    if (failure === 'stale callback') {
      current = false
      await act(async () => platform.queries.splice(0).forEach(callback => callback()))
    }
    expect(platform.node.getContext).not.toHaveBeenCalled()
    expect(platform.context.clearRect).not.toHaveBeenCalled()
  })

  it('initializes from an actual reported SOC before other fields and preserves zero and safe fallbacks', () => {
    const empty = chargeSample()
    const invalid = chargeSample('batteryLevel')
    const conflict = { ...chargeSample('batteryLevel', 90), sourceConflict: true }
    const badTime = { ...chargeSample('batteryLevel', 80), date: 'invalid' }
    const soc = chargeSample('batteryLevel', 11)
    expect(initialChargeCurveIndex([empty, chargeSample('powerKw', -2), invalid, conflict, badTime, soc])).toBe(5)
    expect(initialChargeCurveIndex([empty, chargeSample('powerKw', 5), chargeSample('batteryLevel', 0)])).toBe(2)
    expect(initialChargeCurveIndex([empty, invalid, chargeSample('powerKw', 0)])).toBe(2)
    expect(initialChargeCurveIndex([empty, chargeSample('powerKw', Number.NaN), chargeSample('voltageV', 0)])).toBe(2)
    expect(initialChargeCurveIndex([empty])).toBe(0)
    expect(initialChargeCurveIndex([])).toBe(0)
    expect(chargeCurveProvenance(empty, 'batteryLevel')).toMatchObject({ fieldState: 'absent', otherChannel: false })
  })

  it('uses channel slider slots while reporting original raw indexes and retaining explicit invalid/conflict points', async () => {
    const points = [
      { date: '2026-10-14T00:00:00Z', value: null, state: 'absent' as const },
      { date: '2026-10-14T00:01:00Z', value: null, state: 'invalid' as const },
      { date: '2026-10-14T00:02:00Z', value: 11, state: 'reported' as const },
      { date: '2026-10-14T00:03:00Z', value: null, state: 'absent' as const, other: true },
      { date: '2026-10-14T00:04:00Z', value: 0, state: 'reported' as const },
      { date: '2026-10-14T00:05:00Z', value: 99, state: 'reported' as const, conflict: true },
    ]
    const render = (selected: number) => <EvidenceCurve id="channel" title="电量" unit="%" points={points} valueOf={p => p.value}
      provenanceOf={p => ({ fieldState: p.state, otherChannel: p.other, sourceConflict: p.conflict })}
      selected={selected} onSelect={select} isCurrent={() => true} />
    await act(async () => { tree = TestRenderer.create(render(2)) })
    expect(select).not.toHaveBeenCalled()
    const plot = tree!.root.findByProps({ id: 'channel-plot' })
    expect(tree!.root.findAllByType('slider' as React.ElementType)).toHaveLength(0)
    expect(tree!.root.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('11 %')
    expect(JSON.stringify(tree!.toJSON())).not.toContain('有效采样 2/4')
    await act(async () => plot.props.onTouchStart({ touches: [{ clientX: 250 }] }))
    expect(select).toHaveBeenLastCalledWith(4)
    select.mockClear()
    await act(async () => plot.props.onTouchMove({ touches: [{ clientX: 80 }] }))
    expect(select).toHaveBeenLastCalledWith(2)
    select.mockClear()
    await act(async () => plot.props.onClick({ detail: { x: Number.NaN } }))
    expect(select).not.toHaveBeenCalled()
    await act(async () => tree!.update(render(1)))
    expect(tree!.root.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('采样无效')
    await act(async () => tree!.update(render(5)))
    expect(tree!.root.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('采样存在冲突')
    await act(async () => tree!.update(render(3)))
    const absent = tree!.root.findByProps({ className: 'analysis-cursor' }).children.join('')
    expect(absent).toContain('所选时刻未采到这项数据')
    expect(absent).toContain(historyDateTime(points[3].date))
    expect(absent).not.toContain('11 %')
    expect(select).not.toHaveBeenCalled()
  })

  it('keeps fullscreen below the current native navigation height without offsetting the normal curve', async () => {
    await act(async () => { tree = TestRenderer.create(curve(samples)) })
    expect(tree!.root.findByProps({ className: 'card analysis-curve' }).props.style?.top).toBeUndefined()
    await act(async () => tree!.root.findByProps({ className: 'analysis-curve-expand' }).props.onClick())
    expect(tree!.root.findByProps({ className: 'card analysis-curve analysis-curve-fullscreen' }).props.style?.top).toBe('112px')
    expect(tree!.root.findByProps({ className: 'card analysis-curve analysis-curve-fullscreen' }).props.style).toMatchObject({ backgroundColor: 'var(--apple-surface)', color: 'var(--apple-label-primary)' })
    expect(tree!.root.findByProps({ className: 'analysis-curve-expand' }).children.join('')).toBe('退出全屏')
    await act(async () => tree!.root.findByProps({ className: 'analysis-curve-expand' }).props.onClick())
    expect(tree!.root.findByProps({ className: 'card analysis-curve' }).props.style?.top).toBeUndefined()
  })

  it.each([230, 0])('offers an explicit original-index selection for a sole voltage sample %s and ignores a stale action', async value => {
    const points = [
      { date: '2026-10-14T00:00:00Z', value: null, state: 'absent' as const, other: true },
      { date: '2026-10-14T00:01:00Z', value, state: 'reported' as const, other: false },
    ]
    let current = true
    const render = (selected: number) => <EvidenceCurve id="sole-voltage" title="电压" unit="V" points={points} valueOf={p => p.value}
      provenanceOf={p => ({ fieldState: p.state, otherChannel: p.other })} selected={selected} onSelect={select} isCurrent={() => current} />
    await act(async () => { tree = TestRenderer.create(render(0)) })
    expect(select).not.toHaveBeenCalled()
    expect(tree!.root.findAllByType('slider' as React.ElementType)).toHaveLength(0)
    expect(tree!.root.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('所选时刻未采到这项数据')
    const action = tree!.root.findByProps({ id: 'sole-voltage-plot' })
    current = false
    await act(async () => action.props.onTouchStart({ touches: [{ clientX: 250 }] }))
    expect(select).not.toHaveBeenCalled()
    current = true
    await act(async () => action.props.onTouchStart({ touches: [{ clientX: 250 }] }))
    expect(select).toHaveBeenLastCalledWith(1)
    await act(async () => tree!.update(render(1)))
    const cursor = tree!.root.findByProps({ className: 'analysis-cursor' }).children.join('')
    expect(cursor).toContain(`${value} V`)
    expect(cursor).toContain(historyDateTime(points[1].date))
    expect(tree!.root.findAllByProps({ ariaLabel: '查看该采样' })).toHaveLength(0)
  })

  it('labels the horizontal time axis and vertical quantity with its unit and shows readable ticks', async () => {
    const points = [{ date: '2026-10-14T00:00:00Z', value: 65 }, { date: '2026-10-14T00:10:00Z', value: 66 }]
    await act(async () => { tree = TestRenderer.create(<EvidenceCurve id="soc" title="电量曲线" unit="%" points={points} valueOf={p => p.value} selected={0} onSelect={select} isCurrent={() => true} />) })
    const rendered = JSON.stringify(tree!.toJSON())
    expect(platform.context.fillText.mock.calls.some(args => args[0] === '电量曲线（%）')).toBe(true)
    expect(platform.context.fillText.mock.calls.some(args => args[0] === '时间')).toBe(true)
    expect(rendered).not.toContain('采样范围')
    const labels = platform.context.fillText.mock.calls.map(args => String(args[0]))
    expect(labels.filter(label => /^\d{2}:\d{2}$/.test(label))).toHaveLength(3)
    const values = labels.filter(label => /^-?\d+(?:\.\d+)?$/.test(label)).map(Number)
    expect(Math.min(...values)).toBeLessThanOrEqual(65)
    expect(Math.max(...values)).toBeGreaterThanOrEqual(66)
    expect(Math.min(...values)).toBeGreaterThan(0)
  })

  it('uses the requested 30-day window for the date axis without stretching a few hours into a whole month', async () => {
    const points = [{ date: '2026-10-30T00:00:00Z', value: 59 }, { date: '2026-10-31T00:00:00Z', value: 60 }]
    await act(async () => { tree = TestRenderer.create(<EvidenceCurve id="month" title="电量" unit="%" points={points} valueOf={p => p.value} selected={0} onSelect={select} isCurrent={() => true} timeWindow={{ start: '2026-10-01T00:00:00Z', end: '2026-10-31T00:00:00Z' }} />) })
    const labels = platform.context.fillText.mock.calls.map(args => String(args[0]))
    expect(labels.some(label => label.startsWith('10-01'))).toBe(true)
    expect(labels.some(label => label.startsWith('10-31'))).toBe(true)
    const { moves, lines } = graphCalls()
    expect([...moves, ...lines].flat().every(Number.isFinite)).toBe(true)
  })

  it('limits cross-day labels to the two endpoints on a narrow plot', async () => {
    const points = [{ date: '2026-10-14T00:00:00Z', value: 59 }, { date: '2026-10-16T00:00:00Z', value: 60 }]
    await act(async () => { tree = TestRenderer.create(<EvidenceCurve id="cross-day" title="容量" unit="kWh" points={points} valueOf={p => p.value} selected={0} onSelect={select} isCurrent={() => true} />) })
    const labels = platform.context.fillText.mock.calls.map(args => String(args[0]))
    expect(labels.filter(label => /^\d{2}-\d{2} \d{2}:\d{2}$/.test(label))).toHaveLength(2)
  })

  it('keeps a long metric name and unit inside a narrow native canvas', async () => {
    const title = '归一化额定续航趋势'
    await act(async () => { tree = TestRenderer.create(<EvidenceCurve id="long-axis" title={title} unit="km" points={samples} valueOf={p => p.value} selected={0} onSelect={select} isCurrent={() => true} />) })
    const label = platform.context.fillText.mock.calls.find(([value]) => value === `${title}（km）`)!
    expect(label).toBeDefined()
    const [, x, , maximumWidth] = label
    expect(maximumWidth).toBeGreaterThan(0)
    expect(x + maximumWidth).toBeLessThanOrEqual(270)
  })

  it('uses the observed range for capacity and does not draw an offscreen zero baseline', async () => {
    const points = [{ date: '2026-10-14T00:00:00Z', value: 59 }, { date: '2026-10-15T00:00:00Z', value: 60.26 }]
    await act(async () => { tree = TestRenderer.create(<EvidenceCurve id="capacity" title="估算容量" unit="kWh" points={points} valueOf={p => p.value} selected={0} onSelect={select} isCurrent={() => true} rangeMode="observed" />) })
    expect(JSON.stringify(tree!.toJSON())).not.toContain('采样范围')
    expect(platform.context.fillText.mock.calls.some(args => args[0] === '0')).toBe(false)
    const { moves: [graphMove], lines: [graphLine] } = graphCalls()
    expect(Math.abs(graphMove[1] - graphLine[1])).toBeGreaterThan(65)
  })

  it.each([
    { values: [0, 5], sampleRange: '采样范围 0 至 5 kWh', baseline: true },
    { values: [-5, -2], sampleRange: '采样范围 -5 至 -2 kWh', baseline: false },
    { values: [-5, 0, 2], sampleRange: '采样范围 -5 至 2 kWh', baseline: true },
    { values: [60], sampleRange: '采样范围 60 至 60 kWh', baseline: false },
  ])('keeps real zero, negative and single-point samples within finite observed bounds: $values', async ({ values, sampleRange, baseline }) => {
    const points = values.map((value, i) => ({ date: new Date(Date.UTC(2026, 9, 14, i)).toISOString(), value }))
    await act(async () => { tree = TestRenderer.create(<EvidenceCurve id="capacity" title="估算容量" unit="kWh" points={points} valueOf={p => p.value} selected={0} onSelect={select} isCurrent={() => true} rangeMode="observed" />) })
    expect(JSON.stringify(tree!.toJSON())).not.toContain(sampleRange)
    expect(platform.context.fillText.mock.calls.some(args => args[0] === '0')).toBe(baseline)
    for (const [, y] of [...platform.context.moveTo.mock.calls, ...platform.context.lineTo.mock.calls]) {
      expect(Number.isFinite(y)).toBe(true)
      expect(y).toBeGreaterThanOrEqual(14)
      expect(y).toBeLessThanOrEqual(150)
    }
    if (values.length === 1) expect(platform.context.arc).toHaveBeenCalledTimes(1)
  })

  it('does not draw a stale observed curve after ownership changes', async () => {
    await act(async () => { tree = TestRenderer.create(<EvidenceCurve id="stale" title="容量" unit="kWh" points={[{date:'2026-10-14T00:00:00Z',value:60}]} valueOf={p => p.value} selected={0} onSelect={select} isCurrent={() => false} rangeMode="observed" />) })
    expect(platform.context.clearRect).not.toHaveBeenCalled()
  })

  it('still breaks the observed-range line at a missing sample', async () => {
    const points = [{date:'2026-10-14T00:00:00Z',value:59}, {date:'2026-10-14T01:00:00Z',value:null}, {date:'2026-10-14T02:00:00Z',value:60}]
    await act(async () => { tree = TestRenderer.create(<EvidenceCurve id="capacity" title="容量" unit="kWh" points={points} valueOf={p => p.value} selected={0} onSelect={select} isCurrent={() => true} rangeMode="observed" />) })
    const graph = graphCalls()
    expect(graph.moves).toHaveLength(2)
    expect(graph.lines).toHaveLength(0)
  })
  it.each([
    { points: [] },
    { points: [{ date: '2026-10-14T00:00:00Z', value: null }] },
    { points: [{ date: 'invalid', value: 5 }] },
  ])('shows an empty state without a fullscreen action or canvas', async ({ points }) => {
    await act(async () => { tree = TestRenderer.create(curve(points)) })
    expect(tree!.root.findAllByProps({ className: 'analysis-curve-expand' })).toHaveLength(0)
    expect(tree!.root.findAllByType('canvas' as React.ElementType)).toHaveLength(0)
    expect(tree!.root.findAllByProps({ ariaLabel: '查看充电功率说明' })).toHaveLength(1)
    expect(JSON.stringify(tree!.toJSON())).not.toContain('未生成曲线')
  })

  it('keeps the approved title and fullscreen action and preserves the selected sample', async () => {
    await act(async () => { tree = TestRenderer.create(curve(samples, 2)) })
    const header = tree!.root.findByProps({ className: 'card analysis-curve' })
    expect(header.findByProps({ className: 'section-title' }).children.join('')).toBe('充电功率')
    expect(header.findByProps({ className: 'analysis-curve-expand' }).children.join('')).toBe('全屏查看')
    expect(tree!.root.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('-5 kW')
    const plot = tree!.root.findByProps({ id: 'example-plot' })
    expect(tree!.root.findAllByType('slider' as React.ElementType)).toHaveLength(0)
    await act(async () => plot.props.onTouchStart({ touches: [{ clientX: 270 }] }))
    expect(select).toHaveBeenCalledWith(2)
    await act(async () => tree!.update(curve(samples, 1)))
    expect(tree!.root.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('暂无数据')
    await act(async () => tree!.update(curve(samples, 0)))
    const cursor = tree!.root.findByProps({ className: 'analysis-cursor' }).children.join('')
    expect(cursor).toContain('0 kW')
    expect(cursor).toContain(historyDateTime(samples[0].date))
  })

  it('ignores a touch query that completes after unmount', async () => {
    await act(async () => { tree = TestRenderer.create(curve(samples)) })
    const plot = tree!.root.findByProps({ id: 'example-plot' })
    platform.deferQuery = true
    await act(async () => plot.props.onTouchMove({ touches: [{ clientX: 270 }] }))
    expect(platform.queries).toHaveLength(1)
    act(() => tree!.unmount())
    tree = null
    await act(async () => platform.queries.shift()!())
    expect(select).not.toHaveBeenCalled()
  })

  it.each([0, 100])('keeps SOC axis ticks within physical bounds at %s percent', async value => {
    await act(async () => { tree = TestRenderer.create(<EvidenceCurve id="soc-edge" title="电量" unit="%" points={[{ date: '2026-10-14T00:00:00Z', value }]} valueOf={p => p.value} selected={0} onSelect={select} isCurrent={() => true} />) })
    const ticks = platform.context.fillText.mock.calls.map(([v]) => String(v)).filter(v => /^-?\d+(?:\.\d+)?$/.test(v)).map(Number)
    expect(ticks.length).toBeGreaterThan(0)
    expect(Math.min(...ticks)).toBeGreaterThanOrEqual(0)
    expect(Math.max(...ticks)).toBeLessThanOrEqual(100)
  })

  it('does not draw a line across a missing observation', async () => {
    await act(async () => { tree = TestRenderer.create(curve(samples)) })
    const graph = graphCalls()
    expect(graph.moves).toHaveLength(2)
    expect(graph.lines).toHaveLength(0)
  })


  it('draws and labels only permitted cross-channel inference as a dashed connection', async () => {
    const points = [
      { date: '2026-10-14T00:00:00Z', value: 0, state: 'reported' as const, other: false },
      { date: '2026-10-14T00:01:00Z', value: null, state: 'absent' as const, other: true },
      { date: '2026-10-14T00:02:00Z', value: -2, state: 'reported' as const, other: false },
      { date: '2026-10-14T00:03:00Z', value: null, state: 'invalid' as const, other: true },
      { date: '2026-10-14T00:04:00Z', value: 7, state: 'reported' as const, other: false },
      { date: '2026-10-14T00:05:00Z', value: 99, state: 'reported' as const, other: false, conflict: true },
    ]
    const draw = (blocked: boolean) => <EvidenceCurve id="inference" title="电量" unit="%" points={points} valueOf={p => p.value}
      provenanceOf={p => ({ fieldState: p.state, otherChannel: p.other, sourceConflict: p.conflict })} forceDisconnected={blocked}
      selected={5} onSelect={select} isCurrent={() => true} />
    await act(async () => { tree = TestRenderer.create(draw(false)) })
    expect(platform.context.setLineDash).toHaveBeenCalledWith([4, 4])
    expect(platform.context.setLineDash).toHaveBeenCalledWith([])
    expect(JSON.stringify(tree!.toJSON())).not.toContain('虚线连接观测点')
    expect(tree!.root.findByProps({ ariaLabel: '查看电量说明' })).toBeDefined()
    expect(tree!.root.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('采样存在冲突')
    platform.context.setLineDash.mockClear()
    await act(async () => tree!.update(draw(true)))
    expect(platform.context.setLineDash).not.toHaveBeenCalled()
    expect(JSON.stringify(tree!.toJSON())).not.toContain('虚线连接观测点')
  })

  it('leaves fullscreen when its data disappears and does not reopen it implicitly', async () => {
    await act(async () => { tree = TestRenderer.create(curve(samples)) })
    await act(async () => tree!.root.findByProps({ className: 'analysis-curve-expand' }).props.onClick())
    expect(tree!.root.findAllByProps({ className: 'card analysis-curve analysis-curve-fullscreen' })).toHaveLength(1)
    await act(async () => tree!.update(curve([])))
    expect(tree!.root.findAllByProps({ className: 'card analysis-curve analysis-curve-fullscreen' })).toHaveLength(0)
    expect(tree!.root.findAllByProps({ className: 'analysis-curve-expand' })).toHaveLength(0)
    await act(async () => tree!.update(curve(samples)))
    expect(tree!.root.findAllByProps({ className: 'card analysis-curve analysis-curve-fullscreen' })).toHaveLength(0)
  })
})
