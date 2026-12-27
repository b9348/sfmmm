import { useState, useEffect, useRef, useCallback, useMemo, useId } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Text, Button, Badge,
  makeStyles, tokens,
  Dialog, DialogSurface, DialogBody, DialogTitle,
  DialogContent, DialogTrigger, DialogActions, Textarea, Select, Checkbox,
  Menu, MenuTrigger, MenuList, MenuItem, MenuPopover, mergeClasses,
  Toast, ToastTitle, useToastController,
} from '@fluentui/react-components'
import {
  ArrowLeft24Regular,
  Edit24Regular, Add24Regular, Delete24Regular,
  Heart24Regular, Heart24Filled,
  Copy24Regular, Save24Regular,
  ChevronDown20Regular,
} from '@fluentui/react-icons'
import { installMod, uninstallMod, downloadModArchive, checkModOverwrite, subscribeFilelessMod } from '../../services/installMod'
import { sendToMdm, copyText } from '../../services/mdmApi'
import { save as saveDialog } from '@tauri-apps/plugin-dialog'
import { writeTextFile } from '@tauri-apps/plugin-fs'
import { downloadDir, join } from '@tauri-apps/api/path'
import { useDownloadCenter } from '../../contexts/useDownloadCenter'
import { MarkdownContent } from '../../components/common/RichTextEditor'
import { CollapseRegion } from '../../components/common/CollapseRegion'
import { Lightbox } from '../../components/common/Lightbox'
import { useImageLightbox } from '../../components/common/useImageLightbox'
import { invoke } from '@tauri-apps/api/core'
import { useAuth } from '../../contexts/useAuth'
import { submitApplication, likeMod, unlikeMod, getDeviceId, rateMod, unrateMod, boostMod, unboostMod, addComment, getComments, getCommentReplies, deleteComment, editComment, locateModComment, forceDeleteMod, setCommentLog, deleteCommentLog } from '../../services/workshopApi'
import { upsertLikedModToCache, removeLikedModFromCache } from '../../services/likedModsCache'
import { upsertRatedModToCache, removeRatedModFromCache } from '../../services/ratingCache'
import CommentSection from './CommentSection'
import BoostPanel from './BoostPanel'
import { getDb, getGamePath } from '../../services/dbHelper'
import { emitModInstallChanged } from '../../services/modInstallEvents'
import { ConfirmDialog } from '../../components/common/ConfirmDialog'
import { BackButton, CategoryBadge, FloatingActions, UserLink, OfflineCacheNotice, GameVersionBanner } from '../../components'
import { NoticeBar } from '../../components/common/NoticeBar'
import { BOTTOM_TOASTER_ID, showBottomToast } from '../../components/common/bottomToast'
import { RatingStarsInteractiveDisplay } from '../../components/common/RatingStars'
import { LANGUAGES, LANG_LABELS } from '../../i18n/languages'
import { localizeError } from '../../services/appError'
import { useAsyncAction } from '../../hooks/useAsyncAction'
import { useMouseBackButton } from '../../hooks/useMouseBackButton'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { usePlatform } from '../../hooks/usePlatform'
import { useScrollCollapse } from '../../hooks/useScrollCollapse'
import { useModDetailCollapse } from '../../hooks/useModDetailCollapse'
import { ModFileRow } from './modDetail/ModFileRow'
import { InstructionContent } from './modDetail/InstructionContent'
import { ModSubscriptionRow } from './modDetail/ModSubscriptionRow'
import { SetSubscribedVersionDialog } from '../subscribe/SetSubscribedVersionDialog'
import { useUpdateCenter } from '../../contexts/UpdateCenterContext'
import { subscribeModDeleted } from './modEvents'
import { useUserNav } from '../../contexts/useUserNav'
import { useV2PrereqNotice } from '../../contexts/useV2PrereqNotice'
import { useOverwriteConfirm } from '../../contexts/useOverwriteConfirm'
import { useGameVersionGuard } from '../../components/common/useGameVersionGuard'
import { normalizeManifestFiles, openDirHighlightItems } from './modDetail/modFileUtils'
import { buildInstructionsMarkdown, safeMarkdownFileName } from '../../utils/instructionsMarkdown'

const useStyles = makeStyles({
  root: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
  },
  // 详情导航栏（返回 + 模组键 + 显示语言）：放在滚动区之外固定，和讨论详情页同一套结构。
  // 原先靠 sticky + 根容器 padding-top 吸顶，滚动时既吸不到底边（顶部留出 padding），
  // 又会让内容从 tabs 与导航栏之间那条缝里透出来；拆成「固定头 + 独立滚动区」后
  // 导航栏始终贴在内容区顶部，滚动的只有正文。
  // 窄窗口（≈移动端宽度）自动换行：语言选择整体落到第二行，标题占满剩余宽度并横向滚动。
  // 顶部栏收起容器：用 grid 行高 1fr ↔ 0fr 做高度动画（不用量高度，内容多高都能塌到底），
  // overflow:hidden 既负责裁剪，也让 grid item 的最小尺寸归零，0fr 才真能收到 0
  headerWrap: {
    display: 'grid',
    gridTemplateRows: '1fr',
    flexShrink: 0,
    overflow: 'hidden',
    transitionProperty: 'grid-template-rows',
    transitionDuration: tokens.durationSlow,
    transitionTimingFunction: tokens.curveEasyEase,
  },
  headerWrapCollapsed: {
    gridTemplateRows: '0fr',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    flexWrap: 'wrap',
    rowGap: '8px',
    minHeight: 0,
    overflow: 'hidden',
    padding: '8px 20px 10px',
    backgroundColor: tokens.colorNeutralBackground2,
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    transitionProperty: 'transform',
    transitionDuration: tokens.durationSlow,
    transitionTimingFunction: tokens.curveEasyEase,
    '@media (max-width: 768px)': {
      gap: '8px',
      padding: '8px 12px 10px',
    },
  },
  headerCollapsed: {
    transform: 'translateY(-100%)',
  },
  // 标题（mod_key）：单行横向滚动，不换行也不截断成省略号——
  // mod_key 常常带版本号/后缀，省略号会把最有辨识度的尾部吃掉；滚动时整串都还能看全。
  // flex-basis 必须是 0：header 是 flex-wrap 容器，basis=auto 的假定主轴尺寸就是整串文字宽度，
  // 一行放不下时 flexbox 会先把它换到下一行（独占整行），根本轮不到收缩+滚动。
  // 配 maxWidth:max-content，标题短时仍按文字宽度收窄，不会把「原创」徽章推到行尾。
  title: {
    display: 'block',
    flex: '1 1 0%',
    maxWidth: 'max-content',
    minWidth: 0,
    whiteSpace: 'nowrap',
    overflowX: 'auto',
    overflowY: 'hidden',
    scrollbarWidth: 'thin',
    '&::-webkit-scrollbar': {
      height: '3px',
    },
    '&::-webkit-scrollbar-thumb': {
      backgroundColor: tokens.colorNeutralStroke1,
      borderRadius: '2px',
    },
    '&::-webkit-scrollbar-track': {
      backgroundColor: 'transparent',
    },
  },
  // 语言组靠 margin-left:auto 顶到行尾（原来靠一个 flex:1 的空占位，但那会和标题抢
  // 弹性增长份额，标题只能拿到剩余空间的一半，长 mod_key 更早被迫滚动）
  langGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
    minWidth: 0,
    marginLeft: 'auto',
    '@media (max-width: 768px)': {
      // 窄屏独占一行：不跟标题抢剩余宽度（否则长 mod_key 只剩半行被迫滚动），
      // 语言项自身还能继续换行
      flexBasis: '100%',
    },
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
    overflow: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: '20px',
    padding: '16px 20px 32px',
    boxSizing: 'border-box',
    '@media (max-width: 768px)': {
      gap: '16px',
      padding: '12px 12px 24px',
    },
  },
  detailSection: {
    display: 'flex',
    flexDirection: 'column',
    gap: '16px',
  },
  authorRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
  },
  ratingRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    flexWrap: 'wrap',
  },
  meta: {
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase300,
    // 创建/更新时间与评分数字等宽
    fontVariantNumeric: 'tabular-nums',
  },
  description: {
    fontSize: tokens.fontSizeBase300,
    lineHeight: '1.8',
    // 简介里的版本号/日期/数字统一等宽，避免与详细说明、评论区不一致
    fontVariantNumeric: 'tabular-nums',
    color: tokens.colorNeutralForeground2,
    whiteSpace: 'pre-wrap',
  },
  section: {
    borderTop: `1px solid ${tokens.colorNeutralStroke2}`,
    paddingTop: '16px',
    display: 'flex',
    flexDirection: 'column',
    gap: '16px',
  },
  // 带折叠的区块：分隔线和上边距与 section 一致，但不留 flex gap；
  // 正文间距放到 collapseContent 的 paddingTop，收起后不会残留 16px 空白
  collapsibleSection: {
    borderTop: `1px solid ${tokens.colorNeutralStroke2}`,
    paddingTop: '16px',
    display: 'flex',
    flexDirection: 'column',
    gap: 0,
  },
  // 标题按钮：去掉 Fluent Button 默认的左右内边距和最小宽度，让标题与分区左边缘对齐；
  // 40px 最小高度保证窄屏/触摸时也有足够的点击区域
  collapseToggle: {
    padding: 0,
    minWidth: 0,
    minHeight: '40px',
    height: 'auto',
    justifyContent: 'flex-start',
    columnGap: '8px',
    color: tokens.colorNeutralForeground1,
  },
  collapseContent: {
    paddingTop: '16px',
    display: 'flex',
    flexDirection: 'column',
    gap: '16px',
    minWidth: 0,
  },
  // 和侧栏分组箭头一致：200ms cubic-bezier(0,0,0,1) 旋转 180°
  collapseChevron: {
    transitionProperty: 'transform',
    transitionDuration: '200ms',
    transitionTimingFunction: 'cubic-bezier(0, 0, 0, 1)',
    flexShrink: 0,
  },
  collapseChevronOpen: {
    transform: 'rotate(180deg)',
  },
  sectionTitle: {
    fontSize: tokens.fontSizeBase300,
    fontWeight: tokens.fontWeightSemibold,
    display: 'block',
  },
  // 「详细说明」标题行：右侧放复制/导出按钮，按钮始终位于各语言正文之上
  sectionTitleRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    flexWrap: 'wrap',
  },
  descActions: {
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    flexWrap: 'wrap',
  },
  langCard: {
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderRadius: '8px',
    backgroundColor: tokens.colorNeutralBackground1,
    padding: '16px 18px',
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
  },
  })

