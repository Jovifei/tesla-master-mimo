import { Button, Text, View } from '@tarojs/components'
import { useState } from 'react'
import Taro from '@tarojs/taro'
import { diagnosticSteps, type DiagnosticInput } from '../domain/diagnostic'
import { readinessViewFor, toReadinessView } from '../domain/readiness'
import { sourceLabel } from '../domain/data_labels'
import type { ReadinessItem, TelemetryPairing } from '../services/types'
import VisualIcon, { type VisualIconName } from './VisualIcon'

const sections: Record<string, { label: string; icon: VisualIconName }> = {
  live_status: { label: '实时车辆状态', icon: 'vehicle' }, location: { label: '位置报告', icon: 'route' },
  tpms: { label: '实时胎压状态', icon: 'speed' }, drives: { label: '行程历史', icon: 'route' },
  charges: { label: '充电历史', icon: 'energy' }, battery_health: { label: '电池健康', icon: 'battery' },
}
function reportTime(value: string | null): string {
  return value && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)) ? value : '未提供'
}

type Props = {
  items?: ReadinessItem[]
  pairing?: TelemetryPairing | null
  sessionReady?: boolean
  diagnostics?: Omit<DiagnosticInput, 'items' | 'pairing' | 'sessionReady'>
  requestFailures?: Partial<Record<'status' | 'readiness' | 'pairing', string>>
}

