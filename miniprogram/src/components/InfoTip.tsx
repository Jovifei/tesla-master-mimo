import { Button } from '@tarojs/components'
import Taro from '@tarojs/taro'
import './InfoTip.scss'

export default function InfoTip({ title = '说明', content }: { title?: string; content: string | null | undefined }) {
  if (!content) return null
  return <Button className="info-tip" ariaLabel={`查看${title}说明`} onClick={event => { event.stopPropagation(); void Taro.showModal({ title, content, showCancel: false }) }}>!</Button>
}
