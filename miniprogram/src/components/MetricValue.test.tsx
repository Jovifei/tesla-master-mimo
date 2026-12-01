import React from 'react'
import renderer from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
vi.mock('@tarojs/components', () => ({ Text: 'text', View: 'view', Image: 'image', Picker: 'picker' }))
import MetricValue, { displayNumber, formatSocRange, peakSpeedKmh } from './MetricValue'
import LoadedDriveChart, { loadedDriveGroups } from './LoadedDriveChart'
import type { Drive } from '../services/types'

it('renders large value and complete smaller unit independently, including zero/negative/unknown', () => {
  for (const value of [0, -16.4, null, undefined]) {
    const tree = renderer.create(<MetricValue label="平均能耗" value={value} unit="kWh/100km" icon="energy" negative={value != null && value < 0} />)
    expect(tree.root.findByProps({ className: 'metric-value' }).children.join('')).toBe(value == null ? '—' : String(value))
    if (value == null) {
      expect(tree.root.findAllByProps({ className: 'metric-unit' })).toHaveLength(0)
      expect(tree.root.findByProps({ className: 'metric' }).props.ariaLabel).not.toContain('kWh/100km')
    } else {
      expect(tree.root.findByProps({ className: 'metric-unit' }).children.join('')).toBe('kWh/100km')
      expect(tree.root.findByProps({ className: 'metric' }).props.ariaLabel).toContain('kWh/100km')
    }
    tree.unmount()
  }
  expect(displayNumber(0.000001)).not.toBe('0')
  expect(displayNumber(-0.000001)).not.toBe('0')
})

it('does not append a measurement unit when the metric is unavailable', () => {
  const tree = renderer.create(<MetricValue label="最高速度" value={null} unit="km/h" icon="speed" />)
  expect(tree.root.findByProps({ className: 'metric-value' }).children.join('')).toBe('—')
  expect(tree.root.findAllByProps({ className: 'metric-unit' })).toHaveLength(0)
  expect(tree.root.findByProps({ className: 'metric' }).props.ariaLabel).toBe('最高速度 暂无数据')
  tree.unmount()
})

it('supports a compact missing value without changing a real zero', () => {
  const missing = renderer.create(<MetricValue label="最高速度" value={null} unit="km/h" unavailableLabel="—" />)
  expect(missing.root.findByProps({ className: 'metric-value' }).children.join('')).toBe('—')
  expect(missing.root.findByProps({ className: 'metric' }).props.ariaLabel).toBe('最高速度 暂无数据')
  expect(missing.root.findAllByProps({ className: 'metric-unit' })).toHaveLength(0)
  missing.unmount()
  const zero = renderer.create(<MetricValue label="最高速度" value={0} unit="km/h" unavailableLabel="—" />)
  expect(zero.root.findByProps({ className: 'metric' }).props.ariaLabel).toBe('最高速度 0 km/h')
  zero.unmount()
})

it('formats SOC ranges cleanly with arrows and dashes', () => {
  expect(formatSocRange(90, 80)).toBe('90% → 80%')
  expect(formatSocRange(90, null)).toBe('90% → —')
  expect(formatSocRange(null, null)).toBe('暂无数据')
})

