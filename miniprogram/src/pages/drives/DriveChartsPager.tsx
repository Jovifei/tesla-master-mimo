import { Button, Text, View } from '@tarojs/components'
import Taro from '@tarojs/taro'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Drive } from '../../services/types'
import type { HistoryQuery } from '../../domain/history_query'
import VisualIcon, { type VisualIconName } from '../../components/VisualIcon'

type Granularity = 'daily' | 'weekly' | 'monthly'
type ChartType = 'count' | 'time' | 'distance' | 'speed'

type Point = {
  key: string
  label: string
  count: number
  duration: number | null
  distance: number | null
  speed: number | null
}

function civil(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function parseDay(value: string | null | undefined): Date | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

function startOfWeek(date: Date): Date {
  const copy = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const offset = (copy.getDay() + 6) % 7
  copy.setDate(copy.getDate() - offset)
  return copy
}

function startOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1)
}

function granularityFor(query: HistoryQuery, rows: readonly Drive[]): Granularity {
  const start = parseDay(query.startDate)
  const end = parseDay(query.endDate)
  if (start && end) {
    const days = Math.round((end.getTime() - start.getTime()) / 86400000)
    if (days <= 30) return 'daily'
    if (days <= 90) return 'weekly'
    return 'monthly'
  }
  return 'monthly'
}

function buildPoints(rows: readonly Drive[], granularity: Granularity, query: HistoryQuery): Point[] {
  const dated = rows.map(row => ({ row, day: parseDay(row.startDate) })).filter((entry): entry is { row: Drive; day: Date } => entry.day != null)
  const start = parseDay(query.startDate) ?? dated.reduce<Date | null>((min, entry) => !min || entry.day < min ? entry.day : min, null) ?? new Date()
  const end = parseDay(query.endDate) ?? new Date()
  const bucket = (day: Date) => granularity === 'daily' ? day : granularity === 'weekly' ? startOfWeek(day) : startOfMonth(day)
  const keys: Date[] = []
  let cursor = bucket(start)
  const last = bucket(end)
  while (cursor.getTime() <= last.getTime()) {
    keys.push(cursor)
    const next = new Date(cursor)
    if (granularity === 'daily') next.setDate(next.getDate() + 1)
    else if (granularity === 'weekly') next.setDate(next.getDate() + 7)
    else next.setMonth(next.getMonth() + 1)
    cursor = next
  }
  const groups = new Map<string, Drive[]>()
  for (const entry of dated) {
    const key = civil(bucket(entry.day))
    groups.set(key, [...(groups.get(key) ?? []), entry.row])
  }
  const sameYear = start.getFullYear() === end.getFullYear()
  return keys.map(day => {
    const key = civil(day)
    const items = groups.get(key) ?? []
    const durations = items.map(item => item.durationMinutes).filter((value): value is number => value != null && Number.isFinite(value) && value >= 0)
    const distances = items.map(item => item.distanceKm).filter((value): value is number => value != null && Number.isFinite(value) && value >= 0)
    const speeds = items.map(item => item.speedMaxKmh).filter((value): value is number => value != null && Number.isFinite(value) && value >= 0)
    let label: string
    if (granularity === 'daily') label = `${day.getMonth() + 1}/${day.getDate()}`
    else if (granularity === 'weekly') label = `${day.getMonth() + 1}/${day.getDate()} 周`
    else label = sameYear ? `${day.getMonth() + 1}月` : `${day.getFullYear()}/${day.getMonth() + 1}`
    return {
      key,
      label,
      count: items.length,
      duration: durations.length ? durations.reduce((sum, value) => sum + value, 0) : null,
      distance: distances.length ? distances.reduce((sum, value) => sum + value, 0) : null,
      speed: speeds.length ? Math.max(...speeds) : null,
    }
  })
}

