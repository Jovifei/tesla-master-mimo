import { Button, ScrollView, Switch, Text, View } from '@tarojs/components'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { chargeCellPaint, activityLevel, civilDay, dayCaption, daySwipeTarget, type DayGroup } from '../domain/ui_presentation'
import { useAppearance, writeAppearance } from '../services/appearance'

export function PresentationPreferences() {
  const appearance = useAppearance()
  const [saveFailed, setSaveFailed] = useState(false)
  return <View className="card presentation-preferences">
    <Text className="section-title">外观</Text>
    <Text className="muted">中性白默认；奶白可选。深色跟随系统，不改变账号或车辆设置。</Text>
    <View className="presentation-options">
      {([['neutral', 'C · 中性白'], ['cream', 'A · 奶白']] as const).map(([palette, label]) =>
        <Button key={palette} className={`presentation-option ${appearance.palette === palette ? 'is-selected' : ''}`}
          ariaLabel={`${label}${appearance.palette === palette ? '，已选择' : ''}`}
          onClick={() => setSaveFailed(!writeAppearance({ palette }))}>{label}{appearance.palette === palette ? ' ✓' : ''}</Button>)}
    </View>
    <Text className="section-title">日期切换方向</Text>
    <View className="presentation-options">
      {([['horizontal', '左右滑动'], ['vertical', '上下滑动']] as const).map(([dayAxis, label]) =>
        <Button key={dayAxis} className={`presentation-option ${appearance.dayAxis === dayAxis ? 'is-selected' : ''}`}
          ariaLabel={`${label}${appearance.dayAxis === dayAxis ? '，已选择' : ''}`}
          onClick={() => setSaveFailed(!writeAppearance({ dayAxis }))}>{label}{appearance.dayAxis === dayAxis ? ' ✓' : ''}</Button>)}
    </View>
    <Text className="muted">默认左右切日期。上下模式仅在日期抬头生效，行程正文始终正常滚动。</Text>
    <View className="presentation-motion"><Text>减少动画</Text><Switch checked={appearance.reducedMotion}
      ariaLabel="减少动画" onChange={event => setSaveFailed(!writeAppearance({ reducedMotion: event.detail.value }))} /></View>
    {saveFailed ? <Text className="error">本次外观已切换，但未保存到本机；重启后可能恢复默认。</Text> : null}
  </View>
}

