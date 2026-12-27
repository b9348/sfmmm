import { useEffect, useRef } from 'react'
import { canGoBack, canGoForward, goBack, goForward, restoreView } from '../utils/navHistory'
import { detectPlatform } from './usePlatform'

/**
 * 鼠标侧键导航：XButton1（button === 3）后退，XButton2（button === 4）前进。
 *
 * 页面切换本项目不写浏览器历史，所以侧键统一走 navHistory 的视图栈：
 * App 挂唯一一处监听，先把按键派发给「最上层且可见」的详情页处理器
 * （详情页要处理自己的详情栈与楼层），没人接管时再按视图栈后退/前进。
 *
 * 只有一个 window 监听，详情页用 useDetailNav 注册处理器；各页面自带的
 * useMouseBackButton 也走注册，避免多处监听同时响应导致「一次侧键退两层」。
 */

// 详情处理器：后注册的在上层（详情后于列表挂载）
const handlers = []

/**
 * 详情页/弹层注册后退/前进处理器。
 * @param {() => boolean|void} onBack 处理自己的层；返回 false 表示放行给导航历史
 * @param {() => boolean|void} onForward
 * @param {boolean} active 组件可见/弹层打开时才接管（隐藏标签、未打开的弹窗不响应）
 */
export function useDetailNav({ onBack, onForward, active = true } = {}) {
  const backRef = useRef(onBack)
  const forwardRef = useRef(onForward)
  const activeRef = useRef(active)
  const entryRef = useRef(null)

  useEffect(() => {
    backRef.current = onBack
    forwardRef.current = onForward
    activeRef.current = active
  }, [onBack, onForward, active])

  useEffect(() => {
    if (typeof onBack !== 'function' && typeof onForward !== 'function') return undefined
    const entry = {
      run: (isBack) => {
        if (!activeRef.current) return false
        const cb = isBack ? backRef.current : forwardRef.current
        if (typeof cb !== 'function') return false
        // 注册了回调就默认由它处理；只有显式返回 false 才放行给导航历史
        return cb() !== false
      },
    }
    entryRef.current = entry
    handlers.push(entry)
    return () => {
      entryRef.current = null
      const i = handlers.indexOf(entry)
      if (i >= 0) handlers.splice(i, 1)
    }
    // 处理器只在挂载/卸载时增删，回调与可见性通过 ref 取最新值
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 弹层/详情激活时挪到注册表最上面：子组件的 effect 先于父组件执行，
  // 单看挂载顺序会让页面处理器压在弹窗上；以「最近激活的层在上面」为准，
  // 保证返回键先关最上层弹窗/灯箱，再关详情页，最后才走页面栈
  useEffect(() => {
    const entry = entryRef.current
    if (!entry || !active) return
    const i = handlers.indexOf(entry)
    if (i >= 0 && i !== handlers.length - 1) {
      handlers.splice(i, 1)
      handlers.push(entry)
    }
  }, [active])
}

/** 从最上层开始找第一个可见的详情处理器，交给它处理 */
function dispatchToDetail(isBack) {
  for (let i = handlers.length - 1; i >= 0; i -= 1) {
    if (handlers[i].run(isBack)) return true
  }
  return false
}

/**
 * App 级：安装唯一的侧键监听。详情页都不接管时按导航历史后退/前进。
 */
export function useNavBrowsing() {
  useEffect(() => {
    const onMouseUp = (e) => {
      if (e.button !== 3 && e.button !== 4) return
      e.preventDefault()
      const isBack = e.button === 3
      // 先交给详情页：它掌握自己的详情栈与楼层，返回目标比页面级历史更精确
      if (dispatchToDetail(isBack)) return
      const view = isBack
        ? (canGoBack() ? goBack() : null)
        : (canGoForward() ? goForward() : null)
      if (view) restoreView(view)
    }
    window.addEventListener('mouseup', onMouseUp)

    // Android 手势/按键返回：注册后 Tauri 不再执行默认返回（否则会直接退出页面）。
    // 先交给最上层详情页，其次按内部视图栈后退，到底才退出。
    //
    // 不能依赖 WebView 浏览器历史：本项目所有 hash 写入（打开详情写 #/mod/<id>、
    // 关闭详情又把 hash 改回列表）都会压入新的浏览器历史条目，历史栈变成
    // 列表→详情→列表→详情… 的镜像。只要 canGoBack 为真就 history.back()，
    // 会在相邻的列表/详情条目间反复横跳（典型表现：详情返回列表，再按返回又进详情）。
    // 因此这里和桌面鼠标侧键一样只认 navHistory 维护的视图栈，onBackButtonPress
    // 回调里的 canGoBack（WebView 历史）一律忽略。
    let disposed = false
    let unlisten = null
    if (detectPlatform().isAndroid) {
      import('@tauri-apps/api/app')
        .then(async ({ onBackButtonPress, exit }) => {
          const listener = await onBackButtonPress(() => {
            if (dispatchToDetail(true)) return
            if (canGoBack()) {
              restoreView(goBack())
              return
            }
            exit(0)
          })
          if (disposed) listener.unregister()
          else unlisten = listener
        })
        .catch(() => {
          // 非 Android 或 API 不可用时保持原有鼠标侧键行为
        })
    }

    return () => {
      window.removeEventListener('mouseup', onMouseUp)
      disposed = true
      unlisten?.unregister()
    }
  }, [])
}
