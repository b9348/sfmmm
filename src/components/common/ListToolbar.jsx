import { useCallback, useEffect, useRef, useState } from 'react'
import { Card, Text, Button, SearchBox, makeStyles, Select, tokens } from '@fluentui/react-components'
import { ArrowClockwise24Regular, Search24Regular } from '@fluentui/react-icons'
import { useTranslation } from 'react-i18next'
import { ItemsPerRowControl } from './ItemsPerRowControl'
import { usePlatform } from '../../hooks/usePlatform'

// 手机端滚到列表底部后停留多久才浮现「双击回到顶部」提示
const BOTTOM_HINT_DELAY_MS = 3500
// 判定「已到底」的容差（px）：触控惯性停稳时 scrollTop 可能差几像素
const BOTTOM_TOLERANCE = 32
// 距顶部不足该值不算有效滚动（短列表/已经贴顶时不提示）
const MIN_SCROLL_DISTANCE = 24
// 双击判定参数（与 Lightbox 的触控双击口径一致）
const DOUBLE_TAP_MS = 350
const DOUBLE_TAP_DIST = 32
const TAP_SLOP = 12
const TAP_MAX_MS = 350

const useStyles = makeStyles({
  toolbarCard: {
    padding: '8px',
    position: 'sticky',
    top: 0,
    zIndex: 100,
    flexShrink: 0,
  },
  toolbarRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
    position: 'relative',
  },
  search: {
    flex: '1 1 200px',
    minWidth: '140px',
  },
  // 绝对定位塞进工具栏最后一行的右侧空隙：不参与布局，不改变工具栏高度
  topHint: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    height: '24px',
    display: 'inline-flex',
    alignItems: 'center',
    padding: '0 4px',
    borderRadius: tokens.borderRadiusSmall,
    backgroundColor: tokens.colorNeutralBackground1,
    color: tokens.colorBrandForeground2,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    zIndex: 1,
    userSelect: 'none',
    WebkitUserSelect: 'none',
    WebkitTouchCallout: 'none',
    WebkitTapHighlightColor: 'transparent',
    touchAction: 'manipulation',
  },
})

/**
 * 列表页通用工具栏（创意工坊「云」/「讨论区」/「F95 模组」共用）：
 * 搜索框 + 搜索/刷新按钮 + 额外筛选项插槽 + 排序方式/时间方向下拉 + 每行数量。
 *
 * @param {string} i18nPrefix       搜索/刷新文案的 i18n 前缀（'workshop' | 'discussion'），
 *                                  排序相关文案两页均复用 workshop.* 键
 * @param {string} search           搜索关键字（受控）
 * @param {(v: string) => void} onSearchChange        输入变化
 * @param {(v: string) => void} onSearchSubmit        提交搜索（回车或点搜索按钮），参数为关键字
 * @param {() => void} onRefresh    刷新
 * @param {boolean} disabled        加载中禁用全部控件
 * @param {Array<{value: string, label: string}>} sortOptions 排序方式选项（省略时由调用方提供筛选控件）
 * @param {React.ReactNode} children 额外筛选项插槽（云页放「类型」下拉，讨论区不传）
 * @param {boolean} active          所在页签是否正在展示（隐藏页签不跑底部提示计时）
 * @param {boolean} backToTopHint   手机端是否启用「触底停留后双击回到顶部」提示
 *                                  （模组/讨论区列表启用，F95 不启用）
 * @param {{current: HTMLElement|null}} scrollContainerRef 滚动容器（省略时自动向上查找
 *                                  可滚动祖先；讨论区列表滚动在工具栏下方的独立容器里）
 */
