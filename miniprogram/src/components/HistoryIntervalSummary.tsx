import type { ReactNode } from 'react'
import { Text, View } from '@tarojs/components'
import { aggregateDriveHistory, coveredTotal, isHistoryQuarantined } from '../domain/history'
import { resolveChargeEnergy } from '../domain/drive_energy'
import { isAppChargeAnalysisEligible } from '../domain/app_history_projection'
import { filterHistory, type HistoryQuery } from '../domain/history_query'
import type { HistoryInterval } from '../domain/history_controller'
import type { Charge, Drive } from '../services/types'
import type { CostedCharge } from '../services/charge_cost'
import MetricValue, { peakSpeedKmh } from './MetricValue'
import VisualIcon from './VisualIcon'
import { copy } from '../i18n/copy'
import './HistoryIntervalSummary.scss'

export default function HistoryIntervalSummary({ interval, query, kind, headerAction, footerAction, firstMetricAction }: {
  interval: HistoryInterval<Drive> | HistoryInterval<Charge> | null
  query: HistoryQuery
  kind: 'drives' | 'charges'
  headerAction?: ReactNode
  footerAction?: ReactNode
  firstMetricAction?: ReactNode
}) {
  if (!interval) {
    return (
      <View className="card history-interval" ariaLabel="正在加载汇总">
        <View className="history-summary-header">
          <Text className="history-summary-title">{copy('common.summary')}</Text>
          {headerAction}
          {firstMetricAction}
        </View>
        <View className="history-summary-strip">
          <MetricValue presentation="strip" unavailableLabel="—" label={kind === 'drives' ? '总行程数' : '充电次数'} value={null} unit="次" icon="metricCount" />
          <MetricValue presentation="strip" unavailableLabel="—" label={kind === 'drives' ? copy('history.totalDistance') : '能量'} value={null} unit={kind === 'drives' ? 'km' : '度'} icon="metricDistanceSummary" />
          <MetricValue presentation="strip" unavailableLabel="—" label={kind === 'drives' ? copy('history.totalTime') : copy('history.cost')} value={null} icon="metricTime" />
          <MetricValue presentation="strip" unavailableLabel="—" label={kind === 'drives' ? copy('history.speed') : '单次均价'} value={null} icon="metricSpeed" />
        </View>
        {footerAction}
      </View>
    )
  }

  const rows = filterHistory(interval.items.filter(row => !isHistoryQuarantined(row)), query)
  const drives = kind === 'drives' ? aggregateDriveHistory(rows as Drive[]) : null
  // A completed session can count as a visit even when its energy evidence is incomplete.
  const charges = (rows as Charge[]).filter(isAppChargeAnalysisEligible)
  const chargeEnergy = (row: Charge) => {
    const value = row.energyAddedKwh
    if (row.energy && (row.energy.quality !== 'reported' || row.energy.batteryInputKwh !== value)) return null
    if (row.energy?.evidence) {
      const verified = resolveChargeEnergy({ source: row.source, start_date: row.startDate, end_date: row.endDate, energy_contract: row.energy.evidence })
      if (verified.batteryInputKwh !== value) return null
    } else if (row.source != null && row.source !== 'teslamate_archive') return null
    return value != null && Number.isFinite(value) && value >= 0 ? value : null
  }
  const battery = kind === 'charges' ? coveredTotal(charges, chargeEnergy) : null
  const speeds = kind === 'drives' ? (rows as Drive[]).map(peakSpeedKmh).filter((number): number is number => number != null) : []
  const chargeCost = (row: Charge) => {
    const receipt = row as Partial<CostedCharge>
    if (receipt.costProvenance === 'unknown' || (receipt.costProvenance === 'estimate' && receipt.partialEstimatedCost != null)) return null
    return row.cost != null && Number.isFinite(row.cost) && row.cost >= 0 ? row.cost : null
  }
  const estimateCount = kind === 'charges' ? charges.filter(row => chargeCost(row) != null && (row as Partial<CostedCharge>).costProvenance === 'estimate').length : 0
  const currencies = kind === 'charges' ? [...new Set(charges.filter(row => chargeCost(row) != null).map(row => row.currencyCode ?? row.currency).filter((value): value is string => Boolean(value)))] : []
  const currency = currencies.length === 1 ? currencies[0]! : currencies.length > 1 ? '多币种' : '币种未知'
  const currencySymbol = currency === 'CNY' ? '¥' : currency === 'EUR' ? '€' : currency === 'USD' ? '$' : currency === 'GBP' ? '£' : currency
  const cost = coveredTotal(charges, row => kind === 'charges' && currencies.length === 1 && (row.currencyCode ?? row.currency) === currency ? chargeCost(row) : null)
  const hasEstimateInTotal = cost.value != null && estimateCount > 0 && currencies.length === 1
  return (
    <View className="card history-interval">
      <View className="history-summary-header">
        <Text className="history-summary-title">{copy('common.summary')}</Text>
        {headerAction}
        {firstMetricAction}
      </View>
      <View className="history-summary-strip">
        {drives ? (
          <>
            <MetricValue presentation="strip" unavailableLabel="—" label="总行程数" value={rows.length} unit="次" icon="metricCount" digits={0} />
            <MetricValue presentation="strip" unavailableLabel="—" label={copy('history.totalDistance')} value={drives.distance.value} unit="km" icon="metricDistanceSummary" />
            <MetricValue presentation="strip" unavailableLabel="—" label={copy('history.totalTime')} value={drives.duration.value} unit="分钟" icon="metricTime" />
            <MetricValue presentation="strip" unavailableLabel="—" label={copy('history.speed')} value={speeds.length ? Math.max(...speeds) : null} unit="km/h" icon="metricSpeed" />
          </>
        ) : (
          <>
            <MetricValue presentation="strip" unavailableLabel="—" label="充电次数" value={rows.length} unit="次" icon="metricChargeCount" digits={0} />
            <MetricValue presentation="strip" unavailableLabel="—" label="能量" value={battery?.value != null && battery.value > 999 ? battery.value / 1000 : battery?.value} unit={battery?.value != null && battery.value > 999 ? 'MWh' : '度'} icon="metricChargeEnergy" digits={1} ariaLabel={`充电量 ${battery?.value != null ? String(Number(battery.value.toFixed(2))) : '暂无数据'}${battery?.value != null ? ' kWh' : ''}`} />
            <MetricValue presentation="strip" unavailableLabel="—" label={copy('history.cost')} value={hasEstimateInTotal ? `≈${cost.value!.toFixed(2)}` : cost.value} unit={currencySymbol} icon="metricCost" ariaLabel={`费用 ${cost.value != null ? `${hasEstimateInTotal ? '≈' : ''}${cost.value.toFixed(2)}` : '暂无数据'}${cost.value != null ? ` ${currency}` : ''}`} />
            <MetricValue presentation="strip" unavailableLabel="—" label="单次均价" value={cost.value != null && cost.known > 0 ? hasEstimateInTotal ? `≈${(cost.value / cost.known).toFixed(2)}` : cost.value / cost.known : null} unit={currencySymbol} icon="metricAvgCost" ariaLabel={`单次均价 ${cost.value != null && cost.known > 0 ? `${hasEstimateInTotal ? '≈' : ''}${(cost.value / cost.known).toFixed(2)}` : '暂无数据'}${cost.value != null && cost.known > 0 ? ` ${currency}` : ''}`} />
          </>
        )}
      </View>
      {kind === 'charges' && (() => {
        const paired = charges.filter(row => {
          const code = row.currencyCode ?? row.currency
          return chargeCost(row) != null && typeof code === 'string' && /^[A-Z]{3}$/.test(code) &&
            (chargeEnergy(row) ?? 0) > 0
        })
        const pairedCurrencies = [...new Set(paired.map(row => (row.currencyCode ?? row.currency)!))]
        const pairedEnergy = paired.reduce((sum, row) => sum + chargeEnergy(row)!, 0)
        const pairedCost = paired.reduce((sum, row) => sum + chargeCost(row)!, 0)
        const avgPricePerKwh = pairedCurrencies.length === 1 && pairedEnergy > 0.05 ? pairedCost / pairedEnergy : null
        const pairedCurrency = pairedCurrencies[0]
        const pairedSymbol = pairedCurrency === 'CNY' ? '¥' : pairedCurrency === 'EUR' ? '€' : pairedCurrency === 'USD' ? '$' : pairedCurrency === 'GBP' ? '£' : pairedCurrency
        const pairedEstimate = paired.some(row => (row as Partial<CostedCharge>).costProvenance === 'estimate')
        const avgEnergyPerCharge = battery?.value != null && battery.known > 0
          ? battery.value / battery.known
          : null
        if (avgPricePerKwh == null && avgEnergyPerCharge == null) return null
        return <View className="history-summary-averages">
          {avgPricePerKwh != null ? <View className="history-summary-avg"><VisualIcon name="metricCost" /><Text>{`平均电价: ${pairedEstimate ? '≈' : ''}${pairedSymbol}${avgPricePerKwh.toFixed(2)} / 度`}</Text></View> : null}
          {avgEnergyPerCharge != null ? <View className="history-summary-avg"><VisualIcon name="metricTime" /><Text>{`单次平均: ${avgEnergyPerCharge.toFixed(1)} 度 / 次`}</Text></View> : null}
        </View>
      })()}
      {footerAction}
    </View>
  )
}
