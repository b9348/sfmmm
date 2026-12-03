/**
 * 全局底部 toast 的派发入口。
 *
 * 不放在 BottomToaster.jsx 里，避免 React Fast Refresh 因为组件文件同时导出
 * 普通函数而报错；宿主组件与调用方都从这里引用同一个事件名。
 */
export const BOTTOM_TOASTER_EVENT = 'sfmmm:bottom-toast'

// 兼容旧调用点：不再使用 Fluent 自定义 toasterId。
export const BOTTOM_TOASTER_ID = undefined

let seq = 0
let lastToast = { key: '', at: 0 }

export function showBottomToast({ title, body, intent = 'info', timeout = 4000 }) {
  // 同一个结果可能被详情页和全局下载中心各派发一次（两条任务、同一文件）；
  // 800ms 内完全相同的内容只保留一条，避免视觉上叠两个。
  const key = `${title || ''}|${body || ''}`
  const now = Date.now()
  if (key === lastToast.key && now - lastToast.at < 800) return
  lastToast = { key, at: now }
  window.dispatchEvent(new CustomEvent(BOTTOM_TOASTER_EVENT, {
    detail: { id: ++seq, title, body, intent, timeout },
  }))
}
