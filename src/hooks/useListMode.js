import { useState } from 'react'
import { reportError } from '../services/appError'

// 沿用试用版偏好。本地目录和工坊分别记忆布局。
export function useListMode(scope) {
  const key = scope === 'local' ? 'sfmmm.preview.localDisplay.v1' : 'sfmmm.preview.display.v1'
  const [list, setList] = useState(() => {
    try { return localStorage.getItem(key) === 'list' } catch { return false }
  })
  return [list, (next) => {
    setList(next)
    try { localStorage.setItem(key, next ? 'list' : 'grid') }
    catch (error) { reportError(error, { silent: true }) }
  }]
}
