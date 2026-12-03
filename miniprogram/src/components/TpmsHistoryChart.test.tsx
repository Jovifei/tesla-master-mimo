import React from 'react'
import renderer, { act } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import type { TpmsPoint } from '../domain/tpms'
import type { TpmsHistory } from '../services/tpms_cache'
import { selectCurveSamples } from '../domain/analysis'
vi.mock('@tarojs/components', () => ({ Text: 'text', View: 'view', Button: 'button', Canvas: 'canvas', Image: 'image' }))
vi.mock('@tarojs/taro', () => ({ default: {} }))
vi.mock('./EvidenceCurve', () => ({ default: 'evidence-curve' }))
vi.mock('./InfoTip', () => ({ default: 'info-tip' }))
import TpmsHistoryChart, { tpmsChartData, TPMS_CHART_MAX_POINTS } from './TpmsHistoryChart'
import TpmsPanel from './TpmsPanel'
const now = Date.parse('2026-10-16T00:00:00Z')
const sample = (wheel: TpmsPoint['wheel'], pressureBar: number, at = now): TpmsPoint => ({ wheel, pressureBar, observedAt: new Date(at).toISOString(), source: 'telemetry_mqtt', timeBasis: 'collector_received_at' })
const history = (points: TpmsPoint[]): TpmsHistory => ({ points, limited: false, oldestAt: points[points.length - 1]?.observedAt ?? null, latestAt: points[0]?.observedAt ?? null })
const button = (tree: renderer.ReactTestRenderer, text: string) => tree.root.findAllByType('button').find(node => node.children.join('') === text)!

it('retains the four-wheel extrema and 600 point budget while passing the complete selected-wheel evidence to the bounded shared plot', () => {
  const wheels = ['fl', 'fr', 'rl', 'rr'] as const
  const source = Array.from({ length: 20_000 }, (_, index) => sample(wheels[index % 4], index === 1000 ? 0 : index === 1111 ? 15 : 2.7 + index % 13 / 100, now - index * 1000))
  const data = tpmsChartData(source, '30d', now)
  expect(data.source).toHaveLength(20_000); expect(data.plotted).toBe(TPMS_CHART_MAX_POINTS); expect(data.thinned).toBe(true)
  for (const group of data.groups) {
    const original = data.source.filter(point => point.wheel === group.wheel)
    expect(group.points[0]).toEqual(original[0]); expect(group.points[group.points.length - 1]).toEqual(original[original.length - 1])
    expect(Math.min(...group.points.map(point => point.pressureBar))).toBe(Math.min(...original.map(point => point.pressureBar)))
    expect(Math.max(...group.points.map(point => point.pressureBar))).toBe(Math.max(...original.map(point => point.pressureBar)))
  }
  let tree!: renderer.ReactTestRenderer
  act(() => { tree = renderer.create(<TpmsHistoryChart history={history(source)} now={now} />) })
  const curve = tree.root.findByType('evidence-curve' as React.ElementType)
  expect(curve.props.points).toHaveLength(5000)
  expect(curve.props.points.every((p: TpmsPoint) => p.wheel === 'fl')).toBe(true)
  expect(curve.props.forceDisconnected).toBe(true)
  expect(curve.props.unit).toBe('bar')
  expect(curve.props.title).toBe('左前轮胎压')
  const actual = selectCurveSamples(curve.props.points.map((point: TpmsPoint) => ({ time: Date.parse(point.observedAt), value: point.pressureBar })), { forceDisconnected: true })
  expect(actual.points.length).toBeLessThanOrEqual(TPMS_CHART_MAX_POINTS)
  expect(actual.points.every(point => point.breakBefore)).toBe(true)
  expect(actual.points[0].time).toBe(Date.parse(curve.props.points[0].observedAt))
  expect(actual.points[actual.points.length - 1].time).toBe(Date.parse(curve.props.points[4999].observedAt))
  expect(Math.min(...actual.points.map(point => point.value))).toBe(Math.min(...curve.props.points.map((point: TpmsPoint) => point.pressureBar)))
  expect(Math.max(...actual.points.map(point => point.value))).toBe(Math.max(...curve.props.points.map((point: TpmsPoint) => point.pressureBar)))
  expect(JSON.stringify(tree.toJSON())).not.toContain('前一个观测')
  tree.unmount()
})

