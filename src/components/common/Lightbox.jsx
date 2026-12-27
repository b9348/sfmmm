import { useEffect, useLayoutEffect, useCallback, useState, useRef } from 'react'
import { createPortal } from 'react-dom'
import { makeStyles, mergeClasses, tokens, Button, Tooltip, Spinner, useThemeClassName } from '@fluentui/react-components'
import { Dismiss24Regular, ArrowMaximize24Regular, ZoomIn24Regular, ZoomOut24Regular, ArrowCounterclockwise24Regular, CaretLeft24Regular, CaretRight24Regular, ImageOffRegular } from '@fluentui/react-icons'
import { useTranslation } from 'react-i18next'
import { cdnUrl } from '../../services/cdnApi'
import { imageProxyUrl } from '../../services/imageProxy'
import { useMouseBackButton } from '../../hooks/useMouseBackButton'

const MIN_SCALE = 0.1
const MAX_SCALE = 10
const WHEEL_STEP = 1.15
// 移动端手势参数：双击放大目标倍率、判定窗口与位移容差
const DOUBLE_TAP_SCALE = 2.5
const DOUBLE_TAP_MS = 280
const DOUBLE_TAP_DIST = 32
const TAP_SLOP = 10
const TAP_MAX_MS = 350
// 悬浮面板与 icon 配色：中灰半透明面板 + 浅灰 icon，避免纯黑/纯白的极端对比
const PANEL_BG = 'rgba(72, 72, 78, 0.92)'
const PANEL_BG_HOVER = 'rgba(94, 94, 100, 0.95)'
const ICON_COLOR = '#d4d4d8'

const clampScale = (value) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, value))

const useStyles = makeStyles({
  overlay: {
    position: 'fixed',
    inset: 0,
    zIndex: 9999,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0, 0, 0, 0.85)',
    overflow: 'hidden',
    // 灯箱内接管全部触摸手势：禁止 WebView 把双指缩放/拖动当成整页缩放和滚动
    touchAction: 'none',
    overscrollBehavior: 'none',
    userSelect: 'none',
    WebkitUserSelect: 'none',
    WebkitTouchCallout: 'none',
    WebkitTapHighlightColor: 'transparent',
  },
  stage: {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'default',
    touchAction: 'none',
  },
  // 关闭按钮固定在右上角，不受缩放/平移影响
  closeBtn: {
    position: 'fixed',
    top: '12px',
    right: '12px',
    zIndex: 10001,
    color: ICON_COLOR,
    backgroundColor: PANEL_BG,
    '&:hover': {
      backgroundColor: PANEL_BG_HOVER,
    },
  },
  // 左右切换按钮固定在屏幕两侧垂直居中
  navBtn: {
    position: 'fixed',
    top: '50%',
    transform: 'translateY(-50%)',
    zIndex: 10001,
    color: ICON_COLOR,
    backgroundColor: PANEL_BG,
    '&:hover': {
      backgroundColor: PANEL_BG_HOVER,
    },
  },
  controls: {
    position: 'fixed',
    bottom: '12px',
    left: '50%',
    transform: 'translateX(-50%)',
    zIndex: 10001,
    display: 'flex',
    gap: '6px',
    padding: '6px',
    borderRadius: '8px',
    backgroundColor: PANEL_BG,
  },
  controlBtn: {
    color: ICON_COLOR,
    backgroundColor: 'transparent',
    // 提高优先级，覆盖 Fluent subtle 按钮的主题前景色，避免深色 icon 贴深色面板
    '&:hover': {
      color: ICON_COLOR,
      backgroundColor: PANEL_BG_HOVER,
    },
    '& .fui-Button__icon': {
      color: ICON_COLOR,
    },
  },
  zoomLabel: {
    color: ICON_COLOR,
    fontSize: tokens.fontSizeSmall,
    lineHeight: '32px',
    minWidth: '44px',
    textAlign: 'center',
    userSelect: 'none',
  },
  image: {
    maxWidth: '92vw',
    maxHeight: '92vh',
    objectFit: 'contain',
    borderRadius: '4px',
    boxShadow: tokens.shadow8,
    cursor: 'grab',
    transition: 'transform 0.08s ease-out',
    willChange: 'transform',
  },
  // 大图加载遮罩：居中的大号 Spinner，不拦截鼠标，缩放/拖拽照常生效
  imageLoading: {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    pointerEvents: 'none',
  },
  // 失败占位：灯箱始终是深色底，用固定浅灰保证两种主题下都清晰
  imageError: {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '8px',
    color: ICON_COLOR,
    fontSize: tokens.fontSizeSmall,
    pointerEvents: 'none',
  },
})