type TouchEvent = { touches?: readonly { pageX: number; pageY: number }[]; changedTouches?: readonly { pageX: number; pageY: number }[] }
export function VerticalDayStack<T>(props: { groups: DayGroup<T>[]; scopeKey: string; initialKey?: string | null; rememberedKey?: string | null; loading?: boolean; onSelection?: (key: string | null) => void; children: (group: DayGroup<T>) => ReactNode }) {
  // Scope changes remount only presentation state; no data is copied between accounts/cars.
  return <DayStackState key={props.scopeKey} {...props}>{props.children}</DayStackState>
}
function DayStackState<T>({ groups, initialKey, rememberedKey, loading, onSelection, children }: { groups: DayGroup<T>[]; initialKey?: string | null; rememberedKey?: string | null; loading?: boolean; onSelection?: (key: string | null) => void; children: (group: DayGroup<T>) => ReactNode }) {
  const [selected, setSelected] = useState<string | null>(rememberedKey ?? null)
  const touch = useRef<{ x: number; y: number } | null>(null)
  const appearance = useAppearance()
  useEffect(() => {
    if (!loading && selected != null && !groups.some(group => group.key === selected)) { setSelected(null); onSelection?.(null) }
    touch.current = null
  }, [groups, selected, appearance.dayAxis, loading])
  const initialIndex = Math.max(0, groups.findIndex(group => group.key === initialKey))
  const selectedIndex = groups.findIndex(group => group.key === selected)
  const index = selectedIndex < 0 ? initialIndex : selectedIndex
  if (!groups.length) return null
  const active = groups[index]
  const selectIndex = (target: number) => { const key = groups[Math.max(0, Math.min(groups.length - 1, target))].key; setSelected(key); onSelection?.(key) }
  const unknownIndex = groups.findIndex(group => group.key === 'unknown')
  const newer = active.key !== 'unknown' && index > 0 && groups[index - 1].key !== 'unknown'
  const older = active.key !== 'unknown' && index + 1 < groups.length && groups[index + 1].key !== 'unknown'
  const activeDate = civilDay(active.key)
  const rear = groups.slice(index + 1).map((group, i) => ({ group, target: index + i + 1 }))
    .filter(({ group }) => activeDate === active.key && civilDay(group.key) === group.key && group.key < active.key)
    .slice(0, 2).map((entry, i) => ({ ...entry, depth: i + 1 })).reverse()
  const start = (input: unknown) => {
    const event = input as TouchEvent
    const point = event.touches?.length === 1 ? event.touches[0] : null
    touch.current = point ? { x: point.pageX, y: point.pageY } : null
  }
  const move = (input: unknown) => {
    if ((input as TouchEvent).touches?.length !== 1) touch.current = null
  }
  const end = (input: unknown) => {
    const event = input as TouchEvent
    const from = touch.current; touch.current = null
    const point = event.changedTouches?.length === 1 ? event.changedTouches[0] : null
    if (from && point && !event.touches?.length) {
      const target = daySwipeTarget(index, groups.length, point.pageX - from.x, point.pageY - from.y, appearance.dayAxis)
      if (target < index && newer || target > index && older) selectIndex(target)
    }
  }
  const todayKey = civilDay(new Date().toISOString())
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1)
  const tomorrowKey = civilDay(tomorrow.toISOString())
  const dayBefore = new Date(); dayBefore.setDate(dayBefore.getDate() - 2)
  const dayBeforeKey = civilDay(dayBefore.toISOString())
  const cardMeta = (group: DayGroup<T>) => {
    const key = group.key
    const date = key.length === 10 ? new Date(`${key}T12:00:00`) : null
    const valid = date && civilDay(key) === key && !Number.isNaN(date.getTime())
    const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1)
    const yesterdayKey = civilDay(yesterday.toISOString())
    const weekday = valid ? ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][date.getDay()] : '日期待确认'
    const relative = key === todayKey ? '今天' : key === tomorrowKey ? '明天' : key === yesterdayKey ? '昨天' : key === dayBeforeKey ? '前天' : null
    const title = !valid ? '日期待确认' : relative ? `${relative} · ${weekday}` : weekday
    return {
      title,
      day: valid ? String(date.getDate()) : '—',
      month: valid ? `${date.getMonth() + 1}月` : '',
    }
  }
  const horizontal = appearance.dayAxis === 'horizontal'
  return <View className={`day-stack axis-${appearance.dayAxis}${appearance.reducedMotion ? ' reduce-motion' : ''}`}>
    {horizontal ? <ScrollView scrollX className="day-stack-fan-scroll" scrollLeft={Math.max(0, index * 110 - 320)}>
      <View className="day-stack-fan">
        {groups.map((group, order) => {
          const meta = cardMeta(group)
          return <View key={group.key} className={`day-stack-rear day-stack-fan-card${order === index ? ' is-selected' : ''}`}
            style={{ transform: `rotate(${((order % 7) - 3) * 2.6}deg) scale(${order === index ? 1.03 : 1})`, zIndex: order === index ? 20 : order }}>
            <Button className="day-stack-date" ariaLabel={`查看 ${dayCaption(group.key)}`} onClick={() => selectIndex(order)}>
              <Text style={{ display: 'none' }}>{dayCaption(group.key)}</Text>
              <View className="day-stack-card-top"><Text className="day-stack-card-title">{meta.title}</Text></View>
              <View className="day-stack-card-bottom"><Text className="day-stack-day">{meta.day}</Text>{meta.month ? <Text className="day-stack-month">{meta.month}</Text> : null}</View>
            </Button>
          </View>
        })}
      </View>
    </ScrollView> : rear.map(({ group, target, depth }, order) => <View key={group.key} className={`day-stack-rear depth-${depth}`}
      style={{ marginLeft: `${depth * 6}rpx`, marginRight: `${depth * 6}rpx`, zIndex: order + 1 }}>
      <Button className="day-stack-date" ariaLabel={`查看 ${dayCaption(group.key)}`} onClick={() => selectIndex(target)}>{dayCaption(group.key)}</Button>
    </View>)}
    <View className="day-stack-front">
      <View className="day-stack-header" catchMove onTouchStart={start} onTouchMove={move} onTouchEnd={end} onTouchCancel={() => { touch.current = null }}>
        <View className="day-stack-heading-row">
          <Text className="section-title">{dayCaption(active.key)}</Text>
          <View className="day-stack-arrows">
            <Button disabled={!newer} onClick={() => selectIndex(index - 1)} ariaLabel="较新日期">{horizontal ? '‹' : '↑'}</Button>
            <Button disabled={!older} onClick={() => selectIndex(index + 1)} ariaLabel="较旧日期">{horizontal ? '›' : '↓'}</Button>
          </View>
        </View>
      </View>
      <View key={active.key} className="day-stack-body">{active.items.length ? children(active) : <Text className="day-stack-empty">当天无记录</Text>}</View>
      {unknownIndex >= 0 && active.key !== 'unknown' ? <Button className="button-secondary" onClick={() => selectIndex(unknownIndex)}>查看日期待确认</Button> : null}
      {index !== initialIndex ? <Button className="day-stack-close" onClick={() => { setSelected(null); onSelection?.(null) }}>收回至 {dayCaption(groups[initialIndex].key)}</Button> : null}
    </View>
  </View>
}

