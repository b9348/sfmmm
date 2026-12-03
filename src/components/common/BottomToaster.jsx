import { useEffect, useState } from 'react'
import { BOTTOM_TOASTER_EVENT } from './bottomToast'

/**
 * 全局底部操作结果提示的宿主。
 *
 * 不依赖 Fluent Toaster：FluentProvider 的 targetDocument / 自定义 toasterId
 * 在 Tauri WebView2 下曾经出现「dispatchToast 后无任何 toast」的问题，而下载完成、
 * MDM 提示这类结果必须稳定可见。这里用窗口事件 + 固定定位渲染，页面组件卸载后
 * 仍由 App 根节点的 host 持有，不会被路由卸载带走。
 */
const SURFACE = {
  minWidth: 300,
  maxWidth: 520,
  padding: '12px 16px',
  borderRadius: 8,
  background: '#ffffff',
  border: '1px solid #d6d6d6',
  boxShadow: '0 8px 28px rgba(0, 0, 0, 0.22)',
  pointerEvents: 'auto',
}

const INTENT_COLORS = {
  success: '#107c10',
  error: '#c42b1c',
  warning: '#986f0b',
  info: '#0f6cbd',
}

export function BottomToaster() {
  const [toasts, setToasts] = useState([])

  useEffect(() => {
    const timers = new Map()
    const onToast = (event) => {
      const item = event.detail
      setToasts((prev) => [...prev, item])
      const timer = setTimeout(() => {
        setToasts((prev) => prev.filter((toast) => toast.id !== item.id))
        timers.delete(item.id)
      }, item.timeout || 4000)
      timers.set(item.id, timer)
    }
    window.addEventListener(BOTTOM_TOASTER_EVENT, onToast)
    return () => {
      window.removeEventListener(BOTTOM_TOASTER_EVENT, onToast)
      for (const timer of timers.values()) clearTimeout(timer)
    }
  }, [])

  if (toasts.length === 0) return null

  return (
    <div
      style={{
        position: 'fixed',
        left: '50%',
        bottom: 20,
        transform: 'translateX(-50%)',
        zIndex: 2147483000,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        alignItems: 'stretch',
        pointerEvents: 'none',
      }}
      aria-live="polite"
    >
      {toasts.map((toast) => (
        <div key={toast.id} style={SURFACE}>
          {toast.title ? (
            <div style={{ fontWeight: 600, fontSize: 14, color: INTENT_COLORS[toast.intent] || INTENT_COLORS.info }}>
              {toast.title}
            </div>
          ) : null}
          {toast.body ? (
            <div
              style={{
                marginTop: toast.title ? 4 : 0,
                fontSize: 13,
                lineHeight: 1.5,
                color: '#424242',
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
              }}
            >
              {toast.body}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  )
}
