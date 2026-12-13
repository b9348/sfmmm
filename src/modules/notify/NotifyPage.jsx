import { useState, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { makeStyles, Button, Switch } from '@fluentui/react-components'
import {
  Comment24Regular,
  Heart24Regular,
  Mail24Regular,
  PersonAccounts24Regular,
  Star24Regular,
  ThumbLike24Regular,
} from '@fluentui/react-icons'
import { F95Page } from '../f95/F95Page'
import { usePlatform } from '../../hooks/usePlatform'
import { LikeRecords } from '../likes/LikeRecords'
import ApplicationsPage from '../workshop/ApplicationsPage'
import MessageInbox from './MessageInbox'
import { useTabPrefetch } from '../../hooks/useTabPrefetch'
import { NarrowMenuButton } from '../../components/common/NarrowMenuButton'
import { GlassTabBar } from '../../components/common/GlassTabBar'
import { useNotification } from '../../contexts/NotificationContext'
import { runTask } from '../../services/appError'
import { sendTestWinToast } from '../../services/winToast'

const useStyles = makeStyles({
  root: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    gap: '8px',
  },
  // 窄屏的汉堡按钮和玻璃页签并排放在这一行里；整行吸顶，内容从玻璃下面滚过去
  tabsRow: {
    position: 'sticky',
    top: 0,
    zIndex: 20,
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    flexShrink: 0,
    minWidth: 0,
    padding: '6px 0 6px',
  },
  tabs: {
    flex: '1 1 auto',
    minWidth: 0,
    display: 'flex',
    alignItems: 'center',
    padding: '4px 2px',
    // 不再横向滚动：放不下时 GlassTabBar 自动切图标页签，
    // 避免玻璃条被窗口边缘切断 + 页面多出一条横向滚动条。
    overflow: 'visible',
  },
  content: {
    flex: 1,
    minHeight: 0,
    overflow: 'auto',
    // 玻璃条给折射镜头留的「房间」会横向伸出条外，窗口极窄时宁可裁掉
    // 这一段透明区，也不要冒出页面级横向滚动条
    overflowX: 'hidden',
    // 垂直滚动条出现/消失会改变可用宽度，页签按宽度均分就会跟着「变形」；
    // 常驻一条滚动条槽，宽度恒定
    scrollbarGutter: 'stable',
    position: 'relative',
  },
  // 页签下方的一条开关；只有 Windows 渲染，别处不占位
  toastRow: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '8px',
    flexShrink: 0,
    padding: '0 2px 8px',
  },
})

// 顺序与页签条/侧边栏一致（F95 已点赞在点赞之后、评分之前）
const TABS = ['replies', 'apps', 'likes', 'f95likes', 'rates', 'inbox']

/**
 * 通知页：顶部用 glisse 液态玻璃页签收纳 [回复, 申请, 点赞, F95 已点赞, 评分, 站内信] 六个 tab，
 * 与创意工坊/本地模组同构（hash 路由 #/notify/<tab>，侧边栏分组子菜单联动）。
 * 默认仍是回复；站内信复用 MessageInbox，申请/回复复用 ApplicationsPage（panel 单 section）。
 * 通过 useTabPrefetch 预加载下一个 tab，切换即时展示。
 */
