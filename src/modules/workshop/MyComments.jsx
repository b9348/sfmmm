import { classifyPost, filterGame } from './gameFilter'
import { useState, useEffect, useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Card, CardHeader, Text, Badge, Button,
  makeStyles, tokens,
} from '@fluentui/react-components'
import {
  ArrowClockwise24Regular, ArrowRight24Regular,
} from '@fluentui/react-icons'
import { listMyComments } from '../../services/workshopApi'
import { reportError } from '../../services/appError'
import { EmptyState, ImageWithLoading } from '../../components'
import { extractFirstImage } from '../../utils/extractFirstImage'

const PAGE_SIZE = 50

function mapItem(c) {
  const { image, text } = extractFirstImage(c.content)
  return {
    id: c.comment_id,
    mod_id: c.mod_id,
    mod_name: c.mod_name || c.mod_key || `#${c.mod_id}`,
    is_reply: !!c.is_reply,
    image,
    text,
    created_at: c.created_at,
  }
}

const useStyles = makeStyles({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    height: '100%',
    minHeight: 0,
  },
  toolbar: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexShrink: 0,
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    minHeight: 0,
    overflowY: 'auto',
  },
  card: {
    cursor: 'pointer',
  },
  meta: {
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeSmall,
  },
  title: {
    fontWeight: 600,
  },
  body: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: '8px',
    marginTop: '4px',
  },
  snippet: {
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeSmall,
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
    margin: 0,
  },
})

/**
 * 我评论的（并入「我的」二级菜单）：
 * 本人发出的模组评论（含楼中楼），按 created_at 倒序；
 * 点击跳转打开对应模组详情，并定位到该评论（楼中楼会展开并滚动到目标回复）。
 */
export function MyComments({ game = 'all', userId, isLoggedIn, onOpenModComment, active = true }) {
  const { t } = useTranslation()
  const styles = useStyles()

  const [comments, setComments] = useState([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [loadedPage, setLoadedPage] = useState(1)
  const [loadingMore, setLoadingMore] = useState(false)

  const initialFetch = useRef(false)

  const fetchAll = useCallback(async () => {
    if (!userId) return
    setLoading(true)
    setError('')
    try {
      // 按时间倒序分页（服务端已排序）；超出一页时由「加载更多」续取，避免静默截断
      const res = await listMyComments({ author_id: userId, lang: 'zh', page: 1, page_size: PAGE_SIZE })
      setTotal(res.total || 0)
      setComments((res.comments || []).map(mapItem))
      setLoadedPage(1)
    } catch (e) {
      setError(e.message)
      setComments([])
      setTotal(0)
    } finally {
      setLoading(false)
    }
  }, [userId])

  const loadMore = async () => {
    if (loadingMore || loading) return
    const next = loadedPage + 1
    setLoadingMore(true)
    try {
      const res = await listMyComments({ author_id: userId, lang: 'zh', page: next, page_size: PAGE_SIZE })
      setTotal(res.total || 0)
      // 翻页期间若有新评论插入，offset 会整体后移导致边界重复，按 id 去重
      setComments(prev => {
        const seen = new Set(prev.map(c => c.id))
        return [...prev, ...(res.comments || []).map(mapItem).filter(c => !seen.has(c.id))]
      })
      setLoadedPage(next)
    } catch (e) {
      reportError(e, { title: t('workshop.loadFailed') })
    } finally {
      setLoadingMore(false)
    }
  }

  useEffect(() => {
    if (isLoggedIn && !initialFetch.current) {
      initialFetch.current = true
      fetchAll()
    }
  }, [isLoggedIn, fetchAll])

  // 常驻挂载下，从隐藏回到可见（再次进入该 tab）时重新拉取，避免列表数据过期
  const wasShown = useRef(false)
  useEffect(() => {
    if (!active || !isLoggedIn) return
    if (wasShown.current) {
      fetchAll()
    }
    wasShown.current = true
  }, [active, isLoggedIn, fetchAll])

  if (!isLoggedIn) {
    return (
      <EmptyState
        title={t('discussion.loginRequired')}
        description={t('workshop.myComments')}
      />
    )
  }

  const renderCard = (item) => (
    <Card
      key={item.id}
      className={styles.card}
      appearance="outline"
      onClick={() => onOpenModComment?.(item.mod_id, item.id)}
    >
      <CardHeader
        header={
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
            <Text className={styles.title} truncate>{item.mod_name}</Text>
            {item.is_reply && (
              <Badge appearance="outline" color="informative" size="small" style={{ whiteSpace: 'nowrap' }}>
                {t('discussion.threadReplyBadge')}
              </Badge>
            )}
          </div>
        }
        description={
          <Text size="small" className={styles.meta}>{item.created_at}</Text>
        }
        action={<ArrowRight24Regular style={{ fontSize: '16px', color: tokens.colorNeutralForeground3 }} />}
      />
      {(item.image || item.text) && (
        <div className={styles.body}>
          {item.image && (
            <ImageWithLoading src={item.image} alt="" variant="thumb" loading="lazy" />
          )}
          {item.text && <Text size="small" className={styles.snippet}>{item.text}</Text>}
        </div>
      )}
    </Card>
  )

  const visibleComments = filterGame(comments, game, c => classifyPost(c.mod_name, c.text))
  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <Text size="small" style={{ flex: 1 }}>
          {t('workshop.myComments')} ({total})
        </Text>
        <Button size="small" icon={<ArrowClockwise24Regular />} onClick={fetchAll} disabled={loading}>
          {t('discussion.refresh')}
        </Button>
      </div>

      {loading && comments.length === 0 ? (
        <EmptyState title={t('discussion.loading')} />
      ) : error ? (
        <EmptyState title={error} description={t('discussion.retry')} />
      ) : comments.length === 0 ? (
        <EmptyState
          title={t('discussion.noMyComments')}
          description={t('discussion.noMyCommentsHint')}
        />
      ) : (
        <>
          <div className={styles.list}>
            {visibleComments.length === 0 && <EmptyState title={t('workshop.gameEmpty')} />}
            {visibleComments.map(renderCard)}
          </div>
          {comments.length < total && (
            <Button
              size="small"
              appearance="outline"
              style={{ alignSelf: 'center', flexShrink: 0 }}
              onClick={loadMore}
              disabled={loadingMore || loading}
            >
              {loadingMore ? t('discussion.loading') : t('discussion.loadMore')}
            </Button>
          )}
        </>
      )}
    </div>
  )
}
