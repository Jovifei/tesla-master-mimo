import { Button, Text, View } from '@tarojs/components'
import Taro from '@tarojs/taro'
import { getAppNavGeometry } from '../services/nav_geometry'

type Props = {
  title: string
  subtitle?: string | null
}

function stackLength(): number | null {
  try {
    const runtime = typeof globalThis === 'object' ? globalThis as { getCurrentPages?: () => unknown[] } : null
    const pages = typeof runtime?.getCurrentPages === 'function' ? runtime.getCurrentPages()
      : typeof Taro.getCurrentPages === 'function' ? Taro.getCurrentPages() : null
    return Array.isArray(pages) ? pages.length : null
  } catch { return null }
}

function enteredFromApp(): boolean {
  try {
    const scene = Taro.getEnterOptionsSync?.()?.scene
    return scene === 1069 || scene === 1036
  } catch { return false }
}

export default function SubpageHeader({ title, subtitle }: Props) {
  const nav = getAppNavGeometry()
  const returnToApp = stackLength() === 1 && enteredFromApp()
  const goBack = async () => {
    try {
      if (stackLength() === 1) await Taro.switchTab({ url: '/pages/me/index' })
      else await Taro.navigateBack({ delta: 1 })
    } catch { /* Keep the current page if the platform cannot navigate back. */ }
  }

  return <View
    className="subpage-header"
    style={{ paddingTop: `${nav.navBarTop}px`, paddingRight: `${nav.capsuleRightPadding}px`, minHeight: `${nav.headerTotalHeight}px` }}
  >
    {returnToApp
      ? <Button className="subpage-back" ariaLabel="返回原 App" openType="launchApp"
        onError={() => { void Taro.showToast?.({ title: '暂时无法返回原 App', icon: 'none' }) }}>‹</Button>
      : <Button className="subpage-back" ariaLabel="返回" onClick={() => { void goBack() }}>‹</Button>}
    <View className="subpage-heading">
      <Text className="subpage-title">{title}</Text>
      {subtitle ? <Text className="subpage-subtitle">{subtitle}</Text> : null}
    </View>
  </View>
}
