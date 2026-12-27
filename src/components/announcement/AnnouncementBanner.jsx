import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Text, makeStyles, mergeClasses, tokens } from '@fluentui/react-components'
import {
  CaretLeft16Regular, CaretRight16Regular, Dismiss16Regular, Info24Regular,
} from '@fluentui/react-icons'
import { useTranslation } from 'react-i18next'
import { useAnnouncement } from '../../contexts/AnnouncementContext'

// 多条横幅时自动轮播间隔；悬停/触摸/聚焦时暂停，减少动态偏好下不自动切换。
const AUTO_ADVANCE_MS = 8000
// 超过这个数量只显示计数，不再铺点阵，避免窄屏被进度点挤爆。
const MAX_DOTS = 8

const useStyles = makeStyles({
  banner: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    padding: '10px 8px 8px 12px',
    flexShrink: 0,
    overflow: 'hidden',
    borderRadius: tokens.borderRadiusMedium,
    border: `1px solid ${tokens.colorNeutralStroke1}`,
    backgroundColor: tokens.colorNeutralBackground2,
  },
  main: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '10px',
  },
  icon: {
    flexShrink: 0,
    color: tokens.colorBrandForeground1,
    marginTop: '2px',
  },
  text: {
    flex: 1,
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
  },
  title: {
    wordBreak: 'break-word',
  },
  body: {
    display: 'block',
    color: tokens.colorNeutralForeground2,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    maxHeight: '96px',
    overflowY: 'auto',
  },
  closeBtn: {
    flexShrink: 0,
    minWidth: 'auto',
    marginTop: '-2px',
  },
  footer: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: '2px',
    paddingLeft: '34px',
  },
  navBtn: {
    minWidth: 'auto',
  },
  progressInfo: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    minHeight: '24px',
  },
  dots: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
  },
  dot: {
    width: '6px',
    height: '6px',
    borderRadius: '50%',
    backgroundColor: tokens.colorNeutralStroke1,
    transition: 'background-color 0.2s ease',
  },
  dotActive: {
    backgroundColor: tokens.colorBrandBackground,
  },
  counter: {
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeSmall,
    lineHeight: '24px',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  // 自动轮播倒计时进度条：贴横幅底边，切换/暂停时归零重走
  progressTrack: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: '2px',
    backgroundColor: tokens.colorNeutralStroke2,
    pointerEvents: 'none',
  },
  progressFill: {
    width: '100%',
    height: '100%',
    backgroundColor: tokens.colorBrandBackground,
    transformOrigin: 'left center',
    transform: 'scaleX(0)',
  },
})

function prefersReducedMotion() {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * 创意工坊顶部公告横幅：由 Workshop 在 TabList 上方渲染，所有子页签共用。
 * 多条横幅组成轮播：可前后切换、显示进度（点阵 + 计数 + 自动切换进度条）、可关闭。
 * 每条首次实际展示时自动写本机 SQLite，之后永久不再展示。
 */
export function AnnouncementBanner() {
  const { banners, markBannerShown, dismissBanners } = useAnnouncement()
  const { t } = useTranslation()
  const styles = useStyles()

  const [currentId, setCurrentId] = useState(null)
  const [paused, setPaused] = useState(false)
  const progressRef = useRef(null)

  const count = banners.length
  const foundIndex = banners.findIndex((item) => item.id === currentId)
  const index = foundIndex >= 0 ? foundIndex : 0
  const current = count > 0 ? banners[index] : null
  const currentKey = current?.id ?? null

  // 当前展示到的这一条才记为已展示；切换过去后同样写入已读
  useEffect(() => {
    if (currentKey != null) markBannerShown(currentKey)
  }, [currentKey, markBannerShown])

  const goTo = useCallback((dir) => {
    if (banners.length <= 1) return
    const cur = Math.max(0, banners.findIndex((item) => item.id === currentKey))
    const next = banners[(cur + dir + banners.length) % banners.length]
    if (next) setCurrentId(next.id)
  }, [banners, currentKey])

  // 自动轮播：每 AUTO_ADVANCE_MS 切下一条，进度条同步填充；暂停/切换后从 0 重新计时
  useEffect(() => {
    const bar = progressRef.current
    if (bar) bar.style.transform = 'scaleX(0)'
    if (banners.length <= 1 || paused || currentKey == null || prefersReducedMotion()) return undefined

    let rafId = 0
    let start = 0
    const tick = (now) => {
      if (!start) start = now
      const progress = Math.min(1, (now - start) / AUTO_ADVANCE_MS)
      if (bar) bar.style.transform = `scaleX(${progress})`
      if (progress >= 1) {
        setCurrentId((prevId) => {
          const i = banners.findIndex((item) => item.id === prevId)
          const nextIndex = ((i < 0 ? 0 : i) + 1) % banners.length
          return banners[nextIndex]?.id ?? prevId
        })
        return
      }
      rafId = requestAnimationFrame(tick)
    }
    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [banners, currentKey, paused])

  if (!current) return null

  const resumeIfFocusOutside = (e) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setPaused(false)
  }

  return (
    <div
      className={styles.banner}
      role="region"
      aria-label={t('announcement.bannerLabel')}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={resumeIfFocusOutside}
      onPointerDown={(e) => { if (e.pointerType !== 'mouse') setPaused(true) }}
      onPointerUp={(e) => { if (e.pointerType !== 'mouse') setPaused(false) }}
      onPointerCancel={(e) => { if (e.pointerType !== 'mouse') setPaused(false) }}
    >
      <div className={styles.main}>
        <Info24Regular aria-hidden className={styles.icon} />
        <div className={styles.text}>
          <Text weight="semibold" className={styles.title}>{current.title}</Text>
          {current.body && <Text size="small" className={styles.body}>{current.body}</Text>}
        </div>
        <Button
          className={styles.closeBtn}
          appearance="subtle"
          size="small"
          icon={<Dismiss16Regular />}
          aria-label={t('announcement.close')}
          title={t('announcement.close')}
          onClick={dismissBanners}
        />
      </div>

      {count > 1 && (
        <>
          <div className={styles.footer}>
            <Button
              className={styles.navBtn}
              appearance="subtle"
              size="small"
              icon={<CaretLeft16Regular />}
              aria-label={t('announcement.prev')}
              title={t('announcement.prev')}
              onClick={() => goTo(-1)}
            />
            <div
              className={styles.progressInfo}
              aria-label={t('announcement.progress', { current: index + 1, total: count })}
            >
              {count <= MAX_DOTS && (
                <span className={styles.dots} aria-hidden="true">
                  {banners.map((item, i) => (
                    <span
                      key={item.id}
                      className={mergeClasses(styles.dot, i === index && styles.dotActive)}
                    />
                  ))}
                </span>
              )}
              <span className={styles.counter}>{index + 1} / {count}</span>
            </div>
            <Button
              className={styles.navBtn}
              appearance="subtle"
              size="small"
              icon={<CaretRight16Regular />}
              aria-label={t('announcement.next')}
              title={t('announcement.next')}
              onClick={() => goTo(1)}
            />
          </div>
          <div className={styles.progressTrack} aria-hidden="true">
            <div ref={progressRef} className={styles.progressFill} />
          </div>
        </>
      )}
    </div>
  )
}
