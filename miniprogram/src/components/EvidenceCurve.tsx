import { Button, Canvas, Image, Text, View } from '@tarojs/components'
import Taro from '@tarojs/taro'
import { useEffect, useMemo, useRef, useState } from 'react'
import { displayNumber } from './MetricValue'
import InfoTip from './InfoTip'
import './EvidenceCurve.scss'
import { selectCurveSamples, type CurveSourcePoint } from '../domain/analysis'
import { historyDateTime } from '../domain/history_query'
import type { ChargeEvidencePoint, ChargeSampleChannel } from '../services/analysis_types'
import { getAppNavGeometry } from '../services/nav_geometry'

const known = (value: number | null | undefined) => (value != null && Number.isFinite(value) ? value : null)
const shown = (value: number | null | undefined, unit = '') =>
  known(value) == null ? '暂无数据' : `${displayNumber(value!, 2)}${unit ? ` ${unit}` : ''}`

function niceAxis(lower: number, upper: number): { minimum: number; maximum: number; step: number } | null {
  const span = upper - lower
  if (!Number.isFinite(span) || span <= 0) return null
  const raw = span / 4, magnitude = 10 ** Math.floor(Math.log10(raw))
  if (!Number.isFinite(magnitude) || magnitude <= 0) return null
  const scaled = raw / magnitude
  const step = (scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10) * magnitude
  const minimum = Math.floor(lower / step) * step, maximum = Math.ceil(upper / step) * step
  return Number.isFinite(minimum) && Number.isFinite(maximum) && Number.isFinite(step) && maximum > minimum
    ? { minimum, maximum, step } : null
}

function nearestSample(x: number, rect: { left: number; width: number }, first: number, last: number, samples: readonly { index: number; time: number }[]): number | null {
  if (!Number.isFinite(x) || !Number.isFinite(rect.left) || !Number.isFinite(rect.width) || rect.width <= 0) return null
  if (!Number.isFinite(first) || !Number.isFinite(last)) return null

  const domainLeft = rect.left + 52
  const domainRight = rect.left + rect.width - 10
  if (!(domainRight > domainLeft)) return null

  const clampedX = x < domainLeft ? domainLeft : x > domainRight ? domainRight : x
  const t = first === last
    ? first
    : first + ((clampedX - domainLeft) / (domainRight - domainLeft)) * (last - first)
  if (!Number.isFinite(t)) return null

  let bestIndex: number | null = null
  let bestDistance = Infinity
  for (let i = 0; i < samples.length; i++) {
    const time = samples[i]!.time
    if (!Number.isFinite(time)) continue
    const distance = Math.abs(time - t)
    // Strict '<' keeps the earliest input sample on ties.
    if (bestIndex === null || distance < bestDistance) {
      bestIndex = samples[i]!.index
      bestDistance = distance
    }
  }
  return bestIndex
}

function axisTime(value: number, includeDate: boolean, includeSeconds: boolean): string {
  const date = new Date(value), two = (n: number) => String(n).padStart(2, '0')
  const clock = `${two(date.getHours())}:${two(date.getMinutes())}${includeSeconds ? `:${two(date.getSeconds())}` : ''}`
  return includeDate ? `${two(date.getMonth() + 1)}-${two(date.getDate())} ${clock}` : clock
}

/** Only another reported channel is evidence of an asynchronous, rather than missing, field. */
export function chargeCurveProvenance(point: ChargeEvidencePoint, channel: ChargeSampleChannel) {
  return { fieldState: point.fieldState[channel], sourceConflict: point.sourceConflict,
    otherChannel: Object.entries(point.fieldState).some(([name, state]) => name !== channel && state === 'reported') }
}

/** Initial shared selection is an actual reported sample, never a nearby value. */
export function initialChargeCurveIndex(points: readonly ChargeEvidencePoint[]): number {
  const channels: ChargeSampleChannel[] = ['batteryLevel', 'powerKw', 'voltageV', 'currentA', 'temperatureC', 'acInputCurrentA', 'packVoltageV', 'packCurrentA']
  for (const channel of channels) {
    const index = points.findIndex(point => !point.sourceConflict && Number.isFinite(Date.parse(point.date)) &&
      point.fieldState[channel] === 'reported' && known(point[channel]) !== null &&
      (channel !== 'batteryLevel' || (point.batteryLevel! >= 0 && point.batteryLevel! <= 100)))
    if (index >= 0) return index
  }
  return 0
}

