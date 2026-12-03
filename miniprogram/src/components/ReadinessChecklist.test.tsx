import React from 'react'
import renderer, { act } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
vi.mock('@tarojs/components', () => ({ Text: 'text', View: 'view', Image: 'image', Button: 'button' }))
vi.mock('@tarojs/taro', () => ({ default: { showModal: vi.fn() } }))
import ReadinessChecklist from './ReadinessChecklist'
it('renders six independent evidence steps with read-only collapsible details and explicit unsupported capabilities', () => {
  const tree = renderer.create(<ReadinessChecklist />)
  const visible = () => JSON.stringify(tree.toJSON())
  expect(visible()).toContain('尚未核验')
  expect(visible()).toContain('6 · 展示与通知')
  expect(visible()).toContain('UNSUPPORTED')
  expect(visible()).not.toContain('Android 通知权限')
  const detail = tree.root.findByProps({ ariaLabel: '展开 6 · 展示与通知' })
  act(() => detail.props.onClick())
  expect(visible()).toContain('Android 通知权限')
  act(() => detail.props.onClick())
  expect(visible()).not.toContain('Android 通知权限')
  tree.unmount()
})
it('keeps server configuration distinct from vehicle-key confirmation and local session evidence', () => {
  const tree = renderer.create(<ReadinessChecklist sessionReady pairing={{ status: 'pairing_required', virtual_key_url: null, config_synced: true, updated_at: null, error_class: null }} />)
  const text = JSON.stringify(tree.toJSON())
  expect(text).toContain('需要确认'); expect(text).toContain('服务端已配置')
  expect(text).toContain('本机会话可用'); expect(text).not.toContain('已由服务端确认')
  tree.unmount()
})
it('shows actual readiness rows without confusing live TPMS with stored history or granting a missing capability', () => {
  const tree = renderer.create(<ReadinessChecklist items={[
    { key: 'tpms', status: 'available', message: null, action: null, source: 'fleet_native' },
    { key: 'drives', status: 'collecting', message: null, action: null },
    { key: 'charges', status: 'SERVER_PRIVATE_DETAIL', message: null, action: null },
  ]} />)
  const text = tree.root.findAllByType('text').map(node => node.children.join('')).join(' ')
  expect(text).toContain('实时胎压状态')
  expect(text).toContain('胎压为有界本机前台观测历史')
  expect(text).toContain('正在采集')
  expect(text).toContain('状态未知')
  expect(text).not.toContain('SERVER_PRIVATE_DETAIL')
  expect(text).not.toContain('100%')
  tree.unmount()
})

it('keeps setup and capability details collapsed until requested instead of presenting a long unknown checklist', () => {
  const tree = renderer.create(<ReadinessChecklist />)
  const panel = (name: string) => tree.root.find(node => typeof node.props.className === 'string' && node.props.className.split(' ').includes(name))
  expect(panel('readiness-setup-details').props.className).toContain('is-panel-hidden')
  expect(panel('readiness-capability-details').props.className).toContain('is-panel-hidden')
  act(() => tree.root.findByProps({ ariaLabel: '连接与授权详情' }).props.onClick())
  expect(panel('readiness-setup-details').props.className).not.toContain('is-panel-hidden')
  act(() => tree.root.findByProps({ ariaLabel: '服务端能力报告' }).props.onClick())
  expect(panel('readiness-capability-details').props.className).not.toContain('is-panel-hidden')
  tree.unmount()
})
