import { Button, Text } from '@tarojs/components'

interface HistoryRecordActionProps {
  label: string
  onOpen: () => void
  onBack?: () => void
  headerTop: number
  headerHeight: number
}

export default function HistoryRecordAction({ label, onOpen, onBack, headerTop, headerHeight }: HistoryRecordActionProps) {
  // Keep the same native button across open and close so it retains keyboard focus.
  return (
    <Button
      className={onBack ? 'history-record-back detail-back' : 'history-record-action'}
      style={onBack ? { top: `${(headerTop + headerHeight) / 2}px` } : undefined}
      ariaLabel={onBack ? '返回' : label}
      onClick={event => { event.stopPropagation(); (onBack ?? onOpen)() }}
    >
      {onBack ? '‹ 返回' : <Text className="history-record-action-label">{label}</Text>}
    </Button>
  )
}
