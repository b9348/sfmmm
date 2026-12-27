import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Card, Text, Button, Spinner, Select, Tooltip, Checkbox,
  Menu, MenuTrigger, MenuPopover, MenuList, MenuItem,
  makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components'
import {
  Send24Regular, Delete24Regular, Edit24Regular, ArrowReply24Regular,
  ArrowDownload24Regular, Attach24Regular, Dismiss24Regular,
} from '@fluentui/react-icons'
import { open } from '@tauri-apps/plugin-dialog'
import { readFile, stat } from '@tauri-apps/plugin-fs'
import { resolvePendingImagesInMarkdown, stripPendingUrls, cleanupImagesFromImgbed, extractImgbedUrls, deleteUploadedImages } from '../../services/imageApi'
import { getConfig, setConfig } from '../../services/dbHelper'
import { inspectGameLog, uploadGameLog, deleteGameLog, MAX_GAME_LOG_BYTES, GAME_LOG_RELATIVE_PATH } from '../../services/gameLog'
import { uploadBlobViaTempFile } from '../../services/imgbedUpload'
import { openExternalUrl } from '../../utils/externalLinks'
import { formatBytes } from '../../utils/formatSpeed'
import { anchorElementInView } from '../../utils/scrollAnchor'
import { useAuth } from '../../contexts/useAuth'
import { MarkdownContent, MarkdownEditor } from '../../components/common/RichTextEditor'
import { splitReplyMention } from '../../utils/replyMention'
import { threadHasMoreReplies } from './commentThread'
import { Lightbox } from '../../components/common/Lightbox'
import { useImageLightbox } from '../../components/common/useImageLightbox'
import { showBottomToast } from '../../components/common/bottomToast'
import { describeError } from '../../services/appError'
import { Pagination, UserLink } from '../../components'
import { usePersistedHeight } from '../../hooks/usePersistedHeight'
import { useMediaQuery } from '../../hooks/useMediaQuery'

const MAX_COMMENT_LENGTH = 3000
const MAX_REPLY_LENGTH = 3000
// 与服务端 storage.rs 的最小 denylist 保持一致（可执行/网页类型，大小写不敏感）
const DENIED_ATTACHMENT_EXTENSIONS = new Set([
  'exe', 'dll', 'com', 'scr', 'msi', 'msp', 'bat', 'cmd', 'ps1', 'vbs', 'vbe', 'js', 'jse',
  'mjs', 'wsf', 'wsh', 'hta', 'html', 'htm', 'xhtml', 'svg', 'wasm', 'jar', 'apk', 'sh',
  'bash', 'py', 'lnk', 'reg',
])

function attachmentExt(name) {
  const idx = String(name || '').lastIndexOf('.')
  return idx >= 0 ? String(name).slice(idx + 1).toLowerCase() : ''
}

function isDeniedAttachment(name) {
  return DENIED_ATTACHMENT_EXTENSIONS.has(attachmentExt(name))
}

function basenameOf(path) {
  return String(path || '').split(/[\\/]/).pop() || 'attachment'
}
// 缩进层级上限：再深就不再加 32px 栏（不画头像/竖线），避免正文被挤出屏幕
const MAX_INDENT_DEPTH = 8