it('loaded date groups retain zero and partial known distances without inventing unknown peaks or dates', () => {
  const row = { startDate: '2026-10-14T00:00:00Z', distanceKm: 0, speedMaxKmh: 0,
    speedSampleCount: 1, speedMetricsSource: 'observed_route_samples', speedUnit: 'km/h' } as Drive
  const groups = loadedDriveGroups([row, { ...row, distanceKm: null, speedSampleCount: 0 },
    { ...row, distanceKm: 5, speedMaxKmh: 80, speedUnit: 'mph' }, { ...row, startDate: null }, { ...row, qualityState: 'quarantined', speedMaxKmh: 999 }])
  expect(groups).toHaveLength(1)
  expect(groups[0]).toMatchObject({ count: 3, distance: 5, speed: 0, missingDistance: 1, missingSpeed: 1 })
  expect(loadedDriveGroups([{ ...row, distanceKm: null, speedSampleCount: null }])[0]).toMatchObject({ distance: null, speed: 0 })
  expect(peakSpeedKmh({ ...row, speedMetricsSource: 'unknown' })).toBe(0)
})
it('groups drive chart samples by day, Monday-based week and month without dropping duration', () => {
  const row = { startDate: '2026-10-14T00:00:00Z', distanceKm: 3, durationMinutes: 12,
    speedMaxKmh: 60, speedSampleCount: 1, speedMetricsSource: 'observed_route_samples', speedUnit: 'km/h' } as Drive
  const rows = [row, { ...row, startDate: '2026-10-15T00:00:00Z', distanceKm: 4, durationMinutes: 18 },
    { ...row, startDate: '2026-11-01T00:00:00Z', distanceKm: 5, durationMinutes: 20 }]
  expect(loadedDriveGroups(rows, 'day').map(group => [group.label, group.count, group.distance, group.duration]))
    .toEqual([['10-14', 1, 3, 12], ['10-15', 1, 4, 18], ['11-01', 1, 5, 20]])
  expect(loadedDriveGroups(rows, 'week').map(group => [group.label, group.count, group.distance, group.duration]))
    .toEqual([['10/12–10/18', 2, 7, 30], ['10/26–11/01', 1, 5, 20]])
  expect(loadedDriveGroups(rows, 'month').map(group => [group.label, group.count, group.distance, group.duration]))
    .toEqual([['10月', 2, 7, 30], ['11月', 1, 5, 20]])
})
it('uses one-decimal presentation without converting tiny non-zero energy into zero', () => {
  for (const [value, expected] of [[16.46, '16.5'], [0, '0'], [-0.00001, '-0.00001']] as const) {
    const tree = renderer.create(<MetricValue label="平均能耗" value={value} unit="kWh/100km" digits={1} />)
    expect(tree.root.findByProps({ className: 'metric-value' }).children.join('')).toBe(expected)
    expect(tree.root.findByProps({ className: 'metric-unit' }).children.join('')).toBe('kWh/100km')
    tree.unmount()
  }
})

it('puts the selected unit on each actual chart value, including genuine zero', () => {
  const tree = renderer.create(<LoadedDriveChart items={[{ startDate: '2026-10-14T00:00:00Z', distanceKm: 0, durationMinutes: 0 } as Drive]} />)
  expect(tree.root.findByProps({ className: 'chart-value' }).children.join('')).toBe('1 次')
  renderer.act(() => { tree.root.findByType('picker' as React.ElementType).props.onChange({ detail: { value: 1 } }) })
  expect(tree.root.findByProps({ className: 'chart-value' }).children.join('')).toBe('0 km')
  renderer.act(() => { tree.root.findByType('picker' as React.ElementType).props.onChange({ detail: { value: 2 } }) })
  expect(tree.root.findByProps({ className: 'chart-value' }).children.join('')).toBe('暂无数据')
  expect(tree.root.findAllByProps({ className: 'chart-bar' })).toHaveLength(0)
  const pageDots = tree.root.findAll(node => typeof node.props.className === 'string' && node.props.className.startsWith('chart-page-dot'))
  renderer.act(() => { pageDots[3].props.onClick() })
  expect(tree.root.findByProps({ className: 'chart-value' }).children.join('')).toBe('0 分钟')
  renderer.act(() => { tree.root.findAllByProps({ className: 'chart-period-tab' })[1].props.onClick() })
  expect(tree.root.findByProps({ className: 'section-title' }).children.join('')).toBe('行程时间/月')
  tree.unmount()
})

it('keeps the telemetry number and its unit together under the heading', () => {
  const tree = renderer.create(<MetricValue label="距离" value={10} unit="km" icon="distance" presentation="telemetry" />)
  const root = tree.root.findByProps({ className: 'metric' })
  expect(root.children.filter(child => typeof child !== 'string').map(child => child.props.className)).toEqual([
    'metric-heading', 'metric-reading',
  ])
  const reading = tree.root.findByProps({ className: 'metric-reading' })
  expect(reading.findByProps({ className: 'metric-value ' }).children.join('')).toBe('10')
  expect(reading.findByProps({ className: 'metric-unit' }).children.join('')).toBe('km')
  expect(tree.root.findByProps({ className: 'metric-heading' }).findAllByProps({ className: 'metric-label' })).toHaveLength(1)
  tree.unmount()
})