export default function ReadinessChecklist({ items = [], pairing, sessionReady = false, diagnostics, requestFailures = {} }: Props) {
  const [expanded, setExpanded] = useState<string | null>(null)
  const [showSetup, setShowSetup] = useState(false), [showItems, setShowItems] = useState(false)
  const steps = diagnosticSteps({ ...diagnostics, items, pairing, sessionReady })
  const readyCount = steps.filter(step => step.state === 'PASS' && step.freshness !== 'stale_or_skewed').length
  const waitingCount = steps.filter(step => step.state === 'WAITING').length
  const pendingCount = steps.length - readyCount - waitingCount
  const icons: VisualIconName[] = ['account', 'vehicle', 'cloud', 'shield', 'clock', 'chart']
  const readiness = readinessViewFor(items, 'telemetry')
  const pairingLabel = pairing?.status === 'available' ? '服务端报告就绪' : pairing?.status === 'pairing_required' ? '需要确认' : '待服务端确认'
  return (
    <View className="card readiness-compact">
      <View className="visual-heading"><VisualIcon name="cloud" /><Text className="section-title">数据状态</Text>
        {Object.keys(requestFailures).length ? <Button className="readiness-toggle" ariaLabel="查看请求失败详情" onClick={() => {
          const labels = { status: '车辆状态', readiness: '数据能力', pairing: '配对状态' }
          void Taro.showModal({ title: '读取失败详情', content: (Object.keys(requestFailures) as (keyof typeof labels)[])
            .map(key => `${labels[key]}：${requestFailures[key]}`).join('\n'), showCancel: false })
        }}>!</Button> : null}
      </View>
      <Text className="muted">只读诊断：各项证据独立，点开条目查看原因；未核验不等于故障，也不代表没有记录。</Text>
      <View className="readiness-summary">
        <Text className="readiness-summary-pill ready">{readyCount} 项已有证据</Text>
        {waitingCount ? <Text className="readiness-summary-pill">{waitingCount} 项等待车辆</Text> : null}
        {pendingCount ? <Text className="readiness-summary-pill">{pendingCount} 项待核对</Text> : null}
      </View>
      {steps.map((step, index) => <View className="readiness-item" key={step.key}>
        <Button className="readiness-toggle" ariaLabel={`${expanded === step.key ? '收起' : '展开'} ${step.label}`} onClick={() => setExpanded(expanded === step.key ? null : step.key)}>
          <View className="visual-heading"><VisualIcon name={icons[index]} /><Text className="status-label">{step.label}</Text></View>
          <Text className={`state-pill ${step.state === 'PASS' && step.freshness !== 'stale_or_skewed' ? 'state-pill-ready' : ''}`}>{step.freshness === 'stale_or_skewed' ? '旧报告' : step.state === 'PASS' ? '已有证据' : step.state === 'WAITING' ? '等待车辆' : step.state === 'WARNING' ? '待核对' : '尚未核验'} {expanded === step.key ? '−' : '+'}</Text>
        </Button>
        <Text className="muted">{step.summary}</Text>
        {expanded === step.key ? <View className="readiness-detail">
          <Text className="metric-source">来源：{step.source}</Text>
          <Text className="metric-source">证据时间：{reportTime(step.time)}</Text>
          <Text className="metric-source">建议：{step.action}</Text><Text className="muted">{step.detail}</Text>
        </View> : null}
      </View>)}
      <Button className="readiness-toggle" onClick={() => setShowSetup(!showSetup)} ariaLabel="连接与授权详情">连接与授权详情 {showSetup ? '−' : '+'}</Button>
      <View className={`readiness-setup-details${showSetup ? '' : ' is-panel-hidden'}`}>
      <Text className="muted">胎压为有界本机前台观测历史；行程与充电提示仅在前台。订阅通知尚未接入（UNSUPPORTED）。</Text>
      <View className="status">
        <View className="visual-heading"><VisualIcon name="account" /><Text className="status-label">微信会话</Text></View>
        <Text className="status-value">{sessionReady ? '本机会话可用' : '需要特斯拉账号登录'}</Text>
      </View>
      <View className="status">
        <View className="visual-heading"><VisualIcon name="cloud" /><Text className="status-label">持续采集配置</Text></View>
        <Text className="status-value">{pairing?.config_synced == null ? '尚未确认' : pairing.config_synced ? '服务端已配置' : '尚未配置'}</Text>
      </View>
      <View className="status">
        <View className="visual-heading"><VisualIcon name="shield" /><Text className="status-label">Tesla 授权与车辆钥匙</Text></View>
        <Text className="status-value">{pairingLabel}</Text>
      </View>
      <View className="status">
        <View className="visual-heading"><VisualIcon name="cloud" /><Text className="status-label">Fleet Telemetry</Text></View>
        <Text className="status-value">{readiness.label}</Text>
      </View>
      <Text className="muted">{readiness.detail}</Text>
      {readiness.source ? <Text className="muted">来源：{sourceLabel(readiness.source)}</Text> : null}
      {readiness.lastObservedAt ? <Text className="muted">最近观测：{reportTime(readiness.lastObservedAt)}</Text> : null}
      </View>
      <Button className="readiness-toggle" onClick={() => setShowItems(!showItems)} ariaLabel="服务端能力报告">服务端能力报告 {showItems ? '−' : '+'}</Button>
      <View className={`readiness-capability-details${showItems ? '' : ' is-panel-hidden'}`}>
      {items.length ? <Text className="readiness-count">服务端返回 {items.length} 项 · 数据可用 {items.filter(item => toReadinessView(item.status).ready).length} 项</Text> : null}
      {items.filter(item => item.key !== 'telemetry').map((item, index) => {
        const state = toReadinessView(item.status, item)
        const section = sections[item.key] ?? { label: '其他数据状态', icon: 'cloud' as const }
        return <View className="readiness-item" key={`${item.key}-${index}`}>
          <View className="status"><View className="visual-heading"><VisualIcon name={section.icon} /><Text className="status-label">{section.label}</Text></View><Text className={`state-pill ${state.ready ? 'state-pill-ready' : ''}`}>{state.label}</Text></View>
          <Text className="muted">{state.detail}</Text>
          <Text className="metric-source">来源：{sourceLabel(state.source)}</Text>
          <Text className="metric-source">报告时间：{reportTime(state.lastObservedAt)}</Text>
          {item.key === 'tpms' ? <Text className="muted">此项仅反映服务端实时状态；本机逐轮历史的独立时间与保存范围请查看胎压卡片。</Text> : null}
        </View>
      })}
      {!items.length ? <Text className="muted">本次尚未返回独立能力报告；不能据此判断授权失败。</Text> : null}
      </View>
    </View>
  )
}
