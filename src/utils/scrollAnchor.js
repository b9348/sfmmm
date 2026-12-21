/**
 * 跳转定位后的布局稳定锚定。
 *
 * 详情页里的图片/异步内容可能在「滚到目标位置」之后才加载完成并改变高度：
 * 目标上方的图片一撑开，目标就被顶走；一次性的 scrollIntoView 无法纠正。
 * 这里在目标出现后：
 * 1. 立即把目标滚到容器内（放得下时居中，超过容器高度时贴顶留边距）；
 * 2. 记住目标上沿在容器视口内的位置，用 ResizeObserver 观察滚动容器、它的
 *    直接子元素和目标本身，版面任何高度变化都把目标拉回原锚点；
 * 3. 目标前面的图片全部加载完成后，再静默一小段时间才收尾，避免收尾后又有图片撑高；
 * 4. 用户一旦主动滚动/操作（滚轮、触摸、指针、滚动按键），立刻松手不再干预；
 *    另设总时长上限，防止慢图或长挂请求把锚定拖太久。
 */

const SCROLL_KEYS = new Set([
  'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Spacebar',
])

/** 找到元素最近的纵向滚动容器（overflow-y: auto / scroll / overlay）。 */
function findScrollContainer(el) {
  let node = el?.parentElement || null
  while (node && node !== document.body && node !== document.documentElement) {
    const oy = window.getComputedStyle(node).overflowY
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return node
    node = node.parentElement
  }
  return null
}

/**
 * img 是否位于 target 之前的文档序（含 target 的外层祖先里排在 target 前面的内容），
 * 这类图片的高度变化才会改变 target 的上沿位置。
 */
function isBeforeTarget(img, target) {
  // compareDocumentPosition: 返回 FOLLOWING 表示 target 跟随在 img 之后，即 img 在 target 前面
  return !!(img.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING)
}

/**
 * @param {HTMLElement} target 需要保持在视口内的目标元素
 * @param {{ settleMs?: number, maxMs?: number, margin?: number }} [options]
 * @returns {() => void} 停止锚定的清理函数
 */
export function anchorElementInView(target, options = {}) {
  if (!target || typeof window === 'undefined') return () => {}
  const { settleMs = 800, maxMs = 15000, margin = 16 } = options
  const container = findScrollContainer(target)
  if (!container) {
    // 没有可滚动祖先时退回一次性定位（行为同旧版）
    target.scrollIntoView({ block: 'center' })
    return () => {}
  }

  let stopped = false
  let anchorTop = 0
  let settleTimer = null
  let maxTimer = null
  let rafId = null
  const observed = new Set()

  const relativeTop = () => target.getBoundingClientRect().top - container.getBoundingClientRect().top

  // 首次落点：放得下时居中；比容器还高时贴顶，方便从评论开头读起
  const positionInitially = () => {
    const cRect = container.getBoundingClientRect()
    const tRect = target.getBoundingClientRect()
    const desiredTop = tRect.height >= cRect.height - margin * 2
      ? margin
      : Math.max(margin, (cRect.height - tRect.height) / 2)
    container.scrollTop += (tRect.top - cRect.top) - desiredTop
    // 记录实际落点（可能被 scrollTop 上下限夹住），后续以它为锚
    anchorTop = relativeTop()
  }

  const reanchor = () => {
    if (stopped || !target.isConnected) return
    const delta = relativeTop() - anchorTop
    if (Math.abs(delta) > 0.5) {
      container.scrollTop += delta
    }
  }

  const scheduleReanchor = () => {
    if (stopped || rafId != null) return
    rafId = requestAnimationFrame(() => {
      rafId = null
      reanchor()
    })
  }

  const hasPendingImages = () => {
    const images = container.querySelectorAll('img')
    for (const img of images) {
      if (isBeforeTarget(img, target) && !img.complete) return true
    }
    return false
  }

  const cleanup = () => {
    if (stopped) return
    stopped = true
    if (settleTimer != null) clearTimeout(settleTimer)
    if (maxTimer != null) clearTimeout(maxTimer)
    if (rafId != null) cancelAnimationFrame(rafId)
    resizeObserver?.disconnect()
    mutationObserver?.disconnect()
    container.removeEventListener('load', onMediaDone, true)
    container.removeEventListener('error', onMediaDone, true)
    container.removeEventListener('wheel', onUserTakeover)
    container.removeEventListener('touchstart', onUserTakeover)
    container.removeEventListener('pointerdown', onUserTakeover)
    window.removeEventListener('keydown', onKeyDown, true)
  }

  const scheduleSettle = () => {
    if (stopped) return
    if (settleTimer != null) clearTimeout(settleTimer)
    settleTimer = setTimeout(() => {
      settleTimer = null
      if (stopped) return
      // 目标前面仍有图片未加载完：保持锚定等 load/error 回调（总时长由 maxMs 兜底）
      if (hasPendingImages()) return
      cleanup()
    }, settleMs)
  }

  const onMediaDone = (e) => {
    if (e.target?.tagName !== 'IMG' || !isBeforeTarget(e.target, target)) return
    scheduleReanchor()
    scheduleSettle()
  }

  const onUserTakeover = () => cleanup()
  const onKeyDown = (e) => {
    if (e.key === 'Escape' || SCROLL_KEYS.has(e.key)) cleanup()
  }

  const resizeObserver = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => {
      // RO 回调发生在布局之后、绘制之前，同步校正可在同一帧生效，目标不会被顶离原位
      reanchor()
      scheduleSettle()
    })
    : null

  const observeLayout = () => {
    if (!resizeObserver) return
    const observe = (el) => {
      if (!el || observed.has(el)) return
      observed.add(el)
      resizeObserver.observe(el)
    }
    observe(container)
    observe(target)
    // 详情页的滚动内容都装在直接子元素里，图片/异步卡片撑高都会反映到子元素盒高度上
    for (const child of container.children) observe(child)
  }

  const mutationObserver = typeof MutationObserver !== 'undefined'
    ? new MutationObserver(() => {
      observeLayout()
      scheduleReanchor()
    })
    : null

  // 先完成首次定位，再挂观察者与事件
  positionInitially()
  observeLayout()
  if (mutationObserver) mutationObserver.observe(container, { childList: true })
  container.addEventListener('load', onMediaDone, true)
  container.addEventListener('error', onMediaDone, true)
  container.addEventListener('wheel', onUserTakeover, { passive: true })
  container.addEventListener('touchstart', onUserTakeover, { passive: true })
  container.addEventListener('pointerdown', onUserTakeover)
  window.addEventListener('keydown', onKeyDown, true)
  maxTimer = setTimeout(cleanup, maxMs)
  scheduleSettle()

  return cleanup
}