export type ActivityCell = { key: string; label: string; value: number | null; display: string; precision?: number; approximate?: boolean }
export function activityNumber(cell: ActivityCell, unit: string): string {
  if (cell.value == null || !Number.isFinite(cell.value) || cell.value < 0) return '—'
  const precision = Number.isInteger(cell.precision) ? Math.max(0, Math.min(2, cell.precision!)) : unit === '次' ? 0 : 1
  return `${cell.approximate ? '≈' : ''}${cell.value.toFixed(precision)}`
}
/** Compact 3-month calendar heatmap: months side by side, 10–12dp cells, no paging. */
export function CompactChargeHeatmap({ cells }: { cells: ActivityCell[] }) {
  const appearance = useAppearance()
  const [selected, setSelected] = useState<string | null>(null)
  const months = [...new Set(cells.map(cell => cell.key.slice(0, 7)))].sort().slice(-6)
  const chosen = cells.find(cell => cell.key === selected)
  if (!months.length) return null
  return <View className="compact-heatmap">
    <ScrollView scrollX className="compact-heatmap-scroll" scrollLeft={99999}><View className="compact-heatmap-months">
      {months.map(month => {
        const monthCells = cells.filter(cell => cell.key.startsWith(`${month}-`)).sort((a, b) => a.key.localeCompare(b.key))
        const first = monthCells[0]
        const leading = first ? (new Date(`${first.key}T12:00:00`).getDay() + 6) % 7 : 0
        return <View className="compact-heatmap-month" key={month}>
          <Text className="compact-heatmap-month-label">{Number(month.slice(5))}月</Text>
          <View className="compact-heatmap-grid">
            {Array.from({ length: leading }, (_, index) => <View key={`pad-${index}`} className="compact-heatmap-pad" />)}
            {monthCells.map(cell => {
              const paint = chargeCellPaint(cell.value, appearance.palette, false)
              const dark = chargeCellPaint(cell.value, appearance.palette, true)
              const level = cell.value == null || !Number.isFinite(cell.value) || cell.value < 0 ? 'unknown'
                : cell.value === 0 ? 'zero' : cell.value < 20 ? 'low' : cell.value < 40 ? 'medium' : 'high'
              return <Button key={cell.key}
                className={`charge-activity-cell compact-heatmap-cell charge-day-${level}${selected === cell.key ? ' is-selected' : ''}`}
                style={`--charge-cell-bg:${paint.background};--charge-cell-ink:${paint.foreground};--charge-cell-bg-dark:${dark.background};--charge-cell-ink-dark:${dark.foreground}`}
                ariaLabel={`${cell.key}，${cell.display}`}
                onClick={() => setSelected(selected === cell.key ? null : cell.key)}>
                <Text>{Number(cell.key.slice(8))}</Text>
              </Button>
            })}
          </View>
        </View>
      })}
    </View></ScrollView>
    <Text className="charge-activity-selection">{chosen ? `${chosen.key} · ${chosen.display}` : '点格查看数值'}</Text>
  </View>
}

