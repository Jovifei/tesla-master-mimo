import React from 'react'
import renderer from 'react-test-renderer'
import { describe, expect, it, vi } from 'vitest'
import type { Charge, Drive } from '../services/types'
import type { HistoryInterval } from '../domain/history_controller'
import { emptyHistoryQuery } from '../domain/history_query'

vi.mock('@tarojs/components', () => ({ View: 'view', Text: 'text', Image: 'image' }))
import HistoryIntervalSummary from './HistoryIntervalSummary'

function charge(id: string, energy: number | null, cost: number | null, currency: string | null, provenance: string = 'actual'): Charge {
  return { id, sessionId: id, startDate: '2026-11-01T00:00:00Z', source: 'teslamate_archive', qualityState: 'observed',
    energyAddedKwh: energy, cost, currency, currencyCode: currency, costProvenance: provenance } as unknown as Charge
}
function summary(rows: Charge[]): string {
  const interval = { items: rows, complete: true, receivedPages: 1, reason: null } as unknown as HistoryInterval<Charge>
  const tree = renderer.create(<HistoryIntervalSummary interval={interval} query={emptyHistoryQuery()} kind="charges" />)
  const text = tree.root.findAllByType('text').map(node => node.children.join('')).join('\n')
  tree.unmount()
  return text
}

describe('charge interval averages', () => {
  it('retains the complete decimal distance and adjacent unit with all four drive metrics', () => {
    const interval = { items: [{ id: '1', startDate: '2026-11-28T00:00:00Z', endDate: '2026-11-28T01:00:00Z', source: 'teslamate_archive', qualityState: 'observed', distanceKm: 137.95, durationMinutes: 261, speedMaxKmh: 128, speedUnit: 'km/h' }], complete: true, receivedPages: 1, reason: null } as HistoryInterval<Drive>
    const tree = renderer.create(<HistoryIntervalSummary interval={interval} query={emptyHistoryQuery()} kind="drives" />)
    const metric = tree.root.findByProps({ ariaLabel: '总距离 137.95 km' })
    expect(metric.findByProps({ className: 'metric-strip-reading' }).findAllByType('text').map(node => node.children.join(''))).toEqual(['137.95', 'km'])
    expect(tree.root.findAllByProps({ 'data-presentation': 'strip' })).toHaveLength(4)
    tree.unmount()
  })
  it('keeps the optional explanation in the summary heading, outside numeric metrics', () => {
    const interval = { items: [charge('1', 10, 20, 'CNY')], complete: true, receivedPages: 1, reason: null } as HistoryInterval<Charge>
    const tree = renderer.create(<HistoryIntervalSummary interval={interval} query={emptyHistoryQuery()} kind="charges" firstMetricAction={<TextAction />} />)
    expect(tree.root.findByProps({ className: 'history-summary-header' }).findByType(TextAction)).toBeDefined()
    expect(tree.root.findByProps({ className: 'history-summary-strip' }).findAllByType(TextAction)).toHaveLength(0)
    tree.unmount()
  })
  it('counts an incomplete session without adding its unqualified energy or cost to totals', () => {
    const incomplete = { ...charge('2', 99, 99, 'CNY'), source: 'telemetry_mqtt', qualityState: 'incomplete', qualityReason: 'partial_or_missing_charge_counter' } as Charge
    const interval = { items: [charge('1', 10, 20, 'CNY'), incomplete], complete: true, receivedPages: 1, reason: null } as HistoryInterval<Charge>
    const tree = renderer.create(<HistoryIntervalSummary interval={interval} query={emptyHistoryQuery()} kind="charges" />)
    expect(tree.root.findByProps({ ariaLabel: '充电次数 2 次' })).toBeDefined()
    expect(tree.root.findByProps({ ariaLabel: '充电量 10 kWh' })).toBeDefined()
    expect(tree.root.findByProps({ ariaLabel: '费用 20.00 CNY' })).toBeDefined()
    tree.unmount()
  })
  it('divides energy only by sessions with known energy instead of treating missing as zero', () => {
    const value = summary([charge('1', 10, null, null), charge('2', null, null, null), charge('3', null, null, null)])
    expect(value).toContain('单次平均: 10.0 度 / 次')
    expect(value).not.toContain('单次平均: 3.3')
  })
  it('pairs eligible cost and energy from the same session and currency', () => {
    const value = summary([charge('1', 10, 20, 'CNY'), charge('2', 10, null, null), charge('3', null, 100, 'CNY')])
    expect(value).toContain('平均电价: ¥2.00 / 度')
    expect(value).not.toContain('平均电价: ¥6.00 / 度')
  })
  it('excludes explicitly unqualified energy and partial estimates from paired prices', () => {
    const unknownEnergy = { ...charge('2', 40, 5, 'CNY'), energy: { quality: 'unknown', batteryInputKwh: 40 } } as Charge
    const partial = { ...charge('3', 50, 1, 'CNY', 'estimate'), partialEstimatedCost: 1 } as Charge
    const value = summary([charge('1', 10, 20, 'CNY'), unknownEnergy, partial])
    expect(value).toContain('平均电价: ¥2.00 / 度')
    expect(value).not.toContain('平均电价: ≈')
  })
  it('does not treat an unproven telemetry scalar as qualified energy', () => {
    const unproven = { ...charge('2', 50, 1, 'CNY'), source: 'telemetry_mqtt' } as Charge
    const value = summary([charge('1', 10, 20, 'CNY'), unproven])
    expect(value).toContain('平均电价: ¥2.00 / 度')
    expect(value).toContain('单次平均: 10.0 度 / 次')
  })
  it('does not merge paired prices from different currencies or use zero energy as denominator', () => {
    const mixed = summary([charge('1', 10, 20, 'CNY'), charge('2', 10, 30, 'EUR')])
    expect(mixed).not.toContain('平均电价:')
    const zero = summary([charge('1', 0, 0, 'CNY')])
    expect(zero).not.toContain('平均电价:')
    expect(zero).toContain('单次平均: 0.0 度 / 次')
  })
})

function TextAction() { return <span>数据来源</span> }