/** Native canvas uses actual evidence instants and breaks its line at missing samples. */
export default function EvidenceCurve<T extends { date: string }>({
  id,
  title,
  unit,
  points,
  valueOf,
  selected,
  onSelect,
  isCurrent,
  provenanceOf,
  forceDisconnected,
  rangeMode,
  timeWindow,
}: {
  id: string
  title: string
  unit: string
  points: readonly T[]
  valueOf: (point: T) => number | null
  selected: number
  onSelect: (index: number) => void
  isCurrent: () => boolean
  provenanceOf?: (point: T) => Pick<CurveSourcePoint, 'fieldState' | 'otherChannel' | 'sourceConflict'>
  forceDisconnected?: boolean
  rangeMode?: 'zero' | 'observed'
  timeWindow?: { start: string; end: string }
}) {
  const [fullscreen, setFullscreen] = useState(false)
  const frame = useMemo(() => ({}), [id, points, title, unit, fullscreen, selected, valueOf, isCurrent, provenanceOf, forceDisconnected, rangeMode, timeWindow?.start, timeWindow?.end])
  const [bitmap, setBitmap] = useState<{ frame: object; src: string }>()
  const latestFrame = useRef(frame)
  latestFrame.current = frame
  const gestureSequence = useRef(0)
  // A bitmap belongs only to the record, selection and scope that produced it.
  const current = isCurrent()
  const imageSrc = current && bitmap?.frame === frame ? bitmap.src : undefined
  const data = points.map(point => {
    const provenance = provenanceOf?.(point)
    const time = Date.parse(point.date)
    return { time, value: Number.isFinite(time) && !provenance?.sourceConflict ? known(valueOf(point)) : null, date: point.date, ...provenance }
  })
  const plot = selectCurveSamples(data, { inferAcrossOtherChannels: Boolean(provenanceOf), forceDisconnected })
  const values = data.flatMap(point => (point.value == null || !Number.isFinite(point.time) || (provenanceOf && point.fieldState !== 'reported') ? [] : [point.value]))
  const selectedIndex = Number.isSafeInteger(selected) && selected >= 0 ? Math.min(selected, Math.max(0, data.length - 1)) : 0
  const times = data.flatMap(point => Number.isFinite(point.time) ? [point.time] : [])
  const observedMinimum = values.length ? Math.min(...values) : 0,
    observedMaximum = values.length ? Math.max(...values) : 0
  const effectiveRangeMode = rangeMode ?? (unit === '%' ? 'observed' : 'zero')
  const observedPadding = observedMaximum === observedMinimum
    ? Math.max(Math.abs(observedMinimum) * 0.02, 0.1)
    : (observedMaximum - observedMinimum) * 0.1
  const lower = effectiveRangeMode === 'observed' && values.length ? observedMinimum - observedPadding : Math.min(0, observedMinimum),
    upper = effectiveRangeMode === 'observed' && values.length ? observedMaximum + observedPadding : Math.max(0, observedMaximum)
  const socAxis = unit === '%' && (/soc/i.test(id + title) || title.includes('电量')) && values.every(value => value >= 0 && value <= 100)
  const rawAxis = niceAxis(socAxis ? Math.max(0, lower) : lower, socAxis ? Math.min(100, upper) : lower === upper ? upper + 1 : upper)
  const axis = rawAxis && socAxis ? { ...rawAxis, minimum: Math.max(0, rawAxis.minimum), maximum: Math.min(100, rawAxis.maximum) } : rawAxis
  const windowStart = Date.parse(timeWindow?.start ?? ''), windowEnd = Date.parse(timeWindow?.end ?? '')
  const explicitWindow = Number.isFinite(windowStart) && Number.isFinite(windowEnd) && windowEnd > windowStart &&
    times.every(time => time >= windowStart && time <= windowEnd)
  const first = explicitWindow ? windowStart : times[0] ?? 0,
    last = explicitWindow ? windowEnd : times[times.length - 1] ?? first
  useEffect(() => {
    if (values.length === 0) setFullscreen(false)
  }, [values.length])
  useEffect(() => {
    if (values.length === 0 || !axis) return
    if (typeof Taro.createSelectorQuery !== 'function') return
    let cancelled = false
    const draw = () => {
      if (cancelled || !isCurrent()) return
      Taro.createSelectorQuery()
        .select(`#${id}`)
        .fields({ node: true, size: true, computedStyle: ['color'] }, result => {
          if (cancelled || !isCurrent() || !result || Array.isArray(result)) return
          const width = result.width, height = result.height
          if (!width || !height || !Number.isFinite(width) || !Number.isFinite(height) || width <= 62 || height <= 44 || !result.node) return
          const canvas = result.node as unknown as { width: number; height: number; getContext: (type: '2d') => CanvasRenderingContext2D | null; toDataURL?: (type: string) => string }
          if (typeof canvas.getContext !== 'function') return
          let pixelRatio = 1
          try {
            const ratio = typeof Taro.getWindowInfo === 'function' ? Taro.getWindowInfo().pixelRatio : Taro.getSystemInfoSync().pixelRatio
            if (Number.isFinite(ratio) && ratio > 0) pixelRatio = ratio
          } catch { /* Use logical pixels when device pixel ratio is unavailable. */ }
          let context: CanvasRenderingContext2D | null
          try {
            canvas.width = Math.round(width * pixelRatio)
            canvas.height = Math.round(height * pixelRatio)
            context = canvas.getContext('2d')
          } catch { return }
          if (!context) return
          context.scale(pixelRatio, pixelRatio)
          context.clearRect(0, 0, width, height)
          const left = 52, right = width - 10, top = 26, bottom = height - 42
          const range = axis.maximum - axis.minimum
          const xAt = (time: number) => left + (last === first ? 0 : (time - first) / (last - first)) * (right - left)
          const yAt = (value: number) => top + (axis.maximum - value) / range * (bottom - top)
          const color = (result as unknown as { color?: unknown }).color
          context.font = '12px sans-serif'
          context.fillStyle = typeof color === 'string' && color ? color : '#64748b'
          context.textAlign = 'left'
          context.textBaseline = 'top'
          context.fillText(`${title}（${unit}）`, left, 2, right - left)
          context.textAlign = 'right'
          context.textBaseline = 'middle'
          context.strokeStyle = 'rgba(107, 114, 128, 0.20)'
          context.lineWidth = 1
          const count = Math.min(8, Math.round(range / axis.step))
          for (let i = 0; i <= count; i++) {
            const value = i === count ? axis.maximum : axis.minimum + axis.step * i
            const y = yAt(value)
            context.fillText(String(Number(value.toPrecision(10))), left - 5, y)
            context.beginPath()
            context.moveTo(left, y)
            context.lineTo(right, y)
            context.stroke()
          }
          const startDate = new Date(first), endDate = new Date(last)
          const includeDate = startDate.getFullYear() !== endDate.getFullYear() || startDate.getMonth() !== endDate.getMonth() || startDate.getDate() !== endDate.getDate()
          const includeSeconds = last !== first && Math.abs(last - first) < 120000
          const fractions = last === first ? [0] : includeDate && right - left < 330 ? [0, 1] : [0, 0.5, 1]
          const renderedTimes = new Set<string>()
          context.textBaseline = 'top'
          fractions.forEach((fraction, index) => {
            const time = first + (last - first) * fraction
            const label = axisTime(time, includeDate, includeSeconds)
            if (renderedTimes.has(label)) return
            renderedTimes.add(label)
            context.textAlign = index === 0 ? 'left' : index === fractions.length - 1 ? 'right' : 'center'
            context.fillText(label, xAt(time), bottom + 7)
          })
          context.textAlign = 'right'
          context.fillText('时间', right, height - 15)
          context.strokeStyle = '#157a86'
          context.lineWidth = 2
          context.beginPath()
          for (const point of plot.points) {
            const x = xAt(point.time), y = yAt(point.value)
            if (point.breakBefore) context.moveTo(x, y)
            else context.lineTo(x, y)
          }
          context.stroke()
          if (plot.points.some(point => point.inferredBefore) && typeof context.setLineDash === 'function') {
            context.setLineDash([4, 4])
            context.beginPath()
            plot.points.forEach((point, index) => {
              const previous = plot.points[index - 1]
              if (!point.inferredBefore || !previous) return
              context.moveTo(xAt(previous.time), yAt(previous.value))
              context.lineTo(xAt(point.time), yAt(point.value))
            })
            context.stroke()
            context.setLineDash([])
          }
          context.fillStyle = '#157a86'
          context.beginPath()
          plot.points.forEach((point, index) => {
            if (!point.breakBefore || (index + 1 < plot.points.length && !plot.points[index + 1].breakBefore)) return
            const x = xAt(point.time), y = yAt(point.value)
            context.moveTo(x + 2, y)
            context.arc(x, y, 2, 0, Math.PI * 2)
          })
          context.fill()
          const selectedPoint = data[selectedIndex]
          if (selectedPoint && Number.isFinite(selectedPoint.time)) {
            const x = xAt(selectedPoint.time)
            context.strokeStyle = '#b45309'
            context.lineWidth = 1
            context.beginPath()
            context.moveTo(x, top)
            context.lineTo(x, bottom)
            context.stroke()
          }
          let src: string | undefined
          try { src = canvas.toDataURL?.('image/png') } catch { /* Direct canvas remains the fallback. */ }
          if (!cancelled && isCurrent()) {
            if (src?.startsWith('data:image/png;base64,')) setBitmap({ frame, src })
            else setBitmap(value => value?.frame === frame ? undefined : value)
          }
        })
        .exec()
    }
    if (typeof Taro.nextTick === 'function') Taro.nextTick(draw)
    else void Promise.resolve().then(draw)
    return () => {
      cancelled = true
      gestureSequence.current++
    }
  }, [frame])
  const selectAt = (event: { touches?: readonly { clientX?: number }[]; changedTouches?: readonly { clientX?: number }[]; detail?: { x?: number } }) => {
    const x = event.touches?.[0]?.clientX ?? event.changedTouches?.[0]?.clientX ?? event.detail?.x
    if (typeof x !== 'number' || !Number.isFinite(x) || !isCurrent() || typeof Taro.createSelectorQuery !== 'function') return
    const sequence = ++gestureSequence.current
    const eligible = data.flatMap((sample, index) => sample.value !== null && Number.isFinite(sample.time) &&
      !sample.sourceConflict && (!provenanceOf || sample.fieldState === 'reported') ? [{ index, time: sample.time }] : [])
    Taro.createSelectorQuery().select(`#${id}-plot`).boundingClientRect(rect => {
      if (sequence !== gestureSequence.current || latestFrame.current !== frame || !isCurrent() || !rect || Array.isArray(rect)) return
      const index = nearestSample(x, rect, first, last, eligible)
      if (index !== null && isCurrent()) onSelect(index)
    }).exec()
  }
  const point = data[selectedIndex]
  const cursorValue = point?.sourceConflict ? '采样存在冲突' : provenanceOf && point?.fieldState === 'invalid' ? '采样无效' :
    provenanceOf && point?.fieldState !== 'reported' ? '所选时刻未采到这项数据' : shown(point?.value, unit)
  return (
    <View className={`card analysis-curve${fullscreen ? ' analysis-curve-fullscreen' : ''}`} style={fullscreen ? { top: `${getAppNavGeometry().headerTotalHeight}px`, backgroundColor: 'var(--apple-surface)', color: 'var(--apple-label-primary)' } : undefined}>
      <View className="analysis-curve-header">
        <Text className="section-title">{title}</Text>
        <InfoTip title={title} content={plot.thinned ? `图形显示${plot.points.length}个真实采样点；触摸仍可选择全部真实采样。` : plot.points.some(sample => sample.inferredBefore) ? '虚线连接观测点，仅供参考；中间采样未知。' : null} />
        {values.length ? <Button className="analysis-curve-expand" onClick={() => setFullscreen(!fullscreen)}>
          {fullscreen ? '退出全屏' : '全屏查看'}
        </Button> : null}
      </View>
      {values.length ? (
        <>
          {!axis ? <Text className="muted">采样范围超出可绘制范围。</Text> : null}
          <View id={`${id}-plot`} className="analysis-canvas" onTouchStart={selectAt} onTouchMove={selectAt} onClick={selectAt} style={{ position: 'relative', width: '100%', height: fullscreen ? '60vh' : '400rpx' }}>
            <Canvas id={id} type="2d" className="analysis-canvas-source" style={{ display: current && !imageSrc ? 'block' : 'none', width: '100%', height: '100%' }} />
            {imageSrc ? <Image className="analysis-canvas-image" src={imageSrc} mode="scaleToFill" style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: '100%', zIndex: 1, backgroundColor: 'var(--apple-surface, #ffffff)' }} onError={() => setBitmap(value => value === bitmap ? undefined : value)} /> : null}
            <Text className="analysis-cursor" style={{ position: 'absolute', top: 28, right: 4, maxWidth: '76%', padding: '4px 6px', borderRadius: '6px', backgroundColor: 'var(--apple-surface, #ffffff)', zIndex: 2, pointerEvents: 'none', fontSize: '12px' }}>{point ? `${historyDateTime(point.date)} · ${cursorValue}` : '—'}</Text>
          </View>
        </>
      ) : (
        <View><Text className="muted">—</Text><InfoTip title={title} content={`这段记录未提供可绘制的${title}采样。`} /></View>
      )}
    </View>
  )
}
