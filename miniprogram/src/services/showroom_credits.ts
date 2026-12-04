import Taro from '@tarojs/taro'
import { showroomCredits } from '../domain/showroom_credits'

export function showShowroomCredits(key: string): void {
  const credit = showroomCredits.find(item => item.key === key)
  if (!credit) return
  void Taro.showModal({
    title: `${credit.name} 素材署名`,
    content: `作者：${credit.author}\n许可：${credit.license}\n改动：${credit.changes}\n来源：${credit.url}\n许可链接：${credit.licenseUrl}`,
    confirmText: '复制链接',
    cancelText: '关闭',
  }).then(result => {
    if (result.confirm) void Taro.setClipboardData({ data: `来源：${credit.url}\n许可：${credit.licenseUrl}` })
  })
}
