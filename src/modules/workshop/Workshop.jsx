import { useState, useEffect, useCallback } from 'react'
import { makeStyles } from '@fluentui/react-components'
import { GameBar } from '../../components/common/GameBar'
import { useListMode } from '../../hooks/useListMode'
import { F95Page } from '../f95/F95Page'
import { BrowseMods } from './BrowseMods'
import { MyMods } from './MyMods'
import { Discussion } from './Discussion'
import SubscriptionRecords from '../subscribe/SubscriptionRecords'
import { useTabPrefetch } from '../../hooks/useTabPrefetch'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { usePlatform } from '../../hooks/usePlatform'
import { AnnouncementBanner } from '../../components/announcement/AnnouncementBanner'

const useStyles = makeStyles({
  root: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    gap: '8px',
  },
  content: {
    flex: 1,
    minHeight: 0,
    overflow: 'auto',
    position: 'relative',
  },
  tabContent: {
    height: '100%',
  },
  tabHidden: {
    display: 'none',
  },
})

// tab 顺序即预加载链：当前 tab 激活时预挂载下一个（云→讨论→F95→我的→订阅）
const TABS = ['browse', 'discuss', 'f95', 'my', 'records']
const DESKTOP_TABS = TABS.filter(tab => tab !== 'f95')
// 手机端没有下载安装能力，「订阅记录」页（桌面下载任务列表）整页不挂载
const MOBILE_TABS = ['browse', 'discuss', 'my']

export function Workshop({ onDiscussUnreadChange, initialModId, initialCommentId, onConsumeNavTarget }) {
  const [games, setGames] = useState({})
  const [list, setList] = useListMode('workshop')
  const [myModsVisible, setMyModsVisible] = useState(true)
  const setBrowseGame = useCallback(game => setGames(prev => ({ ...prev, browse: game })), [])
  const styles = useStyles()
  const { isMobile, isWindows } = usePlatform()
  const tabs = isMobile ? MOBILE_TABS : isWindows ? TABS : DESKTOP_TABS
  const isNarrow = useMediaQuery('(max-width: 768px)')

  // 窄屏：mod/讨论详情以覆盖层打开时，顶部 tabs 行整行收起来（整屏给正文）。
  // 记下是哪个 tab 打开了详情：详情开着时切到「我的/订阅」，那两个页面仍要有 tabs 行。
  // 详情页自己不放汉堡按钮（按需求，窄屏详情靠顶部返回按钮出栈），
  // 所以详情展开期间侧栏抽屉是暂时唤不出来的。
  const [detailOpenIn, setDetailOpenIn] = useState(null)
  const handleBrowseDetail = useCallback((open) => {
    setDetailOpenIn((prev) => (open ? 'browse' : (prev === 'browse' ? null : prev)))
  }, [])
  const handleDiscussDetail = useCallback((open) => {
    setDetailOpenIn((prev) => (open ? 'discuss' : (prev === 'discuss' ? null : prev)))
  }, [])
  const handleMyDetail = useCallback((open) => {
    setDetailOpenIn((prev) => (open ? 'my' : (prev === 'my' ? null : prev)))
  }, [])

  // 从 URL hash 恢复 tab（Ctrl+R 刷新后保持）；
  // 讨论详情跳转使用 #/discuss/<id>?comment=<cid> 前缀，也归入 discuss tab
  const getInitialTab = useCallback(() => {
    if (/^#\/discuss\//.test(window.location.hash)) return 'discuss'
    const m = window.location.hash.match(/^#\/workshop\/(\w+)/)
    // 手机端不认 records：残留 hash 一律回落到「云」
    return m && tabs.includes(m[1]) ? m[1] : 'browse'
  }, [tabs])
  const [subTab, setSubTab] = useState(getInitialTab)
  // 窄屏且当前 tab 上正开着详情 → 收起 tabs 行（含汉堡），整屏让给详情
  const hideTabsRow = isNarrow && detailOpenIn === subTab
  // 讨论区蓝点由 App 保存，切换页面时侧栏仍能显示。
  const markDiscussUnread = useCallback(() => {
    if (!/^#\/(discuss\/|workshop\/discuss)/.test(window.location.hash)) onDiscussUnreadChange?.(true)
  }, [onDiscussUnreadChange])
  useEffect(() => {
    if (subTab === 'discuss') onDiscussUnreadChange?.(false)
  }, [subTab, onDiscussUnreadChange])
  // 预加载链：当前 tab 激活时预挂载下一个 tab（云→讨论→我的→订阅），切换即时展示
  const { mounted } = useTabPrefetch(subTab, tabs)

  // 初始化时同步一次 hash（可能被其他组件覆盖）
  useEffect(() => {
    const tab = getInitialTab()
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (tab !== subTab) setSubTab(tab)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 外部跳转进入 mod 详情页（如订阅记录页的云 icon、用户资料弹窗），
  // App.jsx 设 hash 为 #/mod/<id> 并切到 workshop tab；
  // 这里监听 initialModId，强制把 subTab 切到 browse，BrowseMods 才会按 modKey 拉详情。
  useEffect(() => {
    if (initialModId === undefined || initialModId === null) return
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSubTab('browse')
  }, [initialModId])

  // 侧边栏「创意工坊」子菜单点击会设置 hash（#/workshop/<tab>），
  // 监听 hashchange 同步内部 tab，保证已在本页时也能切换。
  useEffect(() => {
    const onHashChange = () => {
      const tab = getInitialTab()
      setSubTab((prev) => (tab !== prev ? tab : prev))
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [getInitialTab])

  const switchable = subTab === 'browse' || subTab === 'discuss' || (subTab === 'my' && myModsVisible)
  return (
    <div className={styles.root}>
      <AnnouncementBanner />
      {!hideTabsRow && (
        <GameBar game={games[subTab] || 'all'} list={list}
          onGameChange={game => setGames(prev => ({ ...prev, [subTab]: game }))}
          onListChange={switchable ? setList : undefined} />
      )}

      <div className={styles.content}>
        {tabs.map((tab) => {
          // 未挂载（含未预加载）的 tab 不渲染；已挂载的保持挂载，仅切换显隐
          if (!mounted.has(tab)) return null
          const visible = tab === subTab
          const game = games[tab] || 'all'
          let content
          if (tab === 'browse') content = <BrowseMods game={game} onGameChange={setBrowseGame} list={list} active={visible} initialModId={initialModId} initialCommentId={initialCommentId} onConsumeNavTarget={onConsumeNavTarget} onDetailOpenChange={handleBrowseDetail} />
          else if (tab === 'f95') content = isWindows && <F95Page game={game} active={visible} />
          else if (tab === 'discuss') content = <Discussion game={game} list={list} active={visible} onNewContent={markDiscussUnread} onDetailOpenChange={handleDiscussDetail} />
          else if (tab === 'my') content = <MyMods game={game} list={list} onModsVisible={setMyModsVisible} active={visible} onDetailOpenChange={handleMyDetail} />
          else content = <SubscriptionRecords game={game} active={visible} />
          return (
            <div
              key={tab}
              className={`${styles.tabContent}${visible ? '' : ` ${styles.tabHidden}`}`}
            >
              {content}
            </div>
          )
        })}
      </div>
    </div>
  )
}