function formatLocalDateTime(date = new Date()) {
  const pad = (v) => String(v).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 评论日志附件卡片：显示文件名、大小、上传时间、过期时间；过期后隐藏下载链接。 */
function LogAttachment({ log, onDelete, deleting = false }) {
  const { t } = useTranslation()
  const styles = useStyles()
  if (!log) return null
  const expired = !!log.expired
  return (
    <div className={styles.logCard}>
      <ArrowDownload24Regular style={{ flexShrink: 0 }} />
      <div className={styles.logCardMain}>
        <Text size={200} weight="semibold" className={styles.logCardName}>
          {log.file_name || t('workshop.logFileFallback')} · {formatBytes(log.size)}
        </Text>
        <Text size={100} className={styles.logInfoText}>
          {t('workshop.logUploadedAt', { time: log.uploaded_at || '-' })}
          {' · '}
          {expired
            ? t('workshop.logExpired')
            : t('workshop.logExpiresAt', { time: log.expires_at || '-' })}
        </Text>
      </div>
      {!expired && log.url && (
        <Button size="small" appearance="subtle" onClick={() => openExternalUrl(log.url)}>
          {t('workshop.logDownload')}
        </Button>
      )}
      {onDelete && (
        <Button
          size="small"
          appearance="subtle"
          icon={<Delete24Regular />}
          disabled={deleting}
          onClick={onDelete}
        >
          {t('workshop.logDelete')}
        </Button>
      )}
    </div>
  )
}

// 把一楼的楼中楼（扁平数组）还原成树：
// reply_to_id 指向同楼层内已加载的某条回复 → 挂到它下面；否则（老数据为 null、
// 指向一楼、指向未加载/已删除的回复）按直接回复一楼处理，保证任何数据都能显示出来。
// 后端补的父回复（ancestors）和分页结果可能重复，这里按 id 去重。
function buildReplyTree(topId, replies) {
  const nodes = []
  const seen = new Set()
  for (const r of replies || []) {
    const id = Number(r.id)
    if (seen.has(id)) continue
    seen.add(id)
    nodes.push({ ...r, children: [] })
  }
  const byId = new Map(nodes.map(n => [Number(n.id), n]))
  const roots = []
  for (const node of nodes) {
    const parent = node.reply_to_id != null ? byId.get(Number(node.reply_to_id)) : null
    if (parent && parent !== node && Number(parent.id) !== Number(topId)) {
      parent.children.push(node)
    } else {
      roots.push(node)
    }
  }
  return roots
}

// 判断评论/回复是否属于当前登录用户：优先用稳定的 author_id，缺失时回退用户名比对
function isOwnItem(item, user) {
  if (!user?.user_id) return false
  if (item?.author_id != null) return Number(item.author_id) === Number(user.user_id)
  return item?.author_name === user.username
}

// 判断当前用户是否有权删除评论/回复：
// - 本人（作者）永远可删；
// - ownerId（帖子楼主）可删自己帖下的所有一楼与楼中楼；
// - 楼中楼场景下，一楼作者（层主）可删自己一楼收到的回复；
// - canModerate（模组协作编辑者）可管理该 mod 评论区
function canDeleteItem(item, user, ownerId, topComment, canModerate) {
  if (!user?.user_id) return false
  if (canModerate) return true
  if (isOwnItem(item, user)) return true
  const uid = Number(user.user_id)
  if (ownerId != null && Number(ownerId) === uid) return true
  if (topComment && Number(topComment.author_id) === uid) return true
  return false
}

// 解析评论内容中的 pending 图片并上传；
// folderPrefix 区分不同实体（mod 用 'sfm'，讨论区用 'sfmmm/discourse'）
// 返回 { content, uploaded }：uploaded 供保存失败时清理
async function resolveCommentImages(content, folderPrefix, targetId, commentId) {
  return resolvePendingImagesInMarkdown(content, {
    getFolder: () => `${folderPrefix}/${targetId}/comments/${commentId}`,
  })
}

const useStyles = makeStyles({
  root: { marginTop: '16px', borderTop: `1px solid ${tokens.colorNeutralStroke2}`, paddingTop: '12px' },
  titleRow: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' },
  sortBox: { display: 'flex', alignItems: 'center', gap: '6px', marginLeft: 'auto', flexWrap: 'wrap' },
  sortGroup: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
  sortDivider: { width: '1px', height: '16px', backgroundColor: tokens.colorNeutralStroke2, margin: '0 6px' },
  commentFormCard: { padding: '12px', marginBottom: '16px' },
  submitRow: { display: 'flex', marginTop: '8px' },
  editorHint: { display: 'block', marginTop: '4px', color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeSmall, lineHeight: '1.4' },
  textarea: { flex: 1 },
  commentItem: { padding: '10px 12px', marginBottom: '8px' },
  commentHeader: { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' },
  commentTime: { color: tokens.colorNeutralForeground3, fontSize: tokens.fontSizeSmall, fontVariantNumeric: 'tabular-nums' },
  commentContent: { lineHeight: 1.5, fontVariantNumeric: 'tabular-nums' },
  // 这里不再用 Card 承载回复，负 margin 会把这一行压进头像/正文里，改成正常行距
  replyTarget: {
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    marginTop: '-2px',
    marginBottom: '2px',
    color: tokens.colorNeutralForeground4,
    fontSize: '12px',
    lineHeight: 1.4,
  },
  replyFormCard: { padding: '8px 12px', marginTop: '6px', marginBottom: '6px' },
  // ── 发评论（直接回复楼主）时附带的 BepInEx 日志 ──
  logBox: {
    display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '8px',
    padding: '8px 10px', borderRadius: '6px',
    backgroundColor: tokens.colorNeutralBackground2,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
  },
  logRow: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
  logInfoText: { color: tokens.colorNeutralForeground3, lineHeight: 1.4 },
  logWarn: { color: tokens.colorPaletteRedForeground1, lineHeight: 1.4 },
  logAttached: { display: 'flex', alignItems: 'center', gap: '8px' },
  logAttachedMain: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px' },
  logCard: {
    display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px', flexWrap: 'wrap',
    padding: '6px 10px', borderRadius: '6px', maxWidth: '100%',
    backgroundColor: tokens.colorNeutralBackground2,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
  },
  logCardMain: { flex: '1 1 180px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: '1px' },
  logCardName: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  // ── 树状楼中楼（复刻 Reddit 的视觉，折叠仍用下方按钮）──
  // 每层左边固定 32px 装头像，1px 竖线从头像下方一直拉到该评论（含其所有子级）底部；
  // 子级再套一层本结构，缩进就自然累加。
  replyThread: { marginTop: '4px' },
  replyNode: { position: 'relative', paddingLeft: '32px' },
  // 嵌套过深后不再继续缩进（只在极端情况下生效，避免正文被挤没）
  replyNodeFlat: { position: 'relative' },
  replyGutter: {
    position: 'absolute', left: 0, top: '4px', width: '32px',
    display: 'flex', justifyContent: 'center',
  },
  railLine: {
    position: 'absolute', left: '15px', top: '30px', bottom: 0, width: '1px',
    backgroundColor: tokens.colorNeutralStroke2, pointerEvents: 'none',
  },
  // 子级顶部的 L 形圆角连接线：从父级竖线弯进来，接到自己头像的左侧中点
  // （对应 Reddit 的 #comment-children > shreddit-comment::after）
  replyCurve: {
    position: 'absolute', left: '-17px', top: 0, width: '21px', height: '16px',
    boxSizing: 'border-box',
    borderLeft: `1px solid ${tokens.colorNeutralStroke2}`,
    borderBottom: `1px solid ${tokens.colorNeutralStroke2}`,
    borderBottomLeftRadius: '12px',
    pointerEvents: 'none',
  },
  replyMain: { minWidth: 0, padding: '2px 0 2px 8px' },
  emptyText: { color: tokens.colorNeutralForeground3, textAlign: 'center', padding: '24px' },
  loginPrompt: { textAlign: 'center', padding: '16px', color: tokens.colorNeutralForeground3 },
  actions: { display: 'flex', gap: '6px', marginTop: '4px' },
  replyBtn: {
    backgroundColor: tokens.colorBrandBackground2,
    color: tokens.colorBrandForeground1,
    '&:hover': { backgroundColor: tokens.colorBrandBackground2Hover, color: tokens.colorBrandForeground1 },
  },
  loadMoreRow: { display: 'flex', justifyContent: 'center', marginTop: '8px', marginBottom: '12px', width: '100%' },
  loadMoreBtn: { width: '200px', display: 'block', minWidth: '200px' },
  replyActionBtn: {
    width: '100%', height: '60px',
    '&:hover': { backgroundColor: tokens.colorNeutralBackground1Hover },
  },
  // ── 窄屏全屏输入态 ──
  // 手机上评论/回复卡片铺满视口：上面一条操作栏（只放「收起」），
  // 中间编辑区与预览上下两栏，底部钉住原有的提交行。
  // 用 position:fixed 而不是改页面结构，卡片里原有的提交/取消按钮不用搬家。
  composerFull: {
    position: 'fixed',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 1001,
    margin: 0,
    borderRadius: 0,
    border: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    padding: '8px 10px calc(10px + env(safe-area-inset-bottom))',
    boxSizing: 'border-box',
    overflow: 'hidden',
    boxShadow: 'none',
    backgroundColor: tokens.colorNeutralBackground1,
  },
  composerBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: '8px',
    flexShrink: 0,
  },
  composerBarTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: tokens.colorNeutralForeground2,
  },
  submitRowFull: {
    flexShrink: 0,
  },
  // 全屏回复框顶部的「被回复内容」：按 Markdown 引用渲染，超高时自身滚动，
  // 不抢输入区的高度
  quotedTarget: {
    flexShrink: 0,
    maxHeight: '160px',
    overflow: 'auto',
    padding: '4px 8px',
    borderRadius: '4px',
    backgroundColor: tokens.colorNeutralBackground2,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    fontSize: tokens.fontSizeSmall,
  },
})

/**
 * 评论/回复编辑器：正文高度可拖动并写入 sqlite（同 usePersistedHeight），
 * 下方带一行小字提示（Ctrl+Enter 提交 / 拖动调高度）。
 */
function CommentEditor({ heightKey, hint, fill = false, ...props }) {
  const styles = useStyles()
  const heightState = usePersistedHeight(heightKey, { min: 80, max: 2000, defaultHeight: 200 })
  return (
    <>
      {/* 全屏态不传持久化高度：否则 textarea 会被记忆的 px 高度钉死，撑不满屏幕 */}
      <MarkdownEditor {...props} fill={fill} heightState={fill ? undefined : heightState} />
      {hint && !fill && <Text size="small" className={styles.editorHint}>{hint}</Text>}
    </>
  )
}

/**
 * 通用评论组件（mod 评论 / 讨论区评论 两用）。
 * @param {Object} api 评论 API 注入（统一签名，由调用方适配）：
 *   api.list({ targetId, page, page_size })   → { comments, total, totalIncludingReplies, page, page_size }
 *   api.add({ targetId, author_id, content, parent_id, reply_to_id }) → { data: { comment_id } }
 *     parent_id 统一指向一楼；reply_to_id 是被回复的那条消息（前端据此还原树状楼中楼）
 *   api.replies({ comment_id, page, page_size }) → { replies, total }
 *   api.edit({ comment_id, author_id, content })
 *   api.del({ comment_id, author_id })
 *   api.setLog({ comment_id, author_id, log }) → { data: { comment_id, log } }（可选，仅 enableLogAttach；讨论区由 adapter 注入 scope）
 *   api.deleteLog({ comment_id, author_id }) → { data: { comment_id, deleted } }（可选，仅 enableLogAttach；讨论区由 adapter 注入 scope）
 * @param {number|string} targetId 评论挂载的实体 ID（mod_id / discussion_id）
 * @param {string} [folderPrefix='sfm'] 图床目录前缀（mod='sfm'，讨论区='sfmmm/discourse'）
 * @param {number|string} [ownerId] 内容楼主 ID（讨论区为帖子作者）：楼主可删除帖下所有一楼与楼中楼；同时楼中楼的层主（一楼作者）可删除自己一楼收到的回复
 * @param {boolean} [canModerate=false] 当前用户可管理该评论区（mod 协作编辑者）
 * @param {boolean} [enableLogAttach=false] 是否允许给“发表评论/直接回复楼主”的顶层评论挂日志；楼中楼不显示入口
 */
export default function CommentSection({ api, targetId, folderPrefix = 'sfm', scrollToCommentId, ownerId, canModerate = false, enableLogAttach = false }) {
  const { t } = useTranslation()
  const styles = useStyles()
  const { user, isLoggedIn } = useAuth()

  // 一楼分页
  const [comments, setComments] = useState([])
  const [total, setTotal] = useState(0)
  // 评论总数（含楼中楼），列表页 comment_count 同口径，用于标题展示
  const [commentTotal, setCommentTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)

  // 灯箱预览：当前查看大图；每个内容容器（一楼/回复/楼中楼/引用块）内图片各自成一组
  const lightbox = useImageLightbox()

  // 发表评论
  const [newComment, setNewComment] = useState('')
  const [submitting, setSubmitting] = useState(false)
  // 窄屏全屏输入态：文本框获得焦点即把对应卡片铺满视口（点「收起」或提交成功后退出）
  const isNarrow = useMediaQuery('(max-width: 768px)')
  const [newFull, setNewFull] = useState(false)
  const [replyFull, setReplyFull] = useState(false)

  /**
   * 全屏卡片用 position:fixed 脱离文档流，页面内容会在那一刻少掉卡片的高度。
   * 滚动到底部时 scrollTop 已经贴在上限，内容一缩浏览器立刻把 scrollTop 夹回去，
   * 收起后页面就停在夹过的位置（看起来「没回到原位」）。
   * 所以聚焦瞬间先记下最近那个可滚动祖先的位置，退出全屏、卡片放回文档流后再还原。
   */
  const savedScrollRef = useRef(null)
  const rememberScroll = (node) => {
    let el = node?.parentElement || null
    while (el && el !== document.body) {
      const oy = window.getComputedStyle(el).overflowY
      if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight) {
        savedScrollRef.current = { el, top: el.scrollTop }
        return
      }
      el = el.parentElement
    }
    savedScrollRef.current = null
  }
  useLayoutEffect(() => {
    if (newFull || replyFull) return
    const saved = savedScrollRef.current
    if (!saved) return
    savedScrollRef.current = null
    saved.el.scrollTop = saved.top
  }, [newFull, replyFull])

  // 楼中楼 replyTo = { parentId, authorName } | null
  const [replyTo, setReplyTo] = useState(null)
  const [replyText, setReplyText] = useState('')
  // 组件卸载后不能再 setState；上传完成若已卸载则直接回收刚上传的文件
  const mountedRef = useRef(true)
  // 上传开始时记下目标/登录态，完成时校验，避免切模组或退出登录后把文件挂到新页面
  const targetIdRef = useRef(targetId)
  const loggedInRef = useRef(isLoggedIn)

  // 发评论（直接回复楼主）时可附带 1 个附件：勾选走默认 BepInEx 日志，或直接选择任意文件；回复任何评论都不支持
  const [newLogEnabled, setNewLogEnabled] = useState(false)
  const [newLogCheck, setNewLogCheck] = useState(null)
  const [logUploading, setLogUploading] = useState(false)
  const [logProgress, setLogProgress] = useState(0)
  const [logUploadError, setLogUploadError] = useState(null)
  // 同一个文件大小只弹一次；红字提示仍会一直显示
  const logAlertedRef = useRef('')
  // 勾选/取消勾选很快时，丢弃上一轮文件探测结果（发布/编辑分开计数）
  const newLogInspectSeqRef = useRef(0)
  const editLogInspectSeqRef = useRef(0)
  // 提示统一走全局底部 toast（与安装/删除等操作同一通道），不再本页维护弹窗状态
  const showNotice = (message, title) => showBottomToast({
    title: title || t('workshop.noticeTitle'),
    body: message,
    intent: 'warning',
  })

  // 编辑状态（编辑一楼时也支持上传/删除日志）
  const [editingId, setEditingId] = useState(null)
  const [editText, setEditText] = useState('')
  const [editLogEnabled, setEditLogEnabled] = useState(false)
  const [editLogCheck, setEditLogCheck] = useState(null)
  const [logDeleting, setLogDeleting] = useState(false)
  // 编辑保存中：Ctrl+Enter 连按（含长按重复触发）时拦住第二次提交
  const editSavingRef = useRef(false)

  // 每楼的回复加载状态
  const [replyState, setReplyState] = useState({})

  // 个性化浏览习惯：一楼排序方向（desc 新→旧 | asc 旧→新，默认 desc）
  // 与楼中楼排序方向（asc 旧→新 | desc 新→旧，默认 asc），持久化到 sqlite config 表
  const [sortOrder, setSortOrder] = useState('desc')
  const [replyOrder, setReplyOrder] = useState('asc')
  // 偏好是否已从 sqlite 恢复完成（通知定位需等恢复后按最终口径发起，避免口径漂移）
  const [ordersLoaded, setOrdersLoaded] = useState(false)

  const initialFetch = useRef(false)
  // 供 mount 期的 loadOrders 调用（彼时 fetchComments 引用可能过期，ref 转发取最新）
  const fetchCommentsRef = useRef(null)

  // 从 sqlite 恢复浏览习惯（详情页打开即生效，无需登录）
  useEffect(() => {
    const loadOrders = async () => {
      let s = null
      let r = null
      try {
        ;[s, r] = await Promise.all([
          getConfig('comment_sort_order'),
          getConfig('comment_reply_order'),
        ])
        if (s !== 'asc' && s !== 'desc') s = null
        if (r !== 'asc' && r !== 'desc') r = null
      } catch (e) {
        console.warn('[CommentSection] 读取浏览习惯失败:', e)
      }
      // 恢复方向非默认时立即按该方向重拉（与 Discussion 同模式）：
      // 否则首屏仍是默认口径的数据，而排序控件/通知定位已是恢复口径，两者脱节
      const top = s || 'desc'
      const reply = r || 'asc'
      if (s) setSortOrder(s)
      if (r) setReplyOrder(r)
      if (top !== 'desc' || reply !== 'asc') fetchCommentsRef.current(1, top, reply)
      setOrdersLoaded(true)
    }
    loadOrders()
  }, [])

  const saveSortOrder = useCallback(async (v) => {
    try { await setConfig('comment_sort_order', v) } catch (e) { console.warn('[CommentSection] 保存一楼排序失败:', e) }
  }, [])
  const saveReplyOrder = useCallback(async (v) => {
    try { await setConfig('comment_reply_order', v) } catch (e) { console.warn('[CommentSection] 保存回复排序失败:', e) }
  }, [])

  // 接受显式排序参数：切换排序时调用方传入新值，避免 setState 未提交时的陈旧闭包
  // 请求序号防竞态：通知定位可能紧随 initialFetch 发起二次翻页请求，旧响应后到时丢弃
  const fetchSeqRef = useRef(0)
  // 评论列表后台刷新（缓存优先命中后的 revalidate）尚未完成的计数：
  // 定位逻辑在“当前页缓存里找不到目标楼”时据此等待刷新结果落地，避免 fresh 还没回来就永久放弃
  const pendingListRefreshRef = useRef(0)
  const [listRefreshTick, setListRefreshTick] = useState(0)
  const fetchComments = useCallback(async (p, sort = sortOrder, reply = replyOrder) => {
    const seq = ++fetchSeqRef.current
    setLoading(true)
    try {
      const data = await api.list({ targetId, page: p, page_size: 10, sort_order: sort, reply_order: reply })
      if (seq !== fetchSeqRef.current) return
      setComments(data.comments)
      setTotal(data.total)
      // 优先使用后端返回的全量计数（含楼中楼）；兜底用 一楼 + 各楼楼中楼之和
      const fallback = data.total + (data.comments || []).reduce((s, c) => s + (c.reply_count || 0), 0)
      setCommentTotal(data.totalIncludingReplies || fallback)
      setPage(data.page)
      setReplyState({})
      setReplyTo(null)
      // 缓存优先：首渲染可能是本地缓存评论，网络刷新完成后替换为最新数据
      if (data.revalidate) {
        pendingListRefreshRef.current += 1
        data.revalidate.then(fresh => {
          if (!fresh || seq !== fetchSeqRef.current) return
          setComments(fresh.comments)
          setTotal(fresh.total)
          const fb2 = fresh.total + (fresh.comments || []).reduce((s, c) => s + (c.reply_count || 0), 0)
          setCommentTotal(fresh.totalIncludingReplies || fb2)
          setPage(fresh.page)
        }).catch(() => {}).finally(() => {
          pendingListRefreshRef.current = Math.max(0, pendingListRefreshRef.current - 1)
          if (mountedRef.current) setListRefreshTick(t => t + 1)
        })
      }
    } catch {
      // silent
    } finally {
      if (seq === fetchSeqRef.current) setLoading(false)
    }
  }, [targetId, api, sortOrder, replyOrder])

  // 供 mount 期的 loadOrders 调用（彼时 fetchComments 尚未定义/引用会过期，ref 转发取最新）
  useEffect(() => { fetchCommentsRef.current = fetchComments }, [fetchComments])

  useEffect(() => {
    if (!initialFetch.current) {
      initialFetch.current = true
      fetchComments(1)
    }
  }, [fetchComments])

  // 同一个评论组件实例被复用（如常驻的详情层再次从通知 / 「我评论的」定位到新目标）时：
  // 首次挂载由上面的初始拉取负责；此后定位目标变化必须重拉评论列表并清空旧楼中楼状态，
  // 否则会一直沿用上次打开时的内存快照，新回复（以及定位目标）都看不到
  const prevScrollTargetRef = useRef(scrollToCommentId)
  useEffect(() => {
    // 详情层叠（上层详情打开时下层 scrollToCommentId 会临时变 null，关闭后又变回原值）不算换目标：
    // 不能因为恢复原值就清空已展开的楼中楼；只有真正切到新目标才重拉
    if (!scrollToCommentId) return
    if (prevScrollTargetRef.current === scrollToCommentId) return
    prevScrollTargetRef.current = scrollToCommentId
    fetchCommentsRef.current?.(1, sortOrder, replyOrder)
  }, [scrollToCommentId, sortOrder, replyOrder])

  // ── 通知跳转定位（api.locate 可选注入；未注入时退化为纯 DOM 滚动，行为同旧版）──
  // locate 反查目标评论所属一楼/页码/楼中楼排名，解决"目标回复不在 DOM（折叠/跨页）时静默定位失败"
  const [locateInfo, setLocateInfo] = useState(null)
  const locateTriedRef = useRef(false)
  // 目标元素出现过一次即视为定位完成：之后用户手动切排序/翻页/展开楼中楼，
  // 推进与滚动逻辑都不再把视口拉回目标
  const locatedRef = useRef(false)
  // 放弃推进（用户改口径 / 定位页确认无目标楼）：不再干预列表
  const locateGaveUpRef = useRef(false)
  useEffect(() => {
    if (!scrollToCommentId || !api.locate || !ordersLoaded || locateTriedRef.current) return
    locateTriedRef.current = true
    let cancelled = false
    // 偏好恢复完成后按最终口径发起，保证定位页码与首屏列表一致；
    // 口径随 locateInfo 携带，后续推进/续传均锁定该口径
    api.locate({ comment_id: scrollToCommentId, top_sort_order: sortOrder, reply_order: replyOrder })
      .then((res) => {
        if (cancelled || !res?.data) return
        setLocateInfo({
          ...res.data,
          forCommentId: scrollToCommentId,
          top_sort_order: sortOrder,
          reply_order: replyOrder,
        })
      })
      .catch(() => { /* 定位失败（评论已删等）：退化为原有 DOM 滚动 */ })
    return () => { cancelled = true }
  }, [scrollToCommentId, api, ordersLoaded, sortOrder, replyOrder])

  // 定位推进：确保目标评论所在一楼在当前页、楼中楼已展开且分页已覆盖到目标回复；
  // 元素进入 DOM 后由下方滚动 effect 完成滚动与高亮
  useEffect(() => {
    if (!scrollToCommentId || !locateInfo || locateInfo.forCommentId !== scrollToCommentId || loading || locatedRef.current || locateGaveUpRef.current) return
    // 用户已手动切换排序口径：放弃推进，避免把列表拉回 locate 时的旧口径
    if (sortOrder !== locateInfo.top_sort_order || replyOrder !== locateInfo.reply_order) {
      locateGaveUpRef.current = true
      return
    }
    const topId = Number(locateInfo.parent_id ?? scrollToCommentId)
    const top = comments.find((c) => Number(c.id) === topId)
    if (!top) {
      if (page !== locateInfo.top_page) {
        // 所属一楼不在当前页：切到定位页码
        // eslint-disable-next-line react-hooks/set-state-in-effect -- effect 内发起请求同步置 loading，与挂载拉取同模式
        fetchComments(locateInfo.top_page, locateInfo.top_sort_order, locateInfo.reply_order)
      } else if (pendingListRefreshRef.current > 0) {
        // 这一页先命中了本地缓存、后台网络刷新还没回来：等刷新落地后本 effect 会重跑再判断，
        // 不能凭旧缓存里暂时没有目标楼就永久放弃（否则 fresh 回来后也不会再展开/滚动）
      } else {
        // 已在定位页仍找不到目标楼（locate 后被新评论挤出该页/已删除）：彻底放弃，不再劫持用户翻页
        locateGaveUpRef.current = true
      }
      return
    }
    if (!locateInfo.parent_id) return // 目标是一楼：交给滚动 effect
    const rs = replyState[topId] || {}
    const visibleIds = new Set([
      ...(top.ancestors || []).map((r) => Number(r.id)),
      ...(top.replies || []).map((r) => Number(r.id)),
      ...(rs.ancestors || []).map((r) => Number(r.id)),
      ...(rs.replies || []).map((r) => Number(r.id)),
    ])
    if (visibleIds.has(Number(scrollToCommentId))) {
      // 目标已可见（预览前 2 条或已加载分页内）：折叠态下展开即可
      if (!rs.expanded) {
        setReplyState((prev) => {
          const cur = prev[topId] || { replies: [], page: 0, hasMore: top.has_more, loading: false }
          return { ...prev, [topId]: { ...cur, expanded: true } }
        })
      }
      return
    }
    // 目标在未加载的分页区间：展开并加载覆盖到目标排名的回复
    let cancelled = false
    const needCount = Math.max(0, (locateInfo.reply_index || 1) - 2) // 前 2 条已由预览渲染
    ;(async () => {
      let merged = [...(rs.replies || [])]
      let hasMore = rs.hasMore ?? true
      while (!cancelled && merged.length < needCount && hasMore) {
        const remaining = needCount - merged.length
        // 页大小按 10 对齐（上限 50）：一次请求尽量覆盖，且与后端 offset = 2 + (page-1)*page_size 口径无缝续传
        const pageSize = Math.min(50, Math.max(10, Math.ceil(remaining / 10) * 10))
        const replyPage = Math.floor(merged.length / pageSize) + 1
        try {
          // 排序口径锁定为 locate 时口径，与 reply_index 排名计算一致
          const data = await api.replies({ comment_id: topId, page: replyPage, page_size: pageSize, sort_order: locateInfo.reply_order })
          if (cancelled) return
          const existing = new Set(merged.map((r) => Number(r.id)))
          const got = (data.replies || []).filter((r) => !existing.has(Number(r.id)))
          merged = [...merged, ...got]
          const total = data.total ?? 0
          hasMore = got.length > 0 && 2 + merged.length < total
          setReplyState((prev) => {
            const cur = prev[topId]
            const curIds = new Set((cur?.replies || []).map((r) => Number(r.id)))
            const nextReplies = [...(cur?.replies || []), ...merged.filter((r) => !curIds.has(Number(r.id)))]
            const curAnc = cur?.ancestors || []
            const ancIds = new Set(curAnc.map((a) => Number(a.id)))
            const addAnc = (data.ancestors || []).filter((a) => !ancIds.has(Number(a.id)))
            return {
              ...prev,
              [topId]: {
                ...(cur || {}),
                replies: nextReplies,
                ancestors: [...curAnc, ...addAnc],
                // 等效 10 条/页口径的进度：后续"加载更多"从 rs.page+1 续传，不重复不遗漏
                page: Math.floor(nextReplies.length / 10),
                hasMore: 2 + nextReplies.length < total,
                expanded: true,
                loading: false,
              },
            }
          })
        } catch {
          hasMore = false
        }
      }
    })()
    return () => { cancelled = true }
  }, [scrollToCommentId, locateInfo, comments, replyState, loading, page, fetchComments, api, sortOrder, replyOrder, listRefreshTick])

  // 滚动到指定评论/回复
  const scrollTimerRef = useRef(null)
  // 当前锚定会话的清理函数：目标切换或组件卸载时停止
  const anchorCleanupRef = useRef(null)
  // 定位目标切换（如同帖内跳到另一层楼）或组件卸载：停止上一轮锚定会话，
  // 并复位上一轮 locate 结果与完成标记，让新目标从零开始定位
  useLayoutEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 外部定位目标变化时在布局阶段同步复位
    setLocateInfo(null)
    locatedRef.current = false
    locateTriedRef.current = false
    locateGaveUpRef.current = false
    return () => {
      anchorCleanupRef.current?.()
      anchorCleanupRef.current = null
    }
  }, [scrollToCommentId])

  // 滚动到指定评论/回复（layout 阶段执行：目标一进入 DOM，绘制前就落在正确位置）
  useLayoutEffect(() => {
    // 目标已定位并滚动过：此后 comments/replyState 的任何变化（展开/折叠楼中楼、翻页、
    // 缓存刷新等）都不应再把视口拉回目标，否则会打断用户正在浏览的内容
    if (!scrollToCommentId || loading || locatedRef.current) return
    // 延迟等待 DOM 渲染完成
    const tryScroll = (retries = 8) => {
      const el = document.getElementById(`comment-${scrollToCommentId}`) || document.getElementById(`reply-${scrollToCommentId}`)
      if (el) {
        locatedRef.current = true
        // 图片/异步内容可能在此后才加载完成并改变高度，一次性 scrollIntoView 会被后续
        // 排版变化顶偏（目标前多张高度不一的图片尤其明显）。这里持续锚定目标位置，
        // 直到前置图片全部加载、版面稳定，或用户主动接管滚动。
        anchorCleanupRef.current?.()
        anchorCleanupRef.current = anchorElementInView(el)
        el.style.transition = 'background-color 1s ease'
        el.style.backgroundColor = tokens.colorBrandBackground2Hover
        setTimeout(() => { el.style.backgroundColor = '' }, 2000)
      } else if (retries > 0) {
        scrollTimerRef.current = setTimeout(() => tryScroll(retries - 1), 300)
      }
    }
    tryScroll()
    return () => { if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current) }
  }, [scrollToCommentId, loading, comments, replyState])

  // 点击回复后，输入框就地展开在被回复的那条消息下面；把它滚进视野即可
  useEffect(() => {
    if (!replyTo) return
    const timer = setTimeout(() => {
      const el = document.getElementById(`reply-form-${replyTo.parentId}`)
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 100)
    return () => clearTimeout(timer)
  }, [replyTo])

  // 勾选“上传日志”时探测固定路径：同时检查是否存在、尺寸、最后写入时间。
  // 也可以点“选择文件”改用任意文件（≤2 MB），两者共用同一套上传/保留策略。
  const logProblem = (check) => {
    if (check?.error) {
      return check.error.includes('GAME_DIR_INVALID')
        ? t('workshop.logNoGamePath')
        : check.error
    }
    if (!check) return t('workshop.logChecking')
    if (check.kind === 'file') {
      const info = check.info
      if (!info) return t('workshop.logChecking')
      if (isDeniedAttachment(info.name)) return t('workshop.logDeniedType')
      if (info.size != null && info.size === 0) return t('workshop.logEmpty')
      if (info.size != null && info.size > MAX_GAME_LOG_BYTES) {
        return t('workshop.logTooLarge', { size: formatBytes(info.size) })
      }
      if (!check.path) return t('workshop.logMissingFile')
      return ''
    }
    if (!check.info) return t('workshop.logChecking')
    if (!check.info.exists) return t('workshop.logMissing', { path: GAME_LOG_RELATIVE_PATH })
    if (check.info.size === 0) return t('workshop.logEmpty')
    if (check.info.size > MAX_GAME_LOG_BYTES) {
      return t('workshop.logTooLarge', { size: formatBytes(check.info.size) })
    }
    return ''
  }

  const logCheckMessage = (check) => {
    const problem = logProblem(check)
    if (problem) return problem
    if (check.kind === 'file') {
      const when = check.info.mtime ? formatLocalDateTime(new Date(check.info.mtime)) : '-'
      return t('workshop.logPickedFile', {
        name: check.info.name,
        size: check.info.size == null ? '-' : formatBytes(check.info.size),
        time: when,
      })
    }
    const info = check.info
    return t('workshop.logFileInfo', {
      path: GAME_LOG_RELATIVE_PATH,
      size: formatBytes(info.size),
      time: info.modified_at
        ? formatLocalDateTime(new Date(info.modified_at * 1000))
        : '-',
    })
  }

  const inspectLogFor = async (checked, setCheck, seqRef) => {
    const seq = seqRef.current + 1
    seqRef.current = seq
    setLogUploadError(null)
    if (!checked) {
      setCheck(null)
      return
    }
    setCheck({ kind: 'game', info: null, error: '' })
    try {
      const info = await inspectGameLog()
      if (!mountedRef.current || seq !== seqRef.current) return
      setCheck({ kind: 'game', info, error: '' })
      if (info.size > MAX_GAME_LOG_BYTES) {
        const alertKey = String(info.size)
        if (logAlertedRef.current !== alertKey) {
          logAlertedRef.current = alertKey
          showNotice(
            t('workshop.logTooLarge', { size: formatBytes(info.size) }),
            t('workshop.logTooLargeTitle'),
          )
        }
      }
    } catch (e) {
      if (mountedRef.current && seq === seqRef.current) {
        setCheck({ kind: 'game', info: null, error: e?.message || String(e) })
      }
    }
  }

  // 选择一个本地文件作为附件：只读取 stat，发送时才读内容上传，避免长期占用内存。
  const pickAttachmentFor = async (setEnabled, setCheck, seqRef) => {
    const seq = seqRef.current + 1
    seqRef.current = seq
    setLogUploadError(null)
    try {
      const selected = await open({ multiple: false, directory: false })
      if (!selected) return
      const path = Array.isArray(selected) ? selected[0] : selected
      const name = basenameOf(path)
      let size = null
      let mtime = null
      let statFailed = false
      try {
        const info = await stat(path)
        size = Number(info.size) || 0
        mtime = info.mtime || null
      } catch {
        // 无法 stat 就不读取内容，避免把未知大小的大文件一次性读进内存。
        statFailed = true
      }
      if (!mountedRef.current || seq !== seqRef.current) return
      setEnabled(true)
      setCheck({
        kind: 'file',
        info: { name, path, size, mtime },
        path,
        error: statFailed && !isDeniedAttachment(name) ? t('workshop.logMissingFile') : '',
      })
      if (isDeniedAttachment(name)) {
        showNotice(t('workshop.logDeniedType'), t('workshop.noticeTitle'))
      } else if (size != null && size > MAX_GAME_LOG_BYTES) {
        showNotice(
          t('workshop.logTooLarge', { size: formatBytes(size) }),
          t('workshop.logTooLargeTitle'),
        )
      }
    } catch (e) {
      if (mountedRef.current && seq === seqRef.current) {
        showNotice(t('workshop.logPickFailed') + describeError(e, t))
      }
    }
  }

  const handleToggleNewLog = (checked) => {
    logAlertedRef.current = ''
    setNewLogEnabled(checked)
    inspectLogFor(checked, setNewLogCheck, newLogInspectSeqRef)
  }

  const handleToggleEditLog = (checked) => {
    logAlertedRef.current = ''
    setEditLogEnabled(checked)
    inspectLogFor(checked, setEditLogCheck, editLogInspectSeqRef)
  }

  // 取消待上传文件：撤掉选择结果，回到「未选择」状态（勾选与选择文件重新出现）
  const clearAttachmentFor = (setEnabled, setCheck, seqRef) => {
    seqRef.current += 1
    setLogUploadError(null)
    setEnabled(false)
    setCheck(null)
  }

  // 已选文件时，选择入口整体收起，只留「取消上传」，避免重复选择和状态歧义
  const isPickedFile = (check) => check?.kind === 'file'

  const newLogBlocked = enableLogAttach && newLogEnabled && !!logProblem(newLogCheck)
  const editLogBlocked = enableLogAttach && editLogEnabled && !!logProblem(editLogCheck)

  // 真正上传只发生在点击“发送/保存”时；勾选阶段只检测，不产生云端文件。
  const runLogUpload = async (upload) => {
    setLogUploading(true)
    setLogProgress(0)
    setLogUploadError(null)
    const uploadTarget = targetIdRef.current
    try {
      const res = await upload((loaded, total) => {
        if (mountedRef.current && total) setLogProgress(loaded / total)
      })
      // 组件已卸载、切了模组或退出了登录：不再继续挂附件，直接回收刚上传的文件。
      if (!mountedRef.current || uploadTarget !== targetIdRef.current || !loggedInRef.current) {
        deleteGameLog(res.url)
        throw new Error(t('workshop.logUploadAborted'))
      }
      return res
    } catch (e) {
      if (mountedRef.current) setLogUploadError(e?.message || String(e))
      throw e
    } finally {
      if (mountedRef.current) setLogUploading(false)
    }
  }

  const uploadCheckedLog = async (check) => {
    if (check?.kind === 'file') {
      const info = check.info
      if (check.error) throw new Error(check.error)
      if (!check.path || !info) throw new Error(t('workshop.logMissingFile'))
      if (isDeniedAttachment(info.name)) throw new Error(t('workshop.logDeniedType'))
      if (info.size != null && info.size === 0) throw new Error(t('workshop.logEmpty'))
      if (info.size != null && info.size > MAX_GAME_LOG_BYTES) {
        throw new Error(t('workshop.logTooLarge', { size: formatBytes(info.size) }))
      }
      return runLogUpload(async (onProgress) => {
        const bytes = await readFile(check.path)
        // stat 只是选择阶段的提示；以真正读到内存的字节数为准，避免文件在
        // stat 与上传之间变化导致服务端“登记大小不一致”。
        const size = bytes.byteLength
        if (!size) throw new Error(t('workshop.logEmpty'))
        if (size > MAX_GAME_LOG_BYTES) {
          throw new Error(t('workshop.logTooLarge', { size: formatBytes(size) }))
        }
        const res = await uploadBlobViaTempFile(new Blob([bytes]), {
          folder: 'sfm/logs',
          fileName: info.name,
          onProgress,
        })
        const url = res.publicUrl || res.url
        if (!url) throw new Error(t('workshop.logUploadFailed'))
        return { url, size, file_name: info.name }
      })
    }

    const info = check?.info
    if (!info?.exists) throw new Error(t('workshop.logMissing', { path: GAME_LOG_RELATIVE_PATH }))
    if (info.size === 0) throw new Error(t('workshop.logEmpty'))
    if (info.size > MAX_GAME_LOG_BYTES) {
      throw new Error(t('workshop.logTooLarge', { size: formatBytes(info.size) }))
    }
    return runLogUpload((onProgress) => uploadGameLog(onProgress))
  }

  // 上传成功但“挂到评论”失败：只有这条评论原本没有日志时才敢摘记录并删文件；
  // 原本已有日志时，无法判断 setLog 是校验失败还是提交后断网，保留文件交给 7 天清理，
  // 避免把仍在使用的旧日志或已挂上的新日志删成死链。
  const discardUnattachedLog = async (commentId, url, clearRow = true) => {
    if (!url || !clearRow || !api.deleteLog || !user) return
    try {
      await api.deleteLog({ comment_id: commentId, author_id: user.user_id })
      deleteGameLog(url)
    } catch (e) {
      console.warn('回收未挂载日志失败:', url, e)
    }
  }

  // 卸载时只需标记，上传完成会用 mountedRef 判断并回收文件；服务端还有 7 天孤儿清理
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // 同一个组件切到别的模组时，清掉尚未发送的日志勾选状态
  const lastTargetRef = useRef(targetId)
  useEffect(() => {
    targetIdRef.current = targetId
    if (lastTargetRef.current === targetId) return
    lastTargetRef.current = targetId
    newLogInspectSeqRef.current += 1
    editLogInspectSeqRef.current += 1
    setNewLogEnabled(false)
    setNewLogCheck(null)
    setEditLogEnabled(false)
    setEditLogCheck(null)
    setLogUploadError(null)
  }, [targetId])

  useEffect(() => {
    loggedInRef.current = isLoggedIn
  }, [isLoggedIn])

  const startReply = (target) => {
    setReplyTo(target)
  }

  const closeReply = () => {
    setReplyTo(null)
    setReplyFull(false)
  }

  const closeEdit = () => {
    editLogInspectSeqRef.current += 1
    setEditingId(null)
    setEditText('')
    setEditLogEnabled(false)
    setEditLogCheck(null)
    setLogUploadError(null)
  }

  const openEdit = (item) => {
    editLogInspectSeqRef.current += 1
    setEditingId(item.id)
    setEditText(item.content)
    setEditLogEnabled(false)
    setEditLogCheck(null)
    setLogUploadError(null)
  }

  const handleSubmitComment = async () => {
    const content = newComment.trim()
    if (!content || !user || logUploading) return
    if (content.length > MAX_COMMENT_LENGTH) {
      showNotice(t('workshop.commentTooLong', { max: MAX_COMMENT_LENGTH }))
      return
    }
    // 发评论就是直接回复楼主；只有这里允许附带日志。
    const logEnabled = enableLogAttach && newLogEnabled
    const logIssue = logEnabled ? logProblem(newLogCheck) : ''
    if (logIssue) {
      showNotice(
        logIssue,
        newLogCheck?.info && newLogCheck.info.size > MAX_GAME_LOG_BYTES
          ? t('workshop.logTooLargeTitle')
          : t('workshop.noticeTitle'),
      )
      return
    }
    setSubmitting(true)
    const submitTarget = targetIdRef.current
    let attachedLog = null
    let logFailure = ''
    try {
      // 1. 先创建评论（不带日志），pending 图片先用占位文本替代，避免上传失败时残留坏链接
      const safeContent = stripPendingUrls(content)
      const res = await api.add({ targetId, author_id: user.user_id, content: safeContent })
      const commentId = res.data.comment_id

      // 2. 日志与评论分开处理：评论创建后再上传日志，并挂到这条评论上
      if (logEnabled) {
        let uploadedLog = null
        try {
          uploadedLog = await uploadCheckedLog(newLogCheck)
          const logRes = await api.setLog({
            comment_id: commentId,
            author_id: user.user_id,
            log: {
              url: uploadedLog.url,
              size: uploadedLog.size,
              name: uploadedLog.file_name || newLogCheck?.info?.name || 'attachment',
            },
          })
          attachedLog = logRes.data.log || null
        } catch (e) {
          await discardUnattachedLog(commentId, uploadedLog?.url)
          logFailure = e?.message || String(e)
          setLogUploadError(logFailure)
        }
      }

      // 3. 上传图片并替换占位符
      const { content: resolvedContent, uploaded } = await resolveCommentImages(content, folderPrefix, targetId, commentId)

      // 4. 更新评论内容为真实 URL
      if (resolvedContent !== safeContent) {
        try {
          await api.edit({ comment_id: commentId, author_id: user.user_id, content: resolvedContent })
        } catch (e) {
          // 真实 URL 没写进评论：清掉刚上传的图片
          deleteUploadedImages(uploaded)
          throw e
        }
      }

      // 本地追加，不刷新全页
      // 提交期间切了模组/退登录：评论已经落在原模组，不能追加到当前列表
      if (!mountedRef.current || submitTarget !== targetIdRef.current) return
      setComments(prev => [{
        id: commentId,
        content: resolvedContent,
        author_name: user.username,
        author_avatar: user.avatar,
        author_id: user.user_id,
        created_at: t('workshop.justNow'),
        replies: [],
        reply_count: 0,
        has_more: false,
        log: attachedLog,
      }, ...prev])
      setTotal(prev => prev + 1)
      setCommentTotal(prev => prev + 1)
      setNewComment('')
      setNewFull(false)
      setNewLogEnabled(false)
      setNewLogCheck(null)
      setLogUploadError(null)
      if (logFailure) showNotice(t('workshop.logUploadFailed') + describeError(logFailure, t))
    } catch (e) {
      showNotice(t('workshop.commentFailed') + describeError(e, t))
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmitReply = async () => {
    const content = replyText.trim()
    if (!content || !user || !replyTo) return

    // parent_id 仍统一指向一楼（后端按 parent_id 取整楼回复）；
    // reply_to_id 记录"回复的是哪条消息"，前端据此还原成树
    let topId = replyTo.parentId
    const parentComment = comments.find(c => c.id === replyTo.parentId)
    if (!parentComment) {
      // parentId 是某条回复的 ID，找到它所属的一楼
      // 同时检查 c.replies（前 2 条预览）和 replyState 中已加载的分页回复
      const top = comments.find(c =>
        c.replies?.some(r => r.id === replyTo.parentId) ||
        replyState[c.id]?.replies?.some(r => r.id === replyTo.parentId)
      )
      if (top) topId = top.id
    }

    if (content.length > MAX_REPLY_LENGTH) {
      showNotice(t('workshop.replyTooLong', { max: MAX_REPLY_LENGTH }))
      return
    }

    setSubmitting(true)
    try {
      // 1. 先创建回复，pending 图片先用占位文本替代
      //    内容不再拼 "@昵称"：嵌套关系由 reply_to_id 表达，避免正文里出现冗余的提及
      const safeContent = stripPendingUrls(content)
      const res = await api.add({ targetId, author_id: user.user_id, content: safeContent, parent_id: topId, reply_to_id: replyTo.parentId })
      const replyId = res.data.comment_id

      // 2. 上传图片并替换占位符
      const { content: resolvedContent, uploaded } = await resolveCommentImages(content, folderPrefix, targetId, replyId)

      // 3. 更新回复内容为真实 URL
      if (resolvedContent !== safeContent) {
        try {
          await api.edit({ comment_id: replyId, author_id: user.user_id, content: resolvedContent })
        } catch (e) {
          // 真实 URL 没写进回复：清掉刚上传的图片
          deleteUploadedImages(uploaded)
          throw e
        }
      }

      const newReply = {
        id: replyId,
        content: resolvedContent,
        author_name: user.username,
        author_avatar: user.avatar,
        author_id: user.user_id,
        created_at: t('workshop.justNow'),
        reply_to_id: replyTo.parentId,
      }
      // 找到所属一楼，更新计数并把新回复追加到 rs.replies 末尾（保持正确顺序）
      setComments(prev => prev.map(c => {
        if (c.id === topId) {
          return {
            ...c,
            reply_count: (c.reply_count || 0) + 1,
            has_more: (c.reply_count || 0) + 1 > 2,
          }
        }
        return c
      }))
      setCommentTotal(prev => prev + 1)
      setReplyState(prev => ({
        ...prev,
        [topId]: {
          ...(prev[topId] || { replies: [], page: 0, hasMore: true, loading: false }),
          replies: [...(prev[topId]?.replies || []), newReply],
          hasMore: (prev[topId]?.replies?.length || 0) + 1 >= 10,
          expanded: prev[topId]?.expanded ?? true,
          loading: false,
        },
      }))
      setReplyText('')
      setReplyTo(null)
      setReplyFull(false)
    } catch (e) {
      showNotice(t('workshop.replyFailed') + describeError(e, t))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async (commentId) => {
    if (!user) return
    // 先记下被删回复"回复的是谁"：删掉它以后，它的子回复要提升到同一层级，
    // 否则父节点消失会让整棵子树跳回一楼（后端删除时也做同样的提升）
    const findReply = (id) => {
      for (const c of comments) {
        const r = c.replies?.find(x => x.id === id) || c.ancestors?.find(x => x.id === id)
        if (r) return r
      }
      for (const rs of Object.values(replyState)) {
        const r = rs.replies?.find(x => x.id === id) || rs.ancestors?.find(x => x.id === id)
        if (r) return r
      }
      return null
    }
    const promoteTo = findReply(commentId)?.reply_to_id ?? null
    const promoteChildren = (list) => list.map(r =>
      r.reply_to_id === commentId ? { ...r, reply_to_id: promoteTo } : r
    )
    try {
      await api.del({ comment_id: commentId, author_id: user.user_id })

      // 图片由后端在删除时收集并清理（含未加载的楼中楼），前端不再逐张删除
      const topComment = comments.find(c => c.id === commentId)

      // 判断是一楼还是楼中楼
      if (comments.some(c => c.id === commentId)) {
        setComments(prev => prev.filter(c => c.id !== commentId))
        setTotal(prev => Math.max(0, prev - 1))
        // 删除一楼需同时减去其下所有楼中楼
        setCommentTotal(prev => Math.max(0, prev - 1 - (topComment?.reply_count || 0)))
        setReplyState(prev => {
          const next = { ...prev }
          delete next[commentId]
          return next
        })
      } else {
        // 从一楼 replies/ancestors 中移除，并把它的子回复提升一级
        setComments(prev => prev.map(c => {
          const inReplies = c.replies?.some(r => r.id === commentId)
          const inAncestors = c.ancestors?.some(r => r.id === commentId)
          if (!inReplies && !inAncestors) return c
          return {
            ...c,
            replies: promoteChildren((c.replies || []).filter(r => r.id !== commentId)),
            ancestors: promoteChildren((c.ancestors || []).filter(r => r.id !== commentId)),
            reply_count: Math.max(0, (c.reply_count || 0) - 1),
            has_more: (c.reply_count || 0) - 1 > 2,
          }
        }))
      setCommentTotal(prev => Math.max(0, prev - 1))
      // 同时清理 replyState 中已加载的
      setReplyState(prev => {
          const next = { ...prev }
          for (const key of Object.keys(next)) {
            const rs = next[key]
            const hit = rs.replies?.some(r => r.id === commentId) || rs.ancestors?.some(r => r.id === commentId)
            if (hit) {
              next[key] = {
                ...rs,
                replies: promoteChildren((rs.replies || []).filter(r => r.id !== commentId)),
                ancestors: promoteChildren((rs.ancestors || []).filter(r => r.id !== commentId)),
              }
            }
          }
          return next
        })
      }
    } catch (e) {
      showNotice(t('workshop.deleteFailed') + describeError(e, t))
    }
  }

  const handleDeleteCommentLog = async (commentId) => {
    if (!user || logDeleting) return
    setLogDeleting(true)
    try {
      await api.deleteLog({ comment_id: commentId, author_id: user.user_id })
      setComments(prev => prev.map(c => c.id === commentId ? { ...c, log: null } : c))
      setEditLogEnabled(false)
      setEditLogCheck(null)
      setLogUploadError(null)
    } catch (e) {
      showNotice(t('workshop.logDeleteFailed') + describeError(e, t))
    } finally {
      setLogDeleting(false)
    }
  }

  const handleEdit = async (commentId) => {
    if (editSavingRef.current) return
    const content = editText.trim()
    if (!content || !user) return
    const isTopComment = comments.some(c => c.id === commentId)
    const currentLog = comments.find(c => c.id === commentId)?.log || null
    const maxLength = isTopComment ? MAX_COMMENT_LENGTH : MAX_REPLY_LENGTH
    if (content.length > maxLength) {
      showNotice(t('workshop.editTooLong', { max: maxLength }))
      return
    }
    const logEnabled = isTopComment && enableLogAttach && editLogEnabled
    const logIssue = logEnabled ? logProblem(editLogCheck) : ''
    if (logIssue) {
      showNotice(
        logIssue,
        editLogCheck?.info && editLogCheck.info.size > MAX_GAME_LOG_BYTES
          ? t('workshop.logTooLargeTitle')
          : t('workshop.noticeTitle'),
      )
      return
    }
    editSavingRef.current = true
    let attachedLog = null
    let logFailure = ''
    try {
      // 找到原内容，用于后续清理被删除的图片
      let oldContent = ''
      const topComment = comments.find(c => c.id === commentId)
      if (topComment) {
        oldContent = topComment.content
      } else {
        for (const c of comments) {
          const reply = c.replies?.find(r => r.id === commentId) || c.ancestors?.find(r => r.id === commentId)
          if (reply) {
            oldContent = reply.content
            break
          }
        }
      }
      if (!oldContent) {
        for (const rs of Object.values(replyState)) {
          const reply = rs.replies?.find(r => r.id === commentId) || rs.ancestors?.find(r => r.id === commentId)
          if (reply) {
            oldContent = reply.content
            break
          }
        }
      }

      // 编辑时已知 comment_id，先上传新增的图片再保存
      const { content: resolvedContent, uploaded } = await resolveCommentImages(content, folderPrefix, targetId, commentId)
      try {
        await api.edit({ comment_id: commentId, author_id: user.user_id, content: resolvedContent })
      } catch (e) {
        // 真实 URL 没写进评论：清掉刚上传的图片
        deleteUploadedImages(uploaded)
        throw e
      }

      // 清理被删除的图片（编辑成功后异步处理，不阻塞 UI；后端会先做跨帖引用检查）
      const oldUrls = extractImgbedUrls(oldContent)
      const newUrls = extractImgbedUrls(resolvedContent)
      const removedUrls = oldUrls.filter(url => !newUrls.includes(url))
      if (removedUrls.length > 0) {
        cleanupImagesFromImgbed(removedUrls).catch(e => console.warn('删除评论图片失败:', e))
      }

      // 编辑一楼时，日志与正文分开上传/挂载；失败不影响已保存的正文
      if (logEnabled) {
        let uploadedLog = null
        try {
          uploadedLog = await uploadCheckedLog(editLogCheck)
          const logRes = await api.setLog({
            comment_id: commentId,
            author_id: user.user_id,
            log: {
              url: uploadedLog.url,
              size: uploadedLog.size,
              name: uploadedLog.file_name || editLogCheck?.info?.name || 'attachment',
            },
          })
          attachedLog = logRes.data.log || null
        } catch (e) {
          await discardUnattachedLog(commentId, uploadedLog?.url, !currentLog)
          logFailure = e?.message || String(e)
          setLogUploadError(logFailure)
        }
      }

      // 更新一楼
      setComments(prev => prev.map(c => {
        if (c.id === commentId) {
          return {
            ...c,
            content: resolvedContent,
            log: isTopComment ? (attachedLog || c.log) : c.log,
          }
        }
        // 更新楼中楼（含后端补齐的父回复）
        const patch = (list) => (list || []).map(r => r.id === commentId ? { ...r, content: resolvedContent } : r)
        if (c.replies?.some(r => r.id === commentId) || c.ancestors?.some(r => r.id === commentId)) {
          return {
            ...c,
            replies: patch(c.replies),
            ancestors: patch(c.ancestors),
          }
        }
        return c
      }))
      // 更新 replyState 中已加载的
      setReplyState(prev => {
        const next = { ...prev }
        for (const key of Object.keys(next)) {
          const rs = next[key]
          const hit = rs.replies?.some(r => r.id === commentId) || rs.ancestors?.some(r => r.id === commentId)
          if (hit) {
            const patch = (list) => (list || []).map(r => r.id === commentId ? { ...r, content: resolvedContent } : r)
            next[key] = { ...rs, replies: patch(rs.replies), ancestors: patch(rs.ancestors) }
          }
        }
        return next
      })
      closeEdit()
      if (logFailure) showNotice(t('workshop.logUploadFailed') + describeError(logFailure, t))
    } catch (e) {
      showNotice(t('workshop.editFailed') + describeError(e, t))
    } finally {
      editSavingRef.current = false
    }
  }

  const handleLoadReplies = async (commentId) => {
    const rs = replyState[commentId] || { page: 0, replies: [], hasMore: true }
    const nextPage = rs.page + 1
    setReplyState(prev => ({ ...prev, [commentId]: { ...rs, expanded: true, loading: true } }))
    try {
      const data = await api.replies({ comment_id: commentId, page: nextPage, page_size: 10, sort_order: replyOrder })
      setReplyState(prev => {
        const cur = prev[commentId]
        // 去重追加：通知定位可能已按非 10 倍数进度预加载，续传时跳过已加载的回复
        const curIds = new Set((cur?.replies || []).map(r => Number(r.id)))
        const add = (data.replies || []).filter(r => !curIds.has(Number(r.id)))
        const nextReplies = [...(cur?.replies || []), ...add]
        // 父回复可能落在别的分页里，后端会一并补回；同样按键去重
        const curAnc = cur?.ancestors || []
        const ancIds = new Set(curAnc.map(a => Number(a.id)))
        const addAnc = (data.ancestors || []).filter(a => !ancIds.has(Number(a.id)))
        return {
          ...prev,
          [commentId]: {
            ...cur,
            replies: nextReplies,
            ancestors: [...curAnc, ...addAnc],
            page: Math.floor(nextReplies.length / 10),
            hasMore: add.length > 0 && 2 + nextReplies.length < (data.total || 0),
            loading: false,
          },
        }
      })
      // 楼中楼请求是网络优先（见 dbCall.js 的 FALLBACK_ONLY_COMMANDS）：在线时 data 即最新结果；
      // 只有网络失败才会回退本地缓存且不带 revalidate。原先这里对 revalidate 只做“追加新 id”的
      // 差量合并，不更新 total/hasMore，也没处理倒序/新回复落在下一页的情况，新回复会一直加载不到；
      // 既然不再走缓存优先，这里也不再做差量回填。
    } catch {
      setReplyState(prev => ({ ...prev, [commentId]: { ...prev[commentId], loading: false } }))
    }
  }

  const totalPages = Math.ceil(total / 10)

  // 树状楼中楼（Reddit 式）：回复就地渲染在父级下面，层级靠容器左侧竖线 + 缩进表达
  // 全屏回复时看不到被回复的那条消息，把它的正文按 Markdown 引用（>）渲染在输入框上方，
  // 省得为了确认「回的是哪句话」反复收起再展开
  const quotedReplyTarget = useMemo(() => {
    if (!replyTo) return null
    const id = Number(replyTo.parentId)
    const pick = (item) => (item && Number(item.id) === id ? item : null)
    for (const c of comments) {
      const hit = pick(c)
        || pick((c.replies || []).find(r => Number(r.id) === id))
        || pick((c.ancestors || []).find(r => Number(r.id) === id))
      if (hit) return hit
    }
    for (const rs of Object.values(replyState)) {
      const hit = pick((rs.replies || []).find(r => Number(r.id) === id))
        || pick((rs.ancestors || []).find(r => Number(r.id) === id))
      if (hit) return hit
    }
    return null
  }, [replyTo, comments, replyState])

  const quotedMarkdown = quotedReplyTarget?.content
    // 每一行都要带引用前缀，否则多段正文只有第一段会渲染成引用块
    ? quotedReplyTarget.content.split('\n').map(line => `> ${line}`).join('\n')
    : null

  const renderReplyForm = (target) => (
    <Card
      className={mergeClasses(styles.replyFormCard, isNarrow && replyFull && styles.composerFull)}
      id={`reply-form-${target.id}`}
    >
      {isNarrow && replyFull && (
        <div className={styles.composerBar}>
          {/* 全屏后看不见被回复的那条评论，这里留一行「回复 @某人」保上下文 */}
          <Text size={200} className={styles.composerBarTitle}>
            {t('workshop.replyToUserPlaceholder', { name: target.author_name })}
          </Text>
          <Button size="small" appearance="subtle" style={{ marginLeft: 'auto' }} onClick={() => setReplyFull(false)}>
            {t('editor.collapse')}
          </Button>
        </div>
      )}
      {isNarrow && replyFull && quotedMarkdown && (
        <div className={styles.quotedTarget}>
          <MarkdownContent markdown={quotedMarkdown} />
        </div>
      )}
      <CommentEditor
        split
        fill={isNarrow && replyFull}
        heightKey="editor_height_comment_reply"
        hint={t('workshop.commentEditorHint')}
        value={replyText}
        onChange={setReplyText}
        // 只认「获得焦点」：失焦往往发生在点提交/取消按钮的那一刻，
        // 若此时立刻收全屏，按钮会被挪走、mouseup 落空，点击就丢了。
        // 同时记下当前滚动位置，退出全屏后还原（详见 rememberScroll）
        onFocusChange={(focused, evt) => {
          if (!focused) return
          rememberScroll(evt?.currentTarget)
          setReplyFull(true)
        }}
        placeholder={t('workshop.replyToUserPlaceholder', { name: target.author_name })}
        maxLength={MAX_REPLY_LENGTH}
        onSubmit={() => { if (!submitting) handleSubmitReply() }}
      />
      <div className={mergeClasses(styles.submitRow, isNarrow && replyFull && styles.submitRowFull)}>
        <Button
          appearance="primary" icon={<Send24Regular />}
          style={{ minWidth: '140px', height: '36px', padding: '0 16px' }}
          disabled={!replyText.trim() || submitting}
          onClick={handleSubmitReply}
        >
          {t('workshop.reply')}
        </Button>
        <Button
          appearance="subtle"
          style={{ marginLeft: '8px' }}
          onClick={closeReply}
        >
          {t('workshop.cancel')}
        </Button>
      </div>
    </Card>
  )

  const renderReplyNode = (node, top, names, depth) => {
    // 脏数据成环时兜底，避免无限递归
    if (depth > 50) return null
    const { mention, body } = splitReplyMention(node.content, names)
    const isReplyingHere = replyTo?.parentId === node.id

    return (
      <div
        key={node.id}
        id={`reply-${node.id}`}
        className={depth <= MAX_INDENT_DEPTH ? styles.replyNode : styles.replyNodeFlat}
      >
        {depth <= MAX_INDENT_DEPTH && (
          <>
            {/* 头像独占左侧 32px 栏，竖线从头像下方开始（对应 Reddit 的 comment gutter） */}
            <div className={styles.replyGutter}>
              <UserLink
                userId={node.author_id}
                username={node.author_name}
                avatar={node.author_avatar}
                size={24}
                showName={false}
              />
            </div>
            <div className={styles.railLine} />
            {/* 从父级竖线弯进本楼头像的连接线（一楼没有父级，不画） */}
            {depth >= 1 && <div className={styles.replyCurve} />}
          </>
        )}
        <div className={styles.replyMain}>
          <div className={styles.commentHeader}>
            <UserLink
              userId={node.author_id}
              username={node.author_name}
              avatar={node.author_avatar}
              hideAvatar
              nameSize={200}
              nameBold
              showMasterTag
            />
            <Text className={styles.commentTime}>{node.created_at}</Text>
          </div>
          {/* 老数据把"回复谁"写成正文开头的 @昵称，这里仍然单独展示 */}
          {mention && (
            <div className={styles.replyTarget}>
              {/* react-icons 把 width/height 写死为属性，fontSize 无效，必须用 style 的宽高覆盖 */}
              <ArrowReply24Regular style={{ width: '12px', height: '12px', transform: 'rotate(180deg)' }} />
              <span>{t('workshop.replyToUser', { name: mention })}</span>
            </div>
          )}
          <div className={styles.commentContent}>
            {editingId === node.id ? (
              <div className={styles.textarea}>
                <CommentEditor
                  heightKey="editor_height_comment_edit"
                  hint={t('workshop.editorResizeHint')}
                  value={editText}
                  onChange={setEditText}
                  maxLength={MAX_REPLY_LENGTH}
                  onSubmit={() => handleEdit(node.id)}
                />
              </div>
            ) : (
              <MarkdownContent markdown={body} onImageClick={lightbox.open} />
            )}
          </div>
          <div className={styles.actions}>
            {isLoggedIn && editingId !== node.id && (
              <Button size="small" appearance="subtle" icon={<ArrowReply24Regular />} className={isReplyingHere ? undefined : styles.replyBtn} onClick={() =>
                (isReplyingHere
                  ? closeReply()
                  : startReply({ parentId: node.id, authorName: node.author_name }))
              }>
                {isReplyingHere ? t('workshop.cancelReply') : t('workshop.replyToUser', { name: node.author_name })}
              </Button>
            )}
            {isOwnItem(node, user) && editingId !== node.id && (
              <Tooltip content={t('workshop.edit')} relationship="label">
                <Button size="small" appearance="subtle" icon={<Edit24Regular />} onClick={() => openEdit(node)} />
              </Tooltip>
            )}
            {canDeleteItem(node, user, ownerId, top, canModerate) && (
              <Menu>
                <MenuTrigger disableButtonEnhancement>
                  <Tooltip content={t('workshop.delete')} relationship="label">
                    <Button size="small" appearance="subtle" icon={<Delete24Regular />} />
                  </Tooltip>
                </MenuTrigger>
                <MenuPopover>
                  <MenuList>
                    <MenuItem onClick={() => handleDelete(node.id)}>
                      {t('workshop.confirmDelete')}
                    </MenuItem>
                    <MenuItem>
                      {t('workshop.cancel')}
                    </MenuItem>
                  </MenuList>
                </MenuPopover>
              </Menu>
            )}
            {editingId === node.id && (
              <>
                <Button size="small" appearance="primary" disabled={!editText.trim()} onClick={() => handleEdit(node.id)}>
                  {t('workshop.save')}
                </Button>
                <Button size="small" appearance="subtle" onClick={closeEdit}>
                  {t('workshop.cancel')}
                </Button>
              </>
            )}
          </div>

          {/* 回复输入框就地开在被回复的这条消息下面 */}
          {isReplyingHere && renderReplyForm(node)}
        </div>

        {node.children.map(child => renderReplyNode(child, top, names, depth + 1))}
      </div>
    )
  }

  return (
    <div className={styles.root}>
      <div className={styles.titleRow}>
        <Text weight="semibold" size={400}>
          {t('workshop.comment', { count: commentTotal })}
        </Text>
        <div className={styles.sortBox}>
          <div className={styles.sortGroup}>
            <Text size="small">{t('workshop.commentSortLabel')}</Text>
            <Select
              size="small"
              value={sortOrder}
              onChange={(_, d) => {
                const v = d.value
                setSortOrder(v)
                saveSortOrder(v)
                // 显式传新值拉取，避免陈旧闭包导致仍按旧方向请求
                fetchComments(1, v, replyOrder)
              }}
            >
              <option value="desc">{t('workshop.sortNewestFirst')}</option>
              <option value="asc">{t('workshop.sortOldestFirst')}</option>
            </Select>
          </div>
          <div className={styles.sortDivider} />
          <div className={styles.sortGroup}>
            <Text size="small">{t('workshop.replySortLabel')}</Text>
            <Select
              size="small"
              value={replyOrder}
              onChange={(_, d) => {
                const v = d.value
                setReplyOrder(v)
                saveReplyOrder(v)
                // 显式传新值拉取，避免陈旧闭包导致仍按旧方向请求
                fetchComments(1, sortOrder, v)
              }}
            >
              <option value="asc">{t('workshop.sortOldestFirst')}</option>
              <option value="desc">{t('workshop.sortNewestFirst')}</option>
            </Select>
          </div>
        </div>
      </div>

      {/* ── 发表评论表单 ── */}
      {isLoggedIn ? (
        <Card className={mergeClasses(styles.commentFormCard, isNarrow && newFull && styles.composerFull)}>
          {isNarrow && newFull && (
            <div className={styles.composerBar}>
              <Button size="small" appearance="subtle" onClick={() => setNewFull(false)}>
                {t('editor.collapse')}
              </Button>
            </div>
          )}
          <CommentEditor
            split
            fill={isNarrow && newFull}
            heightKey="editor_height_comment_new"
            hint={t('workshop.commentEditorHint')}
            value={newComment}
            onChange={setNewComment}
            onFocusChange={(focused, evt) => {
              if (!focused) return
              rememberScroll(evt?.currentTarget)
              setNewFull(true)
            }}
            placeholder={t('workshop.commentPlaceholder')}
            maxLength={MAX_COMMENT_LENGTH}
            onSubmit={() => { if (!submitting && !logUploading && !newLogBlocked) handleSubmitComment() }}
          />
          {enableLogAttach && (
            <div className={styles.logBox}>
              {isPickedFile(newLogCheck) ? (
                <div className={styles.logRow}>
                  <Text
                    size={100}
                    className={logProblem(newLogCheck) ? styles.logWarn : styles.logInfoText}
                  >
                    {logCheckMessage(newLogCheck)}
                  </Text>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<Dismiss24Regular />}
                    disabled={submitting || logUploading}
                    onClick={() => clearAttachmentFor(setNewLogEnabled, setNewLogCheck, newLogInspectSeqRef)}
                  >
                    {t('workshop.logCancelUpload')}
                  </Button>
                </div>
              ) : (
                <>
                  <div className={styles.logRow}>
                    <Checkbox
                      checked={newLogEnabled}
                      onChange={(_, d) => handleToggleNewLog(d.checked)}
                      label={t('workshop.logAttach')}
                      disabled={submitting || logUploading}
                    />
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<Attach24Regular />}
                      disabled={submitting || logUploading}
                      onClick={() => pickAttachmentFor(setNewLogEnabled, setNewLogCheck, newLogInspectSeqRef)}
                    >
                      {t('workshop.logPickFile')}
                    </Button>
                  </div>
                  {newLogEnabled && (
                    <div className={styles.logRow}>
                      <Text
                        size={100}
                        className={logProblem(newLogCheck) ? styles.logWarn : styles.logInfoText}
                      >
                        {logCheckMessage(newLogCheck)}
                      </Text>
                    </div>
                  )}
                </>
              )}
              <Text size={100} className={styles.logInfoText}>
                {t('workshop.logPolicyHint')}
              </Text>
              {logUploading && (
                <Text size={100} className={styles.logInfoText}>
                  {t('workshop.logUploading', { percent: Math.round(logProgress * 100) })}
                </Text>
              )}
              {logUploadError && (
                <Text size={100} className={styles.logWarn}>
                  {t('workshop.logUploadFailed')}{logUploadError}
                </Text>
              )}
            </div>
          )}
          <div className={mergeClasses(styles.submitRow, isNarrow && newFull && styles.submitRowFull)}>
            <Button
              appearance="primary" icon={<Send24Regular />}
              style={{ minWidth: '140px', height: '36px', padding: '0 16px' }}
              disabled={!newComment.trim() || submitting || logUploading || newLogBlocked}
              onClick={handleSubmitComment}
            >
              {submitting ? t('workshop.sending') : t('workshop.send')}
            </Button>
          </div>
        </Card>
      ) : (
        <div className={styles.loginPrompt}>
          <Text>{t('workshop.loginToComment')}</Text>
        </div>
      )}

      {loading ? (
        <Spinner size="small" label={t('workshop.loadingComments')} />
      ) : comments.length === 0 ? (
        <div className={styles.emptyText}>
          <Text>{t('workshop.noComments')}</Text>
        </div>
      ) : (
        <>
          {comments.map(c => {
            const rs = replyState[c.id] || { replies: [], ancestors: [], hasMore: c.has_more, page: 0, loading: false, expanded: c.reply_count <= 2 }
            // ancestors 是后端为接上树而补的父回复（父级落在别的分页里），与预览/分页结果合并后去重
            const allReplies = [
              ...(c.ancestors || []),
              ...(c.replies || []),
              ...(rs.ancestors || []),
              ...(rs.replies || []),
            ]
            // 楼中楼"回复谁"只能从内容开头的 @昵称 反推，参与者名单用于匹配含空格的名字
            const threadNames = [c.author_name, ...allReplies.map(x => x.author_name)]
            const isExpanded = rs.expanded
            // 已加载回复是否仍少于最新 reply_count：旧分页/旧缓存算出的 hasMore=false 不能直接信，
            // 否则评论列表刷新出新回复后，“加载更多/查看回复”都不会再发起请求
            const hasMoreReplies = threadHasMoreReplies({
              replyCount: c.reply_count,
              hasMore: rs.hasMore,
              replies: allReplies,
            })

            return (
              <Card key={c.id} id={`comment-${c.id}`} className={styles.commentItem}>
                {/* 一楼与楼中楼共用同一套结构：左侧 32px 放头像和竖线，楼中楼的 L 形连接线才接得上 */}
                <div className={styles.replyNode}>
                  <div className={styles.replyGutter}>
                    <UserLink
                      userId={c.author_id}
                      username={c.author_name}
                      avatar={c.author_avatar}
                      size={24}
                      showName={false}
                    />
                  </div>
                  <div className={styles.railLine} />

                  <div className={styles.replyMain}>
                    {/* ── 一楼头部 ── */}
                    <div className={styles.commentHeader}>
                      <UserLink
                        userId={c.author_id}
                        username={c.author_name}
                        avatar={c.author_avatar}
                        hideAvatar
                        nameSize={200}
                        nameBold
                        showMasterTag
                      />
                      <Text className={styles.commentTime}>{c.created_at}</Text>
                    </div>

                    {/* 一楼内容（Markdown） */}
                    <div className={styles.commentContent}>
                      {editingId === c.id ? (
                        <div className={styles.textarea}>
                          <CommentEditor
                            heightKey="editor_height_comment_edit"
                            hint={t('workshop.editorResizeHint')}
                            value={editText}
                            onChange={setEditText}
                            maxLength={MAX_COMMENT_LENGTH}
                            onSubmit={() => { if (!logUploading && !logDeleting) handleEdit(c.id) }}
                          />
                        </div>
                      ) : (
                        <MarkdownContent markdown={c.content} onImageClick={lightbox.open} />
                      )}
                    </div>
                    {editingId === c.id && enableLogAttach && (
                      <div className={styles.logBox}>
                        {c.log && (
                          <LogAttachment
                            log={c.log}
                            deleting={logDeleting || logUploading}
                            onDelete={() => handleDeleteCommentLog(c.id)}
                          />
                        )}
                        {isPickedFile(editLogCheck) ? (
                          <div className={styles.logRow}>
                            <Text
                              size={100}
                              className={logProblem(editLogCheck) ? styles.logWarn : styles.logInfoText}
                            >
                              {logCheckMessage(editLogCheck)}
                            </Text>
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<Dismiss24Regular />}
                              disabled={logUploading || logDeleting}
                              onClick={() => clearAttachmentFor(setEditLogEnabled, setEditLogCheck, editLogInspectSeqRef)}
                            >
                              {t('workshop.logCancelUpload')}
                            </Button>
                          </div>
                        ) : (
                          <>
                            <div className={styles.logRow}>
                              <Checkbox
                                checked={editLogEnabled}
                                onChange={(_, d) => handleToggleEditLog(d.checked)}
                                label={c.log ? t('workshop.logReplace') : t('workshop.logAttach')}
                                disabled={logUploading || logDeleting}
                              />
                              <Button
                                size="small"
                                appearance="subtle"
                                icon={<Attach24Regular />}
                                disabled={logUploading || logDeleting}
                                onClick={() => pickAttachmentFor(setEditLogEnabled, setEditLogCheck, editLogInspectSeqRef)}
                              >
                                {t('workshop.logPickFile')}
                              </Button>
                            </div>
                            {editLogEnabled && (
                              <div className={styles.logRow}>
                                <Text
                                  size={100}
                                  className={logProblem(editLogCheck) ? styles.logWarn : styles.logInfoText}
                                >
                                  {logCheckMessage(editLogCheck)}
                                </Text>
                              </div>
                            )}
                          </>
                        )}
                        <Text size={100} className={styles.logInfoText}>
                          {t('workshop.logPolicyHint')}
                        </Text>
                        {logUploading && (
                          <Text size={100} className={styles.logInfoText}>
                            {t('workshop.logUploading', { percent: Math.round(logProgress * 100) })}
                          </Text>
                        )}
                        {logUploadError && (
                          <Text size={100} className={styles.logWarn}>
                            {t('workshop.logUploadFailed')}{logUploadError}
                          </Text>
                        )}
                      </div>
                    )}
                    {c.log && editingId !== c.id && <LogAttachment log={c.log} />}

                    {/* 一楼操作 */}
                    <div className={styles.actions}>
                      {isLoggedIn && editingId !== c.id && (
                        <Button size="small" appearance="subtle" icon={<ArrowReply24Regular />} className={replyTo?.parentId === c.id ? undefined : styles.replyBtn} onClick={() =>
                          (replyTo?.parentId === c.id
                            ? closeReply()
                            : startReply({ parentId: c.id, authorName: c.author_name }))
                        }>
                          {replyTo?.parentId === c.id ? t('workshop.cancelReply') : t('workshop.reply')}
                        </Button>
                      )}
                      {isOwnItem(c, user) && editingId !== c.id && (
                        <Tooltip content={t('workshop.edit')} relationship="label">
                          <Button size="small" appearance="subtle" icon={<Edit24Regular />} onClick={() => openEdit(c)} />
                        </Tooltip>
                      )}
                      {canDeleteItem(c, user, ownerId, null, canModerate) && (
                        <Menu>
                          <MenuTrigger disableButtonEnhancement>
                            <Tooltip content={t('workshop.delete')} relationship="label">
                              <Button size="small" appearance="subtle" icon={<Delete24Regular />} />
                            </Tooltip>
                          </MenuTrigger>
                          <MenuPopover>
                            <MenuList>
                              <MenuItem onClick={() => handleDelete(c.id)}>
                                {t('workshop.confirmDelete')}
                              </MenuItem>
                              <MenuItem>
                                {t('workshop.cancel')}
                              </MenuItem>
                            </MenuList>
                          </MenuPopover>
                        </Menu>
                      )}
                      {editingId === c.id && (
                        <>
                          <Button size="small" appearance="primary" disabled={!editText.trim() || editLogBlocked || logUploading || logDeleting} onClick={() => handleEdit(c.id)}>
                            {t('workshop.save')}
                          </Button>
                          <Button size="small" appearance="subtle" disabled={logUploading || logDeleting} onClick={closeEdit}>
                            {t('workshop.cancel')}
                          </Button>
                        </>
                      )}
                    </div>

                    {/* 一楼的回复输入框：就地开在一楼正文下面 */}
                    {replyTo?.parentId === c.id && renderReplyForm(c)}
                  </div>

                  {/* ── 树状楼中楼 ── */}
                  {isExpanded && allReplies.length > 0 && (
                    <div className={styles.replyThread}>
                      {buildReplyTree(c.id, allReplies).map(node => renderReplyNode(node, c, threadNames, 1))}

                      {/* 加载更多回复 */}
                      {hasMoreReplies && (
                        <div className={styles.loadMoreRow}>
                          <Button size="small" appearance="subtle" disabled={rs.loading} className={styles.loadMoreBtn} onClick={() => handleLoadReplies(c.id)}>
                            {rs.loading ? t('workshop.loading') : t('workshop.loadMoreReplies', { count: c.reply_count })}
                          </Button>
                        </div>
                      )}

                      {/* 折叠整楼 - 仅在回复数 > 2 时显示 */}
                      {(c.reply_count || 0) > 2 && (
                        <div className={styles.loadMoreRow}>
                          <Button size="small" appearance="outline" className={styles.replyActionBtn} onClick={() =>
                            setReplyState(prev => ({ ...prev, [c.id]: { ...prev[c.id], expanded: false } }))
                          }>
                            {t('workshop.foldReplies')}
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                  {!isExpanded && c.reply_count > 0 && (
                    <div className={styles.replyThread}>
                      {buildReplyTree(c.id, [...(c.ancestors || []), ...(c.replies || [])]).map(node => renderReplyNode(node, c, threadNames, 1))}
                      <div style={{ textAlign: 'center', marginTop: '8px', marginBottom: '12px' }}>
                        <Button size="small" appearance="outline" disabled={rs.loading} className={styles.replyActionBtn} onClick={() => {
                          setReplyState(prev => ({ ...prev, [c.id]: { ...prev[c.id], expanded: true } }))
                          if (rs.page === 0 || hasMoreReplies) handleLoadReplies(c.id)
                        }}>
                          {rs.loading ? t('workshop.loading') : t('workshop.viewReplies', { count: c.reply_count })}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              </Card>
            )
          })}

          {/* ── 页码 ── */}
          <Pagination page={page} totalPages={totalPages} onChange={(p) => fetchComments(p)} />
        </>
      )}

      {/* 图片灯箱预览 */}
      <Lightbox src={lightbox.src} images={lightbox.images} onClose={lightbox.close} />
    </div>
  )
}
