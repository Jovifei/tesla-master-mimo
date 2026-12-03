import { Button, Text, View } from '@tarojs/components'
import { useEffect, useMemo, useRef, useState } from 'react'
import EvidenceCurve from './EvidenceCurve'
import InfoTip from './InfoTip'
import { TPMS_WHEELS, tpmsInstant, type TpmsPoint, type TpmsWheel } from '../domain/tpms'
import type { TpmsHistory } from '../services/tpms_cache'

export const TPMS_CHART_MAX_POINTS = 600
const wheelNames = { fl: '左前轮', fr: '右前轮', rl: '左后轮', rr: '右后轮' }
type Window = '24h' | '7d' | '30d'
const windows: Record<Window, number> = { '24h': 24 * 60 * 60 * 1000, '7d': 7 * 24 * 60 * 60 * 1000, '30d': 30 * 24 * 60 * 60 * 1000 }

/** Pick existing points only, retaining first/last and true extrema for every wheel. */
function thin(rows: TpmsPoint[], limit: number): TpmsPoint[] {
  if (rows.length <= limit) return rows
  let min = 0, max = 0
  rows.forEach((row, index) => { if (row.pressureBar < rows[min].pressureBar) min = index; if (row.pressureBar > rows[max].pressureBar) max = index })
  const indices = new Set([0, rows.length - 1, min, max])
  for (let index = 0; index < limit && indices.size < limit; index++) indices.add(Math.round(index * (rows.length - 1) / (limit - 1)))
  for (let index = 0; indices.size < limit && index < rows.length; index++) indices.add(index)
  return [...indices].sort((a, b) => a - b).map(index => rows[index])
}
export function tpmsChartData(input: readonly unknown[], window: Window, now: number) {
  const unique = new Map<string, TpmsPoint>()
  for (const value of input) {
    if (!value || typeof value !== 'object') continue
    const row = value as Partial<TpmsPoint>, at = tpmsInstant(row.observedAt)
    if (!Number.isFinite(now) || !TPMS_WHEELS.includes(row.wheel as TpmsWheel) || row.source !== 'telemetry_mqtt' || row.timeBasis !== 'collector_received_at' ||
      typeof row.pressureBar !== 'number' || !Number.isFinite(row.pressureBar) || row.pressureBar < 0 || row.pressureBar > 15 || at == null || at > now || at < now - windows[window]) continue
    const point: TpmsPoint = { wheel: row.wheel as TpmsWheel, pressureBar: row.pressureBar, observedAt: new Date(at).toISOString(), source: 'telemetry_mqtt', timeBasis: 'collector_received_at' }
    unique.set(`${point.wheel}:${point.observedAt}`, point)
  }
  const source = [...unique.values()].sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt))
  const groups = TPMS_WHEELS.map(wheel => { const rows = source.filter(point => point.wheel === wheel); return { wheel, sourceCount: rows.length, points: thin(rows, TPMS_CHART_MAX_POINTS / 4) } })
  return { source, groups, plotted: groups.reduce((sum, group) => sum + group.points.length, 0), thinned: groups.some(group => group.points.length < group.sourceCount) }
}
let nextCanvas = 0
export default function TpmsHistoryChart({ history, now = Date.now() }: { history?: TpmsHistory | null; now?: number }) {
  const [window, setWindow] = useState<Window>('24h')
  const [wheel, setWheel] = useState<TpmsWheel>('fl')
  const [cursorIndex, setCursorIndex] = useState(Number.MAX_SAFE_INTEGER)
  const [canvasId] = useState(() => `tpms-history-${++nextCanvas}`)
  const plot = useMemo(() => tpmsChartData(history?.points ?? [], window, now), [history?.points, window, now])
  // Cursor reads the complete qualified observations; EvidenceCurve bounds its drawn points.
  const points = useMemo(() => plot.source.filter(point => point.wheel === wheel).map(point => ({ ...point, date: point.observedAt })), [plot, wheel])
  const frame = useMemo(() => ({}), [plot, wheel])
  const currentFrame = useRef<object | null>(frame)
  currentFrame.current = frame
  useEffect(() => () => { if (currentFrame.current === frame) currentFrame.current = null }, [frame])
  const isCurrent = () => currentFrame.current === frame
  const detail = `胎压为车辆前台观测，图中只展示实际采样点，不推断连续变化。${history?.limited ? '本机历史按保留上限截取。' : ''}`
  return <View className="tpms-history-chart">
    <View><Text className="section-title">胎压趋势</Text><InfoTip title="胎压趋势" content={detail} /></View>
    <View className="history-date-chips">{(['24h', '7d', '30d'] as Window[]).map(value => <Button key={value} className={`history-chip ${window === value ? 'history-chip-selected' : ''}`} onClick={() => { setWindow(value); setCursorIndex(Number.MAX_SAFE_INTEGER) }}>{value === '24h' ? '24小时' : value === '7d' ? '7天' : '30天'}</Button>)}</View>
    <View className="history-date-chips">{TPMS_WHEELS.map(value => <Button key={value} className={`history-chip ${wheel === value ? 'history-chip-selected' : ''}`} onClick={() => { setWheel(value); setCursorIndex(Number.MAX_SAFE_INTEGER) }}>{wheelNames[value]}</Button>)}</View>
    {points.length ? <EvidenceCurve id={canvasId} title={`${wheelNames[wheel]}胎压`} unit="bar" points={points} valueOf={point => point.pressureBar}
      selected={Math.min(cursorIndex, points.length - 1)} onSelect={index => { if (isCurrent() && Number.isSafeInteger(index) && index >= 0 && index < points.length) setCursorIndex(index) }}
      isCurrent={isCurrent} forceDisconnected rangeMode="observed" /> : <Text className="muted">当前时段无{wheelNames[wheel]}胎压记录</Text>}
  </View>
}
