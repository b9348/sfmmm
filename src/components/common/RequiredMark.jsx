import { tokens } from '@fluentui/react-components'

// 表单必填标记：红色加粗星号，跟在字段标签文字后
export function RequiredMark() {
  return (
    <span style={{ color: tokens.colorPaletteRedForeground1, fontWeight: 700, marginLeft: '2px' }}>
      *
    </span>
  )
}