const CHART_SPECS: Record<ChartType, { icon: VisualIconName; title: (granularity: Granularity) => string; unit: string }> = {
  count: { icon: 'metricCount', title: g => g === 'daily' ? '行程数/天' : g === 'weekly' ? '行程数/周' : '行程数/月', unit: '次' },
  time: { icon: 'metricTime', title: g => g === 'daily' ? '时间/天' : g === 'weekly' ? '时间/周' : '时间/月', unit: '分钟' },
  distance: { icon: 'metricDistance', title: g => g === 'daily' ? '距离/天' : g === 'weekly' ? '距离/周' : '距离/月', unit: 'km' },
  speed: { icon: 'metricSpeed', title: g => g === 'daily' ? '速度/天' : g === 'weekly' ? '速度/周' : '速度/月', unit: 'km/h' },
}

const CHART_ORDER: ChartType[] = ['count', 'time', 'distance', 'speed']

function chartValue(point: Point, type: ChartType): number | null {
  if (type === 'count') return point.count
  if (type === 'time') return point.duration
  if (type === 'distance') return point.distance
  return point.speed
}

function formatValue(value: number, type: ChartType): string {
  if (type === 'count') return String(Math.round(value))
  if (type === 'time') return String(Math.round(value))
  return value.toFixed(1)
}

export function driveChartTicks(count: number, plotWidth: number, labelWidth: number, gap = 8): { index: number; left: number }[] {
  if (count < 1 || !Number.isFinite(plotWidth) || !Number.isFinite(labelWidth) || plotWidth <= 0 || labelWidth <= 0) return []
  const leftAt = (index: number) => Math.max(0, Math.min(plotWidth - labelWidth, (index + 0.5) / count * plotWidth - labelWidth / 2))
  const ticks = [{ index: 0, left: leftAt(0) }]
  for (let index = 1; index < count - 1; index++) {
    const left = leftAt(index)
    if (left - ticks[ticks.length - 1].left >= labelWidth + gap) ticks.push({ index, left })
  }
  if (count > 1) {
    const last = { index: count - 1, left: leftAt(count - 1) }
    while (ticks.length > 1 && last.left - ticks[ticks.length - 1].left < labelWidth + gap) ticks.pop()
    if (last.left - ticks[0].left >= labelWidth + gap) ticks.push(last)
  }
  return ticks
}

