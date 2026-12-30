import { useTranslation } from 'react-i18next'
import {
  Card, CardHeader, Text, Badge,
  makeStyles, tokens,
} from '@fluentui/react-components'
import {
  HeartRegular,
  HeartFilled,
  CommentRegular,
} from '@fluentui/react-icons'
import { ImageWithLoading, UserAvatar } from '../../components'
import { extractFirstImage } from '../../utils/extractFirstImage'
import { pollTypeLabelKey } from './discussionMeta'

const useStyles = makeStyles({
  card: {
    padding: '12px',
    cursor: 'pointer',
    height: '100%',
    minHeight: '160px',
    transition: 'box-shadow 0.2s ease',
    '&:hover': {
      boxShadow: tokens.shadow4,
    },
  },
  cardBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    marginTop: '8px',
  },
  title: {
    fontSize: tokens.fontSizeBase300,
    fontWeight: 600,
  },
  meta: {
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeSmall,
    fontVariantNumeric: 'tabular-nums',
  },
  description: {
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeSmall,
    lineHeight: '1.4',
    fontVariantNumeric: 'tabular-nums',
  },
})

export function DiscussionCard({ list = false, discussion, onClick, onMouseEnter, onMouseLeave, onMouseDown }) {
  const { t } = useTranslation()
  const styles = useStyles()
  const { poll } = discussion
  const { image, text } = extractFirstImage(discussion.content)
  const authorName = discussion.author_name || t('workshop.deletedUser')

  return (
    <Card
      className={styles.card}
      style={list ? { minHeight: 0, height: 'auto', gap: '4px', padding: '10px 14px' } : undefined}
      appearance="outline"
      onClick={onClick}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onMouseDown={onMouseDown}
    >
      <CardHeader
        header={<Text className={styles.title} truncate>{discussion.title}</Text>}
        description={
          <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
              <UserAvatar avatar={discussion.author_avatar} name={authorName} size={16} userId={discussion.author_id} />
              <Text size={100} className={styles.meta} truncate>{authorName}</Text>
            </div>
            <Text size="small" className={styles.meta}>
              {discussion.updated_at && discussion.updated_at > discussion.created_at
                ? `${t('workshop.updatedAt')}: ${discussion.updated_at}`
                : discussion.created_at}
            </Text>
          </div>
        }
        action={
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '6px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '3px' }} title={t('workshop.unlikedHint')}>
                {discussion.is_liked ? (
                  <HeartFilled style={{ color: tokens.colorPaletteRedForeground1, fontSize: '16px' }} />
                ) : (
                  <HeartRegular style={{ fontSize: '16px', color: tokens.colorNeutralForeground3 }} />
                )}
                <Text size="small">{discussion.like_count || 0}</Text>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '3px' }}>
                <CommentRegular style={{ fontSize: '16px', color: tokens.colorNeutralForeground3 }} />
                <Text size="small">{discussion.comment_count || 0}</Text>
              </div>
              {discussion.type === 'poll' && (
                <Badge appearance="outline" size="small" style={{ whiteSpace: 'nowrap' }}>
                  {t(pollTypeLabelKey(poll?.poll_type))}
                </Badge>
              )}
            </div>
          </div>
        }
      />
      <div className={styles.cardBody}>
        {!list && image && (
          <ImageWithLoading src={image} alt="" variant="thumb" loading="lazy" />
        )}
        {text && (
          <Text size="small" className={styles.description} style={list ? { WebkitLineClamp: 1 } : undefined}>{text}</Text>
        )}
      </div>
    </Card>
  )
}