export default function ModDetailPage({ mod, onBack, onEdit, onDeleted, scrollToCommentId, offlineCachedAt = null, offlinePartial = false, navActive = true }) {
  const styles = useStyles()
  const { t, i18n } = useTranslation()
  const { user } = useAuth()
  const { openSettings } = useUserNav()
  // v2 前置版本提醒（点击「安装」时触发，见 V2PrereqNoticeProvider）
  const v2Notice = useV2PrereqNotice()
  const overwriteConfirm = useOverwriteConfirm()
  const gate = useGameVersionGuard()
  // 开发模式（pnpm tauri dev）专属：详情页显示强制删除/强制编辑入口，跳过权限校验
  const isDev = import.meta.env.DEV
  const deviceIdRef = useRef(getDeviceId())
  // 移动端阅读模式：正文下滚时顶部栏向上收起、右下悬浮按钮向右收起，上滚再呼出。
  // 宽屏不启用（enabled=false 时不挂 scroll 监听，也不会有任何位移）
  const isNarrow = useMediaQuery('(max-width: 768px)')
  // APK 分支：手机端没有安装记录可查（也不读写游戏目录），跳过安装态校验
  const { isMobile } = usePlatform()
  const { scrollRef, collapsed: chromeCollapsed } = useScrollCollapse({ enabled: isNarrow })
  // 简介 / 详细说明折叠态：按 mod_key 持久化到本地 SQLite；mod_key 为空时用 id 兜底
  const collapseKey = mod.mod_key || `mod:${mod.id}`
  const { collapsed: collapsedSections, animate: collapseAnimate, toggle: toggleCollapse } = useModDetailCollapse(collapseKey)
  const descriptionBodyId = useId()
  const instructionsBodyId = useId()
  const perms = mod.user_permissions || {}
  const canEdit = perms.is_author || perms.can_edit_mod_info || perms.can_edit_all_langs || (perms.editable_langs && perms.editable_langs.length > 0)
  const canApply = perms.can_apply_mod_info || perms.can_apply_lang
  // 评论 API 适配器：mod 评论 → CommentSection 统一签名；useMemo 保持引用稳定，
  // 避免 CommentSection 的 fetchComments useCallback 在每次父级渲染时重建
  const modCommentApi = useMemo(() => ({
    list: (args) => getComments({ mod_id: args.targetId, page: args.page, page_size: args.page_size, sort_order: args.sort_order, reply_order: args.reply_order }),
    add: (args) => addComment({ mod_id: args.targetId, author_id: args.author_id, content: args.content, parent_id: args.parent_id, reply_to_id: args.reply_to_id }),
    replies: (args) => getCommentReplies({ comment_id: args.comment_id, page: args.page, page_size: args.page_size, sort_order: args.sort_order }),
    locate: (args) => locateModComment({ comment_id: args.comment_id, top_sort_order: args.top_sort_order, reply_sort_order: args.reply_order }),
    edit: (args) => editComment({ comment_id: args.comment_id, author_id: args.author_id, content: args.content }),
    del: (args) => deleteComment({ comment_id: args.comment_id, author_id: args.author_id }),
    setLog: (args) => setCommentLog({ comment_id: args.comment_id, author_id: args.author_id, log: args.log }),
    deleteLog: (args) => deleteCommentLog({ comment_id: args.comment_id, author_id: args.author_id }),
  }), [])
  const [installingLang, setInstallingLang] = useState('')
  // 本页自己发起的调用失败（IPC 报错：开工前就失败，不会有任务事件）
  const [installError, setInstallError] = useState('')
  // 无冲突但含嵌套 zip 时，在安装区做内联提示（不再弹确认框）
  const [nestedZipHint, setNestedZipHint] = useState(false)
  // 进度数据源统一来自全局下载中心（App 级），本页不再自己 listen、不再维护
  // lang→taskId 映射：那样离开页面就全丢，回来只能靠"重新点按钮"才显示进度。
  // installByLang / archiveByLang 按 lang_code 索引，与本页文件行的粒度一致。
  const downloadCenter = useDownloadCenter()
  const { reloadInstalled } = useUpdateCenter()
  const { removeTask } = downloadCenter
  const subscribeProgress = downloadCenter.installByLang(mod.mod_key)
  const archiveProgress = downloadCenter.archiveByLang(mod.mod_key)
  // 仅下载：同 handleInstall，只留"文件已存在"这类不产生任务的一次性提示
  // 仅下载的一次性提示：{ text, path?, tone? }。path 存在时额外给「打开目录」入口
  const [archiveInfo, setArchiveInfo] = useState(null)
  const [installedDir, setInstalledDir] = useState('')
  const [installedFiles, setInstalledFiles] = useState([])
  // 打开 installedDir 时要高亮的直接子项（相对 installedDir），与展示用的
  // installedFiles（dll/v1/v2 相对安装根，composite 相对游戏根）分开维护
  const [installedHighlightItems, setInstalledHighlightItems] = useState([])
  const [installedByLang, setInstalledByLang] = useState({})
  // SQLite 里按语言的原始安装记录（不经磁盘文件校验）：磁盘文件被移动/删除/禁用后
  // installedByLang 会为空，但记录仍在、列表卡片也仍提示可升级。主按钮的「更新」
  // 文案必须依据这份记录判断，不能因为文件校验失败退回「安装」。
  const [installRecordsByLang, setInstallRecordsByLang] = useState({})
  const [isInstalled, setIsInstalled] = useState(false)
  // 只要 SQLite 里还有安装记录就算「退订可用」，与文件是否仍在磁盘无关。
  // isInstalled 走的是逐文件校验：游戏目录被改、文件被手动删除/改名后，
  // 详情页会判定未安装，但记录还在、列表卡片也仍显示「可更新」；此时若只按
  // isInstalled 渲染退订按钮，用户就没有入口清理这条失效记录。
  const [hasInstallRecord, setHasInstallRecord] = useState(false)
  // 无文件 mod 的订阅记录（仅版本/语言，不落盘文件）
  const [subscription, setSubscription] = useState(null)
  const [subscribeBusy, setSubscribeBusy] = useState(false)
  const [subscribeError, setSubscribeError] = useState('')
  const [versionDialogOpen, setVersionDialogOpen] = useState(false)
  const [uninstalling, setUninstalling] = useState(false)
  const [uninstallError, setUninstallError] = useState('')
  const [confirmUninstall, setConfirmUninstall] = useState(false)
  // 强制删除（dev）：确认弹窗 + 删除中状态 + 错误提示
  const [confirmForceDelete, setConfirmForceDelete] = useState(false)
  // 强制删除结果提示：与讨论区/我的模组一致的全局右下角 Toaster
  const { dispatchToast } = useToastController(BOTTOM_TOASTER_ID)
  // 仅下载完成 toast：详情页与全局下载中心可能各自持有一条指向同一文件的 done
  // 任务，同一批进度里按输出路径只提示一次；跨批仍按 taskId 去重，这样删除后再次
  // 下载同一个路径时仍会弹新 toast，历史已下载也不会补弹。
  const archiveToastIdsRef = useRef(new Set())
  const archiveToastReadyRef = useRef(false)
  useEffect(() => {
    const tasks = Object.values(archiveProgress || {})
    if (!archiveToastReadyRef.current) {
      // 挂载后的第一次 effect 立即建立基线：把此刻已经存在的 done 任务
      // 登记为历史，之后新出现的任务才弹 toast。
      // 不能等到“第一次看到非空任务”才 ready：小文件可能在组件首次渲染和
      // effect 之间就下载完成，第一次看到的状态直接是 done，会被误判成历史。
      for (const task of tasks) {
        if (task?.taskId && task.status === 'done') archiveToastIdsRef.current.add(task.taskId)
      }
      archiveToastReadyRef.current = true
      return
    }
    const seenPaths = new Set()
    for (const task of tasks) {
      if (!task?.taskId || task.status !== 'done' || archiveToastIdsRef.current.has(task.taskId)) continue
      // 恢复快照是历史任务，不是本次页面生命周期内新完成的下载；不能补弹 toast。
      if (task.restored) {
        archiveToastIdsRef.current.add(task.taskId)
        continue
      }
      const pathKey = task.path || `id:${task.taskId}`
      if (seenPaths.has(pathKey)) {
        archiveToastIdsRef.current.add(task.taskId)
        continue
      }
      seenPaths.add(pathKey)
      archiveToastIdsRef.current.add(task.taskId)
      showBottomToast({
        title: t('workshop.downloadOnlyDone'),
        body: [task.path, t('workshop.archiveRestoredHint')].filter(Boolean).join('\n'),
        intent: 'success',
        timeout: 4000,
      })
    }
  }, [archiveProgress, t])
  const [applyOpen, setApplyOpen] = useState(false)
  const [applyScope, setApplyScope] = useState('lang_all')
  const [applyReason, setApplyReason] = useState('')
  const [likeCount, setLikeCount] = useState(mod.like_count || 0)
  const [isLiked, setIsLiked] = useState(!!mod.is_liked)
  // 灯箱预览：点击「详细说明」内嵌图片查看大图（与讨论区/评论区同模式）
  const lightbox = useImageLightbox()
  const [ratingAvg, setRatingAvg] = useState(mod.rating_avg || 0)
  const [ratingCount, setRatingCount] = useState(mod.rating_count || 0)
  const [myRating, setMyRating] = useState(mod.my_rating || 0)
  // 助推状态：与 likeCount 同一模式——先用列表/详情快照渲染，接口回流后覆盖。
  // 复用讨论区那套 BoostPanel（样式/交互/头像弹资料都在组件内），这里只管数据与提交。
  const [boosts, setBoosts] = useState(Array.isArray(mod.boosts) ? mod.boosts : [])
  const [boostCount, setBoostCount] = useState(mod.boost_count || 0)
  const [myBoost, setMyBoost] = useState(mod.my_boost || null)

  // 侧键返回：由 App 顶层的唯一监听分发过来，这里只声明「看不见时不接管」
  useMouseBackButton(onBack, { active: navActive })

  // 「我的」页签删除自己发布的 mod 后，其他页签（如点赞/评分页）可能还挂着
  // 这条 mod 的详情。详情页自己感知不到列表删除，这里统一监听删除事件：
  // 可见时直接交还给宿主页面（退回列表），隐藏时先记账，等页签真正可见
  // （navActive）再退，避免在后台改动用户当前的导航状态。
  const onBackRef = useRef(onBack)
  useEffect(() => { onBackRef.current = onBack }, [onBack])
  const pendingDeletedRef = useRef(false)
  useEffect(() => subscribeModDeleted(({ id, authorId }) => {
    if (Number(id) !== Number(mod.id)) return
    if (!user?.user_id || Number(authorId) !== Number(user.user_id)) return
    // 详情快照也要能确认「这条是自己发布的」：详情/列表缓存都带 author_id，
    // 与删除者不一致时不自动退页，避免误关别人发布的 mod；author_id 缺失时
    // 以删除事件为准（「我的」页只列当前用户自己的 mod）
    const detailAuthor = Number(mod.author_id) || 0
    if (detailAuthor && detailAuthor !== Number(authorId)) return
    if (navActive) onBackRef.current?.()
    else pendingDeletedRef.current = true
  }), [mod.id, mod.author_id, user, navActive])

  useEffect(() => {
    if (!navActive || !pendingDeletedRef.current) return
    pendingDeletedRef.current = false
    onBackRef.current?.()
  }, [navActive])

  // 列表页点开时先渲染列表数据（不含 my_rating），异步详情数据到达后同步评分/点赞状态。
  // 用 ref 记录已同步的 mod 引用，避免用户交互后的状态被旧 props 覆盖。
  const syncedModRef = useRef(null)
  useEffect(() => {
    if (syncedModRef.current === mod) return
    syncedModRef.current = mod
    setLikeCount(mod.like_count || 0)
    setIsLiked(!!mod.is_liked)
    setRatingAvg(mod.rating_avg || 0)
    setRatingCount(mod.rating_count || 0)
    setMyRating(mod.my_rating || 0)
    setBoosts(Array.isArray(mod.boosts) ? mod.boosts : [])
    setBoostCount(mod.boost_count || 0)
    setMyBoost(mod.my_boost || null)
  }, [mod])

  const [likeBusy, handleLikeToggle] = useAsyncAction(async () => {
    if (isLiked) {
      const res = await unlikeMod(mod.id, deviceIdRef.current)
      setLikeCount(res.like_count || Math.max((likeCount) - 1, 0))
      setIsLiked(false)
      removeLikedModFromCache(mod.id)
    } else {
      const res = await likeMod(mod.id, deviceIdRef.current)
      setLikeCount(res.like_count || (likeCount + 1))
      setIsLiked(true)
      upsertLikedModToCache(mod)
    }
  }, {
    // 点赞/取消点赞失败要明确提示：只留一条 console.error 等于失败静默
    errorTitle: t('discussion.likeFailed'),
  })

  // 助推：服务端只回计数，本地按「自己已助推」补齐气泡（作者信息来自当前登录用户），
  // 不整页重拉详情；离开/重新进入详情时以接口返回的 boosts 为准。
  const handleBoost = async (content) => {
    if (!user) return
    const uid = Number(user.user_id)
    const res = await boostMod(mod.id, content)
    setBoosts(prev => [
      {
        content,
        author_id: uid,
        author_name: user.username,
        author_avatar: user.avatar,
        created_at: new Date().toISOString(),
      },
      ...prev.filter(b => Number(b.author_id) !== uid),
    ])
    setMyBoost(content)
    setBoostCount(res.boost_count ?? boostCount + 1)
  }

  const handleUnboost = async () => {
    if (!user) return
    const uid = Number(user.user_id)
    const res = await unboostMod(mod.id)
    setBoosts(prev => prev.filter(b => Number(b.author_id) !== uid))
    setMyBoost(null)
    setBoostCount(res.boost_count ?? Math.max(boostCount - 1, 0))
  }

  const [ratePending, handleRate] = useAsyncAction(async (rating) => {
    if (!user || rating === myRating) return
    const res = await rateMod(mod.id, user.user_id, rating)
    setMyRating(res.my_rating || rating)
    setRatingAvg(res.rating_avg ?? ratingAvg)
    setRatingCount(res.rating_count ?? ratingCount)
    upsertRatedModToCache({
      ...mod,
      mod_id: mod.id,
      mod_key: mod.mod_key,
      my_rating: res.my_rating || rating,
      rating_avg: res.rating_avg ?? ratingAvg,
      rating_count: res.rating_count ?? ratingCount,
    }, user.user_id)
  }, { errorTitle: t('workshop.rateFailed') })

  const [unratePending, handleUnrate] = useAsyncAction(async () => {
    if (!user) return
    const res = await unrateMod(mod.id, user.user_id)
    setMyRating(0)
    setRatingAvg(res.rating_avg ?? ratingAvg)
    setRatingCount(res.rating_count ?? ratingCount)
    // 撤评后与线上一致：从「评分记录」里移除，避免离线面板仍列出这个 mod
    removeRatedModFromCache(mod.id, user.user_id)
  }, { errorTitle: t('workshop.unrateFailed') })

  // 两个评分入口共用一个禁用态：拆成两个 useAsyncAction 后合并，行为与原来一致
  const ratingBusy = ratePending || unratePending

  const userLang = (i18n.language || 'en').split('-')[0]
  const availableLangs = LANGUAGES.filter(l => mod.translations?.[l.value]?.instructions)
  const defaultLang = availableLangs.find(l => l.value === userLang)?.value || availableLangs[0]?.value
  const [selectedLangs, setSelectedLangs] = useState(defaultLang ? [defaultLang] : [])

  // 无文件 mod：可订阅的版本来自各语言翻译里的 version 字段
  const hasFiles = Array.isArray(mod.files) && mod.files.length > 0
  const subscriptionEntries = useMemo(() => {
    if (hasFiles) return []
    const list = []
    const seen = new Set()
    const push = (langCode, trans) => {
      if (!langCode || seen.has(langCode)) return
      const version = String(trans?.version ?? '').trim()
      if (!version) return
      seen.add(langCode)
      list.push({
        langCode,
        name: trans?.name || mod.display_name || mod.mod_key,
        version,
      })
    }
    for (const lang of LANGUAGES) push(lang.value, mod.translations?.[lang.value])
    if (mod.translations && typeof mod.translations === 'object') {
      for (const [langCode, trans] of Object.entries(mod.translations)) push(langCode, trans)
    }
    if (subscription && !seen.has(subscription.langCode)) {
      push(subscription.langCode || userLang, { name: mod.display_name || mod.mod_key, version: subscription.version })
    }
    return list
  }, [hasFiles, mod.translations, mod.display_name, mod.mod_key, subscription, userLang])

  const subscriptionDialogEntry = subscription
    ? subscriptionEntries.find(e => e.langCode === subscription.langCode) || null
    : null

  // 重查 SQLite 安装记录刷 installedByLang/isInstalled/installedDir/installedFiles——
  // 切屏回来走 effect 调它；下载 done 时也调它复用既有已安装态显示（打开目录按钮等），
  // 避免另写旁路显示导致样式不一致
  const checkInstalled = useCallback(async () => {
    try {
      const db = await getDb()
      const rows = await db.select(
        'SELECT category, installed_version, lang_code, manifest, subscription_only FROM installed_workshop_mods WHERE mod_key = $1',
        [mod.mod_key]
      )
        let langRows = []
        try {
          langRows = await db.select(
            'SELECT lang_code, installed_version, file_hash, manifest FROM installed_workshop_mod_files WHERE mod_key = $1',
            [mod.mod_key]
          )
        } catch (newTableErr) {
          console.warn('[ModDetailPage] 查询 installed_workshop_mod_files 失败:', newTableErr)
        }
        // 记录存在 ≠ 文件还在：退订要清的是记录 + 可能残留的旧文件，
        // 因此只要任一张安装表还有这个 mod 的条目，就必须保留退订入口。
        setHasInstallRecord(rows.length > 0 || langRows.length > 0)
        // 无文件订阅只记录版本号（subscription_only=1），不参与文件安装校验
        const subscribedRow = rows.find(r => Number(r.subscription_only) === 1)
        if (subscribedRow) {
          setSubscription({
            langCode: subscribedRow.lang_code || '',
            version: subscribedRow.installed_version || '',
          })
          setInstalledByLang({})
          setInstallRecordsByLang({})
          setIsInstalled(false)
          setInstalledDir('')
          setInstalledFiles([])
          setInstalledHighlightItems([])
          emitModInstallChanged(mod.mod_key)
          return
        }
        setSubscription(null)
        const byLang = {}
        // 优先使用新表按语言记录
        for (const r of langRows) {
          byLang[r.lang_code] = r
        }
        // 兼容旧数据：旧表中有记录但新表中没有时，用旧表数据兜底
        if (rows.length > 0 && langRows.length === 0) {
          const old = rows[0]
          const fallback = {
            lang_code: old.lang_code || '',
            installed_version: old.installed_version || '',
            manifest: old.manifest || '',
          }
          if (old.lang_code) {
            byLang[old.lang_code] = fallback
          } else {
            // 旧数据没有记录 lang_code，给所有文件语言都加上兜底记录
            mod.files?.forEach(f => {
              byLang[f.lang_code] = { ...fallback, lang_code: f.lang_code }
            })
          }
        }
        // 原始记录留一份给版本行判断按钮语义（更新 / 重新安装 / 安装），
        // 不随下面的磁盘校验结果清空
        setInstallRecordsByLang(byLang)
        // 安装记录只是缓存：用当前游戏目录校验 manifest 中的文件是否仍在磁盘上。
        // 切换游戏目录、手动删除或改名后，详情页不能再误报「安装成功」。
        // 路径规则（v1/v2/dll/composite）统一交给后端 install_files_present 处理。
        const gamePath = await getGamePath()
        const base = gamePath ? gamePath.replace(/[\\/]+$/, '') : ''
        const category = rows[0]?.category || 'v1'
        const verifiedByLang = {}
        for (const [lang, rec] of Object.entries(byLang)) {
          try {
            const present = await invoke('db_install_files_present', {
              mod_key: mod.mod_key,
              category,
              manifest: rec.manifest || '',
            })
            if (present) verifiedByLang[lang] = rec
          } catch (e) {
            // 游戏目录缺失/无权限时无法判定，保留记录，避免误报已卸载
            console.warn('[ModDetailPage] 校验安装文件失败:', e)
            verifiedByLang[lang] = rec
          }
        }
        setInstalledByLang(verifiedByLang)
        // 安装记录已落库（下载完成、退订、重进详情都会走到这里）：
        // 广播给常驻的列表页，卡片上的已安装版本徽章随之刷新
        emitModInstallChanged(mod.mod_key)
        const verified = Object.values(verifiedByLang)
        if (verified.length > 0) {
          setIsInstalled(true)
          const manifest = verified[0].manifest || rows[0]?.manifest || ''
          // 与工坊预览同一套归一化口径：剥掉安装根前缀、丢目录条目（dll/v1/v2
          // 显示相对各自安装根的文件，composite 显示相对游戏根的完整路径）。
          // 历史记录带前缀（如 "CustomMissions/xxx.json"）时也能正确归一。
          const fileList = normalizeManifestFiles(manifest, category, mod.mod_key)
          setInstalledFiles(fileList)
          if (base) {
            let targetDir
            // 高亮项相对即将打开的 targetDir：非 composite 的 fileList 本就相对
            // 安装根（dirSegments=[]）；composite 收窄后传入首文件父目录路径段
            let openDirSegments = []
            if (category === 'v2') {
              targetDir = `${base}\\CustomMissions2\\${mod.mod_key}`
            } else if (category === 'dll') {
              targetDir = `${base}\\BepInEx\\plugins`
            } else if (category === 'composite') {
              // composite：解压到游戏根目录，zip 内顶层文件夹才是真正的 mod 目录
              // 从 manifest 第一项推断顶层目录（如 "BepInEx/plugins/CosplayShop"）
              const firstPath = fileList[0] || ''
              const segments = firstPath.split('/')
              if (segments.length > 1) {
                openDirSegments = segments.slice(0, -1)
                targetDir = `${base}\\${openDirSegments.join('\\')}`
              } else {
                // 第一项是根级文件（单段路径）：targetDir 保持游戏根
                targetDir = base
              }
            } else {
              targetDir = `${base}\\CustomMissions`
            }
            setInstalledDir(targetDir)
            // 只高亮位于打开目录下的直接子项：composite 的其它顶层路径不在该目录
            // 视图里，不参与高亮，避免指向目录外不存在的子项
            setInstalledHighlightItems(openDirHighlightItems(fileList, openDirSegments))
          } else {
            setInstalledDir('')
            setInstalledHighlightItems([])
          }
        } else {
          setIsInstalled(false)
          setInstalledDir('')
          setInstalledFiles([])
          setInstalledHighlightItems([])
        }
      } catch (e) {
        console.warn('[ModDetailPage] 查询安装状态失败:', e)
      }
    }, [mod.mod_key, mod.files])

  // 切屏回来 / 首次挂载：重查安装记录刷新已安装态
  useEffect(() => {
    // 手机端不查安装记录：详情页只做浏览/评论
    if (isMobile) return
    // checkInstalled 为命名异步取数函数，setState 均在 await 之后，
    // 规则对命名函数保守误报，故豁免
    // eslint-disable-next-line react-hooks/set-state-in-effect
    checkInstalled()
  }, [checkInstalled, isMobile])

  // 用户可能在资源管理器里手动删除/改名文件，窗口重新获得焦点时再校验一次
  useEffect(() => {
    if (isMobile) return
    const onFocus = () => { checkInstalled() }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [checkInstalled, isMobile])

  // 强制删除（dev）：先删图床物理文件，再由后端事务硬删除全部关联数据，成功后刷新列表并返回。
  // 结果用右下角 toast 提示；失败时先关掉确认弹窗再提示，避免 toast 被模态遮罩压住
  const [forceDeleting, handleForceDelete] = useAsyncAction(async () => {
    await forceDeleteMod({ modId: mod.id, files: mod.files || [] })
    setConfirmForceDelete(false)
    dispatchToast(
      <Toast>
        <ToastTitle>
          {t('workshop.deleteModSuccess', { name: mod.display_name || mod.mod_key || '' })}
        </ToastTitle>
      </Toast>,
      { intent: 'success', timeout: 3000 },
    )
    onDeleted?.()
    onBack?.()
  }, {
    errorTitle: t('workshop.deleteModFailed'),
    // 失败也先关确认弹窗再提示，避免 toast 被模态遮罩压住
    onError: () => setConfirmForceDelete(false),
  })

  const [applying, handleApply] = useAsyncAction(async () => {
    if (!user) return
    await submitApplication({
      mod_id: mod.id,
      user_id: user.user_id,
      scope: applyScope,
      reason: applyReason || null,
    })
    setApplyOpen(false)
    setApplyReason('')
    setApplyScope('lang_all')
  }, { errorTitle: t('workshop.applyFailed') })

  const handleInstall = async (file) => {
    // v2 前置版本过低提醒：安装动作不等待检测结果（fire-and-forget）
    v2Notice?.checkAndNotify()
    setInstallError('')
    setInstallingLang(file.lang_code)
    try {
      // 路径合法性统一由 installMod 拦截（所有安装入口都走该函数），这里不再重复检测。
      setNestedZipHint(false)
      // 下载前零流量预检：用新版本 manifest 与本地文件系统 / 安装记录比对。
      // 只有「将被覆盖」（其他 mod 或本机已有文件）、「本地残留」或「清单含非法路径」
      // 才弹确认框；嵌套 zip 无法预判明细时改为本页内联提示。用户取消直接返回，
      // 不发起下载、不落任何文件。
      // 预检本身失败（读游戏目录、查云端 hash 等）只做提示、不阻断安装：宁可少提醒
      // 一次覆盖，也不能因为预检故障让用户装不上。
      let overwriteCheck = null
      try {
        overwriteCheck = await checkModOverwrite({
          modKey: mod.mod_key,
          category: mod.category,
          manifest: file.manifest,
          langCode: file.lang_code,
        })
      } catch (checkError) {
        console.warn('[handleInstall] 覆盖预检失败，跳过提示直接安装:', checkError)
      }
      const hasOverwritePrompt =
        !!overwriteCheck?.conflicts?.length
        || !!overwriteCheck?.staleFiles?.length
        || !!overwriteCheck?.invalidPaths?.length
      // 清单含非法路径时弹拒绝式弹窗；无实际覆盖 / 残留时把"内含嵌套压缩包、
      // 覆盖明细无法预判"降为页面内联提示。有冲突时由弹窗统一展示。
      setNestedZipHint(!!(overwriteCheck?.hasNestedZip || overwriteCheck?.staleUnknown) && !hasOverwritePrompt)
      if (hasOverwritePrompt) {
        const confirmed = overwriteConfirm ? await overwriteConfirm.confirmOverwrite(overwriteCheck) : true
        if (!confirmed) return
      }
      // 预检弹窗已展示并获准的覆盖路径：后端落盘前二次扫描时不再重复询问，
      // 只对预检没涵盖的冲突（缺云端清单 / 嵌套 zip / 下载期间变化）再弹一次
      const approvedOverwrite = (overwriteCheck?.conflicts || []).map((c) => c.path)
      // installMod 立即返回 taskId，下载/解压/写库全在 Rust 后台异步执行，
      // 不再阻塞本组件生命周期——离开本页也照常完成。
      // 进度由全局下载中心从 subscription-progress 事件同步，本页只是消费者，
      // 因此不需要在这里维护任何 taskId 映射或占位状态。
      const result = await installMod({
        modKey: mod.mod_key,
        category: mod.category,
        fileUrl: file.file_url,
        version: file.version,
        fileHash: file.file_hash,
        langCode: file.lang_code,
        manifest: file.manifest,
        displayName: mod.display_name,
        description: mod.description,
        translations: mod.translations,
        // 已安装/有安装记录时按钮语义是"重新安装/更新"——用户明确要求覆盖重装，必须跳过后端去重。
        // 去重只看磁盘文件是否存在，发现不了"文件被删错/被改坏但同名文件还在"的情况，
        // 仅凭它会让重装按钮在文件完好时变成空操作。
        force: !!(installedByLang[file.lang_code] || installRecordsByLang[file.lang_code]),
        approvedOverwrite,
      })
      // 命中后端去重（deduplicated=true）：旧任务已 done 且后端确认文件在，
      // 不会再有 subscription-progress 事件。直接重查安装态刷新（打开目录按钮等就位）。
      // 注意不能写"等待中"占位：全局中心里不会被兑现的任务会一直卡在 pending。
      if (result?.deduplicated) {
        await checkInstalled()
      }
    } catch (e) {
      // 后端错误码（如 GAME_DIR_INVALID）统一映射为本地化文案，不把裸代码丢给用户
      setInstallError(localizeError(t, e?.message || String(e)))
    } finally {
      setInstallingLang('')
    }
  }

  // 「仅下载」：先弹选择框（内置下载 / 使用 MDM），选中后再走对应链路。
  // 不直接开下是语义要求：MDM 接管后进度不在软件内，用户需要先知道这一点。
  const [archiveChoice, setArchiveChoice] = useState(null)
  const [archiveBusy, setArchiveBusy] = useState(false)
  // 「保存为 Markdown」：文件选择对话框打开期间禁用按钮，避免连点重复保存
  const [exportingMarkdown, setExportingMarkdown] = useState(false)
  // MDM 不可用时回填的地址（已按当前 CDN 线路改写），方便用户手动粘贴
  const [mdmFallbackUrl, setMdmFallbackUrl] = useState('')

  // 返回键/鼠标侧键：本页弹窗打开时先关弹窗，不直接退出详情页；提交中忽略
  useMouseBackButton(() => {
    if (!archiveBusy) {
      setArchiveChoice(null)
      setMdmFallbackUrl('')
    }
  }, { active: !!archiveChoice })
  useMouseBackButton(() => { if (!applying) setApplyOpen(false) }, { active: applyOpen })
  useMouseBackButton(() => { if (!forceDeleting) setConfirmForceDelete(false) }, { active: confirmForceDelete })

  // 真正的内置下载：原始压缩包存到 <游戏根目录>\sfmmmDownloads，不解压、不安装。
  // 与 handleInstall 分开是语义要求：用户常只是想留一份原始包自行处理，
  // 走安装链路会写 installed_workshop_mods 并把文件铺进游戏目录。
  const handleArchiveDownload = async (file) => {
    setArchiveInfo(null)
    try {
      const res = await downloadModArchive({
        modKey: mod.mod_key,
        langCode: file.lang_code,
        version: file.version,
        fileUrl: file.file_url,
        fileName: file.file_name,
        displayName: mod.display_name || mod.mod_key,
      })
      // 后端命中"文件已存在"：不重复下载，也不产生任务事件（全局中心里不会有这条）。
      // 所以这次不经过进度链路，直接给出路径提示 + 打开目录入口——否则用户只能自己
      // 去 sfmmmDownloads 里翻，等于比改造前还退了一步。
      if (res?.status === 'exists') {
        setArchiveInfo({ text: t('workshop.downloadOnlyExists'), path: res.path || '' })
        showBottomToast({
          title: t('workshop.downloadOnlyExists'),
          body: [res.path, t('workshop.archiveExistsHint')].filter(Boolean).join('\n'),
          intent: 'info',
          timeout: 4000,
        })
      }
      // started / downloading（后者是复用后端既有任务）：进度统一由全局下载中心
      // 从 archive-download-progress 事件同步，本页不做任何占位或映射。
    } catch (e) {
      // 开工前就失败（找不到游戏目录等）：没有任务事件，只能本页提示
      setArchiveInfo({ text: localizeError(t, e.message), tone: 'error' })
    }
  }

  // 点「仅下载」：开选择框
  const handleArchiveRequest = (file) => {
    setArchiveInfo(null)
    setMdmFallbackUrl('')
    setArchiveChoice(file)
  }

  // 选择框里点「内置下载」
  const handleChooseBuiltin = async () => {
    const file = archiveChoice
    setArchiveChoice(null)
    if (file) await handleArchiveDownload(file)
  }

  // 选择框里点「使用 MDM」：把任务推给正在运行的 MDM。
  // 成功 → 提示已接管；推不进去（MDM 没开或发送失败）→ 直接把地址复制到剪贴板。
  const handleChooseMdm = async () => {
    const file = archiveChoice
    if (!file) return
    setArchiveBusy(true)
    try {
      const res = await sendToMdm(file.file_url)
      if (res?.sent) {
        setArchiveChoice(null)
        setArchiveInfo({ text: t('workshop.mdmSent') })
        showBottomToast({
          title: t('workshop.mdmSent'),
          body: t('workshop.mdmDragHint'),
          intent: 'success',
          timeout: 8000,
        })
        return
      }
      // 没送进去就复制地址：不追问原因，用户拿到地址即可自己处理。
      // 地址一并回填到弹窗里——剪贴板被系统策略禁用时还能手动复制。
      const target = res?.url || file.file_url
      const copied = await copyText(target)
      setMdmFallbackUrl(target)
      setArchiveInfo({
        text: copied ? t('workshop.mdmUrlCopied') : t('workshop.mdmCopyFailed'),
        tone: copied ? undefined : 'error',
      })
      if (copied) {
        setArchiveChoice(null)
        showBottomToast({
          title: t('workshop.mdmUrlCopied'),
          body: t('workshop.mdmDragHint'),
          intent: 'success',
          timeout: 8000,
        })
      }
    } catch (e) {
      setArchiveInfo({ text: String(e?.message || e), tone: 'error' })
    } finally {
      setArchiveBusy(false)
    }
  }

  // 取消安装任务：中止下载并删临时包。后端会广播 cancelled 终态，
  // 全局中心据此把该任务从"运行中"移除，按钮自动恢复可点。
  const handleCancelInstall = useCallback(async (file, task) => {
    if (!task?.taskId) return
    try {
      await invoke('db_cancel_subscription', { task_id: task.taskId })
    } catch (e) {
      setInstallError(localizeError(t, e?.message || String(e)))
    }
  }, [t])

  // 取消仅下载任务：与安装不同，用户点"取消"= 不要这个文件了，
  // 后端除了停下载还会删掉已落盘的 zip（"移除下载的缓存"）。
  const handleCancelArchive = useCallback(async (file, task) => {
    if (!task?.taskId) return
    setArchiveInfo(null)
    try {
      await invoke('db_cancel_archive_download', { task_id: task.taskId, path: task.path || '' })
      // 与浮条的 cancelTask 保持一致：文件已删，done 记录不再成立，
      // 必须同步摘掉，否则详情页会继续显示"已下载 + 打开目录/删除文件"（点了没反应）。
      if (task.status === 'done') removeTask('archive', task.taskId)
    } catch (e) {
      setArchiveInfo({ text: localizeError(t, e?.message || String(e)), tone: 'error' })
    }
  }, [t, removeTask])

  // 安装任务终态统一处理：done 时重查 SQLite 刷已安装态（打开目录按钮、版本号等），
  // failed 时把原因抬到页面级 NoticeBar。与切屏回来走同一套逻辑。
  //
  // 数据源必须是 downloadCenter.tasks 而不是 subscribeProgress：后者（installByLang）
  // 只暴露运行中任务，done 事件一到就消失了，靠它永远等不到完成信号。
  //
  // 只认「本 mod 最新的一条安装任务」，并按 taskId 去重，避免每帧进度都跑一次重查。
  //
  // 失败提示单独一支，且要求 latest 本身就是 failed（而不是"曾经失败过"）：重装成功后
  // 最新任务是 done，这一支自然不响，否则页面重挂载时会把被覆盖的旧失败又翻出来提示，
  // 让用户以为刚装的这次也失败了。
  const doneTaskRef = useRef(null)
  useEffect(() => {
    const doneTask = downloadCenter.tasks
      .filter(task => task.kind === 'install' && task.modKey === mod.mod_key && task.status === 'done')
      .sort((a, b) => b.taskId - a.taskId)[0]
    if (!doneTask || doneTaskRef.current === doneTask.taskId) return
    doneTaskRef.current = doneTask.taskId
    checkInstalled()
  }, [downloadCenter.tasks, mod.mod_key, checkInstalled])

  const failedTaskRef = useRef(null)
  useEffect(() => {
    const latest = downloadCenter.tasks
      .filter(task => task.kind === 'install' && task.modKey === mod.mod_key)
      .sort((a, b) => b.taskId - a.taskId)[0]
    if (!latest || latest.status !== 'failed') return
    if (failedTaskRef.current === latest.taskId) return
    failedTaskRef.current = latest.taskId
    // 下载/解压/写记录阶段失败都走这里：文件行拿不到终态（installByLang 只含运行中），
    // 浮条 8s 后又会自动关闭，必须抬到页面级才能让用户看到原因
    setInstallError(
      localizeError(t, latest.error) || t('workshop.installFailed', { defaultValue: '安装失败' }),
    )
  }, [downloadCenter.tasks, mod.mod_key, t])

  const handleSubscribe = async (entry) => {
    setSubscribeError('')
    setSubscribeBusy(true)
    try {
      await subscribeFilelessMod({
        modKey: mod.mod_key,
        category: mod.category,
        langCode: entry.langCode,
        version: entry.version,
      })
      await checkInstalled()
      await reloadInstalled()
    } catch (e) {
      setSubscribeError(localizeError(t, e?.message || String(e)))
    } finally {
      setSubscribeBusy(false)
    }
  }

  const handleUninstall = async () => {
    setUninstallError('')
    setSubscribeError('')
    setUninstalling(true)
    try {
      await uninstallMod({ modKey: mod.mod_key })
      setIsInstalled(false)
      setHasInstallRecord(false)
      setSubscription(null)
      setConfirmUninstall(false)
      setInstalledDir('')
      setInstalledByLang({})
      setInstallRecordsByLang({})
      setInstalledFiles([])
      setInstalledHighlightItems([])
      await reloadInstalled()
      // 进度状态由全局下载中心持有（按 mod_key 自动过滤），退订无需清理：
      // 该 mod 若无进行中的任务，中心里本来就没有它的条目
    } catch (e) {
      setUninstallError(e.message)
    } finally {
      setUninstalling(false)
    }
  }

  const handleLangToggle = (lang) => {
    setSelectedLangs(prev => prev.includes(lang) ? prev.filter(l => l !== lang) : [...prev, lang])
  }

  const handleOpenFolder = useCallback((path, selectedItems) => {
    if (selectedItems === undefined) {
      invoke('open_folder', { path })
    } else {
      invoke('open_folder', { path, selected_items: selectedItems })
    }
  }, [])

  const sortedSelectedLangs = useMemo(() => [...selectedLangs].sort((a, b) => {
    if (a === userLang) return -1
    if (b === userLang) return 1
    return 0
  }), [selectedLangs, userLang])

  // 当前实际展示的详细说明：勾选了语言就取这些语言，否则用 mod 级正文兜底。
  // 复制/保存操作的对象与屏幕上看到的内容严格一致，不额外导出未勾选的语言。
  const instructionEntries = useMemo(() => {
    const fromLangs = sortedSelectedLangs
      .map(langCode => {
        const trans = mod.translations?.[langCode]
        if (!trans?.instructions) return null
        return {
          langCode,
          label: LANG_LABELS[langCode] || langCode,
          name: trans.name || '',
          format: trans.instructions_format || 'markdown',
          instructions: trans.instructions,
        }
      })
      .filter(Boolean)
    if (fromLangs.length > 0) return fromLangs
    if (!mod.instructions) return []
    return [{
      langCode: '',
      label: '',
      name: '',
      format: mod.instructions_format || 'markdown',
      instructions: mod.instructions,
    }]
  }, [mod, sortedSelectedLangs])

  const instructionsMarkdown = useMemo(
    () => buildInstructionsMarkdown(instructionEntries),
    [instructionEntries],
  )

  const handleCopyInstructions = async () => {
    if (!instructionsMarkdown) return
    const copied = await copyText(instructionsMarkdown)
    showBottomToast({
      title: copied ? t('workshop.markdownCopied') : t('workshop.markdownCopyFailed'),
      intent: copied ? 'success' : 'error',
      timeout: 3000,
    })
  }

  // 另存为 .md：内容已统一成 Markdown（富文本先转换），默认落到下载目录，
  // 文件名取 mod_key（去掉 Windows 非法字符），单语言时带上语言后缀。
  const handleSaveInstructions = async () => {
    if (!instructionsMarkdown || exportingMarkdown) return
    setExportingMarkdown(true)
    try {
      const langCode = instructionEntries.length === 1 ? instructionEntries[0].langCode : ''
      const fileName = safeMarkdownFileName(mod.mod_key, langCode)
      let defaultPath = fileName
      try {
        defaultPath = await join(await downloadDir(), fileName)
      } catch {
        // 取不到下载目录时退回纯文件名，保存对话框里用户仍可自行选择位置
      }
      const path = await saveDialog({
        defaultPath,
        filters: [{ name: t('workshop.markdownFilterName'), extensions: ['md'] }],
      })
      if (!path) return
      await writeTextFile(path, instructionsMarkdown)
      showBottomToast({
        title: t('workshop.markdownSaved'),
        body: path,
        intent: 'success',
        timeout: 6000,
      })
    } catch (e) {
      showBottomToast({
        title: t('workshop.markdownSaveFailed'),
        body: e?.message || String(e),
        intent: 'error',
        timeout: 6000,
      })
    } finally {
      setExportingMarkdown(false)
    }
  }

  // 「简介」「详细说明」共用的标题折叠按钮：标题 + 箭头整体可点，箭头方向与侧栏分组一致
  const renderSectionToggle = (section, label, controlsId) => (
    <Button
      appearance="transparent"
      size="medium"
      className={styles.collapseToggle}
      icon={(
        <ChevronDown20Regular
          aria-hidden="true"
          className={mergeClasses(
            styles.collapseChevron,
            !collapsedSections[section] && styles.collapseChevronOpen,
          )}
          style={collapseAnimate ? undefined : { transition: 'none' }}
        />
      )}
      iconPosition="after"
      aria-expanded={!collapsedSections[section]}
      aria-controls={controlsId}
      onClick={() => toggleCollapse(section)}
    >
      <Text as="span" className={styles.sectionTitle}>{label}</Text>
    </Button>
  )

  return (
    <div className={styles.root}>
      <div className={mergeClasses(styles.headerWrap, chromeCollapsed && styles.headerWrapCollapsed)}>
        <div className={mergeClasses(styles.header, chromeCollapsed && styles.headerCollapsed)}>
          <BackButton onClick={onBack} />
          <Text weight="semibold" size={400} className={styles.title}>{mod.mod_key}</Text>
          {mod.is_original && (
            <Badge color="brand" appearance="filled" size="small">
              {t('workshop.isOriginalBadge')}
            </Badge>
          )}
          <div className={styles.langGroup}>
            <Text size={300}>{t('workshop.displayLang')}</Text>
            {LANGUAGES.map(lang => {
              const hasTrans = !!mod.translations?.[lang.value]?.instructions
              if (!hasTrans) {
                return (
                  <div key={lang.value} style={{ display: 'flex', alignItems: 'center', gap: '6px', opacity: 0.5 }}>
                    <div
                      style={{
                        width: '16px',
                        height: '16px',
                        border: `1px solid ${tokens.colorNeutralStroke1}`,
                        borderRadius: '4px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: '12px',
                        lineHeight: 1,
                      }}
                    >
                      ×
                    </div>
                    <Text size={300}>{lang.label}</Text>
                  </div>
                )
              }
              return (
                <Checkbox
                  key={lang.value}
                  size="small"
                  label={lang.label}
                  checked={selectedLangs.includes(lang.value)}
                  onChange={() => handleLangToggle(lang.value)}
                />
              )
            })}
          </div>
        </div>
      </div>
      <div className={styles.scrollArea} ref={scrollRef} data-scroll-key={'mod-detail:' + mod.id}>
        {(offlineCachedAt || offlinePartial) && <OfflineCacheNotice cachedAt={offlineCachedAt} partial={offlinePartial} />}
        {gate.status === 'blocked' && (
          <GameVersionBanner version={gate.version} required={gate.required} onGoSettings={openSettings} />
        )}
        <div className={styles.detailSection}>
        <div className={styles.authorRow}>
          <UserLink
            userId={mod.author_id}
            username={mod.author_name}
            avatar={mod.author_avatar}
            size={24}
            nameSize={300}
            showMasterTag
          />
          {mod.category && (
            <CategoryBadge category={mod.category} />
          )}
        </div>
        <div className={styles.ratingRow}>
          <RatingStarsInteractiveDisplay
            ratingAvg={ratingAvg}
            ratingCount={ratingCount}
            myRating={myRating}
            canRate={!!user}
            busy={ratingBusy}
            onRate={handleRate}
            size="medium"
          />
          {user ? (
            myRating > 0 && (
              <Menu>
                <MenuTrigger disableButtonEnhancement>
                  <Button
                    size="small"
                    appearance="subtle"
                    disabled={ratingBusy}
                  >
                    {t('workshop.clearRating')}
                  </Button>
                </MenuTrigger>
                <MenuPopover>
                  <MenuList>
                    <MenuItem onClick={handleUnrate} disabled={ratingBusy}>
                      {t('workshop.confirmClearRating')}
                    </MenuItem>
                    <MenuItem>
                      {t('workshop.cancel')}
                    </MenuItem>
                  </MenuList>
                </MenuPopover>
              </Menu>
            )
          ) : (
            <Text className={styles.meta}>
              {t('workshop.loginToRate')}
            </Text>
          )}
        </div>
        {(mod.created_at || mod.updated_at) && (
          <div className={styles.meta} style={{ display: 'flex', gap: '16px' }}>
            {mod.created_at && <Text size={300}>{t('workshop.createdAt')}: {new Date(mod.created_at).toLocaleString()}</Text>}
            {mod.updated_at && mod.updated_at !== mod.created_at && <Text size={300}>{t('workshop.updatedAt')}: {new Date(mod.updated_at).toLocaleString()}</Text>}
          </div>
        )}
        {mod.description && (
          <div className={styles.collapsibleSection}>
            <div className={styles.sectionTitleRow}>
              {renderSectionToggle('description', t('workshop.descriptionTitle'), descriptionBodyId)}
            </div>
            <CollapseRegion
              id={descriptionBodyId}
              open={!collapsedSections.description}
              animate={collapseAnimate}
            >
              <div className={styles.collapseContent}>
                <div className={styles.description}>
                  <MarkdownContent markdown={mod.description} plain />
                </div>
              </div>
            </CollapseRegion>
          </div>
        )}
        {instructionEntries.length > 0 && (
          <div className={styles.collapsibleSection}>
            <div className={styles.sectionTitleRow}>
              {renderSectionToggle('instructions', t('workshop.detailedDesc'), instructionsBodyId)}
              {instructionsMarkdown && (
                <div className={styles.descActions}>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<Copy24Regular />}
                    onClick={handleCopyInstructions}
                  >
                    {t('workshop.markdownCopy')}
                  </Button>
                  {/* 手机端（APK）没有可用的文件保存对话框，只保留复制 */}
                  {!isMobile && (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<Save24Regular />}
                      disabled={exportingMarkdown}
                      onClick={handleSaveInstructions}
                    >
                      {exportingMarkdown ? t('workshop.processing') : t('workshop.markdownSave')}
                    </Button>
                  )}
                </div>
              )}
            </div>
            <CollapseRegion
              id={instructionsBodyId}
              open={!collapsedSections.instructions}
              animate={collapseAnimate}
            >
              <div className={styles.collapseContent}>
                {instructionEntries.map(entry => (
                  entry.langCode ? (
                    <div key={entry.langCode} className={styles.langCard}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <Badge appearance="outline" size="small">
                          {entry.label}
                        </Badge>
                        {entry.name && <Text size={300} weight="semibold">{entry.name}</Text>}
                      </div>
                      <InstructionContent
                        format={entry.format}
                        instructions={entry.instructions}
                        onImageClick={lightbox.open}
                      />
                    </div>
                  ) : (
                    <InstructionContent
                      key="default"
                      format={entry.format}
                      instructions={entry.instructions}
                      onImageClick={lightbox.open}
                    />
                  )
                ))}
              </div>
            </CollapseRegion>
          </div>
        )}
        {mod.files && mod.files.length > 0 && (
          <div className={styles.section}>
            <Text className={styles.sectionTitle}>{t('workshop.availableVersions')}</Text>
            {mod.files.map(f => (
              <ModFileRow
                key={f.lang_code}
                file={f}
                category={mod.category}
                modKey={mod.mod_key}
                installed={installedByLang[f.lang_code]}
                installRecord={installRecordsByLang[f.lang_code]}
                installing={installingLang === f.lang_code}
                subscribeProgress={subscribeProgress[f.lang_code]}
                archiveProgress={archiveProgress[f.lang_code]}
                isInstalled={isInstalled}
                hasInstallRecord={hasInstallRecord}
                installedDir={installedDir}
                installedFiles={installedFiles}
                installedHighlightItems={installedHighlightItems}
                uninstalling={uninstalling}
                installBlocked={gate.status === 'blocked'}
                onInstall={handleInstall}
                onArchiveDownload={handleArchiveRequest}
                onCancelInstall={handleCancelInstall}
                onCancelArchive={handleCancelArchive}
                onOpenFolder={handleOpenFolder}
                onRequestUninstall={() => setConfirmUninstall(true)}
              />
            ))}
          </div>
        )}
        {!hasFiles && subscriptionEntries.length > 0 && (
          <div className={styles.section}>
            <Text className={styles.sectionTitle}>{t('workshop.subscriptionSectionTitle')}</Text>
            <Text className={styles.meta} style={{ display: 'block', marginBottom: '6px' }}>
              {t('workshop.subscriptionSectionHint')}
            </Text>
            {subscriptionEntries.map(entry => (
              <ModSubscriptionRow
                key={`${entry.langCode}:${entry.version}`}
                langCode={entry.langCode}
                category={mod.category}
                name={entry.name}
                version={entry.version}
                subscription={subscription}
                busy={subscribeBusy || uninstalling}
                onSubscribe={() => handleSubscribe(entry)}
                onSetVersion={() => setVersionDialogOpen(true)}
                onRequestUnsubscribe={() => setConfirmUninstall(true)}
              />
            ))}
          </div>
        )}
        {nestedZipHint && (
          <NoticeBar>
            <Text>{t('workshop.overwriteNestedZip')}</Text>
          </NoticeBar>
        )}
        {installedDir && (
          <NoticeBar>
            <Text>
              {t('workshop.installSuccess')}{installedDir}
            </Text>
            <Button size="small" appearance="subtle" style={{ marginLeft: '8px' }} onClick={() => handleOpenFolder(installedDir, installedHighlightItems)}>
              {t('workshop.openDir')}
            </Button>
          </NoticeBar>
        )}
        {installError && (
          <NoticeBar tone="error">
            <Text>{installError}</Text>
          </NoticeBar>
        )}
        {subscribeError && (
          <NoticeBar tone="error">
            <Text>{subscribeError}</Text>
          </NoticeBar>
        )}
        {archiveInfo && (
          <NoticeBar tone={archiveInfo.tone === 'error' ? 'error' : 'success'}>
            <Text>{archiveInfo.text}</Text>
            {archiveInfo.path && (
              <Button
                size="small"
                appearance="subtle"
                style={{ marginLeft: '8px' }}
                onClick={() => handleOpenFolder(archiveInfo.path)}
              >
                {t('workshop.openDir')}
              </Button>
            )}
          </NoticeBar>
        )}
        {uninstallError && (
          <NoticeBar tone="error">
            <Text>{uninstallError}</Text>
          </NoticeBar>
        )}
        {/* 助推：登录用户始终可见入口；匿名访客只在确有助推时展示气泡，避免空区块 */}
        {(user || boosts.length > 0 || boostCount > 0) && (
          <BoostPanel
            boosts={boosts}
            boostCount={boostCount}
            partial={offlinePartial}
            myBoost={myBoost}
            userId={user?.user_id}
            isLoggedIn={!!user}
            onBoost={handleBoost}
            onUnboost={handleUnboost}
          />
        )}
        <CommentSection
          api={modCommentApi}
          targetId={mod.id}
          folderPrefix="sfm"
          ownerId={mod.author_id}
          canModerate={canEdit}
          scrollToCommentId={scrollToCommentId}
          enableLogAttach
        />
      </div>
      </div>

      {/* 图片灯箱预览（与讨论区/评论区同模式） */}
      <Lightbox src={lightbox.src} images={lightbox.images} onClose={lightbox.close} />

      {/* 「仅下载」方式选择：内置下载（本软件内显示进度）或交给 MDM（外部下载器接管） */}
      <Dialog
        open={!!archiveChoice}
        onOpenChange={(_, { open }) => {
          if (!open) {
            setArchiveChoice(null)
            setMdmFallbackUrl('')
          }
        }}
      >
        <DialogSurface>
          <DialogBody>
            <DialogTitle>{t('workshop.downloadMethodTitle')}</DialogTitle>
            <DialogContent>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '4px' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                  <Text weight="semibold">{t('workshop.downloadBuiltin')}</Text>
                  <Text size="small" style={{ color: tokens.colorNeutralForeground2 }}>
                    {t('workshop.downloadBuiltinDesc')}
                  </Text>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                  <Text weight="semibold">{t('workshop.downloadMdm')}</Text>
                  <Text size="small" style={{ color: tokens.colorNeutralForeground2 }}>
                    {t('workshop.downloadMdmDesc')}
                  </Text>
                </div>
                {/* MDM 未安装时把地址回填出来：剪贴板可能被系统策略禁用，
                    显示出来用户还能手动复制，不至于卡在死路 */}
                {mdmFallbackUrl && (
                  <Textarea
                    readOnly
                    resize="vertical"
                    value={mdmFallbackUrl}
                    style={{ fontSize: tokens.fontSizeBase200 }}
                  />
                )}
              </div>
            </DialogContent>
            <DialogActions>
              <Button
                size="small"
                appearance="subtle"
                onClick={() => {
                  setArchiveChoice(null)
                  setMdmFallbackUrl('')
                }}
              >
                {t('workshop.cancel')}
              </Button>
              <Button size="small" appearance="outline" onClick={handleChooseMdm} disabled={archiveBusy}>
                {archiveBusy ? t('workshop.processing') : t('workshop.downloadMdm')}
              </Button>
              <Button size="small" appearance="primary" onClick={handleChooseBuiltin} disabled={archiveBusy}>
                {t('workshop.downloadBuiltin')}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>

      <Dialog open={applyOpen} onOpenChange={(_, { open }) => !open && setApplyOpen(false)}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>{t('workshop.applyToEdit')}</DialogTitle>
            <DialogContent>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '4px' }}>
                <Select size="small" value={applyScope} onChange={(_, d) => setApplyScope(d.value)}>
                  <option value="mod_info">{t('workshop.scopeModInfo')}</option>
                  <option value="lang_all">{t('workshop.scopeLangAll')}</option>
                  <option value="lang_specific">{t('workshop.scopeLangSpecific')}</option>
                </Select>
                <Textarea
                  size="small"
                  placeholder={t('workshop.applyReasonPlaceholder')}
                  value={applyReason}
                  onChange={(_, d) => setApplyReason(d.value)}
                />
              </div>
            </DialogContent>
            <DialogActions>
              <DialogTrigger disableButtonEnhancement>
                <Button size="small" appearance="subtle">{t('workshop.cancel')}</Button>
              </DialogTrigger>
              <Button size="small" appearance="primary" onClick={handleApply} disabled={applying}>
                {applying ? t('workshop.processing') : t('workshop.submit')}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>

      {versionDialogOpen && (
        <SetSubscribedVersionDialog
          open
          onClose={() => setVersionDialogOpen(false)}
          modKey={mod.mod_key}
          displayName={subscriptionDialogEntry?.name || mod.display_name || mod.mod_key}
          currentVersion={subscription?.version || ''}
          latestVersion={subscriptionDialogEntry?.version || ''}
          onChanged={checkInstalled}
        />
      )}

      <ConfirmDialog
        open={confirmUninstall}
        onClose={() => setConfirmUninstall(false)}
        title={subscription ? t('workshop.unsubscribe') : t('workshop.confirmUninstall')}
        onConfirm={handleUninstall}
        confirmText={uninstalling ? t('workshop.processing') : subscription ? t('workshop.unsubscribe') : t('workshop.uninstall')}
        confirmDisabled={uninstalling}
      >
        <Text size="small">{subscription ? t('workshop.unsubscribeHint') : t('workshop.uninstallHint')}</Text>
      </ConfirmDialog>

      <FloatingActions peek={!isNarrow} collapsed={chromeCollapsed} items={[
        { key: 'back', icon: <ArrowLeft24Regular />, onClick: onBack },
        { key: 'like', icon: isLiked ? <Heart24Filled /> : <Heart24Regular />, appearance: isLiked ? 'primary' : 'outline', onClick: handleLikeToggle, disabled: likeBusy, label: String(likeCount), style: isLiked ? { color: tokens.colorPaletteRedForeground1 } : undefined },
        ...(user && canEdit ? [{ key: 'edit', icon: <Edit24Regular />, appearance: 'primary', onClick: () => onEdit?.(mod) }] : []),
        ...(user && canApply ? [{ key: 'apply', icon: <Add24Regular />, appearance: 'primary', onClick: () => setApplyOpen(true), label: t('workshop.applyToEdit') }] : []),
        // dev（pnpm tauri dev）专属：强制编辑（有编辑权限时上面的编辑按钮已显示，此处不重复）+ 强制删除
        ...(isDev && !(user && canEdit) ? [{ key: 'forceEdit', icon: <Edit24Regular />, appearance: 'primary', onClick: () => onEdit?.(mod), label: t('workshop.forceEdit') }] : []),
        ...(isDev ? [{ key: 'forceDelete', icon: <Delete24Regular />, appearance: 'outline', onClick: () => setConfirmForceDelete(true), label: t('workshop.forceDelete'), style: { color: tokens.colorPaletteRedForeground1 } }] : []),
      ]} />

      <Dialog open={confirmForceDelete} onOpenChange={(_, { open }) => { if (!open && !forceDeleting) setConfirmForceDelete(false) }}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>{t('workshop.forceDeleteTitle')}</DialogTitle>
            <DialogContent>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '4px' }}>
                <Text size="small">{t('workshop.forceDeleteHint', { name: mod.display_name || mod.mod_key })}</Text>
              </div>
            </DialogContent>
            <DialogActions>
              <Button size="small" appearance="subtle" disabled={forceDeleting} onClick={() => setConfirmForceDelete(false)}>
                {t('workshop.cancel')}
              </Button>
              <Button
                size="small"
                appearance="primary"
                style={{ backgroundColor: tokens.colorPaletteRedForeground1 }}
                disabled={forceDeleting}
                onClick={handleForceDelete}
              >
                {forceDeleting ? t('workshop.deleting') : t('workshop.forceDeleteConfirm')}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </div>
  )
}