export default function DriveChartsPager({ rows, query, partial, loading = false }: { rows: readonly Drive[]; query: HistoryQuery; partial: boolean; loading?: boolean }) {
  const granularity = useMemo(() => granularityFor(query, rows), [query, rows])
  const points = useMemo(() => buildPoints(rows, granularity, query), [rows, granularity, query])
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState<string | null>(null)
  const [plotWidth, setPlotWidth] = useState(0)
  const [labelWidth, setLabelWidth] = useState(0)
  const touch = useRef<{ x: number; y: number } | null>(null)
  const type = CHART_ORDER[page]!
  const spec = CHART_SPECS[type]
  const visible = rows.length === 0 && (loading || partial) ? [] : type === 'count' ? points : points.filter(point => chartValue(point, type) != null)
  const values = visible.map(point => chartValue(point, type)).filter((value): value is number => value != null)
  const max = Math.max(1, ...values)
  const axisMax = type === 'count' ? Math.max(1, Math.ceil(max)) : max >= 100 ? Math.ceil(max / 10) * 10 : Math.ceil(max)
  const labelKey = visible.map(point => point.label).join('|')
  useEffect(() => {
    let active = true
    if (typeof Taro.createSelectorQuery !== 'function' || !visible.length) return
    const measure = () => {
      if (!active) return
      const query = Taro.createSelectorQuery()
      query.select('#drive-chart-plot').boundingClientRect(result => {
        if (active && result && !Array.isArray(result) && result.width > 0) setPlotWidth(result.width)
      })
      query.selectAll('.drive-chart-label-measure').boundingClientRect(result => {
        if (active && Array.isArray(result)) {
          const width = Math.max(0, ...result.map(rect => rect.width))
          if (width > 0) setLabelWidth(width)
        }
      })
      query.exec()
    }
    measure()
    if (typeof Taro.onWindowResize === 'function') Taro.onWindowResize(measure)
    return () => {
      active = false
      if (typeof Taro.offWindowResize === 'function') Taro.offWindowResize(measure)
    }
  }, [labelKey, type])
  const ticks = plotWidth && labelWidth ? driveChartTicks(visible.length, plotWidth, labelWidth)
    : visible.length ? [{ index: 0, left: 0 }, ...(visible.length > 1 ? [{ index: visible.length - 1, left: 0 }] : [])] : []
  const chosen = visible.find(point => point.key === selected)
  const chosenValue = chosen ? chartValue(chosen, type) : null
  const start = (input: unknown) => {
    const point = (input as { touches?: { pageX: number; pageY: number }[] }).touches
    touch.current = point?.length === 1 ? { x: point[0]!.pageX, y: point[0]!.pageY } : null
  }
  const end = (input: unknown) => {
    const event = input as { changedTouches?: { pageX: number; pageY: number }[]; touches?: unknown[] }
    const from = touch.current
    touch.current = null
    const point = event.changedTouches?.length === 1 ? event.changedTouches[0] : null
    if (!from || !point || event.touches?.length) return
    const dx = point.pageX - from.x, dy = point.pageY - from.y
    if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy)) return
    setSelected(null)
    setPage(value => Math.max(0, Math.min(CHART_ORDER.length - 1, value + (dx < 0 ? 1 : -1))))
  }
  return <View className="card drive-charts-card">
    <View className="drive-chart-page" onTouchStart={start} onTouchEnd={end}>
      <View className="drive-chart-heading"><VisualIcon name={spec.icon} /><Text>{spec.title(granularity)}</Text>{partial ? <Button className="drive-info-button" ariaLabel="查看图表汇总说明" onClick={() => { void Taro.showModal({ title: '图表汇总', content: loading ? '正在汇总已读取的行程。' : '部分记录尚未汇总完整，图表展示当前已读取的记录。', showCancel: false }) }}>!</Button> : null}</View>
      {chosen && chosenValue != null ? <Text className="drive-chart-tooltip">{chosen.label} · {formatValue(chosenValue, type)} {spec.unit}</Text> : null}
      {visible.length ? <View className="drive-chart-body">
        <View className="drive-chart-yaxis"><Text>{String(Math.round(axisMax))}</Text><Text>0</Text></View>
        <View id="drive-chart-plot" className="drive-chart-plot">
          <View className="drive-chart-gridline drive-chart-gridline-top" />
          <View className="drive-chart-gridline drive-chart-gridline-bottom" />
          <View className="drive-chart-bars">{visible.map(point => {
            const value = chartValue(point, type)
            return <View key={`${type}-${point.key}`} className="drive-chart-slot" onClick={() => setSelected(selected === point.key ? null : point.key)}>
              <View className="drive-chart-track">
                <View className={`drive-chart-bar${selected === point.key ? ' is-selected' : ''}`} style={{ height: `${value == null || value === 0 ? 0 : Math.max(3, value / axisMax * 100)}%` }} />
              </View>
            </View>
          })}</View>
          <View className="drive-chart-x-axis">{ticks.map(tick => <Text key={visible[tick.index].key} className="drive-chart-label"
            style={plotWidth && labelWidth ? { left: `${tick.left}px`, width: `${labelWidth}px`, textAlign: 'center' }
              : tick.index === 0 ? { left: 0 } : { right: 0 }}>{visible[tick.index].label}</Text>)}</View>
          <View aria-hidden="true">{visible.map(point => <Text key={point.key} className="drive-chart-label-measure">{point.label}</Text>)}</View>
        </View>
      </View> : <Text className="muted drive-chart-empty">{loading ? '正在汇总行程…' : '当前已读取的行程没有可用数据'}</Text>}
    </View>
    <Text className="drive-chart-unit">横轴：日期 · 纵轴：{spec.title(granularity)}（{spec.unit}）</Text>
    <View className="drive-chart-dots">{CHART_ORDER.map((item, index) =>
      <View key={item} className={`drive-chart-dot${index === page ? ' is-selected' : ''}`} onClick={() => { setSelected(null); setPage(index) }} ariaLabel={`图表 ${index + 1}`} />)}</View>
  </View>
}
