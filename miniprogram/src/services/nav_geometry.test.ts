import { describe, expect, it, vi } from 'vitest'
import Taro from '@tarojs/taro'
import { getAppNavGeometry } from './nav_geometry'

vi.mock('@tarojs/taro', () => ({
  default: {
    getMenuButtonBoundingClientRect: vi.fn(),
    getSystemInfoSync: vi.fn()
  }
}))

describe('getAppNavGeometry', () => {
  it('computes exact navigation bar geometry from WeChat capsule metrics', () => {
    vi.mocked(Taro.getMenuButtonBoundingClientRect).mockReturnValue({
      top: 48,
      bottom: 80,
      left: 288,
      right: 368,
      width: 80,
      height: 32
    } as any)
    vi.mocked(Taro.getSystemInfoSync).mockReturnValue({
      statusBarHeight: 44,
      windowWidth: 375
    } as any)

    const geo = getAppNavGeometry()
    expect(geo.statusBarHeight).toBe(44)
    expect(geo.navBarTop).toBe(48)
    expect(geo.navBarHeight).toBe(32)
    expect(geo.headerTotalHeight).toBe(88) // max(80 + 4, 48 + 32 + 8, 88)
    expect(geo.capsuleRightPadding).toBe(375 - 288 + 12) // 99
  })

  it('safely falls back when getMenuButtonBoundingClientRect is absent or invalid', () => {
    vi.mocked(Taro.getMenuButtonBoundingClientRect).mockReturnValue(undefined as any)
    vi.mocked(Taro.getSystemInfoSync).mockReturnValue({
      statusBarHeight: 30,
      windowWidth: 390
    } as any)

    const geo = getAppNavGeometry()
    expect(geo.statusBarHeight).toBe(30)
    expect(geo.navBarTop).toBe(44) // Math.max(30 + 6, 44) = 44
    expect(geo.headerTotalHeight).toBe(88) // Math.max(30 + 48, 44 + 36 + 8, 88) = 88
    expect(geo.capsuleRightPadding).toBe(100)
  })

  it('aligns a valid compact-screen capsule without a 44 px offset', () => {
    vi.mocked(Taro.getMenuButtonBoundingClientRect).mockReturnValue({
      top: 28, bottom: 60, left: 229, right: 311, width: 82, height: 32,
    })
    vi.mocked(Taro.getSystemInfoSync).mockReturnValue({ statusBarHeight: 20, windowWidth: 320 } as any)
    expect(getAppNavGeometry()).toMatchObject({ navBarTop: 28, navBarHeight: 32, headerTotalHeight: 68, capsuleRightPadding: 103 })
  })

  it('rejects a capsule overlapping the safe status bar', () => {
    vi.mocked(Taro.getMenuButtonBoundingClientRect).mockReturnValue({
      top: 12, bottom: 44, left: 280, right: 360, width: 80, height: 32,
    })
    vi.mocked(Taro.getSystemInfoSync).mockReturnValue({ statusBarHeight: 24, windowWidth: 375 } as any)
    expect(getAppNavGeometry()).toMatchObject({ navBarTop: 44, headerTotalHeight: 88 })
  })

  it('safely handles complete exception / empty host gracefully', () => {
    vi.mocked(Taro.getMenuButtonBoundingClientRect).mockImplementation(() => { throw new Error('not supported') })
    vi.mocked(Taro.getSystemInfoSync).mockImplementation(() => { throw new Error('not supported') })

    const geo = getAppNavGeometry()
    expect(geo.statusBarHeight).toBe(24)
    expect(geo.navBarTop).toBe(44)
    expect(geo.navBarHeight).toBe(36)
    expect(geo.headerTotalHeight).toBe(88)
    expect(geo.capsuleRightPadding).toBe(100)
  })
})
