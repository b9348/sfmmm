import { useTranslation } from 'react-i18next'
import { makeStyles, tokens } from '@fluentui/react-components'

const useStyles = makeStyles({
  wrap: {
    position: 'relative',
    width: '100%',
    maxWidth: '720px',
    aspectRatio: '16 / 9',
    marginTop: '8px',
    marginBottom: '8px',
    overflow: 'hidden',
    borderRadius: tokens.borderRadiusMedium,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: '#000',
  },
  frame: {
    display: 'block',
    width: '100%',
    height: '100%',
    border: 'none',
  },
})

/**
 * 详细说明里的 B 站播放器。
 *
 * `src` 由 `parseBilibiliVideo` 用固定模板重建（域名白名单在解析层），
 * 因此这里可以直接渲染 iframe，不需要再对作者原文做过滤。
 */
export function BilibiliEmbed({ video }) {
  const styles = useStyles()
  const { t } = useTranslation()
  if (!video?.src) return null
  return (
    <div className={styles.wrap}>
      <iframe
        className={styles.frame}
        src={video.src}
        title={video.title || t('workshop.videoPlayerTitle')}
        allow="autoplay; fullscreen; picture-in-picture"
        allowFullScreen
        scrolling="no"
        frameBorder="0"
        referrerPolicy="no-referrer-when-downgrade"
      />
    </div>
  )
}

export default BilibiliEmbed