import { classifyPost, filterGame } from '../workshop/gameFilter'
import { useState, useEffect, useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getDb } from '../../services/dbHelper'
import { useUserNav } from '../../contexts/useUserNav'
import { LANG_LABELS } from '../../i18n/languages'
import { formatSpeed } from '../../utils/formatSpeed'
import { localizeError, bestEffort } from '../../services/appError'
import {
  Card, Text, Button, Badge, ProgressBar,
  Popover, PopoverTrigger, PopoverSurface,
  MenuList, MenuItem,
  TabList, Tab,
  makeStyles, tokens,
} from '@fluentui/react-components'
import {
  ArrowSync24Regular, Dismiss24Regular, Folder24Regular,
  ArrowDownload24Regular, ErrorCircle24Regular,
  BoxMultiple24Regular,
} from '@fluentui/react-icons'
import { CategoryBadge } from '../../components'
import { MarkdownInline } from '../../components/common/RichTextEditor'
import { invoke as openFolder } from '@tauri-apps/api/core'

const useStyles = makeStyles({
  root: {
    display: 'flex',
    flexDirection: 'column',
    padding: '16px',
    gap: '12px',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    flexShrink: 0,
  },
  title: {
    fontWeight: '600',
    fontSize: tokens.fontSizeBase500,
    margin: 0,
  },
  meta: {
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeSmall,
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    minHeight: 0,
  },
  row: {
    display: 'grid',
    gridTemplateColumns: '1fr auto',
    gap: '8px',
    padding: '12px',
    alignItems: 'center',
    cursor: 'pointer',
  },
  tabs: {
    marginBottom: '4px',
  },
  tabEmpty: {
    padding: '24px 8px',
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeSmall,
  },
  rowMain: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    minWidth: 0,
  },
  rowTop: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  rowMeta: {
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeSmall,
  },
  // 与工坊卡片 ModCard.description 一致：两行截断，淡色小字
  description: {
    display: '-webkit-box',
    WebkitLineClamp: '2',
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeSmall,
    lineHeight: '1.4',
  },
  rowActions: {
    display: 'flex',
    gap: '4px',
    alignItems: 'center',
  },
  errorText: {
    color: tokens.colorPaletteRedForeground2,
    fontSize: tokens.fontSizeSmall,
    marginTop: '4px',
  },
  empty: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '8px',
    padding: '48px 16px',
    color: tokens.colorNeutralForeground2,
  },
})

function statusBadge(t, status) {
  const map = {
    pending:      { appearance: 'ghost',   color: 'neutral' },
    downloading:  { appearance: 'inform',  color: 'brand'   },
    extracting:   { appearance: 'inform',  color: 'brand'   },
    recording:    { appearance: 'inform',  color: 'brand'   },
    done:         { appearance: 'filled',  color: 'success' },
    uninstalled:  { appearance: 'filled',  color: 'severe'  },
    failed:       { appearance: 'filled',  color: 'danger'  },
    cancelled:    { appearance: 'ghost',   color: 'severe'  },
  }
  const conf = map[status] || map.pending
  return (
    <Badge appearance={conf.appearance} color={conf.color}>
      {t(`subscriptions.status.${status}`, status)}
    </Badge>
  )
}

function isRunning(status) {
  return ['pending', 'downloading', 'extracting', 'recording'].includes(status)
}

// 订阅任务 category → 本地模组页内部 tab 映射
// （dll/folder/composite 都在 BepInEx/plugins 下 → mods；v1/v2 各自对应）
const LOCAL_TAB_BY_CATEGORY = { v1: 'v1', v2: 'v2' }