export function ChargeActivityGrid({ cells, unit }: { cells: ActivityCell[]; unit: string }) {
  return <ChargeGridState key={JSON.stringify(cells.map(cell => cell.key)) + unit} cells={cells} unit={unit} />
}
function ChargeGridState({ cells, unit }: { cells: ActivityCell[]; unit: string }) {
  const appearance = useAppearance()
  const pageSize = 30
  const [page, setPage] = useState(Math.max(0, Math.ceil(cells.length / pageSize) - 1))
  const [selected, setSelected] = useState<string | null>(null)
  const maxPage = Math.max(0, Math.ceil(cells.length / pageSize) - 1)
  const daily = unit === 'kWh' && cells.every(cell => cell.key.length === 10 && civilDay(cell.key) === cell.key)
  const max = daily ? 60 : Math.max(0, ...cells.flatMap(cell => cell.value != null && Number.isFinite(cell.value) && cell.value >= 0 ? [cell.value] : []))
  const visible = cells.slice(page * pageSize, (page + 1) * pageSize)
  const leading = daily && visible.length ? (new Date(`${visible[0].key}T12:00:00Z`).getUTCDay() + 6) % 7 : 0
  const chosen = cells.find(cell => cell.key === selected)
  return <View className="charge-activity">
    <View className="charge-activity-top-bar">
      <Text className="charge-activity-caption">{daily ? '0 / 20 / 40 / 60+ 度' : `已记录日期 · ${unit}`}</Text>
    </View>
    {daily ? <View className="charge-activity-weekdays">{['一','二','三','四','五','六','日'].map(day => <Text key={day}>{day}</Text>)}</View> : null}
    <View className="charge-activity-grid">
      {Array.from({ length: leading }, (_, i) => <View key={`pad-${i}`} />)}
      {visible.map(cell => <Button key={cell.key}
        className={`charge-activity-cell level-${activityLevel(cell.value, max)}${selected === cell.key ? ' is-selected' : ''}`}
        style={daily ? `--charge-cell-bg:${chargeCellPaint(cell.value, appearance.palette).background};--charge-cell-ink:${chargeCellPaint(cell.value, appearance.palette).foreground};--charge-cell-bg-dark:${chargeCellPaint(cell.value, appearance.palette, true).background};--charge-cell-ink-dark:${chargeCellPaint(cell.value, appearance.palette, true).foreground}` : undefined}
        ariaLabel={`${cell.key}，${cell.display}`} onClick={() => setSelected(cell.key)}>
        <Text>{daily ? cell.key.slice(8) : cell.label}</Text><Text className="activity-number">{activityNumber(cell, unit)}</Text>
      </Button>)}
    </View>
    <View className={`charge-activity-selection-box ${chosen ? 'has-selection' : ''}`}>
      <Text className="charge-activity-selection">{chosen ? `${chosen.key} · ${chosen.display}` : '点格查看数值'}</Text>
    </View>
    {maxPage > 0 ? <View className="day-stack-navigation"><Button disabled={page === 0} onClick={() => setPage(page - 1)}>较旧日期</Button>
      <Text>{page + 1} / {maxPage + 1}</Text><Button disabled={page === maxPage} onClick={() => setPage(page + 1)}>较新日期</Button></View> : null}
  </View>
}