export function ListToolbar({
  i18nPrefix = 'workshop',
  search,
  onSearchChange,
  onSearchSubmit,
  onRefresh,
  refreshLabel,
  refreshDisabled = false,
  disabled = false,
  sortOptions,
  sortBy,
  onSortByChange,
  sortOrder,
  onSortOrderChange,
  itemsPerRow,
  onItemsPerRowChange,
  status,
  active = true,
  backToTopHint = false,
  scrollContainerRef,
  children,
}) {
  const { t } = useTranslation()
  const styles = useStyles()
  const { isMobile } = usePlatform()
  const rowRef = useRef(null)
  const [topHintVisible, setTopHintVisible] = useState(false)
  const tapRef = useRef({ startX: 0, startY: 0, startTime: 0, lastTime: 0, lastX: 0, lastY: 0 })
  // 时间正/倒序仅对「最近更新」有意义，指标排序（点赞等）固定降序
  const timeSortEnabled = sortBy === 'created_at'
  // 非时间排序时服务端固定降序，显示值同步为 desc，避免展示不生效的 asc
  const displayedSortOrder = timeSortEnabled ? sortOrder : 'desc'

  const resolveScrollContainer = useCallback(() => {
    if (scrollContainerRef?.current) return scrollContainerRef.current
    let el = rowRef.current
    while (el) {
      const { overflowY } = window.getComputedStyle(el)
      if (overflowY === 'auto' || overflowY === 'scroll') return el
      el = el.parentElement
    }
    return null
  }, [scrollContainerRef])

  // 手机端：停在列表底部一段时间后提示「双击回到顶部」；滚离底部或切走页签即隐藏
  useEffect(() => {
    if (!backToTopHint || !isMobile || !active) return undefined
    const container = resolveScrollContainer()
    if (!container) return undefined

    let timer = 0
    let frame = 0
    let disposed = false

    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer)
        timer = 0
      }
    }
    const isAtBottom = () => {
      if (container.clientHeight === 0) return false
      const maxTop = container.scrollHeight - container.clientHeight
      return maxTop > MIN_SCROLL_DISTANCE
        && container.scrollTop > MIN_SCROLL_DISTANCE
        && container.scrollTop >= maxTop - BOTTOM_TOLERANCE
    }
    const evaluate = () => {
      frame = 0
      if (disposed) return
      if (!isAtBottom()) {
        clearTimer()
        setTopHintVisible(prev => (prev ? false : prev))
        return
      }
      if (timer) return
      timer = setTimeout(() => {
        timer = 0
        if (!disposed && isAtBottom()) setTopHintVisible(true)
      }, BOTTOM_HINT_DELAY_MS)
    }
    const onScroll = () => {
      if (frame) return
      frame = requestAnimationFrame(evaluate)
    }

    container.addEventListener('scroll', onScroll, { passive: true })
    // 首次挂载/切回页签先复位提示再按当前位置判定，避免带着上次的提示状态回来
    frame = requestAnimationFrame(() => {
      frame = 0
      if (disposed) return
      setTopHintVisible(false)
      evaluate()
    })

    return () => {
      disposed = true
      clearTimer()
      container.removeEventListener('scroll', onScroll)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [backToTopHint, isMobile, active, resolveScrollContainer])

  const scrollToTop = useCallback(() => {
    const container = resolveScrollContainer()
    if (!container) return
    setTopHintVisible(false)
    const reduceMotion = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    container.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' })
  }, [resolveScrollContainer])

  const handleHintTouchStart = (e) => {
    const touch = e.touches?.[0]
    if (!touch) return
    tapRef.current.startX = touch.clientX
    tapRef.current.startY = touch.clientY
    tapRef.current.startTime = performance.now()
  }
  const handleHintTouchEnd = (e) => {
    const touch = e.changedTouches?.[0]
    if (!touch) return
    const now = performance.now()
    const tap = tapRef.current
    const duration = now - tap.startTime
    const moved = Math.hypot(touch.clientX - tap.startX, touch.clientY - tap.startY)
    // 长按或拖动不算轻触，同时重置双击序列
    if (duration > TAP_MAX_MS || moved > TAP_SLOP) {
      tap.lastTime = 0
      return
    }
    if (
      tap.lastTime
      && now - tap.lastTime <= DOUBLE_TAP_MS
      && Math.hypot(touch.clientX - tap.lastX, touch.clientY - tap.lastY) <= DOUBLE_TAP_DIST
    ) {
      tap.lastTime = 0
      scrollToTop()
      return
    }
    tap.lastTime = now
    tap.lastX = touch.clientX
    tap.lastY = touch.clientY
  }
  const handleHintTouchCancel = () => {
    tapRef.current.lastTime = 0
  }

  const showTopHint = backToTopHint && isMobile && active && topHintVisible

  return (
    <Card className={styles.toolbarCard}>
      <div className={styles.toolbarRow} ref={rowRef}>
        <SearchBox
          className={styles.search}
          size="small"
          placeholder={t(`${i18nPrefix}.searchPlaceholder`)}
          value={search}
          onChange={(_, d) => onSearchChange(d.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') onSearchSubmit(e.target.value) }}
        />
        <Button size="small" icon={<Search24Regular />} onClick={() => onSearchSubmit(search)} disabled={disabled}>
          {t(`${i18nPrefix}.search`)}
        </Button>
        <Button size="small" icon={<ArrowClockwise24Regular />} onClick={onRefresh} disabled={disabled || refreshDisabled}>
          {refreshLabel ?? t(`${i18nPrefix}.refresh`)}
        </Button>
        <div style={{ flex: 1 }} />
        {children}
        {sortOptions && (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Text size="small">{t('workshop.sortBy')}</Text>
              <Select
                data-tour="workshop-sort-select"
                size="small"
                value={sortBy}
                onChange={(_, d) => onSortByChange(d.value)}
                disabled={disabled}
              >
                {sortOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </Select>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Text size="small">{t('workshop.sortTime')}</Text>
              <Select
                size="small"
                value={displayedSortOrder}
                onChange={(_, d) => onSortOrderChange(d.value)}
                disabled={disabled || !timeSortEnabled}
              >
                <option value="desc">{t('workshop.sortNewestFirst')}</option>
                <option value="asc">{t('workshop.sortOldestFirst')}</option>
              </Select>
            </div>
          </>
        )}
        {itemsPerRow != null && <ItemsPerRowControl value={itemsPerRow} onChange={onItemsPerRowChange} disabled={disabled} />}
        {showTopHint && (
          <span
            className={styles.topHint}
            role="button"
            onTouchStart={handleHintTouchStart}
            onTouchEnd={handleHintTouchEnd}
            onTouchCancel={handleHintTouchCancel}
          >
            {t('workshop.doubleTapBackToTop')}
          </span>
        )}
      </div>
      {status}
    </Card>
  )
}
