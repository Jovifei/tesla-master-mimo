import { Image, View } from '@tarojs/components'
import light0 from './icons/outline/light/circle-user-round.png'
import dark0 from './icons/outline/dark/circle-user-round.png'
import light1 from './icons/outline/light/battery.png'
import dark1 from './icons/outline/dark/battery.png'
import light2 from './icons/outline/light/chart-no-axes-combined.png'
import dark2 from './icons/outline/dark/chart-no-axes-combined.png'
import light3 from './icons/outline/light/rotate-ccw-clock.png'
import dark3 from './icons/outline/dark/rotate-ccw-clock.png'
import light4 from './icons/outline/light/cloud.png'
import dark4 from './icons/outline/dark/cloud.png'
import light5 from './icons/outline/light/map-pinned.png'
import dark5 from './icons/outline/dark/map-pinned.png'
import light6 from './icons/outline/light/info.png'
import dark6 from './icons/outline/dark/info.png'
import light7 from './icons/outline/light/zap.png'
import dark7 from './icons/outline/dark/zap.png'
import light8 from './icons/outline/light/map.png'
import dark8 from './icons/outline/dark/map.png'
import light9 from './icons/outline/light/circle-dollar-sign.png'
import dark9 from './icons/outline/dark/circle-dollar-sign.png'
import light10 from './icons/outline/light/route.png'
import dark10 from './icons/outline/dark/route.png'
import light11 from './icons/outline/light/settings.png'
import dark11 from './icons/outline/dark/settings.png'
import light12 from './icons/outline/light/shield-check.png'
import dark12 from './icons/outline/dark/shield-check.png'
import light13 from './icons/outline/light/gauge.png'
import dark13 from './icons/outline/dark/gauge.png'
import light14 from './icons/outline/light/chart-no-axes-column.png'
import dark14 from './icons/outline/dark/chart-no-axes-column.png'
import light15 from './icons/outline/light/refresh-cw.png'
import dark15 from './icons/outline/dark/refresh-cw.png'
import light16 from './icons/outline/light/car-front.png'
import dark16 from './icons/outline/dark/car-front.png'
import light17 from './icons/outline/light/clock-3.png'
import dark17 from './icons/outline/dark/clock-3.png'
import light18 from './icons/outline/light/navigation.png'
import dark18 from './icons/outline/dark/navigation.png'
import light19 from './icons/outline/light/plug-zap.png'
import dark19 from './icons/outline/dark/plug-zap.png'
import light20 from './icons/outline/light/battery-charging.png'
import dark20 from './icons/outline/dark/battery-charging.png'
import light21 from './icons/outline/light/badge-dollar-sign.png'
import dark21 from './icons/outline/dark/badge-dollar-sign.png'

// Lucide outline icons, 24-unit grid and 2-unit stroke; ISC license in icons/outline/LICENSE.
const icons = {
  account: [light0, dark0],
  battery: [light1, dark1],
  chart: [light2, dark2],
  clock: [light3, dark3],
  cloud: [light4, dark4],
  distance: [light5, dark5],
  empty: [light6, dark6],
  energy: [light7, dark7],
  info: [light6, dark6],
  map: [light8, dark8],
  money: [light9, dark9],
  route: [light10, dark10],
  settings: [light11, dark11],
  shield: [light12, dark12],
  speed: [light13, dark13],
  timeline: [light14, dark14],
  update: [light15, dark15],
  vehicle: [light16, dark16],
  metricEnergy: [light7, dark7],
  metricDistance: [light18, dark18],
  metricTime: [light17, dark17],
  metricSpeed: [light13, dark13],
  metricCount: [light14, dark14],
  metricDistanceSummary: [light18, dark18],
  metricChargeCount: [light19, dark19],
  metricChargeEnergy: [light20, dark20],
  metricCost: [light9, dark9],
  metricAvgCost: [light21, dark21],
  chargeDc: [light7, dark7],
} as const
export type VisualIconName = keyof typeof icons

/** The visible color follows the native theme without installing per-icon listeners. */
export default function VisualIcon({ name }: { name: VisualIconName }) {
  const metric = name.startsWith('metric')
  const [light, dark] = icons[name]
  return <View className={`visual-icon visual-icon-${name}${metric ? ' visual-icon-metric' : ''}`}>
    <Image className="visual-outline-asset visual-outline-light" src={light} mode="aspectFit" aria-hidden="true" style={{ width: '100%', height: '100%' }} />
    <Image className="visual-outline-asset visual-outline-dark" src={dark} mode="aspectFit" aria-hidden="true" style={{ width: '100%', height: '100%' }} />
  </View>
}
