import { Badge, makeStyles, mergeClasses } from '@fluentui/react-components'
import { useTranslation } from 'react-i18next'

const useStyles = makeStyles({
  root: {
    display: 'flex',
    alignItems: 'center',
    flexShrink: 0,
  },
})

/**
 * 已安装版本徽章：创意工坊列表、本地模组卡片、更新弹窗共用同一套表现形式。
 * installState: { status: 'latest' | 'update' | 'unknown', installed, latest? }
 */
export function InstalledVersionBadge({ installState, className }) {
  const { t } = useTranslation()
  const styles = useStyles()
  const installed = String(installState?.installed || '').trim()
  if (!installed) return null

  const latest = String(installState?.latest || '').trim()
  const status = installState?.status
  const hint = status === 'update' && latest
    ? t('workshop.installedUpdateHint', { installed, latest })
    : status === 'latest'
      ? t('workshop.installedLatestHint')
      : t('workshop.installedUnknownHint')

  return (
    <span className={mergeClasses(styles.root, className)} title={hint}>
      {status === 'update' && latest ? (
        <Badge size="small" appearance="filled" color="warning">
          {`v${installed} → v${latest}`}
        </Badge>
      ) : status === 'latest' ? (
        <Badge size="small" appearance="tint" color="success">
          {t('workshop.installedLatest', { version: installed })}
        </Badge>
      ) : (
        <Badge size="small" appearance="outline">
          {t('workshop.installedVersion', { version: installed })}
        </Badge>
      )}
    </span>
  )
}
