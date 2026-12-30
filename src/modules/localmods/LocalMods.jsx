import { useState, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge, Button, TabList, Tab, Tooltip, makeStyles, tokens } from '@fluentui/react-components'
import { ArrowSync24Regular } from '@fluentui/react-icons'
import { MissionFolder } from '../missions'
import { SaveManagement } from '../saves'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { GameBar } from '../../components/common/GameBar'
import { useListMode } from '../../hooks/useListMode'
import { useUserNav } from '../../contexts/useUserNav'
import { useUpdateCenter } from '../../contexts/UpdateCenterContext'
import { formatBadge, tabForCategory } from '../../utils/updateBadge'
import { UpdateCenterDialog } from './UpdateCenterDialog'

const useStyles = makeStyles({
  root: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    gap: '8px',
  },
  tabs: {
    flexShrink: 0,
    '& [role="tab"]': { minWidth: '64px' },
    '& [role="tab"] + [role="tab"]': { borderLeft: '1px solid ' + tokens.colorNeutralStroke2 },
  },
  updateButton: {
    flexShrink: 0,
  },
  content: {
    flex: 1,
    minHeight: 0,
    overflow: 'auto',
    position: 'relative',
  },
})

// 子 tab → MissionFolder 的游戏目录子文件夹映射
const SUBFOLDER_BY_TAB = {
  mods: 'BepInEx/plugins',
  v1: 'CustomMissions',
  v2: 'CustomMissions2',
}

const PAGE_STALE_MS = 15 * 60_000

/**
 * 本地模组页：内部 TabList 收纳 [模组, v1, v2] 三个 tab，
 * 与创意工坊页同构（hash 路由 #/localmods/<tab>，侧边栏模组和存档联动）。
 * 仅挂载当前 tab 对应的 MissionFolder（切 tab 用 key 隔离状态）。
 */
export function LocalMods({ config, onUninstall, refreshKey }) {
  const { t } = useTranslation()
  const styles = useStyles()
  const [list, setList] = useListMode('local')
  const isNarrow = useMediaQuery('(max-width: 768px)')
  const { counts, refresh, checking } = useUpdateCenter()
  const { openMod } = useUserNav()
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false)

  // 从 URL hash 恢复 tab（Ctrl+R 刷新后保持）
  const getInitialTab = () => {
    const m = window.location.hash.match(/^#\/localmods\/(\w+)/)
    return m && ['mods', 'v1', 'v2', 'saves'].includes(m[1]) ? m[1] : 'mods'
  }
  // 从 URL hash 恢复待定位 mod_key（#/localmods/<tab>?mod=<key>，订阅记录跳转携带）
  const getFocusModKey = () => {
    const m = window.location.hash.match(/[?&]mod=([^&]+)/)
    return m ? decodeURIComponent(m[1]) : null
  }
  const [subTab, setSubTab] = useState(getInitialTab)
  const [focusModKey, setFocusModKey] = useState(getFocusModKey)

  const handleTabSelect = (_, d) => {
    setSubTab(d.value)
    window.location.hash = `#/localmods/${d.value}`
  }

  const openUpdateCenter = () => {
    setUpdateDialogOpen(true)
    // 手动入口不受 3 小时周期限制；Provider 内部仍做 10 秒去抖与单飞。
    refresh({ force: true, reason: 'manual' })
  }

  const handleViewUpdate = (item) => {
    const tab = tabForCategory(item.category)
    setSubTab(tab)
    setFocusModKey(item.modKey)
    window.location.hash = `#/localmods/${tab}?mod=${encodeURIComponent(item.modKey)}`
    setUpdateDialogOpen(false)
  }

  const handleOpenWorkshop = (item) => {
    if (!item?.modKey) return
    setUpdateDialogOpen(false)
    openMod(item.modKey)
  }

  // 初始化时同步一次 hash（可能被其他组件覆盖）
  useEffect(() => {
    const tab = getInitialTab()
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (tab !== subTab) setSubTab(tab)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 侧边栏点击会设置 hash（#/localmods/<tab>），
  // 监听 hashchange 同步内部 tab 与待定位 mod_key（外部跳转可携带 ?mod=<key>）。
  useEffect(() => {
    const onHashChange = () => {
      const tab = getInitialTab()
      setSubTab((prev) => (tab !== prev ? tab : prev))
      setFocusModKey(getFocusModKey())
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  // 页签条窄窗口下靠横向滑动展示全部页签：切页后把当前页签滚回可视区
  // （与创意工坊/提醒页同一套兜底，避免激活项停在屏幕外）
  const tabsRef = useRef(null)
  useEffect(() => {
    tabsRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [subTab])

  // 进入/切到本地模组页：距上次成功超过 15 分钟才检查；Provider 另有 60 秒最小间隔。
  useEffect(() => {
    refresh({ reason: 'page', staleAfter: PAGE_STALE_MS })
  }, [refresh, subTab])

  return (
    <div className={styles.root}>
      <GameBar local game="sfm" list={list} onListChange={subTab === 'saves' ? undefined : setList}>
        <Tooltip content={t('mods.updateCenter.button')} relationship="label">
          <Button
            className={styles.updateButton}
            size={isNarrow ? 'small' : 'medium'}
            appearance="subtle"
            icon={<ArrowSync24Regular />}
            disabled={checking}
            onClick={openUpdateCenter}
          >
            {!isNarrow && t('mods.updateCenter.button')}
            {counts.total > 0 && (
              <Badge appearance="filled" color="brand" size="small" style={{ marginLeft: 5 }}>{formatBadge(counts.total)}</Badge>
            )}
          </Button>
        </Tooltip>
      </GameBar>
      {subTab !== 'saves' && (
        <TabList ref={tabsRef} className={styles.tabs} size="small"
          aria-label={t('workshop.type')} selectedValue={subTab} onTabSelect={handleTabSelect}>
          {Object.keys(SUBFOLDER_BY_TAB).map(key => (
            <Tab key={key} value={key}>
              {key === 'mods' ? 'DLL' : key.toUpperCase()}
              {counts[key] > 0 && <Badge size="small" style={{ marginLeft: 5 }}>{formatBadge(counts[key])}</Badge>}
            </Tab>
          ))}
        </TabList>
      )}

      <div className={styles.content}>
        {subTab === 'saves' ? (
          <SaveManagement />
        ) : (
          <MissionFolder
            key={`localmods-${subTab}-${config?.game_path || ''}-${refreshKey || 0}`}
            list={list}
            config={config}
            subfolder={SUBFOLDER_BY_TAB[subTab]}
            onUninstall={onUninstall}
            focusModKey={focusModKey}
          />
        )}
      </div>

      <UpdateCenterDialog
        open={updateDialogOpen}
        onOpenChange={setUpdateDialogOpen}
        onViewMod={handleViewUpdate}
        onOpenWorkshop={handleOpenWorkshop}
      />
    </div>
  )
}
