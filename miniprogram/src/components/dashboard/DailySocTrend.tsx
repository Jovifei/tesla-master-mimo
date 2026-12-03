import { Button, Text, View } from '@tarojs/components'
import Taro from '@tarojs/taro'
import { useMemo, useState } from 'react'
import EvidenceCurve from '../EvidenceCurve'
import { displayNumber } from '../MetricValue'
import DashboardIcon from './DashboardIcon'
import { consecutiveSocDays, consecutiveSocHours, type SocDailyTrendResult } from '../../domain/soc_daily_trend'

const current = () => true
const valueOf = (point: { soc: number | null }) => point.soc

/**
 * Inline daily battery-level trend on the dashboard. The App entry opens the
 * recorded battery history in place instead of sending the user to a separate
 * statistics screen; this card does the same. One point per day with a
 * recorded drive endpoint, no interpolation across days.
 */
export default function DailySocTrend({
  trend,
  windowDays,
  loading,
  onWindowChange,
  notice,
  timeWindow,
}: {
  trend: SocDailyTrendResult
  windowDays: 7 | 30
  loading: boolean
  onWindowChange: (days: 7 | 30) => void
  notice?: string
  timeWindow?: { start: string; end: string }
}) {
  const points = trend.points
  const [selected, setSelected] = useState(0)
  const chartPoints = useMemo(() => points.flatMap((point, index) => {
    const previous = points[index - 1]
    const consecutive = !previous || (trend.resolution === 'hour'
      ? consecutiveSocHours(previous.date, point.date)
      : consecutiveSocDays(previous.day, point.day))
    const currentPoint = { date: point.date, soc: point.soc, originalIndex: index }
    if (consecutive || !previous) return [currentPoint]
    const previousTime = Date.parse(previous.date), nextTime = Date.parse(point.date)
    const gapDate = Number.isFinite(previousTime) && Number.isFinite(nextTime)
      ? new Date(previousTime + (nextTime - previousTime) / 2).toISOString() : point.date
    return [{ date: gapDate, soc: null as number | null, originalIndex: -1 }, currentPoint]
  }), [points, trend.resolution])
  const chartSelected = Math.max(0, chartPoints.findIndex(point => point.originalIndex === selected))

  const change = trend.change
  const changeText = change == null ? null : `${change > 0 ? '+' : ''}${displayNumber(change)} 个百分点`
  return (
    <View className="dashboard-soc-trend">
      <View className="dashboard-soc-trend-head">
        <View className="dashboard-soc-trend-title">
          <DashboardIcon name="bolt" tone="primary" />
          <Text>{trend.resolution === 'hour' ? '电量趋势' : '每日电量趋势'}</Text>
        </View>
        <View className="dashboard-soc-trend-windows">
          <Button className={`dashboard-soc-window dashboard-soc-window-7 ${windowDays === 7 ? 'active' : ''}`} onClick={() => onWindowChange(7)}>近7天</Button>
          <Button className={`dashboard-soc-window dashboard-soc-window-30 ${windowDays === 30 ? 'active' : ''}`} onClick={() => onWindowChange(30)}>近30天</Button>
          {notice ? <Button className="dashboard-soc-window" ariaLabel="查看电量数据说明" onClick={event => { event.stopPropagation(); void Taro.showModal({ title: '电量数据', content: notice, showCancel: false }) }}>!</Button> : null}
        </View>
      </View>
      {loading && points.length === 0 ? (
        <Text className="muted dashboard-soc-empty">正在读取电量记录…</Text>
      ) : points.length === 0 ? (
        <Text className="muted dashboard-soc-empty">
          {trend.resolution === 'hour' ? '该时间窗未返回通过校验的电量观测，请查看数据说明。' : trend.unavailableReason === 'no_history_in_window'
            ? `已读取的行程中没有近${windowDays}天的记录。`
            : '已读取的窗口内行程没有可用的起止电量，未生成曲线。'}
        </Text>
      ) : (
        <>
          <View className="dashboard-soc-summary">
            <Text className="dashboard-soc-latest">{displayNumber(trend.latestSoc ?? points[points.length - 1]!.soc)}%</Text>
            <Text className="dashboard-soc-caption">
              {changeText ? `近${windowDays}天变化 ${changeText}` : `近${windowDays}天`}
            </Text>
          </View>
          <EvidenceCurve id="dashboard-soc-trend-canvas" title="电量趋势" unit="%" points={chartPoints} valueOf={valueOf}
            selected={chartSelected} onSelect={index => { const original = chartPoints[index]?.originalIndex; if (original != null && original >= 0) setSelected(original) }} isCurrent={current} timeWindow={timeWindow} />
        </>
      )}
    </View>
  )
}
