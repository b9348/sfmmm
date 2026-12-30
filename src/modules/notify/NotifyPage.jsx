import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { makeStyles, Button, Switch, TabList, Tab, Badge } from '@fluentui/react-components'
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
import { useMediaQuery } from '../../hooks/useMediaQuery'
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
  tabsRow: { display: 'flex', alignItems: 'center', gap: '4px', minWidth: 0 },
  tabs: { flex: 1, minWidth: 0, overflowX: 'auto', scrollbarWidth: 'thin' },
  content: {
    flex: 1,
    minHeight: 0,
    overflow: 'auto',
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

const TABS = ['replies', 'apps', 'likes', 'f95likes', 'rates', 'inbox']
const STANDARD_TABS = TABS.filter(tab => tab !== 'f95likes')

/**
 * 通知入口显示总未读数，页头按类型切换并保留 #/notify/<tab> 路由。
 * 默认仍是回复；站内信复用 MessageInbox，申请/回复复用 ApplicationsPage（panel 单 section）。
 * 通过 useTabPrefetch 预加载下一个 tab，切换即时展示。
 */
export function NotifyPage({ onNavigate }) {
  const { t } = useTranslation()
  const { isWindows } = usePlatform()
  const tabs = isWindows ? TABS : STANDARD_TABS
  const styles = useStyles()
  // 桌面通知开关的真源在 NotificationContext（Rust 侧只拿它的快照）
  const { unread, winToastEnabled, toggleWinToast } = useNotification()
  const [toastBusy, setToastBusy] = useState(false)
  const [testBusy, setTestBusy] = useState(false)

  // 从 URL hash 恢复 tab（Ctrl+R 刷新后保持）
  const getInitialTab = useCallback(() => {
    const m = window.location.hash.match(/^#\/notify\/(\w+)/)
    return m && tabs.includes(m[1]) ? m[1] : 'replies'
  }, [tabs])
  const [subTab, setSubTab] = useState(getInitialTab)
  // 预加载链：当前 tab 激活时预挂载下一个 tab（按 TABS 顺序），切换即时展示
  const { mounted } = useTabPrefetch(subTab, tabs)

  const narrow = useMediaQuery('(max-width: 768px)')
  const counts = { replies: unread.notifications, apps: unread.applications, inbox: unread.messages }
  const items = useMemo(() => [
    { value: 'replies', label: t('nav.replies') },
    { value: 'apps', label: t('nav.apps') },
    { value: 'likes', label: t('nav.likes') },
    ...(isWindows ? [{ value: 'f95likes', label: t('f95.givenLikes') }] : []),
    { value: 'rates', label: t('nav.rates') },
    { value: 'inbox', label: t('nav.inbox') },
  ], [t, isWindows])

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

  // 监听 hashchange 同步内部 tab，保证已在本页时也能切换。
  useEffect(() => {
    const onHashChange = () => {
      const tab = getInitialTab()
      setSubTab((prev) => (tab !== prev ? tab : prev))
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [getInitialTab])

  const tabsRef = useRef(null)
  useEffect(() => {
    tabsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [subTab])

  return (
    <div className={styles.root}>
      <div className={styles.tabsRow}>
        <NarrowMenuButton />
        <TabList ref={tabsRef} className={styles.tabs} aria-label={t('nav.notify')}
          size={narrow ? 'small' : 'medium'} selectedValue={subTab}
          onTabSelect={(_, data) => handleTabSelect(data.value)}>
          {items.map(({ value, label }) => (
            <Tab key={value} value={value} icon={narrow ? undefined : icons[value]}>
              {label}
              {counts[value] > 0 && <Badge size="small" style={{ marginLeft: 5 }}>{counts[value] > 99 ? '99+' : counts[value]}</Badge>}
            </Tab>
          ))}
        </TabList>
      </div>
      <div className={styles.content}>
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

        {tabs.map((tab) => {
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