export function Lightbox({ src, images, alt = '', onClose }) {
  const styles = useStyles()
  const { t } = useTranslation()
  // portal 挂在 body 上，不在 FluentProvider 的 DOM 子树内；
  // 补主题 class 才能让 Spinner/Button 等 Fluent 组件拿到主题 CSS 变量
  const themeClassName = useThemeClassName()

  const [activeSrc, setActiveSrc] = useState(src)
  const [prevSrcProp, setPrevSrcProp] = useState(src)
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  // 悬浮面板显隐：鼠标在灯箱内时展示，离开大图区域后淡出
  const [uiVisible, setUiVisible] = useState(true)
  // 当前大图是否仍在加载：切换图片时重新进入加载态
  const [imageLoading, setImageLoading] = useState(true)
  // 当前大图是否加载失败：失败后显示明确占位而不是破图
  const [imageError, setImageError] = useState(false)
  // 手势进行中关闭 80ms 过渡，避免拖拽/双指缩放出现跟手延迟
  const [gestureActive, setGestureActive] = useState(false)

  const imgRef = useRef(null)
  const stageRef = useRef(null)
  // 手势回调走原生事件，用 ref 读取最新变换值，避免闭包拿到旧 state
  const scaleRef = useRef(1)
  const offsetRef = useRef({ x: 0, y: 0 })
  const onCloseRef = useRef(onClose)
  const tapTimerRef = useRef(null)
  const lastTapRef = useRef(null)
  const pointersRef = useRef(new Map())
  const gestureRef = useRef(null)

  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  // 返回键/鼠标侧键：灯箱打开时先关灯箱，不穿透给下面的详情页
  useMouseBackButton(() => { onCloseRef.current?.() }, { active: !!src })

  // 灯箱打开/父级切换图片时同步当前图并恢复面板展示（渲染期同步，少一轮 effect 渲染）
  if (src !== prevSrcProp) {
    setPrevSrcProp(src)
    setActiveSrc(src)
    setUiVisible(true)
  }

  const directSrc = cdnUrl(activeSrc)
  const proxiedSrc = imageProxyUrl(directSrc)
  const useProxy = proxiedSrc !== directSrc
  const displaySrc = useProxy ? proxiedSrc : directSrc

  const list = (images && images.length > 1) ? images : null
  const currentIndex = list ? Math.max(0, list.indexOf(activeSrc)) : 0

  // 预加载当前图的前后各一张，保证方向键切换时秒开
  useEffect(() => {
    if (!list || !activeSrc) return
    const i = list.indexOf(activeSrc)
    if (i < 0) return
    for (const j of [i - 1, i + 1]) {
      const url = list[(j + list.length) % list.length]
      if (url && url !== activeSrc) {
        const im = new Image()
        im.src = imageProxyUrl(cdnUrl(url))
      }
    }
  }, [activeSrc, list])

  const applyTransform = useCallback((nextScale, nextOffset) => {
    scaleRef.current = nextScale
    offsetRef.current = nextOffset
    setScale(nextScale)
    setOffset(nextOffset)
  }, [])

  const clearTapTimer = useCallback(() => {
    if (tapTimerRef.current) {
      clearTimeout(tapTimerRef.current)
      tapTimerRef.current = null
    }
  }, [])

  // 控件即将响应时取消尚未触发的「轻触关闭」，避免 280ms 判定窗口内误关灯箱
  const cancelPendingTap = useCallback(() => {
    clearTapTimer()
    lastTapRef.current = null
  }, [clearTapTimer])

  const reset = useCallback(() => {
    clearTapTimer()
    lastTapRef.current = null
    pointersRef.current.clear()
    gestureRef.current = null
    setGestureActive(false)
    applyTransform(1, { x: 0, y: 0 })
  }, [applyTransform, clearTapTimer])

  // 以 (focalX, focalY)（相对舞台中心的屏幕像素）为锚点缩放，
  // 调整平移量使锚点下的图像内容缩放前后停在原处
  const zoomAt = useCallback((focalX, focalY, nextScaleRaw) => {
    const prev = scaleRef.current
    const next = clampScale(nextScaleRaw)
    const t = offsetRef.current
    const ratio = next / prev
    applyTransform(next, {
      x: focalX - (focalX - t.x) * ratio,
      y: focalY - (focalY - t.y) * ratio,
    })
  }, [applyTransform])

  // 按钮/键盘/双击重置等以屏幕中心为锚点的缩放
  const zoomByStep = useCallback((factor) => {
    zoomAt(0, 0, scaleRef.current * factor)
  }, [zoomAt])

  const go = useCallback((dir) => {
    if (!list) return
    cancelPendingTap()
    setActiveSrc((prev) => {
      const i = list.indexOf(prev)
      if (i < 0) return prev
      return list[(i + dir + list.length) % list.length]
    })
  }, [list, cancelPendingTap])

  const handleKey = useCallback((e) => {
    if (e.key === 'Escape') {
      onCloseRef.current?.()
    } else if (e.key === '+' || e.key === '=') {
      zoomByStep(WHEEL_STEP)
    } else if (e.key === '-') {
      zoomByStep(1 / WHEEL_STEP)
    } else if (e.key === '0') {
      reset()
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      go(-1)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      go(1)
    }
  }, [zoomByStep, reset, go])

  useEffect(() => {
    if (!src) return undefined
    // 换图/重新打开时复位缩放、平移并清掉未完成手势
    // eslint-disable-next-line react-hooks/set-state-in-effect
    reset()
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('keydown', handleKey)
    }
  }, [activeSrc, src, handleKey, reset])

  // 原生手势处理：鼠标拖拽/滚轮缩放 + 触摸轻触关闭/双击放大/双指缩放。
  // 触摸必须走 pointer 事件并在 stage 上拦截原生 touch/gesture，否则 Android WebView
  // 会把双指缩放识别成整页缩放（visual viewport scale）而不是灯箱图片缩放。
  useEffect(() => {
    if (!src) return undefined
    const stage = stageRef.current
    if (!stage) return undefined

    const pointers = pointersRef.current
    pointers.clear()
    gestureRef.current = null

    const getCenter = () => {
      const rect = stage.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    }
    const readTwoPointers = () => {
      const it = pointers.values()
      const a = it.next().value
      const b = it.next().value
      return { a, b }
    }
    const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)
    const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })

    const finishTap = (gesture, x, y) => {
      // 鼠标：只有点在图片外的背景才关闭（拖拽由 mode 判定排除）
      if (gesture.pointerType === 'mouse') {
        if (!gesture.onImage) onCloseRef.current?.()
        return
      }
      // 触摸：背景轻触立即关闭；图片上的轻触要等待双击判定窗口，单击关闭、双击放大/还原
      if (!gesture.onImage) {
        clearTapTimer()
        lastTapRef.current = null
        onCloseRef.current?.()
        return
      }
      const now = performance.now()
      const last = lastTapRef.current
      // 用第二次按下的时刻判定双击，给「按下稍晚、抬起更晚」的快速双击留足窗口
      if (last && gesture.startTime - last.time <= DOUBLE_TAP_MS
        && Math.hypot(x - last.x, y - last.y) <= DOUBLE_TAP_DIST) {
        clearTapTimer()
        lastTapRef.current = null
        if (scaleRef.current > 1.01) {
          applyTransform(1, { x: 0, y: 0 })
        } else {
          const center = getCenter()
          zoomAt(x - center.x, y - center.y, DOUBLE_TAP_SCALE)
        }
        return
      }
      lastTapRef.current = { time: now, x, y }
      clearTapTimer()
      tapTimerRef.current = setTimeout(() => {
        tapTimerRef.current = null
        lastTapRef.current = null
        onCloseRef.current?.()
      }, DOUBLE_TAP_MS)
    }

    const handlePointerDown = (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      if (e.pointerType === 'mouse') e.preventDefault()
      // 鼠标拖出窗口外也能收到 pointerup，避免手势状态卡在拖拽中
      if (e.target instanceof Element && typeof e.target.setPointerCapture === 'function') {
        try {
          e.target.setPointerCapture(e.pointerId)
        } catch {
          // 某些 WebView 在指针已释放时抛错，忽略即可
        }
      }
      clearTapTimer()
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, pointerType: e.pointerType })
      setGestureActive(true)

      if (pointers.size === 1) {
        gestureRef.current = {
          mode: 'pending',
          pointerId: e.pointerId,
          pointerType: e.pointerType,
          onImage: e.target === imgRef.current,
          startX: e.clientX,
          startY: e.clientY,
          startTime: performance.now(),
          startOffset: offsetRef.current,
        }
      } else if (pointers.size === 2) {
        const { a, b } = readTwoPointers()
        const mid = midpoint(a, b)
        const center = getCenter()
        lastTapRef.current = null
        gestureRef.current = {
          mode: 'pinch',
          onImage: gestureRef.current?.onImage ?? false,
          startDist: Math.max(1, distance(a, b)),
          startMidFocal: { x: mid.x - center.x, y: mid.y - center.y },
          startScale: scaleRef.current,
          startOffset: offsetRef.current,
        }
      }
    }

    const handlePointerMove = (e) => {
      const pointer = pointers.get(e.pointerId)
      if (!pointer) return
      pointer.x = e.clientX
      pointer.y = e.clientY
      const gesture = gestureRef.current
      if (!gesture) return

      if (gesture.mode === 'pinch') {
        if (pointers.size < 2) return
        const { a, b } = readTwoPointers()
        if (!a || !b) return
        const center = getCenter()
        const mid = midpoint(a, b)
        const nextScale = clampScale(gesture.startScale * (distance(a, b) / gesture.startDist))
        const ratio = nextScale / gesture.startScale
        // 双指中点从 startMidFocal 移到当前中点：图像内容跟随中点平移并同步缩放
        applyTransform(nextScale, {
          x: (mid.x - center.x) - (gesture.startMidFocal.x - gesture.startOffset.x) * ratio,
          y: (mid.y - center.y) - (gesture.startMidFocal.y - gesture.startOffset.y) * ratio,
        })
        return
      }

      if (gesture.pointerId !== e.pointerId) return
      if (gesture.mode === 'pending') {
        const dx = e.clientX - gesture.startX
        const dy = e.clientY - gesture.startY
        if (dx * dx + dy * dy < TAP_SLOP * TAP_SLOP) return
        // 越过轻触容差才开始拖拽；以越过点为新的拖拽基准，避免起步跳一下
        gesture.mode = 'drag'
        gesture.dragStartX = e.clientX
        gesture.dragStartY = e.clientY
        gesture.dragStartOffset = offsetRef.current
      }
      if (gesture.mode === 'drag') {
        applyTransform(scaleRef.current, {
          x: gesture.dragStartOffset.x + (e.clientX - gesture.dragStartX),
          y: gesture.dragStartOffset.y + (e.clientY - gesture.dragStartY),
        })
      }
    }

    const handlePointerUp = (e) => {
      const pointer = pointers.get(e.pointerId)
      if (!pointer) return
      if (e.type !== 'pointercancel') {
        pointer.x = e.clientX
        pointer.y = e.clientY
      }
      pointers.delete(e.pointerId)
      const gesture = gestureRef.current

      // 双指中抬起一指：剩余手指转为拖拽，不再触发轻触
      if (pointers.size >= 1 && gesture?.mode === 'pinch') {
        const [id, rest] = pointers.entries().next().value
        gestureRef.current = {
          mode: 'drag',
          pointerId: id,
          pointerType: rest.pointerType,
          onImage: gesture.onImage,
          dragStartX: rest.x,
          dragStartY: rest.y,
          dragStartOffset: offsetRef.current,
        }
        return
      }
      if (pointers.size > 0) return

      gestureRef.current = null
      setGestureActive(false)
      if (e.type === 'pointercancel' || !gesture) return
      if (gesture.mode === 'pending') {
        const duration = performance.now() - gesture.startTime
        if (duration <= TAP_MAX_MS) finishTap(gesture, pointer.x, pointer.y)
      }
    }

    const handleWheel = (e) => {
      e.preventDefault()
      cancelPendingTap()
      const center = getCenter()
      const factor = e.deltaY < 0 ? WHEEL_STEP : 1 / WHEEL_STEP
      zoomAt(e.clientX - center.x, e.clientY - center.y, scaleRef.current * factor)
    }

    // 兜底拦截原生触摸手势（老版本 WebView 对 touch-action: none 支持不完整）
    const preventMultiTouchStart = (e) => {
      if (e.touches.length >= 2 && e.cancelable) e.preventDefault()
    }
    const preventTouchMove = (e) => {
      if (e.cancelable) e.preventDefault()
    }
    const preventGesture = (e) => e.preventDefault()

    stage.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    window.addEventListener('pointercancel', handlePointerUp)
    stage.addEventListener('wheel', handleWheel, { passive: false })
    stage.addEventListener('touchstart', preventMultiTouchStart, { passive: false })
    stage.addEventListener('touchmove', preventTouchMove, { passive: false })
    stage.addEventListener('gesturestart', preventGesture, { passive: false })
    stage.addEventListener('gesturechange', preventGesture, { passive: false })

    return () => {
      stage.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
      window.removeEventListener('pointercancel', handlePointerUp)
      stage.removeEventListener('wheel', handleWheel)
      stage.removeEventListener('touchstart', preventMultiTouchStart)
      stage.removeEventListener('touchmove', preventTouchMove)
      stage.removeEventListener('gesturestart', preventGesture)
      stage.removeEventListener('gesturechange', preventGesture)
      pointers.clear()
      gestureRef.current = null
      clearTapTimer()
    }
  }, [src, applyTransform, zoomAt, clearTapTimer, cancelPendingTap])

  // 打开/切图时在 paint 前定好加载/失败态，避免缓存图先闪一帧再补遮罩
  useLayoutEffect(() => {
    if (!src) return
    const img = imgRef.current
    const complete = !!(img && img.complete)
    const failed = complete && img.naturalWidth === 0
    setImageError(failed)
    setImageLoading(!complete || failed)
  }, [activeSrc, src])

  if (!src) return null

  const transform = `translate(${offset.x}px, ${offset.y}px) scale(${scale})`
  const percent = Math.round(scale * 100)

  // 通过 Portal 挂到 body：避免被 .winnv-content / .winnv-shell 的
  // isolation: isolate 层叠上下文困住，导致左下角底部菜单盖住灯箱
  // 悬浮面板（关闭/切换箭头/工具栏）：鼠标进入灯箱展示，离开后淡出
  const panelStyle = {
    opacity: uiVisible ? 1 : 0,
    pointerEvents: uiVisible ? 'auto' : 'none',
    transition: 'opacity 0.25s ease',
  }
  return createPortal(
    <div
      className={mergeClasses(themeClassName, styles.overlay)}
      role="dialog"
      aria-modal="true"
      onMouseEnter={() => setUiVisible(true)}
      onMouseLeave={() => setUiVisible(false)}
      onPointerDownCapture={(e) => {
        // 点按悬浮面板里的按钮时不进入轻触关闭判定，顺手清掉上一张图留下的待关闭计时
        const target = e.target
        if (target instanceof Element && target.closest('button')) cancelPendingTap()
      }}
    >
      <div ref={stageRef} className={styles.stage}>
        <img
          ref={imgRef}
          className={styles.image}
          src={displaySrc}
          alt={alt || 'preview'}
          draggable={false}
          style={{
            transform,
            transition: gestureActive ? 'none' : undefined,
            visibility: imageError ? 'hidden' : 'visible',
          }}
          onLoad={() => {
            setImageLoading(false)
            setImageError(false)
          }}
          onError={() => {
            // 图种直链只解码外层封面；代理失败时回退直链会把封面当成大图。
            // 这里不再回退，直接显示加载失败占位。
            setImageLoading(false)
            setImageError(true)
          }}
        />
        {imageLoading && (
          <div
            className={styles.imageLoading}
            role="status"
            aria-label={t('app.imageLoading')}
          >
            <Spinner size="large" />
          </div>
        )}
        {imageError && (
          <div className={styles.imageError}>
            <ImageOffRegular style={{ fontSize: '32px' }} />
            <span>{t('app.imageLoadFailed')}</span>
          </div>
        )}
      </div>

      <Tooltip content={t('workshop.close')} relationship="label">
        <Button
          className={styles.closeBtn}
          style={panelStyle}
          appearance="subtle"
          icon={<Dismiss24Regular />}
          onClick={() => { cancelPendingTap(); onClose?.() }}
        />
      </Tooltip>

      {list && (
        <>
          <Tooltip content={t('workshop.prevImage')} relationship="label">
            <Button className={styles.navBtn} style={{ left: '12px', ...panelStyle }} appearance="subtle" icon={<CaretLeft24Regular />} onClick={(e) => { e.stopPropagation(); go(-1) }} />
          </Tooltip>
          <Tooltip content={t('workshop.nextImage')} relationship="label">
            <Button className={styles.navBtn} style={{ right: '12px', ...panelStyle }} appearance="subtle" icon={<CaretRight24Regular />} onClick={(e) => { e.stopPropagation(); go(1) }} />
          </Tooltip>
        </>
      )}

      <div className={styles.controls} style={panelStyle} onClick={(e) => e.stopPropagation()}>
        {list && <span className={styles.zoomLabel}>{currentIndex + 1} / {list.length}</span>}
        <Tooltip content={t('workshop.zoomOut')} relationship="label">
          <Button className={styles.controlBtn} appearance="subtle" icon={<ZoomOut24Regular />} onClick={() => { cancelPendingTap(); zoomByStep(1 / WHEEL_STEP) }} />
        </Tooltip>
        <span className={styles.zoomLabel}>{percent}%</span>
        <Tooltip content={t('workshop.zoomIn')} relationship="label">
          <Button className={styles.controlBtn} appearance="subtle" icon={<ZoomIn24Regular />} onClick={() => { cancelPendingTap(); zoomByStep(WHEEL_STEP) }} />
        </Tooltip>
        <Tooltip content={t('workshop.resetZoom')} relationship="label">
          <Button className={styles.controlBtn} appearance="subtle" icon={<ArrowCounterclockwise24Regular />} onClick={() => { cancelPendingTap(); reset() }} />
        </Tooltip>
        <Tooltip content={t('workshop.openInBrowser')} relationship="label">
          <Button className={styles.controlBtn} appearance="subtle" icon={<ArrowMaximize24Regular />} onClick={(e) => { e.stopPropagation(); cancelPendingTap(); window.open(src, '_blank') }} />
        </Tooltip>
      </div>
    </div>,
    document.body,
  )
}
