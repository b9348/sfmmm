import { classifyPost, filterGame } from './gameFilter'
import { useState, useEffect, useCallback, useRef } from 'react'
import {
  Spinner,
  makeStyles, tokens,
  Toast, ToastBody, ToastTitle, useToastController,
} from '@fluentui/react-components'
import {
  ArrowClockwise24Regular,
  Add24Regular,
} from '@fluentui/react-icons'
import { useTranslation } from 'react-i18next'
import { listDiscussions, getDiscussionDetail } from '../../services/workshopApi'
import { commentIdFromHash, consumeEntryPoint, discardEntryPoint, peekEntryPoint, restoreScroll } from '../../utils/navReturn'
import { isDetailHash, previousView, restoreView } from '../../utils/navHistory'
import { formatDbError, isConnectivityError } from '../../services/dbCall'
import { getConfig, setConfig } from '../../services/dbHelper'
import { DiscussionCard } from './DiscussionCard'
import { DiscussionDetailPage } from './DiscussionDetailPage'
import { CreateDiscussionPage } from './CreateDiscussionPage'
import { getDiscussionSortOptions } from './discussionSort'
import { useAuth } from '../../contexts/useAuth'
import { usePagePrefetch } from '../../hooks/usePagePrefetch'
import { useGridColumns } from '../../hooks/useGridColumns'
import { usePersistedNumber } from '../../hooks/usePersistedNumber'
import { useHoverPrefetch } from '../../hooks/useHoverPrefetch'
import { Pagination, AsyncView, LoginDialog, FloatingActions, EmptyState, OfflineCacheNotice, ListToolbar } from '../../components'
import { useMouseBackButton } from '../../hooks/useMouseBackButton'
import { useListViewHistory } from '../../hooks/useListViewHistory'

function hashMatchesDiscussion(hash, id) {
  const m = String(hash || '').match(/^#\/discuss\/(\d+)/)
  return !!m && parseInt(m[1], 10) === Number(id)
}

const useStyles = makeStyles({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    height: '100%',
    minHeight: 0,
  },
  content: {
    flex: 1,
    minHeight: 0,
    overflow: 'auto',
    position: 'relative',
  },
  grid: {
    display: 'grid',
    gap: '12px',
  },
  detailOverlay: {
    position: 'fixed',
    zIndex: 1000,
    backgroundColor: tokens.colorNeutralBackground2,
    overflow: 'hidden',
    display: 'flex',
    flexDirection: 'column',
  },
  // 详情导航栈：下层保持挂载但隐藏，返回时不重新拉评论
  detailLayerTop: {
    display: 'contents',
  },
  detailLayerHidden: {
    display: 'none',
  },
})

/** 详情是从「我的 - 我的发帖/回复」进来的（hash 带 from=my）：返回时回「我的」页 */
function openedFromMine(hash) {
  return /[?&]from=my\b/.test(String(hash || ''))
}

/** 列表中最新的帖子 id（帖子 id 递增，用于判断是否有比「已看基线」更新的帖子） */
function latestId(list) {
  return (list || []).reduce((max, d) => (d?.id > max ? d.id : max), 0)
}

/** 默认「最近更新」首页：只有这一屏能按最大帖子 id 判断有没有新帖 */
function isNewestFeed(page, keyword, sortBy, sortOrder) {
  return page === 1 && !keyword && sortBy === 'created_at' && sortOrder === 'desc'
}

/**
 * 讨论区：单一帖子流（投票帖在卡片上以徽标区分），不设内部 tab；
 * 详情使用 #/discuss/<id>?comment=<cid> hash（「我的」历史跳转定位用）。
 *
 * onNewContent：讨论区未展示（页签预加载/后台刷新/窗口重新聚焦）时，发现比
 * 「已看基线」更新的帖子就回调（由 Workshop 在「讨论区」页签上点蓝点提示）。
 * 只在未展示讨论区时回调，避免用户已经切进来才到达的刷新结果又把蓝点点回去。
 */
