import { useCallback, useEffect, useRef, useState } from 'react'
import {
  getModDetailCollapse,
  listModDetailCollapse,
  setModDetailCollapse,
} from '../services/modDetailCollapse'

const DEFAULT_COLLAPSED = { description: false, instructions: false }
const PRIME_TIMEOUT_MS = 800

/**
 * 同一会话内按 mod_key 缓存折叠态：详情页反复打开时先用缓存同步渲染，
 * 避免等 SQLite 查询回来才从展开态切成收起态（首帧闪动）。
 *
 * 冷启动时 main.jsx 会先调用 primeModDetailCollapseCache() 把整表预热进来，
 * 这样首次打开某个已折叠的 mod 也能在首帧直接用缓存，不用等异步查询。
 */
const collapseCache = new Map()
let primePromise = null

function normalizeKey(modKey) {
  return String(modKey || '').trim()
}

function normalizeState(state) {
  return {
    description: !!state?.description,
    instructions: !!state?.instructions,
  }
}

/**
 * 冷启动预热：一次读出整张表，把已存在的记录塞进模块缓存。
 * 只补缓存里没有的 key，避免和用户刚点出来的乐观状态互相覆盖。
 */
export function primeModDetailCollapseCache() {
  if (primePromise) return primePromise

  primePromise = new Promise((resolve) => {
    let settled = false
    let timer = null

    const finish = () => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve()
    }

    timer = setTimeout(() => {
      // 本地库正常在几毫秒内返回；这里只兜底，避免可选功能卡住整个首屏。
      console.warn('[useModDetailCollapse] 预热超时，首次打开详情可能仍有一次状态切换')
      finish()
    }, PRIME_TIMEOUT_MS)

    listModDetailCollapse()
      .then(entries => {
        entries.forEach(entry => {
          if (!collapseCache.has(entry.key)) {
            collapseCache.set(entry.key, normalizeState(entry))
          }
        })
      })
      .catch((e) => {
        console.warn('[useModDetailCollapse] 预热失败:', e)
        // 允许后续再次触发（例如详情页重新打开时）重试。
        primePromise = null
      })
      .finally(finish)
  })

  return primePromise
}

// 用 rAF 把“启用过渡”推迟到 hydration 状态提交之后；再加一帧兜底，
// 避免 React 在同一个批次里把 state 和 animate 一起更新，导致打开页面时自动播放收起动画。
function scheduleFrame(callback) {
  if (typeof requestAnimationFrame === 'function') return { id: requestAnimationFrame(callback), raf: true }
  return { id: setTimeout(callback, 0), raf: false }
}

function cancelFrame(frame) {
  if (!frame) return
  if (frame.raf) cancelAnimationFrame(frame.id)
  else clearTimeout(frame.id)
}

export function useModDetailCollapse(modKey) {
  const key = normalizeKey(modKey)
  // 详情页由 BrowseMods / MyMods 按 mod.id 挂载，mod_key 在组件生命周期内不变，
  // 所以初始 state 直接从缓存/默认值起算，effect 只负责异步补拉，不在 effect 里重置 state。
  const [collapsed, setCollapsed] = useState(() => {
    const cached = key ? collapseCache.get(key) : null
    return cached ? normalizeState(cached) : { ...DEFAULT_COLLAPSED }
  })
  const [animate, setAnimate] = useState(false)
  const collapsedRef = useRef(collapsed)
  const touchedRef = useRef(false)
  const writeQueueRef = useRef(Promise.resolve())

  useEffect(() => {
    touchedRef.current = false

    let cancelled = false
    let frame = null

    const enableAnimation = () => {
      frame = scheduleFrame(() => {
        frame = scheduleFrame(() => {
          if (!cancelled) setAnimate(true)
        })
      })
    }

    if (!key) {
      enableAnimation()
      return () => {
        cancelled = true
        cancelFrame(frame)
      }
    }

    ;(async () => {
      try {
        const next = await getModDetailCollapse(key)
        if (cancelled) return
        // 读取返回前用户已经点过开关时，以用户选择为准，不让迟到结果覆盖。
        if (!touchedRef.current) {
          const normalized = normalizeState(next)
          collapseCache.set(key, normalized)
          collapsedRef.current = normalized
          setCollapsed(normalized)
        }
      } catch (e) {
        console.warn('[useModDetailCollapse] 读取失败:', key, e)
      } finally {
        if (!cancelled) enableAnimation()
      }
    })()

    return () => {
      cancelled = true
      cancelFrame(frame)
    }
  }, [key])

  const toggle = useCallback((section) => {
    if (section !== 'description' && section !== 'instructions') return
    const current = collapsedRef.current
    const next = { ...current, [section]: !current[section] }
    collapsedRef.current = next
    touchedRef.current = true
    setCollapsed(next)
    // 用户已经主动点击时允许立即动画；即使初次读取还没回来也不影响。
    setAnimate(true)
    if (!key) return

    collapseCache.set(key, next)
    // 串行排队：快速连点时保证最后一次写入最后落到 SQLite，不会出现旧值后到。
    writeQueueRef.current = writeQueueRef.current
      .catch(() => {})
      .then(() => setModDetailCollapse(key, section, next[section]))
      .catch((e) => {
        console.warn('[useModDetailCollapse] 保存失败:', key, section, e)
      })
  }, [key])

  return { collapsed, animate, toggle }
}
