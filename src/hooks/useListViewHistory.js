import { useCallback, useEffect, useRef } from 'react'
import { useDetailNav } from './useNavBrowsing'
import { canGoBack } from '../utils/navHistory'
import { createListViewStack } from '../utils/listViewStack'

/**
 * 列表页内部的翻页 / 筛选历史（模组列表页、讨论区列表页共用）。
 *
 * 鼠标侧键 / Android 返回键先走页面栈（其它顶层页面、跨页来源等）；
 * 页面栈没有可返回的页面时，才回退到本页浏览过的列表状态。
 * 前进时优先走列表内历史，走完后再交给页面栈（例如重新打开刚返回的详情），
 * 这样「列表页 → 详情 → 返回列表 → 再后退 → 再前进」仍按浏览顺序前进。
 *
 * @param {{
 *   active?: boolean,
 *   getCurrent: () => object,
 *   restore: (snapshot: object) => void,
 * }} options
 * @returns {(next: object) => void} record：列表切到新状态时调用
 */
export function useListViewHistory({ active = true, getCurrent, restore }) {
  const stackRef = useRef(null)
  if (stackRef.current == null) stackRef.current = createListViewStack()
  const getCurrentRef = useRef(getCurrent)
  const restoreRef = useRef(restore)
  const wasActiveRef = useRef(active)
  useEffect(() => {
    getCurrentRef.current = getCurrent
    restoreRef.current = restore
  })
  // 列表页离开激活态（打开详情、切到别的子页等）视为一次分支：
  // 丢弃列表内的前进记录，避免返回列表后「前进」抢在页面栈的详情之前
  useEffect(() => {
    if (wasActiveRef.current && !active) stackRef.current.truncateForward()
    wasActiveRef.current = active
  }, [active])

  const record = useCallback((next) => {
    stackRef.current.record(getCurrentRef.current?.(), next)
  }, [])

  useDetailNav({
    active,
    onBack: () => {
      // 页面栈里有可返回的页面时按页面栈返回，列表翻页历史只做兜底
      if (canGoBack()) return false
      const snapshot = stackRef.current.back()
      if (!snapshot) return false
      restoreRef.current(snapshot)
      return true
    },
    onForward: () => {
      const snapshot = stackRef.current.forward()
      if (snapshot) {
        restoreRef.current(snapshot)
        return true
      }
      // 列表内没有更后的页面了，放行给页面栈（重新打开刚才返回的详情）
      return false
    },
  })

  return record
}