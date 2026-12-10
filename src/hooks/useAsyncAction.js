/**
 * 用户操作型异步任务的统一封装。
 *
 * 页面里不再写 try/catch/finally + setBusy 三件套：
 *   const [pending, run] = useAsyncAction(async (arg) => { ... await ... })
 *
 * - 自动维护 pending（同一任务重复触发直接忽略）
 * - 失败自动交给 services/appError 的唯一错误出口（toast + 日志）
 * - 需要「失败也要收尾」的弹窗等场景用 onError 回调
 *
 * 这里不再自己写 try：异常处理只有 appError.runTask 一处。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { runTask } from '../services/appError'

export function useAsyncAction(task, { errorTitle, onError, silent = false } = {}) {
  const [pending, setPending] = useState(false)
  const pendingRef = useRef(false)
  // 渲染期不写 ref：提交后同步最新闭包，run 保持稳定引用，事件绑定不会因每次渲染换函数
  const taskRef = useRef(task)
  const titleRef = useRef(errorTitle)
  const onErrorRef = useRef(onError)
  const silentRef = useRef(silent)
  useEffect(() => { taskRef.current = task }, [task])
  useEffect(() => { titleRef.current = errorTitle }, [errorTitle])
  useEffect(() => { onErrorRef.current = onError }, [onError])
  useEffect(() => { silentRef.current = silent }, [silent])

  const run = useCallback((...args) => {
    if (pendingRef.current) return Promise.resolve(undefined)
    pendingRef.current = true
    setPending(true)
    return runTask(() => taskRef.current(...args), {
      errorTitle: titleRef.current,
      // silent：失败由 onError 自己决定怎么提示（例如还原冲突要弹确认框而不是报错）
      silent: silentRef.current,
      // 把调用参数一并交给 onError：需要按入参收尾（如复位某一行）的处理不必再建 ref
      onError: (e) => onErrorRef.current?.(e, ...args),
    }).finally(() => {
      pendingRef.current = false
      setPending(false)
    })
  }, [])

  return [pending, run]
}
