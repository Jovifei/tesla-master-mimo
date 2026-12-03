import React from 'react'
import renderer, { act } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
const drawing = vi.hoisted(() => {
  const ctx = Object.fromEntries(['clearRect', 'scale', 'beginPath', 'moveTo', 'lineTo', 'stroke', 'arc', 'fill', 'fillText', 'setLineDash', 'setStrokeStyle'].map(name => [name, vi.fn()]))
  Object.defineProperty(ctx, 'strokeStyle', { set: ctx.setStrokeStyle })
  return ctx
})
vi.mock('@tarojs/components', () => ({ Button: 'button', Canvas: 'canvas', Text: 'text', View: 'view', Image: 'image' }))
vi.mock('@tarojs/taro', () => ({ default: {
  nextTick: (fn: () => void) => fn(), getWindowInfo: () => ({ pixelRatio: 1 }),
  createSelectorQuery: () => { let callback: (value: unknown) => void; const q = { select: () => q, fields: (_: unknown, cb: typeof callback) => { callback = cb; return q }, boundingClientRect: (cb: typeof callback) => { callback = cb; return q }, exec: () => callback({ left: 20, width: 280, height: 180, node: { getContext: () => drawing } }) }; return q },
} }))
vi.mock('../../services/nav_geometry', () => ({ getAppNavGeometry: () => ({ headerTotalHeight: 100 }) }))
import DailySocTrend from './DailySocTrend'

it.each([
  { latestSoc: 80.25, change: 0.4, expected: '+0.4' },
  { latestSoc: 80.25, change: -0.25, expected: '-0.25' },
  { latestSoc: 0, change: 0, expected: '0' },
])('preserves SOC precision and labels $expected as percentage points', async ({ latestSoc, change, expected }) => {
  let tree!: renderer.ReactTestRenderer
  await act(async () => { tree = renderer.create(<DailySocTrend windowDays={30} loading={false} onWindowChange={() => {}}
    trend={{ resolution: 'hour', points: [{ date: '2026-11-16T10:00:00Z', day: '2026-11-16', soc: latestSoc }],
      drivesInWindow: 0, latestSoc, change, unavailableReason: null }} />) })
  try {
    expect(tree.root.findByProps({ className: 'dashboard-soc-latest' }).children.join('')).toBe(`${latestSoc}%`)
    expect(tree.root.findByProps({ className: 'dashboard-soc-caption' }).children.join('')).toBe(`近30天变化 ${expected} 个百分点`)
  } finally { act(() => tree.unmount()) }
})

it('preserves real zero, draws gaps across missing hours, and selects actual samples', async () => {
  Object.values(drawing).filter(vi.isMockFunction).forEach(fn => fn.mockClear())
  const change = vi.fn()
  let tree!: renderer.ReactTestRenderer
  await act(async () => { tree = renderer.create(<DailySocTrend windowDays={7} loading={false} onWindowChange={change}
    trend={{ resolution: 'hour', points: [
      { date: '2026-11-16T10:00:00Z', day: '2026-11-16', soc: 0 },
      { date: '2026-11-16T12:00:00Z', day: '2026-11-16', soc: 50 },
      { date: '2026-11-16T13:00:00Z', day: '2026-11-16', soc: 60 },
    ], drivesInWindow: 0, latestSoc: 60, change: 60, unavailableReason: null }} />) })
  expect(drawing.arc).toHaveBeenCalled() // isolated zero sample remains visible
  expect(drawing.fillText.mock.calls.some(([v]) => v === '0')).toBe(true)
  const start = drawing.setStrokeStyle.mock.invocationCallOrder[drawing.setStrokeStyle.mock.calls.findIndex(([v]) => v === '#157a86')]
  const end = drawing.stroke.mock.invocationCallOrder.find(v => v > start)!
  expect(drawing.moveTo.mock.invocationCallOrder.filter(v => v > start && v < end)).toHaveLength(2)
  expect(drawing.lineTo.mock.invocationCallOrder.filter(v => v > start && v < end)).toHaveLength(1)
  const plot = tree.root.findByProps({ id: 'dashboard-soc-trend-canvas-plot' })
  await act(async () => plot.props.onTouchStart({ touches: [{ clientX: 270 }] }))
  expect(tree.root.findByProps({ className: 'analysis-cursor' }).children.join('')).toContain('60 %')
  await act(async () => tree.root.findByProps({ className: 'dashboard-soc-window dashboard-soc-window-30 ' }).props.onClick())
  expect(change).toHaveBeenCalledWith(30)
  act(() => tree.unmount())
})
