import React from 'react'
import renderer, { act } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import type { Drive } from '../../services/types'
import DriveChartsPager from './DriveChartsPager'

const platform = vi.hoisted(() => ({ plotWidth: 260, labelWidth: 42 }))
vi.mock('@tarojs/components', () => ({ View: 'view', Text: 'text', Button: 'button', Image: 'image' }))
vi.mock('@tarojs/taro', () => ({ default: { showModal: vi.fn(), createSelectorQuery: () => {
  const query = {
    select: () => ({ boundingClientRect: (callback: (value: unknown) => void) => { callback({ width: platform.plotWidth }); return query } }),
    selectAll: () => ({ boundingClientRect: (callback: (value: unknown) => void) => { callback([{ width: platform.labelWidth }]); return query } }),
    exec: () => {},
  }
  return query
} } }))
const query = { startDate: '2026-11-01', endDate: '2026-11-30', minDistanceKm: 0 }
const rows = [{ id: '1', startDate: '2026-11-28T04:00:00Z', distanceKm: 137.95, durationMinutes: 261 }] as Drive[]
let tree: ReturnType<typeof renderer.create> | null = null
afterEach(() => { tree?.unmount(); tree = null })

it.each([[320, 210, 48], [375, 255, 48], [412, 285, 48], [412, 285, 72]])('bounds date ticks to measured plot/text widths for viewport %s', async (_viewport, plot, label) => {
  platform.plotWidth = plot; platform.labelWidth = label
  await act(async () => { tree = renderer.create(<DriveChartsPager rows={rows} query={query} partial={false} />) })
  const labels = tree!.root.findAllByProps({ className: 'drive-chart-label' }).filter(node => node.children.join(''))
  expect(labels.length).toBeLessThanOrEqual(Math.floor((plot + 8) / (label + 8)))
  expect(labels[0].children.join('')).toBe('11/1')
  expect(labels[labels.length - 1].children.join('')).toBe('11/30')
  for (let index = 1; index < labels.length; index++) {
    expect(parseFloat(labels[index].props.style.left) - parseFloat(labels[index - 1].props.style.left)).toBeGreaterThanOrEqual(label + 8)
  }
  expect(tree!.root.findAllByProps({ className: 'drive-chart-slot' })).toHaveLength(30)
})

it('keeps the same chart container when loading settles', async () => {
  await act(async () => { tree = renderer.create(<DriveChartsPager rows={[]} query={query} partial loading />) })
  const shell = tree!.root.findByProps({ className: 'card drive-charts-card' })
  await act(async () => { tree!.update(<DriveChartsPager rows={rows} query={query} partial={false} />) })
  expect(tree!.root.findByProps({ className: 'card drive-charts-card' })).toBe(shell)
  expect(tree!.root.findAllByProps({ className: 'drive-chart-slot' })).toHaveLength(30)
})

it('keeps the chart shell while loading without drawing invented zero days', async () => {
  await act(async () => { tree = renderer.create(<DriveChartsPager rows={[]} query={query} partial loading />) })
  expect(tree!.root.findByProps({ className: 'card drive-charts-card' })).toBeDefined()
  expect(tree!.root.findAllByProps({ className: 'drive-chart-slot' })).toHaveLength(0)
  expect(tree!.root.findAllByProps({ className: 'drive-chart-yaxis' })).toHaveLength(0)
  expect(tree!.root.findByProps({ className: 'muted drive-chart-empty' }).children.join('')).toBe('正在汇总行程…')
})

it('does not turn an unavailable empty interval into confirmed zero days', async () => {
  await act(async () => { tree = renderer.create(<DriveChartsPager rows={[]} query={query} partial />) })
  expect(tree!.root.findAllByProps({ className: 'drive-chart-slot' })).toHaveLength(0)
  expect(tree!.root.findByProps({ className: 'muted drive-chart-empty' }).children.join('')).toBe('当前已读取的行程没有可用数据')
})
