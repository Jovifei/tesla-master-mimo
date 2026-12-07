import Taro from '@tarojs/taro'

export interface AppNavGeometry {
  statusBarHeight: number
  navBarTop: number // observed capsule top or a safe fallback
  navBarHeight: number // height of the navbar row (capsule height or 36px)
  headerTotalHeight: number // total height from screen top to bottom of navbar header
  capsuleRightPadding: number // padding to avoid WeChat capsule collision
}

export function getAppNavGeometry(): AppNavGeometry {
  try {
    const sys = Taro.getSystemInfoSync?.()
    const statusBarHeight = typeof sys?.statusBarHeight === 'number' && Number.isFinite(sys.statusBarHeight) && sys.statusBarHeight > 0
      ? sys.statusBarHeight
      : 24
    const windowWidth = typeof sys?.windowWidth === 'number' && Number.isFinite(sys.windowWidth) && sys.windowWidth > 0
      ? sys.windowWidth
      : 375

    const menu = Taro.getMenuButtonBoundingClientRect?.()
    if (menu && Number.isFinite(menu.top) && Number.isFinite(menu.bottom) && menu.top >= statusBarHeight && menu.bottom > menu.top) {
      const navBarTop = menu.top
      const navBarHeight = menu.bottom - menu.top
      const capsuleGap = Math.max(4, menu.top - statusBarHeight)
      const headerTotalHeight = menu.bottom + Math.max(8, capsuleGap)
      const capsuleRightPadding = Number.isFinite(menu.left) && menu.left > 0 && menu.left < windowWidth
        ? Math.min(windowWidth, windowWidth - menu.left + 12)
        : 100

      return {
        statusBarHeight,
        navBarTop,
        navBarHeight,
        headerTotalHeight,
        capsuleRightPadding
      }
    }

    if (statusBarHeight > 0) {
      const navBarTop = Math.max(statusBarHeight + 6, 44)
      const navBarHeight = 36
      const headerTotalHeight = Math.max(statusBarHeight + 48, navBarTop + navBarHeight + 8, 88)
      return {
        statusBarHeight,
        navBarTop,
        navBarHeight,
        headerTotalHeight,
        capsuleRightPadding: 100
      }
    }
  } catch {
    /* fallback for test environments or non-standard hosts */
  }

  return {
    statusBarHeight: 24,
    navBarTop: 44,
    navBarHeight: 36,
    headerTotalHeight: 88,
    capsuleRightPadding: 100
  }
}
