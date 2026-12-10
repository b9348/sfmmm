import { useState, useEffect, useCallback, useRef } from 'react'
import { getCurrentWindow, PhysicalSize, PhysicalPosition } from '@tauri-apps/api/window'
import { getConfigs, setConfig } from '../services/dbHelper'
import { bestEffort } from '../services/appError'
import { isMobileUA } from './usePlatform'

function debounce(fn, delay) {
  let timer
  return (...args) => {
    clearTimeout(timer)
    timer = setTimeout(() => fn(...args), delay)
  }
}

// 窗口几何/侧栏状态不值得因为读失败阻断启动：失败回默认值
async function readConfig(keys) {
  return (await bestEffort(getConfigs(keys), '读取界面配置')) || {}
}

async function writeConfig(key, value) {
  await bestEffort(setConfig(key, value), `写入界面配置 ${key}`)
}

export function usePersistUI() {
  // 手机端窗口由系统管理，没有需要等待的"首帧后再显示"时序：初值就是 ready
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [windowReady, setWindowReady] = useState(() => isMobileUA(navigator.userAgent))
  const appWindow = useRef(null)

  // Load sidebar state from DB on mount
  useEffect(() => {
    (async () => {
      const cfg = await readConfig(['sidebar_collapsed'])
      if (cfg.sidebar_collapsed === 'true') {
        setSidebarCollapsed(true)
      }
    })()
  }, [])

  // Toggle sidebar and persist
  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed(prev => {
      const next = !prev
      writeConfig('sidebar_collapsed', next ? 'true' : 'false')
      return next
    })
  }, [])

  // Restore window size/position on mount, then listen for changes
  useEffect(() => {
    // 手机端窗口由系统管理：没有可持久化的尺寸/位置，窗口 show 也不需要
    // （Tauri 移动端窗口 API 会拒绝调用，白屏时序兜底由系统负责）
    if (isMobileUA(navigator.userAgent)) {
      return
    }

    let unlistenResize, unlistenMove

    ;(async () => {
      // 记录上次是否最大化：maximize 需延迟到 show() 之后执行（见下方说明）
      let wasMaximized = false
      await bestEffort(async () => {
        appWindow.current = getCurrentWindow()

        const cfg = await readConfig(['window_x', 'window_y', 'window_width', 'window_height', 'window_maximized'])
        wasMaximized = cfg.window_maximized === 'true'
        const w = parseInt(cfg.window_width)
        const h = parseInt(cfg.window_height)
        if (w > 100 && h > 100) {
          await appWindow.current.setSize(new PhysicalSize(w, h))
        }
        const x = parseInt(cfg.window_x)
        const y = parseInt(cfg.window_y)
        // Ignore minimized/off-screen coordinates (Windows may report -32000 when minimized)
        if (!isNaN(x) && !isNaN(y) && x > -30000 && y > -30000) {
          await appWindow.current.setPosition(new PhysicalPosition(x, y))
        }

        // Debounced save: only write when user stops resizing/moving for 600ms
        const saveWindowState = debounce(async () => {
          const win = appWindow.current
          if (!win) return
          await bestEffort(async () => {
            const maximized = await win.isMaximized()
            const minimized = await win.isMinimized()
            writeConfig('window_maximized', maximized ? 'true' : 'false')
            // Do not save size/position while minimized to avoid invalid values
            if (!maximized && !minimized) {
              // 必须存 innerSize：setSize 设置的是内容区尺寸，而无边框窗口的 outerSize
              // 还包含 Win11 的隐形边框/阴影，存 outer 再按 inner 恢复会让窗口每次启动变大
              const size = await win.innerSize()
              if (size.width > 100 && size.height > 100) {
                writeConfig('window_width', String(size.width))
                writeConfig('window_height', String(size.height))
              }
              const pos = await win.outerPosition()
              if (pos.x > -30000 && pos.y > -30000) {
                writeConfig('window_x', String(pos.x))
                writeConfig('window_y', String(pos.y))
              }
            }
          }, '保存窗口状态')
        }, 600)

        unlistenResize = await appWindow.current.onResized(() => { saveWindowState() })
        unlistenMove = await appWindow.current.onMoved(() => { saveWindowState() })
      }, '恢复窗口几何')
      // 几何恢复完成、React 已挂载渲染，此时才显示窗口（启动时 visible:false），
      // 消除「默认尺寸白屏 → 跳变上次尺寸」的闪变；Rust 侧另有 4 秒兜底强制显示
      await bestEffort(async () => {
        await appWindow.current?.show()
        // maximize 必须在 show() 之后：Windows 上 SW_MAXIMIZE 会显示隐藏窗口，
        // 提前调用会在首帧渲染前露出白屏，破坏防闪变设计
        if (wasMaximized) await appWindow.current?.maximize()
      }, '显示主窗口')
      setWindowReady(true)
    })()

    return () => {
      // 上面的 onResized/onMoved 都已 await，拿到的是 UnlistenFn 本身而不是 Promise，
      // 直接调用即可（旧的 ?.then?.() 在函数上没有 then，实际从没解绑过监听）
      unlistenResize?.()
      unlistenMove?.()
    }
  }, [])

  return {
    sidebarCollapsed,
    toggleSidebar,
    setSidebarCollapsed,
    windowReady,
  }
}
