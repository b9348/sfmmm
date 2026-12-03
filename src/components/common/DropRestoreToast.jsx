import { useEffect } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { showBottomToast } from './bottomToast'
import { useTranslation } from 'react-i18next'

/**
 * 全局拖放还原：把图种（.jpg/.jfif 外层）拖进窗口，Rust 解密并把普通 ZIP
 * 写回源文件所在目录。只监听一次，页面切换不会重复注册。
 */
export function DropRestoreToast() {
  const { t } = useTranslation()

  useEffect(() => {
    let unlisten = null
    let cancelled = false
    const win = getCurrentWebviewWindow()
    win.onDragDropEvent((event) => {
      if (event.payload.type !== 'drop' || !event.payload.paths?.length) return
      invoke('db_restore_polyglot_drop', { paths: event.payload.paths })
        .then((res) => {
          const items = res?.data?.items || []
          const errors = res?.data?.errors || []
          // 普通文件/普通 ZIP 被误拖进来时不算“还原失败”，静默忽略；
          // 只有真正尝试还原图种（密码错、包损坏等）才弹错误 toast。
          const ignoredDrop = errors.length > 0 && errors.every((e) =>
            /普通 ZIP|普通 7z|不是可识别的图种容器|不是文件/.test(String(e)),
          )
          if (items.length) {
            showBottomToast({
              title: t('dropRestore.successTitle'),
              body: [
                items.map((item) => item.output).join('\n'),
                errors.length ? errors.join('\n') : '',
              ].filter(Boolean).join('\n'),
              intent: 'success',
              timeout: 8000,
            })
          } else if (errors.length && !ignoredDrop) {
            showBottomToast({
              title: t('dropRestore.failedTitle'),
              body: errors.join('\n'),
              intent: 'error',
              timeout: 8000,
            })
          }
        })
        .catch((e) => {
          showBottomToast({
            title: t('dropRestore.failedTitle'),
            body: String(e?.message || e),
            intent: 'error',
            timeout: 8000,
          })
        })
    }).then((fn) => {
      if (cancelled) fn()
      else unlisten = fn
    }).catch((e) => console.warn('[DropRestore] 注册拖放监听失败:', e))
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [t])

  return null
}