function SubscriptionRecords({ game = 'all', active = true }) {
  const { t } = useTranslation()
  const styles = useStyles()
  const { openMod, openLocalMods } = useUserNav()
  const [tasks, setTasks] = useState([])
  const [loading, setLoading] = useState(true)
  // 已退订记录单独一个页签，不再与正常订阅记录上下混排
  const [listTab, setListTab] = useState('active')

  // 前往创意工坊查看该 mod 详情页（按 mod_key 跳转），与 MissionFolder.handleViewDetail 一致
  const handleViewDetail = useCallback((modKey) => {
    if (!modKey) return
    openMod(modKey)
  }, [openMod])

  // 前往本地模组页查看：按 category 映射到 LocalMods 内部 tab，并携带 modKey 供定位高亮
  // （dll/folder/composite 都在 BepInEx/plugins 下 → mods；v1/v2 各自对应）
  const handleViewLocalMods = useCallback((category, modKey) => {
    openLocalMods(LOCAL_TAB_BY_CATEGORY[category] || 'mods', modKey)
  }, [openLocalMods])

  const refresh = useCallback(async () => {
    try {
      const rows = await invoke('db_list_subscription_tasks', { statusFilter: null, limit: 200 })
      // translations 后端按 JSON 字符串原样存，前端解析为对象供渲染取对应语言文件名；
      // 解析失败兜底为空对象，不阻断整页
      rows.forEach(r => {
        r.translations = (() => {
          try { return JSON.parse(r.translations || '{}') || {} } catch { return {} }
        })()
      })
      // done 行校验 installed_workshop_mods 是否还在——不在改显已退订（虚拟态，不回写 SQLite）
      // 与 db_subscribe_mod 的去重校验逻辑呼应：done 但安装记录不在 = 已被退订失效
      const doneRows = rows.filter(r => r.status === 'done')
      let uninstalledKeys = new Set()
      if (doneRows.length > 0) {
        try {
          const db = await getDb()
          const keys = doneRows.map(r => r.modKey)
          const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ')
          const existing = await db.select(
            `SELECT DISTINCT mod_key FROM installed_workshop_mods WHERE mod_key IN (${placeholders})`,
            keys
          )
          const stillInstalled = new Set(existing.map(r => r.mod_key))
          uninstalledKeys = new Set(keys.filter(k => !stillInstalled.has(k)))
        } catch (e) {
          console.warn('[SubscriptionRecords] 校验安装记录失败:', e)
        }
      }
      if (uninstalledKeys.size > 0) {
        rows.forEach(r => {
          if (r.status === 'done' && uninstalledKeys.has(r.modKey)) {
            r.status = 'uninstalled'
          }
        })
      }
      // 新记录覆盖旧记录（前端展示层兜底）：同 mod_key + version + lang_code 只保留 id 最大的一条。
      // 历史遗留场景：旧 failed 行 + 新 done(已退订) 行并存——修复前 failed/cancelled 行从不清理，
      // 首次订阅失败留下 failed，重试成功后退订，done 行虚拟显示为已退订，导致同 mod 同版本两条。
      // 后端 db_subscribe_mod 已在新订阅时清理同 mod+版本+hash+语言的旧 failed/cancelled 行，
      // 这里对既有数据做展示层去重，不回写 SQLite。
      const latestById = new Map()
      for (const r of rows) {
        const key = `${r.modKey}|${r.version}|${r.langCode || ''}`
        const prev = latestById.get(key)
        if (!prev || r.id > prev.id) latestById.set(key, r)
      }
      const deduped = [...latestById.values()].sort((a, b) => b.id - a.id)
      setTasks(deduped)
    } catch (e) {
      console.warn('[SubscriptionRecords] 查询任务失败:', e)
    } finally {
      setLoading(false)
    }
  }, [])

  // 事件驱动的 refresh 去重：新任务的进度帧约 400ms 一发，事件里查不到行时
  // 若每帧都 refresh，会把唯一 MySQL 连接一直占住，列表也会反复重排。
  // 这里合并成"最多每 1s 一次"，并保证正在刷新时不叠加请求。
  const refreshInFlightRef = useRef(false)
  const refreshPendingRef = useRef(false)
  const refreshTimerRef = useRef(null)
  // refresh 的稳定引用：scheduleRefresh 要恒定（不进 effect 依赖、不随渲染重建），
  // 但它内部调用的取数函数是最新的那个
  const refreshRef = useRef(refresh)
  useEffect(() => { refreshRef.current = refresh }, [refresh])

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) return
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null
      if (refreshInFlightRef.current) {
        // 上一轮还没回来：只记一个"待补一次"，不叠加并发请求
        refreshPendingRef.current = true
        return
      }
      refreshInFlightRef.current = true
      // 用循环而非递归处理"期间又来了调度"：自引用会命中 react-hooks/immutability
      ;(async () => {
        try {
          do {
            refreshPendingRef.current = false
            await refreshRef.current()
          } while (refreshPendingRef.current)
        } finally {
          refreshInFlightRef.current = false
        }
      })()
    }, 1000)
  }, [])
  useEffect(() => () => {
    if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current)
  }, [])

  // 挂载即拉取并监听全局进度：Workshop 用 useTabPrefetch 只挂载当前 + 预加载的下一个 tab，
  // 预加载目标在后台提前请求，切换即时展示；避免冷启动多个页面查询挤在唯一连接上排队
  useEffect(() => {
    // 挂载即拉取：refresh 为命名异步取数函数，setState 均在 await 之后，
    // 属挂载取数的合法场景（渲染期无法启动副作用），规则对命名函数保守误报，故豁免
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refresh()
    // 全局进度事件：后台任务 emit 广播，此页刷新对应行进度
    // listen() 返回 Promise<UnlistenFn>，保存 Promise 供 cleanup 使用：
    // 卸载时 Promise 可能尚未落定，不能依赖已赋值的局部变量
    const listenerPromise = listen('subscription-progress', (ev) => {
      const payload = ev.payload || {}
      const tid = payload.taskId
      setTasks(prev => {
        const idx = prev.findIndex(t => t.id === tid)
        // 若 payload 对应任务不在当前列表（用户从未进过本页或新建任务后表里还没拉到），
        // 先触发一次 refresh 把表里最新任务拉回来，再由后续 emit 增量更新。
        // 用 scheduleRefresh 去重：新任务的进度帧 400ms 一发，逐帧 refresh 会把
        // 唯一 MySQL 连接占满，还会让列表反复重排。
        if (idx === -1) {
          scheduleRefresh()
          return prev
        }
        const next = [...prev]
        next[idx] = {
          ...next[idx],
          status: payload.status,
          percent: payload.percent,
          stage: payload.stage,
          error: payload.error || next[idx].error,
          speed: payload.speed ?? 0,
          // done 事件带回写回后的安装根目录（composite 为收窄结果），
          // 只更新对应行；其余阶段不带 targetDir，不改动已有值
          ...(payload.targetDir ? { targetDir: payload.targetDir } : {}),
        }
        return next
      })
    })
    listenerPromise.catch(() => {})
    return () => {
      // 等 Promise 落定后取消监听，避免卸载时 unlisten 尚未可用导致监听器泄漏
      listenerPromise.then(fn => fn()).catch(() => {})
    }
  }, [refresh, scheduleRefresh])

  // 常驻挂载下，从隐藏回到可见（再次进入该 tab）时重新拉取，避免列表数据过期；
  // 首次展示（预加载目标）不重复拉取，直接呈现预加载结果
  const wasShown = useRef(false)
  useEffect(() => {
    if (!active) return
    if (wasShown.current) {
      refresh()
    }
    wasShown.current = true
  }, [active, refresh])

  const cancelTask = async (taskId) => {
    // 取消失败只记日志：任务可能已经结束，弹提示反而让用户以为操作没生效
    await bestEffort(async () => {
      // db_cancel_subscription 声明了 rename_all = "snake_case"，参数键必须是 task_id
      await invoke('db_cancel_subscription', { task_id: taskId })
      refresh()
    }, '取消订阅任务')
  }

  const openDir = async (dir) => {
    if (!dir) return
    await bestEffort(openFolder('open_folder', { path: dir }), '打开任务目录')
  }

  const runningCount = tasks.filter(t => isRunning(t.status)).length
  const doneCount = tasks.filter(t => t.status === 'done').length
  const failedCount = tasks.filter(t => t.status === 'failed').length
  // 已退订记录单独一个页签，避免与正常订阅记录混排
  const filtered = filterGame(tasks, game, task => classifyPost(
    [task.modKey, task.displayName, task.translations?.[task.langCode]?.name].join(' '), task.description,
  ))
  const activeTasks = filtered.filter(t => t.status !== 'uninstalled')
  const uninstalledTasks = filtered.filter(t => t.status === 'uninstalled')
  const visibleTasks = listTab === 'uninstalled' ? uninstalledTasks : activeTasks

  const renderTask = (task) => {
    // 对应语言文件名优先（与工坊卡片 ModCard/MyMods 一致）：translations[lang].name → displayName → modKey 兜底
    const langName = task.translations?.[task.langCode]?.name || task.displayName || task.modKey || `#${task.id}`
    return (
      <Popover key={task.id} openOnContext withArrow positioning="below-start">
        <PopoverTrigger disableButtonEnhancement>
          <Card
            className={styles.row}
            role={task.modKey ? 'button' : undefined}
            tabIndex={task.modKey ? 0 : undefined}
            onClick={() => task.modKey && handleViewDetail(task.modKey)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && task.modKey) handleViewDetail(task.modKey)
            }}
          >
            <div className={styles.rowMain}>
              <div className={styles.rowTop}>
                {statusBadge(t, task.status)}
                <Text weight="semibold">{langName}</Text>
                {task.version && <Badge appearance="outline" size="small">v{task.version}</Badge>}
                {task.langCode && <Badge appearance="outline" size="small">{LANG_LABELS[task.langCode] || task.langCode}</Badge>}
                <CategoryBadge category={task.category} />
                <Text className={styles.rowMeta}>{task.modKey}</Text>
              </div>
              {task.description && (
                <Text className={styles.description}><MarkdownInline markdown={task.description} /></Text>
              )}
              {isRunning(task.status) && (
                <>
                  <ProgressBar value={task.percent / 100} />
                  {task.stage === 'downloading' && task.speed > 0 && (
                    <Text className={styles.rowMeta}>{formatSpeed(task.speed)}</Text>
                  )}
                </>
              )}
              {task.status === 'done' && task.targetDir && (
                <Text className={styles.rowMeta}>{task.targetDir}</Text>
              )}
              {task.status === 'failed' && task.error && (
                <div className={styles.errorText}>
                  <ErrorCircle24Regular style={{ fontSize: '12px', verticalAlign: 'middle' }} /> {localizeError(t, task.error)}
                </div>
              )}
              {task.status === 'cancelled' && (
                <Text className={styles.rowMeta}>{t('subscriptions.cancelledNote')}</Text>
              )}
            </div>
            <div className={styles.rowActions}>
              {isRunning(task.status) && (
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<Dismiss24Regular />}
                  onClick={(e) => {
                    e.stopPropagation()
                    cancelTask(task.id)
                  }}
                >
                  {t('subscriptions.cancel')}
                </Button>
              )}
            </div>
          </Card>
        </PopoverTrigger>
        <PopoverSurface style={{ padding: '4px' }}>
          <MenuList>
            <MenuItem onClick={() => handleViewDetail(task.modKey)} disabled={!task.modKey}>
              {t('mods.menuViewDetail')}
            </MenuItem>
            {task.status !== 'uninstalled' && (
              <MenuItem
                icon={<BoxMultiple24Regular />}
                onClick={() => handleViewLocalMods(task.category, task.modKey)}
              >
                {t('subscriptions.viewInLocalMods')}
              </MenuItem>
            )}
            {task.status === 'done' && task.targetDir && (
              <MenuItem icon={<Folder24Regular />} onClick={() => openDir(task.targetDir)}>
                {t('subscriptions.openDir')}
              </MenuItem>
            )}
          </MenuList>
        </PopoverSurface>
      </Popover>
    )
  }

  return (
    <div className={styles.root}>
      <div className={styles.header}>
        <div>
          <h2 className={styles.title}>{t('subscriptions.title')}</h2>
          <div className={styles.meta}>
            {t('subscriptions.summary', { running: runningCount, done: doneCount, failed: failedCount })}
          </div>
        </div>
        <Button
          icon={<ArrowSync24Regular />}
          appearance="subtle"
          onClick={refresh}
          disabled={loading}
        >
          {t('subscriptions.refresh')}
        </Button>
      </div>

      {tasks.length === 0 ? (
        <div className={styles.empty}>
          <ArrowDownload24Regular style={{ fontSize: '32px' }} />
          <Text>{t('subscriptions.empty')}</Text>
        </div>
      ) : (
        <>
          <TabList
            className={styles.tabs}
            selectedValue={listTab}
            onTabSelect={(_, d) => setListTab(d.value)}
          >
            <Tab value="active">{t('subscriptions.tabActive')} ({activeTasks.length})</Tab>
            <Tab value="uninstalled">{t('subscriptions.tabUnsubscribed')} ({uninstalledTasks.length})</Tab>
          </TabList>
          <div className={styles.list}>
            {visibleTasks.length === 0 ? (
              <Text className={styles.tabEmpty}>
                {game !== 'all' ? t('workshop.gameEmpty') : listTab === 'uninstalled'
                  ? t('subscriptions.emptyUnsubscribed')
                  : t('subscriptions.empty')}
              </Text>
            ) : visibleTasks.map(renderTask)}
          </div>
        </>
      )}
    </div>
  )
}

export default SubscriptionRecords
