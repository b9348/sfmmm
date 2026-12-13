import { useState, useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Text, Badge, Toast, ToastTitle, makeStyles, tokens, useToastController,
} from '@fluentui/react-components'
import {
  Heart24Regular, Heart24Filled, Delete24Regular, ArrowLeft24Regular, Edit24Regular,
} from '@fluentui/react-icons'
import {
  likeDiscussion, unlikeDiscussion, boostDiscussion, unboostDiscussion, deleteDiscussion, getDiscussionDetail,
  addDiscussionComment, getDiscussionComments, getDiscussionReplies, editDiscussionComment, deleteDiscussionComment,
  locateDiscussionComment, setCommentLog, deleteCommentLog,
} from '../../services/workshopApi'
import { showBottomToast } from '../../components/common/bottomToast'
import { useAsyncAction } from '../../hooks/useAsyncAction'
import { useAuth } from '../../contexts/useAuth'
import { RichTextContent, MarkdownContent } from '../../components/common/RichTextEditor'
import { Lightbox } from '../../components/common/Lightbox'
import { useImageLightbox } from '../../components/common/useImageLightbox'
import { BackButton, FloatingActions, UserLink, OfflineCacheNotice } from '../../components'
import { BOTTOM_TOASTER_ID } from '../../components/common/bottomToast'
import CommentSection from './CommentSection'
import PollBlock from './PollBlock'
import BoostPanel from './BoostPanel'
import { CreateDiscussionPage } from './CreateDiscussionPage'
import { useMouseBackButton } from '../../hooks/useMouseBackButton'
import { useMediaQuery } from '../../hooks/useMediaQuery'
import { pollTypeLabelKey } from './discussionMeta'

const useStyles = makeStyles({
  root: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
  },
  toolbarRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '8px 12px',
    flexShrink: 0,
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
    overflow: 'auto',
    padding: '0 16px 16px',
  },
  title: {
    fontSize: tokens.fontSizeBase400,
    fontWeight: 600,
    wordBreak: 'break-word',
  },
  authorRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
    marginTop: '8px',
  },
  meta: {
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeSmall,
    fontVariantNumeric: 'tabular-nums',
  },
  // 行高/字号/段距由正文组件的 article 变体统一提供（与 mod 详情页「详细说明」同套排版），
  // 这里只负责定位与断行
  body: {
    marginTop: '12px',
    wordBreak: 'break-word',
  },
  stats: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    marginTop: '12px',
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeSmall,
    fontVariantNumeric: 'tabular-nums',
  },
  // 编辑覆盖层：盖住详情页（含 zIndex 1000 的 FloatingActions），
  // 让 CommentSection 保持挂载以保留浏览位置
  editOverlay: {
    position: 'absolute',
    inset: 0,
    zIndex: 1001,
    backgroundColor: tokens.colorNeutralBackground2,
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
  },
})

/**
 * 讨论详情页：标题/作者/正文/投票/boost/评论；
 * 复用 CommentSection（注入 discussion 评论 API）与 PollBlock / BoostPanel。
 */