export function NotifyPage({ onNavigate }) {
  const { t } = useTranslation()
  const { isWindows } = usePlatform()
  const styles = useStyles()
  // 桌面通知开关的真源在 NotificationContext（Rust 侧只拿它的快照）
  const { winToastEnabled, toggleWinToast } = useNotification()
  const [toastBusy, setToastBusy] = useState(false)
  const [testBusy, setTestBusy] = useState(false)

  // 从 URL hash 恢复 tab（Ctrl+R 刷新后保持）
  const getInitialTab = () => {
    const m = window.location.hash.match(/^#\/notify\/(\w+)/)
    return m && TABS.includes(m[1]) ? m[1] : 'replies'
  }
  const [subTab, setSubTab] = useState(getInitialTab)
  // 预加载链：当前 tab 激活时预挂载下一个 tab（按 TABS 顺序），切换即时展示
  const { mounted } = useTabPrefetch(subTab, TABS)

  // 页签列表给玻璃组件：文案随 i18n / 平台变化，useMemo 保持数组引用稳定，
  // GlassTabBar 的宽度测量只在这些真正变化时重跑
  const items = useMemo(() => [
    { value: 'replies', label: t('nav.replies') },
    { value: 'apps', label: t('nav.apps') },
    { value: 'likes', label: t('nav.likes') },
    ...(isWindows ? [{ value: 'f95likes', label: t('f95.givenLikes') }] : []),
    { value: 'rates', label: t('nav.rates') },
    { value: 'inbox', label: t('nav.inbox') },
  ], [t, isWindows])

  // 窄屏图标页签用的图标（宽屏是纯文字页签，不用这套）
  const icons = useMemo(() => ({
    replies: <Comment24Regular />,
    apps: <PersonAccounts24Regular />,
    likes: <Heart24Regular />,
    f95likes: <ThumbLike24Regular />,
    rates: <Star24Regular />,
    inbox: <Mail24Regular />,
  }), [])

  const handleTabSelect = (value) => {
    setSubTab(value)
    window.location.hash = `#/notify/${value}`
  }

  // 初始化时同步一次 hash（可能被其他组件覆盖）
  useEffect(() => {
    const tab = getInitialTab()
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (tab !== subTab) setSubTab(tab)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 侧边栏「通知」子菜单点击会设置 hash（#/notify/<tab>），
  // 监听 hashchange 同步内部 tab，保证已在本页时也能切换。
  useEffect(() => {
    const onHashChange = () => {
      const tab = getInitialTab()
      setSubTab((prev) => (tab !== prev ? tab : prev))
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  // 页签在窄窗口放不下时会自动切图标页签（见 GlassTabBar），无需额外滚动逻辑

  return (
    <div className={styles.root}>
      <div className={styles.content}>
        <div className={styles.tabsRow}>
          <NarrowMenuButton />
          <div className={styles.tabs}>
            <GlassTabBar
              ariaLabel={t('nav.notify')}
              items={items}
              icons={icons}
              value={subTab}
              onValueChange={handleTabSelect}
            />
          </div>
        </div>

        {/* 桌面通知：只有 WS 实时帧会弹，页面加载/切页自己拉的列表不会补弹 */}
        {isWindows && (
          <div className={styles.toastRow}>
            <Switch
              checked={winToastEnabled}
              disabled={toastBusy}
              label={t('notifyToast.enable')}
              onChange={(_, data) => {
                setToastBusy(true)
                runTask(() => toggleWinToast(data.checked), {
                  errorTitle: t('notifyToast.saveFailed'),
                }).finally(() => setToastBusy(false))
              }}
            />
            {/* 只在 pnpm tauri dev 下露出：正式包里没有这个按钮，用户不需要靠它排障 */}
            {import.meta.env.DEV && (
              <Button
                appearance="secondary"
                size="small"
                disabled={testBusy}
                onClick={() => {
                  setTestBusy(true)
                  runTask(() => sendTestWinToast(), {
                    errorTitle: t('notifyToast.testFailed'),
                  }).finally(() => setTestBusy(false))
                }}
              >
                {t('notifyToast.test')}
              </Button>
            )}
          </div>
        )}

        {TABS.map((tab) => {
          // 未挂载（含未预加载）的 tab 不渲染；已挂载的保持挂载，仅切换显隐
          if (!mounted.has(tab)) return null
          let content
          const visible = tab === subTab
          if (tab === 'likes') content = <LikeRecords panel="liked" visible={visible} />
          else if (tab === 'f95likes') content = isWindows && <F95Page active={visible} likedOnly />
          else if (tab === 'rates') content = <LikeRecords panel="rated" visible={visible} />
          else if (tab === 'inbox') content = <MessageInbox visible={visible} />
          else if (tab === 'apps') content = <ApplicationsPage panel="apps" onNavigate={onNavigate} visible={visible} />
          else content = <ApplicationsPage panel="notifs" onNavigate={onNavigate} visible={visible} />
          return (
            <div
              key={tab}
              // 不再给 100% 高度：让页面随内容长高、由外层 content 统一滚动，
              // 页签行才能真的压在滚动内容之上（玻璃里才有东西可折）
              style={{ display: tab === subTab ? undefined : 'none' }}
            >
              {content}
            </div>
          )
        })}
      </div>
    </div>
  )
}