export function Discussion({ game = 'all', list = false, active = true, onNewContent, onDetailOpenChange }) {
  const { t } = useTranslation()
  const styles = useStyles()
  const { user, isLoggedIn } = useAuth()

  const [search, setSearch] = useState('')
  const [sortBy, setSortBy] = useState('created_at')
  // 时间正/倒序：desc（新→旧，默认）| asc（旧→新），持久化到 sqlite config 表
  const [sortOrder, setSortOrder] = useState('desc')
  const [itemsPerRow, handleItemsPerRowChange] = usePersistedNumber('workshop_items_per_row', { defaultValue: 3, logTag: 'Discussion' })
  const [gridRef, gridColumns] = useGridColumns(itemsPerRow)
  const [discussions, setDiscussions] = useState([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [detail, setDetail] = useState(null)
  const [detailCommentId, setDetailCommentId] = useState(null)
  const [detailLoading, setDetailLoading] = useState(false)
  // 离线缓存标注时间戳：列表/详情来自 SQLite 缓存（断连降级）时非 null
  const [listOfflineAt, setListOfflineAt] = useState(null)
  const [detailOfflineAt, setDetailOfflineAt] = useState(null)
  const [detailPartial, setDetailPartial] = useState(false)
  const [loginOpen, setLoginOpen] = useState(false)
  const [showCreate, setShowCreate] = useState(false)
  const rootRef = useRef(null)
  const contentRef = useRef(null)
  const [overlayRect, setOverlayRect] = useState(null)

  // ── 详情预取缓存（与 BrowseMods 同模式）：hover 卡片时预请求，点击命中缓存秒开详情 ──
  const detailCacheRef = useRef(new Map()) // discussion.id -> Promise<discussion> | discussion
  // 提及卡片在主题帖之间跳转时，把来源帖保留挂载（隐藏），返回不重载评论区
  const [detailStack, setDetailStack] = useState([])
  const detailStackRef = useRef([])
  const detailRef = useRef(detail)
  // 返回上一层时我们要自己复用挂载中的详情；记录要跳过的目标 hash，避免误吞别的导航
  const suppressHashOpenRef = useRef('')
  useEffect(() => { detailRef.current = detail }, [detail])
  const MAX_DETAIL_LAYERS = 5
  const pushDetailLayer = useCallback((d) => {
    if (!d) return
    const last = detailStackRef.current[detailStackRef.current.length - 1]
    if (last && last.id === d.id) return
    detailStackRef.current.push(d)
    while (detailStackRef.current.length > MAX_DETAIL_LAYERS) detailStackRef.current.shift()
    setDetailStack([...detailStackRef.current])
  }, [])
  const popDetailLayer = useCallback(() => {
    const d = detailStackRef.current.pop()
    setDetailStack([...detailStackRef.current])
    return d
  }, [])
  const clearDetailLayers = useCallback(() => {
    detailStackRef.current = []
    setDetailStack([])
  }, [])
  // 当前展示详情的 id（effect 同步）：revalidate 回来时据此判断详情是否仍在展示，
  // 避免旧请求的网络刷新覆盖用户已切换到的其他详情
  const detailIdRef = useRef(null)
  useEffect(() => { detailIdRef.current = detail?.id ?? null }, [detail])
  // 详情打开请求序号：每次发起打开/取消/关闭都自增，迟到响应据此丢弃，
  // 避免用户已按返回退回列表后，慢请求回来又把详情页面盖回来
  const detailOpenSeqRef = useRef(0)
  // 窄屏：讨论详情覆盖层打开时页面要收起顶部 tabs 行（整屏让给详情）
  useEffect(() => {
    onDetailOpenChange?.(!!detail)
  }, [detail, onDetailOpenChange])
  // 列表请求纪元：revalidate 完成时纪元已变说明用户已翻页/换条件，丢弃旧刷新
  const listEpochRef = useRef(0)
  // 详情打开失败（离线且没有缓存 / 已删除 / 云端报错）时给出提示：
  // 详情覆盖层只有拿到数据才渲染，否则会静默退回列表，用户不知道发生了什么
  const { dispatchToast } = useToastController()
  // t 随界面语言切换而变化；用 ref 取最新值，避免把它塞进 openFromHash 依赖
  // 导致 hashchange 监听反复重绑
  const tRef = useRef(t)
  useEffect(() => { tRef.current = t }, [t])
  // 同上：新帖提示的回调与「当前是否正在浏览讨论区」也走 ref，
  // 避免把它们塞进 fetchList 依赖导致列表重新拉取
  const onNewContentRef = useRef(onNewContent)
  useEffect(() => { onNewContentRef.current = onNewContent }, [onNewContent])
  const activeRef = useRef(active)
  useEffect(() => { activeRef.current = active }, [active])

  // ── 未读蓝点的「已看基线」──
  // 旧实现只拿 request_cache 里的列表和后台刷新结果比对：缓存被写操作整族失效、
  // 或缓存表损坏读取失败时，根本没有可比对的旧数据，蓝点就永远不会出现。
  // 这里把「用户真正看过的最新帖 id」持久化到 config 表（与请求缓存解耦）。
  // 注意基线只能由「用户看到列表」推进，不能拿请求缓存里的最新 id 当已看：
  // 每次启动/切回创意工坊的预请求都会把缓存刷到最新，若拿缓存当基线，
  // 蓝点只会出现一次，下次启动就再也比不出新帖。
  const lastSeenIdRef = useRef(0)
  const baselineReadyRef = useRef(null)
  // 最近一次展示的列表：首次切到讨论区时没有重新请求，靠它补记已看基线
  const latestListRef = useRef([])
  useEffect(() => {
    baselineReadyRef.current = getConfig('discussion_last_seen_id')
      .then((v) => {
        const n = Number(v)
        if (Number.isFinite(n) && n > lastSeenIdRef.current) lastSeenIdRef.current = n
      })
      .catch(() => { /* 读不到基线就按首次使用处理 */ })
  }, [])
  const persistSeen = useCallback((id) => {
    setConfig('discussion_last_seen_id', String(id)).catch(() => {})
  }, [])
  // 用户正在看默认最新页：把最大帖子 id 记为已看。只在 id 前进时落库，避免频繁写 SQLite
  const rememberSeen = useCallback((list) => {
    const newest = latestId(list)
    if (!newest || newest <= lastSeenIdRef.current) return
    lastSeenIdRef.current = newest
    persistSeen(newest)
  }, [persistSeen])
  // 预请求（讨论区未展示）拿到新列表：比「已看基线」还新才算未读。
  // seed：首次使用/迁移还没有基线时，用能拿到的最旧列表（请求缓存里的首页）补一个
  // 初始基线并落库，避免把全部历史帖都标成未读；之后是否已读只看用户是否看过列表。
  const notifyIfNewest = useCallback(async (newest, seed = 0) => {
    if (activeRef.current || !newest) return
    // 挂载后的首批预请求可能比 config 读取先返回，等基线就绪再判断
    await (baselineReadyRef.current || Promise.resolve())
    // 等待期间用户可能已经切到讨论区：不再提示
    if (activeRef.current) return
    let baseline = lastSeenIdRef.current
    if (baseline <= 0) {
      // 种子可能比最新结果还大（缓存里的帖子已被删除等）：取较小值，避免把基线推过头
      const s = Number(seed) || 0
      baseline = s > 0 ? Math.min(s, newest) : newest
      lastSeenIdRef.current = baseline
      persistSeen(baseline)
    }
    if (newest > baseline) onNewContentRef.current?.()
  }, [persistSeen])

  // { id, error }：fetchDetail 失败时记录，供提示按错误类型选文案
  const detailErrorRef = useRef(null)
  const notifyDetailUnavailable = useCallback((id) => {
    const rec = detailErrorRef.current
    const err = rec && rec.id === id ? rec.error : null
    const tt = tRef.current
    const body = err && !isConnectivityError(err)
      ? formatDbError(err, tt)
      : tt('offline.detailUnavailableBody')
    dispatchToast(
      <Toast>
        <ToastTitle>{tt('offline.detailUnavailableTitle')}</ToastTitle>
        <ToastBody>{body}</ToastBody>
      </Toast>,
      { intent: 'warning', timeout: 6000 },
    )
  }, [dispatchToast])
  const fetchDetail = useCallback((id) => {
    const cached = detailCacheRef.current.get(id)
    if (cached) return Promise.resolve(cached)
    const promise = getDiscussionDetail(id, user?.user_id)
      .then(res => {
        const full = res?.data
        // 预取时不改当前详情的标注状态：来源信息随对象返回，由打开详情的一侧设置
        if (full) {
          // 补全成功：清掉可能残留的失败记录，避免之后误用旧错误文案
          detailErrorRef.current = null
          // 只读快照标记与缓存时间一并挂在预取结果上：点击命中预取缓存时不再发请求，
          // 仍能按实际来源显示离线标注
          full.__partial = !!res?.partial
          full.__cachedAt = res?.fromCache ? res.cachedAt : null
          detailCacheRef.current.set(id, full)
          // 缓存优先：网络刷新完成后更新预取缓存；若用户仍停留在该详情则同步刷新视图
          res.revalidate?.then(fresh => {
            const fd = fresh?.data
            if (!fd) return
            delete fd.__partial
            fd.__cachedAt = null
            detailCacheRef.current.set(id, fd)
            setDetail(prev => (prev && prev.id === fd.id ? fd : prev))
            setDetailOfflineAt(cur => (detailIdRef.current === fd.id ? null : cur))
            if (detailIdRef.current === fd.id) setDetailPartial(false)
          })
          return full
        }
        // 请求成功但无数据：不缓存，允许下次重试
        detailCacheRef.current.delete(id)
        return null
      })
      .catch(e => {
        // 请求失败：不缓存失败结果，否则点击永远命中 null 缓存打不开详情；
        // 记录错误供打开失败时的提示选择文案
        detailCacheRef.current.delete(id)
        detailErrorRef.current = { id, error: e }
        return null
      })
    detailCacheRef.current.set(id, promise)
    return promise
  }, [user])

  const prefetchDetail = useCallback((d) => {
    if (d?.id) fetchDetail(d.id)
  }, [fetchDetail])

  // hover 预取防抖：停留 700ms 才预请求；鼠标按下则立即预请求（不等 hover 时长）
  const {
    onMouseEnter: handleCardMouseEnter,
    onMouseLeave: handleCardMouseLeave,
    onMouseDown: handleCardMouseDown,
  } = useHoverPrefetch(prefetchDetail)

  // 从 hash 打开详情：#/discuss/<id>?comment=<cid>（我的历史跳转 / 刷新保持）
  const openFromHash = useCallback((hash) => {
    // 返回上一帖时由 handleDetailBack 直接复用挂载中的详情，只跳过对应 hash 触发的重开
    if (suppressHashOpenRef.current) {
      if (hash === suppressHashOpenRef.current) {
        suppressHashOpenRef.current = ''
        return
      }
      // 目标 hash 没触发（或被别的导航覆盖）：清掉标记，避免影响后续打开
      suppressHashOpenRef.current = ''
    }
    const m = hash.match(/^#\/discuss\/(\d+)/)
    if (!m) return
    const id = parseInt(m[1], 10)
    const cm = hash.match(/[?&]comment=(\d+)/)
    const commentId = cm ? parseInt(cm[1], 10) : null
    // 已经在这条帖子里：只同步楼层定位，不重新请求/重建详情
    if (detailIdRef.current === id) {
      if (commentId) setDetailCommentId(commentId)
      return
    }

    // 从当前主题帖里的 @提及卡片跳过去：保留来源帖挂载，返回时直接复用
    const entry = peekEntryPoint()
    let keepCurrent = false
    if (entry && entry.target === 'discuss:' + id) {
      const src = entry.hash.match(/^#\/discuss\/(\d+)/)
      if (src && Number(src[1]) === detailIdRef.current) {
        pushDetailLayer(detailRef.current)
        keepCurrent = true
      }
    }
    if (!keepCurrent) clearDetailLayers()

    const seq = ++detailOpenSeqRef.current
    setDetailLoading(true)
    // 命中 hover/按下预取缓存时秒开详情；未命中则发起请求
    fetchDetail(id)
      .then(full => {
        // 已被返回操作/更新的打开请求取代，或路由已不再指向这条帖：丢弃迟到响应
        if (seq !== detailOpenSeqRef.current) return
        if (!hashMatchesDiscussion(window.location.hash, id)) return
        if (full) {
          setDetail(full)
          setDetailPartial(!!full.__partial)
          // 命中预取缓存时不会重发请求，缓存时间取自预取结果
          setDetailOfflineAt(full.__cachedAt ?? null)
          if (commentId) setDetailCommentId(commentId)
        } else if (detailIdRef.current !== id) {
          // 无数据或请求失败：提示而不是静默退回列表。
          // 若是从列表卡片点进来的（已先用列表项渲染了详情），内容仍在展示，不误报打开失败。
          notifyDetailUnavailable(id)
        } else {
          // 从列表卡片点进来且补全失败：仍在展示列表快照（缺 boosts 等字段），
          // 需要补标只读快照，否则用户会以为看到的是完整详情
          setDetailPartial(true)
        }
      })
      .finally(() => {
        if (seq === detailOpenSeqRef.current) setDetailLoading(false)
      })
  }, [fetchDetail, notifyDetailUnavailable, pushDetailLayer, clearDetailLayers])

  useEffect(() => {
    // 挂载时按 hash 恢复详情路由：openFromHash 需同步置 loading 并发起请求，
    // 属「同步外部系统（hash 路由）」的合法场景，渲染期无法启动副作用，故豁免
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (/^#\/discuss\//.test(window.location.hash)) openFromHash(window.location.hash)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // hashchange：我的历史跳转 / 侧栏进入时同步
  useEffect(() => {
    const onHashChange = () => {
      const hash = window.location.hash
      if (/^#\/discuss\//.test(hash)) openFromHash(hash)
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [openFromHash])

  const detailLayers = []
  {
    const seen = new Set()
    for (const d of [...detailStack, detail]) {
      if (!d || seen.has(d.id)) continue
      seen.add(d.id)
      detailLayers.push(d)
    }
  }

  const handleDetailBack = useCallback(() => {
    // 关闭详情时作废仍在途的打开请求，避免它回来后又把详情弹开
    detailOpenSeqRef.current += 1
    let entry = peekEntryPoint()
    // entry 不属于当前主题帖（中途从别的页面跳进来）时丢弃，避免返回错页
    if (entry && entry.target && entry.target !== 'discuss:' + detailIdRef.current) {
      discardEntryPoint()
      entry = null
    }
    if (entry) {
      const fromMod = entry.hash.startsWith('#/mod/')
      const m = entry.hash.match(/^#\/discuss\/(\d+)/)
      const fromOtherDiscussion = m && Number(m[1]) !== detailIdRef.current

      if (fromMod) {
        consumeEntryPoint()
        clearDetailLayers()
        setDetail(null)
        setDetailCommentId(commentIdFromHash(entry.hash))
        window.location.hash = entry.hash
        restoreScroll(entry)
        return
      }

      if (fromOtherDiscussion) {
        consumeEntryPoint()
        const prev = popDetailLayer()
        if (prev) {
          // 来源帖一直挂在栈里：切回来即可，评论区不重新加载
          setDetail(prev)
          setDetailPartial(!!prev.__partial)
          setDetailOfflineAt(prev.__cachedAt ?? null)
          setDetailCommentId(commentIdFromHash(entry.hash))
          suppressHashOpenRef.current = entry.hash
          window.location.hash = entry.hash
          restoreScroll(entry)
          return
        }
        // 栈丢失（刷新/外部导航）时退回普通打开流程
        setDetail(null)
        setDetailCommentId(commentIdFromHash(entry.hash))
        window.location.hash = entry.hash
        restoreScroll(entry)
        return
      }
    }
    clearDetailLayers()
    setDetail(null)
    setDetailCommentId(null)
    // 回到「点开详情之前那一页」：通知列表、我的发帖等来源都能原样回去；
    // 没有记录时才退回讨论区列表（历史里有上一页就不该硬编码跳到讨论区）
    const prev = previousView()
    if (prev && !isDetailHash(prev.hash)) {
      restoreView(prev)
      return
    }
    window.location.hash = openedFromMine(window.location.hash)
      ? '#/workshop/my?sub=discussions'
      : '#/workshop/discuss'
  }, [clearDetailLayers, popDetailLayer])

  // 详情还在等待拉取（组件尚未挂载、没有详情处理器）：返回键/鼠标侧键取消加载并退回来源页
  const cancelDetailLoading = useCallback(() => {
    detailOpenSeqRef.current += 1
    setDetailLoading(false)
    setDetailCommentId(null)
    const prev = previousView()
    if (prev && !isDetailHash(prev.hash)) {
      restoreView(prev)
      return
    }
    window.location.hash = openedFromMine(window.location.hash)
      ? '#/workshop/my?sub=discussions'
      : '#/workshop/discuss'
  }, [])
  useMouseBackButton(cancelDetailLoading, { active: active && detailLoading && !detail })

  // 实际生效的列表视图（区分搜索框里已输入但还没提交的文字）：列表翻页历史以它为准
  const appliedViewRef = useRef({ page, search, sortBy, sortOrder })

  const { fetchPage, fetchFresh, prefetch, peek, clearCache } = usePagePrefetch(async (p, keyword, sort, order, opts = {}) => {
    const data = await listDiscussions({
      page: p,
      limit: 20,
      search: keyword,
      sort_by: sort,
      sort_order: order,
      user_id: user?.user_id,
    }, opts)
    return { discussions: data.discussions || [], total: data.total || 0, page: data.page || 1, fromCache: data.fromCache, cachedAt: data.cachedAt, revalidate: data.revalidate }
  })

  const fetchList = useCallback(async (p, keyword = search, sort = sortBy, order = sortOrder, opts = {}) => {
    const { force = false, silent = false } = opts
    appliedViewRef.current = { page: p, search: keyword, sortBy: sort, sortOrder: order }
    // 纪元在缓存命中路径也要递增：否则早先一次请求挂起的 revalidate（旧筛选条件的数据）
    // 会在缓存命中渲染后返回并通过纪元校验，把新筛选条件的列表覆盖回旧结果
    const epoch = ++listEpochRef.current
    if (!force) {
      const cached = peek(p, keyword, sort, order)
      if (cached) {
        latestListRef.current = cached.discussions || []
        setDiscussions(latestListRef.current)
        setTotal(cached.total)
        setPage(cached.page)
        setError('')
        // 内存预取页也可能是离线降级产物，保留其缓存标注
        setListOfflineAt(cached.fromCache ? cached.cachedAt : null)
        prefetch(p + 1, keyword, sort, order)
        // 用户正看着默认最新页：命中内存缓存的这一屏也算已看
        if (isNewestFeed(p, keyword, sort, order) && activeRef.current) {
          rememberSeen(latestListRef.current)
        }
        return
      }
    }
    // silent：后台静默刷新（窗口重新聚焦）。不切 loading、失败不清空列表，
    // 免得用户正好切进讨论区时看到转圈或「加载失败」盖掉预加载好的内容
    if (!silent) {
      setLoading(true)
      setError('')
    }
    try {
      const data = force ? await fetchFresh(p, keyword, sort, order) : await fetchPage(p, keyword, sort, order)
      // silent 是后台补数据：返回时用户已经改过视图（换条件/翻页/新一轮刷新）就丢弃，
      // 避免旧结果盖掉用户刚操作出来的列表
      if (silent && epoch !== listEpochRef.current) return
      // 静默刷新成功也要清掉旧错误：否则之前失败留下的 error 会一直盖住新拿到的列表
      setError('')
      const feed = isNewestFeed(p, keyword, sort, order)
      const newest = latestId(data.discussions)
      latestListRef.current = data.discussions || []
      setDiscussions(latestListRef.current)
      setTotal(data.total || 0)
      setPage(data.page || 1)
      setListOfflineAt(data.fromCache ? data.cachedAt : null)
      // 用户正看着默认最新页：当前列表就是已看内容，记入基线
      if (feed && activeRef.current) rememberSeen(data.discussions)
      // 缓存优先：首渲染可能是本地缓存列表，网络刷新完成后替换为最新数据；
      // 纪元已变（用户翻了页/换了条件）则丢弃旧刷新，避免覆盖新视图
      if (data.revalidate) {
        const cachedLatest = newest
        data.revalidate.then(fresh => {
          if (!fresh) return
          // 新帖提示不受纪元约束：纪元前进只说明视图被用户改掉了（如恢复持久化的
          // 时间正序），这次默认排序的刷新结果仍足以判断有没有新帖。
          // 缓存里的最新 id 只用作「还没有已看基线」时的种子（首次使用/迁移），
          // 不能直接当基线，否则每次启动预请求刷新缓存后蓝点就再也出不来。
          if (feed && !activeRef.current) {
            notifyIfNewest(latestId(fresh.discussions), cachedLatest).catch(() => {})
          }
          if (epoch !== listEpochRef.current) return
          latestListRef.current = fresh.discussions || []
          setDiscussions(latestListRef.current)
          setTotal(fresh.total || 0)
          setPage(fresh.page || 1)
          setListOfflineAt(null)
          if (feed && activeRef.current) rememberSeen(fresh.discussions)
        })
      } else if (feed && !activeRef.current) {
        // 缓存未命中（首次安装 / 缓存被写操作整族失效 / 缓存表损坏）：没有旧列表可比，
        // 只看持久化的已看基线
        notifyIfNewest(newest, 0).catch(() => {})
      }
    } catch (e) {
      if (!silent) {
        // 存 Error 对象而非 e.message：AsyncView 需要 dbErrorCode 做差异化翻译
        setError(e)
        setDiscussions([])
        setListOfflineAt(null)
      }
    } finally {
      if (!silent) setLoading(false)
    }
  }, [search, sortBy, sortOrder, peek, fetchPage, fetchFresh, prefetch, rememberSeen, notifyIfNewest])

  // 列表页翻页/筛选历史：鼠标侧键在页面栈走不动时，回到本页之前浏览过的列表状态
  const restoreListView = useCallback((snap) => {
    setSearch(snap.search)
    setSortBy(snap.sortBy)
    setSortOrder(snap.sortOrder)
    setPage(snap.page)
    fetchList(snap.page, snap.search, snap.sortBy, snap.sortOrder)
  }, [fetchList])

  const recordListView = useListViewHistory({
    // 详情覆盖层、加载态、发布页打开时不接管侧键，保持它们自己的返回逻辑
    active: active && !detail && !detailLoading && !showCreate,
    getCurrent: () => appliedViewRef.current,
    restore: restoreListView,
  })

  // 详情内的编辑/投票等更新后同步详情与列表
  const handleDetailUpdated = useCallback((updated) => {
    delete updated.__partial
    updated.__cachedAt = null
    setDetail(updated)
    setDetailPartial(false)
    setDetailOfflineAt(null)
    // 同步更新详情缓存，避免关闭详情后再次点击命中旧数据
    detailCacheRef.current?.set(updated.id, updated)
    clearCache()
    fetchList(1, search, sortBy, sortOrder, { force: true })
  }, [clearCache, fetchList, search, sortBy, sortOrder])

  // 删除成功：从「我的」进来的回「我的发帖」，否则回讨论区列表。
  // 详情已不存在，清空导航栈与详情，并丢弃分页预取缓存
  const handleDetailDeleted = useCallback(() => {
    const fromMine = openedFromMine(window.location.hash)
    // 详情已删：作废在途的打开请求，避免迟到响应把已删详情重新显示
    detailOpenSeqRef.current += 1
    detailCacheRef.current?.delete(detailIdRef.current)
    clearDetailLayers()
    setDetail(null)
    setDetailCommentId(null)
    // 失效内存中的分页预取，避免返回讨论区时先闪出已删除的帖子
    clearCache()
    window.location.hash = fromMine ? '#/workshop/my?sub=discussions' : '#/workshop/discuss'
    // 回讨论区才需要立即刷新；回「我的」由 MyDiscussions 变为可见时自行刷新，
    // 避免删除后并发两条慢查询（免费库连接有限）
    if (!fromMine) fetchList(1, search, sortBy, sortOrder, { force: true })
  }, [clearDetailLayers, clearCache, fetchList, search, sortBy, sortOrder])

  const initialFetch = useRef(false)
  // 挂载即拉取：Workshop 用 useTabPrefetch 只挂载当前 + 预加载的下一个 tab（非全挂载），
  // 预加载目标在后台提前请求，切换即时展示；避免冷启动多个页面查询挤在唯一连接上排队
  useEffect(() => {
    if (initialFetch.current) return
    initialFetch.current = true
    fetchList(1)
  }, [fetchList])

  // 常驻挂载下，从隐藏回到可见（再次进入该 tab）时强制刷新，避免列表数据过期；
  // 首次展示（预加载目标）不重复拉取，直接呈现预加载结果。
  // 实现要点：依赖数组仍包含 search/sortBy/sortOrder（保证 force 刷新时读到最新值），
  // 但用 justBecameActive 守卫过滤掉非 active 边沿的重跑——这样用户搜索/排序时
  // fetchList 引用变化触发的 effect 重跑会直接 return，不会额外多拉一次 page 1。
  const wasShown = useRef(false)
  const prevActiveRef = useRef(active)
  useEffect(() => {
    const justBecameActive = active && !prevActiveRef.current
    prevActiveRef.current = active
    if (!justBecameActive) return
    if (wasShown.current) {
      fetchList(1, search, sortBy, sortOrder, { force: true })
    } else if (page === 1 && search === '' && sortBy === 'created_at' && sortOrder === 'desc') {
      // 首次展示直接复用预加载结果，没走 fetchList 的 active 分支：
      // 用户已经看到这一屏，补记已看基线（列表还没加载完时留空，等请求完成再记）
      rememberSeen(latestListRef.current)
    }
    wasShown.current = true
  }, [active, page, search, sortBy, sortOrder, fetchList, rememberSeen])

  // 长时间挂着应用时，讨论区只在挂载时预请求一次；窗口重新获得焦点（或从最小化
  // 恢复）时静默刷新一次默认最新页，才能发现这期间的新帖（蓝点）。
  // 只在「讨论区隐藏 + 仍停在默认最新页第一页」时刷，避免打乱用户停留的搜索/翻页视图。
  const lastFocusCheckRef = useRef(0)
  // 挂载后先冷却一分钟：启动时窗口聚焦不应在预请求之后立刻再打一次列表请求
  useEffect(() => { lastFocusCheckRef.current = Date.now() }, [])
  useEffect(() => {
    const checkNewest = () => {
      if (activeRef.current || document.hidden) return
      if (page !== 1 || search !== '' || sortBy !== 'created_at' || sortOrder !== 'desc') return
      const now = Date.now()
      if (now - lastFocusCheckRef.current < 60 * 1000) return
      lastFocusCheckRef.current = now
      fetchList(1, '', 'created_at', 'desc', { force: true, silent: true })
    }
    window.addEventListener('focus', checkNewest)
    document.addEventListener('visibilitychange', checkNewest)
    return () => {
      window.removeEventListener('focus', checkNewest)
      document.removeEventListener('visibilitychange', checkNewest)
    }
  }, [page, search, sortBy, sortOrder, fetchList])

  // 时间正/倒序持久化到 sqlite config 表（个性化浏览习惯，跨会话保持）
  useEffect(() => {
    const loadSortOrder = async () => {
      try {
        const value = await getConfig('discussion_sort_order')
        if (value === 'asc' || value === 'desc') {
          setSortOrder(value)
          // 恢复的方向非默认时立即按该方向拉取：
          // initialFetch 门控不会因 sortOrder 变化重拉，需显式请求才能让持久化偏好生效
          if (value !== 'desc') {
            fetchList(1, search, sortBy, value, { force: true })
          }
        }
      } catch (e) {
        console.warn('[Discussion] 读取时间排序方向失败:', e)
      }
    }
    loadSortOrder()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const saveSortOrder = useCallback(async (value) => {
    try {
      await setConfig('discussion_sort_order', value)
    } catch (e) {
      console.warn('[Discussion] 保存时间排序方向失败:', e)
    }
  }, [])

  // 详情页以覆盖层形式渲染在列表上方，列表保持挂载：
  // 返回时不会重载数据，滚动位置与图片缓存都得以保留。
  // 与 BrowseMods 同模式：从 rootRef 向上找滚动容器（不用全局 querySelector，
  // 避免 Workshop 多 tab 常驻挂载时误匹配其他 tab 的隐藏元素导致覆盖层位置失效）
  const getContentEl = useCallback(() => {
    let el = rootRef.current
    while (el) {
      const style = window.getComputedStyle(el)
      if (style.overflowY === 'auto' || style.overflowY === 'scroll') return el
      el = el.parentElement
    }
    return null
  }, [])

  // 退出详情时清空覆盖层测量值（渲染期调整 state，React 官方推荐写法）
  if (!detail && overlayRect !== null) {
    setOverlayRect(null)
  }

  // 详情覆盖层尺寸跟随滚动容器
  useEffect(() => {
    if (!detail) return
    const content = getContentEl()
    if (!content) return
    const compute = () => {
      const r = content.getBoundingClientRect()
      // 与 BrowseMods 同口径：把 tabs 与内容区之间的 row-gap 留白一起盖住，
      // 让讨论详情导航栏贴住 tabs 下沿而不是空出一条缝；
      // 窄屏详情打开时 tabs 行已被收起，没有留白可盖，按 0 算
      const gap = content.previousElementSibling
        ? (parseFloat(window.getComputedStyle(content.parentElement).rowGap) || 0)
        : 0
      setOverlayRect({
        top: r.top - gap,
        left: r.left,
        right: window.innerWidth - r.right,
        bottom: window.innerHeight - r.bottom,
      })
    }
    compute()
    const ro = new ResizeObserver(compute)
    ro.observe(content)
    window.addEventListener('resize', compute)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', compute)
    }
  }, [detail, getContentEl])

  const handleSearchSubmit = (value) => {
    recordListView({ page: 1, search: value, sortBy, sortOrder })
    setSearch(value)
    setPage(1)
    fetchList(1, value, sortBy, sortOrder, { force: true })
  }

  const handlePublishClick = () => {
    if (isLoggedIn) {
      setShowCreate(true)
    } else {
      setLoginOpen(true)
    }
  }

  if (showCreate) {
    return (
      <CreateDiscussionPage
        authorId={user?.user_id}
        onClose={() => setShowCreate(false)}
        onCreated={() => {
          setShowCreate(false)
          clearCache()
          fetchList(1, search, sortBy, sortOrder, { force: true })
        }}
      />
    )
  }

  const visiblePosts = filterGame(discussions, game, d => classifyPost(d.title, d.content))
  const totalPages = Math.ceil(total / 20)

  return (
    <div className={styles.root} ref={rootRef}>
      <ListToolbar
        i18nPrefix="discussion"
        active={active && !detail}
        backToTopHint
        scrollContainerRef={contentRef}
        search={search}
        onSearchChange={setSearch}
        onSearchSubmit={handleSearchSubmit}
        onRefresh={() => {
          recordListView({ page: 1, search, sortBy, sortOrder })
          fetchList(1, search, sortBy, sortOrder, { force: true })
        }}
        disabled={loading}
        sortOptions={getDiscussionSortOptions(t)}
        sortBy={sortBy}
        onSortByChange={(v) => {
          recordListView({ page: 1, search, sortBy: v, sortOrder })
          setSortBy(v)
          setPage(1)
          fetchList(1, search, v, sortOrder, { force: true })
        }}
        sortOrder={sortOrder}
        onSortOrderChange={(v) => {
          recordListView({ page: 1, search, sortBy, sortOrder: v })
          setSortOrder(v)
          saveSortOrder(v)
          setPage(1)
          fetchList(1, search, sortBy, v, { force: true })
        }}
        itemsPerRow={list ? undefined : itemsPerRow}
        onItemsPerRowChange={handleItemsPerRowChange}
      />

      {listOfflineAt && <OfflineCacheNotice cachedAt={listOfflineAt} />}

      <div className={styles.content} ref={contentRef}>
        {detailLoading && !detail ? (
          <Spinner size="large" label={t('discussion.loading')} style={{ marginTop: '40px' }} />
        ) : (
          <>
            <AsyncView loading={loading} error={error} onRetry={() => fetchList(1)} loadingLabel={t('discussion.loading')}>
              {discussions.length === 0 ? (
                <EmptyState
                  title={t('discussion.noDiscussions')}
                  description={search ? t('discussion.noMatchHint') : t('discussion.noUploads')}
                />
              ) : (
                <>
                  {visiblePosts.length === 0 && <EmptyState title={t('workshop.gameEmpty')} />}
                  <div ref={gridRef} className={styles.grid} style={{ gridTemplateColumns: `repeat(${list ? 1 : gridColumns}, minmax(0, 1fr))` }}>
                    {visiblePosts.map(d => (
                      <DiscussionCard
                        list={list}
                        key={d.id}
                        discussion={d}
                        onMouseEnter={() => handleCardMouseEnter(d)}
                        onMouseLeave={handleCardMouseLeave}
                        onMouseDown={() => handleCardMouseDown(d)}
                        onClick={() => {
                          window.location.hash = `#/discuss/${d.id}`
                          // 先用列表项数据立即渲染详情（秒开），再异步补全完整数据；
                          // 即使补全失败也能看到标题/正文，避免"点击无反应"
                          setDetail(d)
                          setDetailCommentId(null)
                          // 点开的这一屏先展示列表快照（无 boosts 等字段）：
                          // 列表本身来自缓存时按缓存时间提示；列表是实时数据时不提示
                          // （避免每次在线点击都闪通知），补全失败再补标只读快照
                          setDetailOfflineAt(listOfflineAt)
                          setDetailPartial(!!listOfflineAt)
                          openFromHash(window.location.hash)
                        }}
                      />
                    ))}
                  </div>
                  <Pagination
                    page={page}
                    totalPages={totalPages}
                    onChange={(p) => {
                      recordListView({ page: p, search, sortBy, sortOrder })
                      setPage(p)
                      fetchList(p)
                    }}
                    floating
                  />
                </>
              )}
            </AsyncView>

            <FloatingActions items={[
              { key: 'refresh', icon: <ArrowClockwise24Regular />, onClick: () => fetchList(page, search, sortBy, sortOrder, { force: true }), disabled: loading, label: t('discussion.refresh') },
              { key: 'publish', icon: <Add24Regular />, appearance: 'primary', onClick: handlePublishClick, label: t('discussion.publish') },
            ]} />

            <LoginDialog open={loginOpen} onClose={() => setLoginOpen(false)} onSuccess={() => setLoginOpen(false)} />
          </>
        )}

        {detail && overlayRect && (
          <div
            className={styles.detailOverlay}
            style={{ top: overlayRect.top, left: overlayRect.left, right: overlayRect.right, bottom: overlayRect.bottom }}
          >
            {detailLayers.map((d, i) => {
              const isTop = i === detailLayers.length - 1
              return (
                <div key={d.id} className={isTop ? styles.detailLayerTop : styles.detailLayerHidden}>
                  <DiscussionDetailPage
                    discussion={d}
                    onBack={isTop ? handleDetailBack : undefined}
                    scrollToCommentId={isTop ? detailCommentId : null}
                    offlineCachedAt={isTop ? detailOfflineAt : (d.__cachedAt ?? null)}
                    offlinePartial={isTop ? detailPartial : !!d.__partial}
                    onUpdated={isTop ? handleDetailUpdated : undefined}
                    onDeleted={isTop ? handleDetailDeleted : undefined}
                    navActive={isTop && active}
                  />
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