export function DiscussionDetailPage({ discussion, onBack, scrollToCommentId, onUpdated, onDeleted, offlineCachedAt = null, offlinePartial = false, navActive = true }) {
  const { t } = useTranslation()
  const styles = useStyles()
  const { user, isLoggedIn } = useAuth()
  const [detail, setDetail] = useState(discussion)
  const [editing, setEditing] = useState(false)
  // 删除结果提示：全局右下角 Toaster，详情页卸载后提示仍在
  const { dispatchToast } = useToastController(BOTTOM_TOASTER_ID)
  // 灯箱预览：点击正文图片查看大图（与 CommentSection 同模式）
  const lightbox = useImageLightbox()
  // 窄屏不启用空闲半收起：触屏没有 hover，缩一半只会让点击热区变小
  const isNarrow = useMediaQuery('(max-width: 768px)')

  // 侧键返回：由 App 顶层的唯一监听分发过来，这里只声明「看不见时不接管」
  useMouseBackButton(onBack, { active: navActive })

  // 外部 discussion 对象更新（编辑保存/投票刷新）时同步本地 detail。
  // 渲染期调整 state（React 官方推荐写法），语义与原 [discussion] effect 一致
  const [prevDiscussion, setPrevDiscussion] = useState(discussion)
  if (prevDiscussion !== discussion) {
    setPrevDiscussion(discussion)
    setDetail(discussion)
  }

  // 评论 API 适配器：讨论区评论 → CommentSection 统一签名；
  // useMemo 保持引用稳定，避免 CommentSection 的 fetchComments useCallback 每次渲染重建
  const discussionCommentApi = useMemo(() => ({
    list: (args) => getDiscussionComments({ discussion_id: args.targetId, page: args.page, page_size: args.page_size, sort_order: args.sort_order, reply_order: args.reply_order }),
    add: (args) => addDiscussionComment({ discussion_id: args.targetId, author_id: args.author_id, content: args.content, parent_id: args.parent_id, reply_to_id: args.reply_to_id }),
    replies: (args) => getDiscussionReplies({ comment_id: args.comment_id, page: args.page, page_size: args.page_size, sort_order: args.sort_order }),
    locate: (args) => locateDiscussionComment({ comment_id: args.comment_id, top_sort_order: args.top_sort_order, reply_sort_order: args.reply_order }),
    edit: (args) => editDiscussionComment({ comment_id: args.comment_id, author_id: args.author_id, content: args.content }),
    del: (args) => deleteDiscussionComment({ comment_id: args.comment_id, author_id: args.author_id }),
    // 讨论区附件与模组评论共用同一套后端链路，只是数据域不同
    setLog: (args) => setCommentLog({ comment_id: args.comment_id, author_id: args.author_id, log: args.log, scope: 'discussion' }),
    deleteLog: (args) => deleteCommentLog({ comment_id: args.comment_id, author_id: args.author_id, scope: 'discussion' }),
  }), [])

  const canEdit = !!user && Number(detail.author_id) === Number(user.user_id)

  // 互动/编辑后从后端重拉详情（保证 boosts 列表/投票结果等一致），并回传父级刷新列表计数。
  // force 跳过本地缓存：编辑保存后缓存失效是异步的，直接读缓存可能拿到旧标题/正文
  const refreshDetail = useCallback(async () => {
    try {
      const res = await getDiscussionDetail(detail.id, user?.user_id, { force: true })
      if (res.data) {
        setDetail(res.data)
        onUpdated?.(res.data)
      }
    } catch { /* silent */ }
  }, [detail.id, user, onUpdated])

  const [likeBusy, handleLikeToggle] = useAsyncAction(async () => {
    if (!isLoggedIn) { showBottomToast({ title: t('discussion.loginRequired'), intent: 'info' }); return }
    if (detail.is_liked) {
      await unlikeDiscussion({ discussion_id: detail.id, user_id: user.user_id })
    } else {
      await likeDiscussion({ discussion_id: detail.id, user_id: user.user_id })
    }
    await refreshDetail()
  }, { errorTitle: t('discussion.likeFailed') })

  const handleBoost = async (content) => {
    if (!isLoggedIn) { showBottomToast({ title: t('discussion.loginRequired'), intent: 'info' }); return }
    await boostDiscussion({ discussion_id: detail.id, user_id: user.user_id, content })
    await refreshDetail()
  }

  const handleUnboost = async () => {
    if (!isLoggedIn) return
    await unboostDiscussion({ discussion_id: detail.id, user_id: user.user_id })
    await refreshDetail()
  }

  const [deleting, handleDelete] = useAsyncAction(async () => {
    if (!canEdit) return
    await deleteDiscussion({ author_id: user.user_id, discussion_id: detail.id })
    // 正文/评论/boost 的图片由后端在软删时收集并清理（含未加载内容）
    dispatchToast(
      <Toast>
        <ToastTitle>{t('discussion.deleteSuccess')}</ToastTitle>
      </Toast>,
      { intent: 'success', timeout: 3000 },
    )
    onDeleted?.()
  }, { errorTitle: t('discussion.deleteFailed') })

  const poll = detail.poll || null

  return (
    <div className={styles.root}>
      <div className={styles.toolbarRow}>
        <BackButton onClick={onBack} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <Text className={styles.title} block>{detail.title}</Text>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {detail.type === 'poll' && poll && (
            <Badge appearance="outline" size="small" style={{ whiteSpace: 'nowrap' }}>
              {t(pollTypeLabelKey(poll.poll_type))}
            </Badge>
          )}
          {detail.status !== 'active' && (
            <Badge appearance="filled" size="small">{t('discussion.postDeleted')}</Badge>
          )}
        </div>
      </div>

      {(offlineCachedAt || offlinePartial) && (
        <div style={{ padding: '0 16px 8px', flexShrink: 0 }}>
          <OfflineCacheNotice cachedAt={offlineCachedAt} partial={offlinePartial} />
        </div>
      )}

      <div className={styles.scrollArea} data-scroll-key={'discuss-detail:' + discussion.id}>
        <div className={styles.authorRow}>
          <UserLink
            userId={detail.author_id}
            username={detail.author_name}
            avatar={detail.author_avatar}
            size={24}
            nameSize={200}
            showMasterTag
          />
          <Text size="small" className={styles.meta}>
            {detail.updated_at && detail.updated_at !== detail.created_at
              ? `${t('workshop.updatedAt')}: ${detail.updated_at}`
              : `${t('workshop.createdAt')}: ${detail.created_at}`}
          </Text>
        </div>

        {detail.content && (
          <div className={styles.body}>
            {detail.content_format === 'richtext'
              ? <RichTextContent html={detail.content} onImageClick={lightbox.open} variant="article" />
              : <MarkdownContent markdown={detail.content} onImageClick={lightbox.open} variant="article" />}
          </div>
        )}

        {poll && (
          <PollBlock
            poll={poll}
            discussionId={detail.id}
            userId={user?.user_id}
            isLoggedIn={isLoggedIn}
            onVoted={refreshDetail}
          />
        )}

        <BoostPanel
          boosts={detail.boosts || []}
          boostCount={detail.boost_count || 0}
          partial={offlinePartial}
          myBoost={detail.my_boost}
          discussionId={detail.id}
          userId={user?.user_id}
          isLoggedIn={isLoggedIn}
          onBoost={handleBoost}
          onUnboost={handleUnboost}
        />

        <div className={styles.stats}>
          <Text size="small">{t('discussion.likeCount', { count: detail.like_count || 0 })}</Text>
        </div>

        <CommentSection
          api={discussionCommentApi}
          targetId={detail.id}
          folderPrefix="sfmmm/discourse"
          ownerId={detail.author_id}
          scrollToCommentId={scrollToCommentId}
          enableLogAttach
        />
      </div>

      <FloatingActions peek={!isNarrow} items={[
        { key: 'back', icon: <ArrowLeft24Regular />, onClick: onBack },
        {
          key: 'like',
          icon: detail.is_liked ? <Heart24Filled /> : <Heart24Regular />,
          appearance: detail.is_liked ? 'primary' : 'outline',
          onClick: handleLikeToggle,
          disabled: likeBusy,
          label: String(detail.like_count || 0),
        },
        ...(canEdit ? [
          { key: 'edit', icon: <Edit24Regular />, appearance: 'outline', onClick: () => setEditing(true), label: t('discussion.edit') },
          { key: 'delete', icon: <Delete24Regular />, appearance: 'outline', disabled: deleting, label: t('discussion.delete'),
            menu: {
              confirmLabel: t('workshop.confirmDelete'),
              cancelLabel: t('workshop.cancel'),
              onConfirm: handleDelete,
            } },
        ] : []),
      ]} />

      {/* 图片灯箱预览（与 CommentSection 同模式） */}
      <Lightbox src={lightbox.src} images={lightbox.images} onClose={lightbox.close} />

      {/* 编辑模式：复用 CreateDiscussionPage（initial 预填标题/正文），以覆盖层形式盖住详情页，
          保持评论列表挂载，取消编辑后停留在原浏览位置而不是重新跳回高亮回复 */}
      {editing && (
        <div className={styles.editOverlay}>
          <CreateDiscussionPage
            authorId={user?.user_id}
            initial={detail}
            onClose={() => setEditing(false)}
            onCreated={() => {
              setEditing(false)
              refreshDetail()
            }}
          />
        </div>
      )}
    </div>
  )
}

export default DiscussionDetailPage
