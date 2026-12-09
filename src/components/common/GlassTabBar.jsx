import { useLayoutEffect, useRef, useState } from 'react'
import { TabBar } from 'glisse'
import './GlassTabBar.css'

/** glisse 给折射镜头留的「房间」：文本页签每侧 lens-grow-x/2 + 4 = 17.5px */
const TEXT_LENS_ROOM = 35
/** 图标页签（data-icons）每侧 24/2 + 4 = 16px */
const ICON_LENS_ROOM = 32

/**
 * iOS 26 液态玻璃页签：glisse `TabBar` 的薄封装。
 *
 * glisse 的 TabBar 按 `clientWidth / items.length` 平分每个页签的宽度，
 * 不支持「按内容自适应」（segments.tsx 里 slot 是等分的）。中/英/日文案
 * 长度差异很大（日语「F95 で付けた「いいね」」在 14px 下要 180px+），直接
 * 用它默认的 84px 会溢出，所以量出最宽标签，把等宽值写进 `--lg-tab-width`。
 *
 * 宽度 = 最宽标签 + 32px（左右各 16 的留白），下限 96px。
 *
 * 小屏降级：一行文字页签放不下时，切到 glisse 原生的「图标页签」
 * （`data-icons`：26px 图标 + 10px 标签，52px 高，就是 iOS 底部 TabBar 的
 * 形态），按剩余宽度把每格压到 72px 以内，全部页签始终一屏可见、一点即达；
 * 宽度回来自动恢复文字页签。调用方没给齐图标时退回压窄的文字页签（省略号）。
 *
 * 容器宽度靠观察父级（页签占位的那一格）得到；没有图标可用时不会强行套图标。
 */
export function GlassTabBar({ items, value, onValueChange, ariaLabel, icons, className }) {
  const hostRef = useRef(null)
  const [tabWidth, setTabWidth] = useState(null)
  const [available, setAvailable] = useState(0)

  // 容器可用宽度：观察父级（.tabs 那一格），父级宽度受滚动条/侧栏影响
  useLayoutEffect(() => {
    const host = hostRef.current
    const box = host?.parentElement
    if (!box) return
    const measure = () => {
      const style = getComputedStyle(box)
      const pad = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
      const next = Math.max(0, Math.floor(box.clientWidth - (Number.isFinite(pad) ? pad : 0)))
      setAvailable((prev) => (prev === next ? prev : next))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(box)
    return () => ro.disconnect()
  }, [])

  // 量最宽标签：用一颗隐藏 span，字体与文字页签一致（.lg-tab 是 14px）。
  // 同步量（useLayoutEffect 里直接跑），否则首帧会用 glisse 默认 84px，
  // 窄窗口会闪一下溢出。
  const labelsKey = items.map((item) => item.label).join('\u0000')
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    let alive = true
    const measure = () => {
      if (!alive || !hostRef.current) return
      const span = document.createElement('span')
      span.style.cssText =
        'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;font-size:14px;line-height:1'
      hostRef.current.appendChild(span)
      let widest = 0
      for (const item of items) {
        span.textContent = item.label
        widest = Math.max(widest, span.getBoundingClientRect().width)
      }
      span.remove()
      const next = Math.max(96, Math.ceil(widest) + 32)
      setTabWidth((prev) => (prev === next ? prev : next))
    }
    measure()
    // 字体晚于首帧就绪时重量一次（等宽值是 px，字体变了得跟着变）
    document.fonts?.ready?.then(() => { if (alive) measure() })
    return () => { alive = false }
    // 文案变了才需要重量；items 数组引用不必稳定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [labelsKey])

  // 文字页签：等宽 × N + 玻璃条左右各 4px 的 padding + 两侧镜头房间
  const needed = tabWidth ? tabWidth * items.length + 8 + TEXT_LENS_ROOM : 0
  const overflow = available > 0 && needed > 0 && needed > available
  const hasAllIcons = Boolean(icons) && items.every((item) => icons[item.value])

  // 图标页签：每格 72px 封顶，按剩余宽度均分（最低 36px，保证图标能放下）
  const iconWidth = available > 0
    ? Math.max(36, Math.min(72, Math.floor((available - 8 - ICON_LENS_ROOM) / items.length)))
    : 72

  // 放不下且没有图标：压窄文字页签，标签用省略号收尾（不再横向滚动）
  const clampedTextWidth = Math.max(
    48,
    Math.floor((available - 8 - TEXT_LENS_ROOM) / items.length),
  )

  const compact = overflow && hasAllIcons
  // 没有图标可退时才会压窄文字页签；只有这种兜底才允许裁字省略
  const clampText = overflow && !hasAllIcons
  const width = compact ? iconWidth : overflow ? clampedTextWidth : tabWidth

  const renderItems = compact
    ? items.map((item) => ({ ...item, icon: icons[item.value] }))
    : items

  const classes = ['glass-tabs', clampText && 'glass-tabs--clamp', className]
    .filter(Boolean)
    .join(' ')

  return (
    <div ref={hostRef} className={classes}>
      <TabBar
        aria-label={ariaLabel}
        style={width ? { '--lg-tab-width': `${width}px` } : undefined}
        items={renderItems}
        value={value}
        onValueChange={onValueChange}
      />
    </div>
  )
}
