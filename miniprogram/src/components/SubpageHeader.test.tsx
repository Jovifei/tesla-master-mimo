import React from 'react'
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'

const platform = vi.hoisted(() => ({
  pages: [{}] as object[],
  scene: 1011,
  back: vi.fn().mockResolvedValue({}),
  switchTab: vi.fn().mockResolvedValue({}),
  exit: vi.fn().mockResolvedValue({}),
  toast: vi.fn().mockResolvedValue({}),
}))

vi.mock('@tarojs/components', () => ({ Button: 'button', Text: 'text', View: 'view' }))
vi.mock('@tarojs/taro', () => ({ default: {
  getCurrentPages: () => platform.pages,
  getEnterOptionsSync: () => ({ scene: platform.scene }),
  navigateBack: platform.back,
  switchTab: platform.switchTab,
  exitMiniProgram: platform.exit,
  showToast: platform.toast,
} }))
vi.mock('../services/nav_geometry', () => ({
  getAppNavGeometry: () => ({ navBarTop: 48, capsuleRightPadding: 99, headerTotalHeight: 88 }),
}))

import SubpageHeader from './SubpageHeader'

it('uses the More tab for a single QR landing without an original App', async () => {
  platform.pages = [{}]
  platform.scene = 1011
  platform.back.mockClear()
  platform.switchTab.mockClear()
  platform.exit.mockClear()
  let tree!: ReactTestRenderer
  await act(async () => {
    tree = TestRenderer.create(<SubpageHeader title="里程统计" subtitle="所选车辆" />)
  })
  expect(JSON.stringify(tree.toJSON())).toContain('里程统计')
  expect(JSON.stringify(tree.toJSON())).toContain('所选车辆')
  await act(async () => { await tree.root.findByType('button' as React.ElementType).props.onClick() })
  expect(platform.exit).not.toHaveBeenCalled()
  expect(platform.switchTab).toHaveBeenCalledWith({ url: '/pages/me/index' })
  expect(platform.back).not.toHaveBeenCalled()
  await act(async () => tree.unmount())
})

it('offers the native return to the originating App only for an App entry', async () => {
  platform.pages = [{}]
  platform.scene = 1069
  platform.switchTab.mockClear()
  platform.exit.mockClear()
  platform.toast.mockClear()
  let tree!: ReactTestRenderer
  await act(async () => { tree = TestRenderer.create(<SubpageHeader title="里程统计" />) })
  const button = tree.root.findByType('button' as React.ElementType)
  expect(button.props).toMatchObject({ openType: 'launchApp', ariaLabel: '返回原 App' })
  expect(button.props.onClick).toBeUndefined()
  await act(async () => { button.props.onError() })
  expect(platform.toast).toHaveBeenCalledWith({ title: '暂时无法返回原 App', icon: 'none' })
  expect(platform.exit).not.toHaveBeenCalled()
  expect(platform.switchTab).not.toHaveBeenCalled()
  await act(async () => tree.unmount())
})

it('uses native back when the page has navigation history', async () => {
  platform.pages = [{}, {}]
  platform.back.mockClear()
  platform.switchTab.mockClear()
  platform.exit.mockClear()
  let tree!: ReactTestRenderer
  await act(async () => {
    tree = TestRenderer.create(<SubpageHeader title="费用分析" />)
  })
  await act(async () => { await tree.root.findByType('button' as React.ElementType).props.onClick() })
  expect(platform.back).toHaveBeenCalledWith({ delta: 1 })
  expect(platform.exit).not.toHaveBeenCalled()
  expect(platform.switchTab).not.toHaveBeenCalled()
  await act(async () => tree.unmount())
})

it('uses the real runtime stack before Taro and never switches tabs after navigation failure', async () => {
  const globalPages = vi.fn(() => [{}, {}])
  vi.stubGlobal('getCurrentPages', globalPages)
  platform.pages = [{}]
  platform.back.mockReset().mockRejectedValueOnce(new Error('unavailable'))
  platform.switchTab.mockClear()
  platform.exit.mockClear()
  let tree!: ReactTestRenderer
  await act(async () => { tree = TestRenderer.create(<SubpageHeader title="工具" />) })
  await act(async () => { tree.root.findByType('button' as React.ElementType).props.onClick() })
  expect(globalPages).toHaveBeenCalled()
  expect(platform.back).toHaveBeenCalledWith({ delta: 1 })
  expect(platform.exit).not.toHaveBeenCalled()
  expect(platform.switchTab).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  platform.back.mockReset().mockResolvedValue({})
  await act(async () => tree.unmount())
})