it('selects original timestamp/value, switches wheel and window and ignores stale or unmounted callbacks', () => {
  const early = sample('fl', 0, now - 2 * 24 * 60 * 60 * 1000)
  const fresh = sample('fl', 2.6, now - 60_000)
  const other = sample('fr', 2.8, now - 30_000)
  let tree!: renderer.ReactTestRenderer
  act(() => { tree = renderer.create(<TpmsHistoryChart history={history([early, fresh, other])} now={now} />) })
  expect(tree.root.findByType('evidence-curve' as React.ElementType).props.points).toHaveLength(1)
  act(() => button(tree, '7天').props.onClick())
  let curve = tree.root.findByType('evidence-curve' as React.ElementType)
  expect(curve.props.points.map((p: { date: string }) => p.date)).toEqual([early.observedAt, fresh.observedAt])
  expect((curve.props.valueOf as unknown as (point: { pressureBar: number }) => number)(curve.props.points[0])).toBe(0)
  act(() => curve.props.onSelect(0))
  expect(tree.root.findByType('evidence-curve' as React.ElementType).props.selected).toBe(0)
  const stale = tree.root.findByType('evidence-curve' as React.ElementType).props
  act(() => button(tree, '右前轮').props.onClick())
  curve = tree.root.findByType('evidence-curve' as React.ElementType)
  expect(curve.props.title).toBe('右前轮胎压')
  expect(curve.props.points[0].date).toBe(other.observedAt)
  expect((curve.props.valueOf as unknown as (point: { pressureBar: number }) => number)(curve.props.points[0])).toBe(2.8)
  expect(stale.isCurrent()).toBe(false)
  act(() => stale.onSelect(0))
  expect(tree.root.findByType('evidence-curve' as React.ElementType).props.points[0].date).toBe(other.observedAt)
  const current = tree.root.findByType('evidence-curve' as React.ElementType).props
  act(() => tree.unmount())
  expect(current.isCurrent()).toBe(false)
})

it('rejects future/invalid/source-less/older-than30d props and renders empty state without a fake zero', () => {
  const invalid = [sample('fl', 1, now + 1), sample('fr', 2, now - 31 * 24 * 60 * 60 * 1000), { ...sample('rl', 3), source: 'phone_poll' }, { ...sample('rr', 3), timeBasis: null }, sample('fl', NaN)]
  expect(tpmsChartData(invalid, '30d', now).source).toEqual([])
  let tree!: renderer.ReactTestRenderer
  act(() => { tree = renderer.create(<TpmsHistoryChart history={history([])} now={now} />) })
  expect(tree.root.findAllByType('evidence-curve' as React.ElementType)).toHaveLength(0)
  expect(tree.root.findAllByType('text').map(node => node.children.join('')).join('\n')).toContain('当前时段无左前轮胎压记录')
  act(() => tree.unmount())
})
it('keeps truncation and failed-save explanations behind one info entry while evidence stays collapsed', () => {
  const tree = renderer.create(<TpmsPanel history={{ ...history([]), limited: true }} cacheReason="cache_budget" now={now} />)
  expect(tree.root.findAllByProps({ className: 'tpms-evidence' })).toHaveLength(0)
  const text = tree.root.findAllByType('text').map(node => node.children.join('')).join('\n')
  expect(text).not.toContain('本机胎压记录已按保留上限截取')
  expect(text).not.toContain('本次胎压观测未保存')
  const tip = tree.root.findAllByType('info-tip' as React.ElementType).find(node => node.props.title === '胎压')!
  expect(tip.props.content).toContain('保留上限')
  expect(tip.props.content).toContain('本次保存失败')
  tree.unmount()
})
