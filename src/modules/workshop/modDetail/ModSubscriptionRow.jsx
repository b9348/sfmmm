import { useTranslation } from 'react-i18next'
import { Button, Text, makeStyles, tokens } from '@fluentui/react-components'
import { Add24Regular, Delete24Regular, Edit24Regular } from '@fluentui/react-icons'
import { InstalledVersionBadge, FileRow } from '../../../components'
import { usePlatform } from '../../../hooks/usePlatform'
import { compareSemver } from '../../../utils/version'
import { resolveLocalInstallState } from '../../../utils/modInstallState'

const useStyles = makeStyles({
  actions: {
    display: 'contents',
    '@media (max-width: 768px)': {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: '6px',
      rowGap: '4px',
      flexBasis: '100%',
    },
  },
  meta: {
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeSmall,
  },
})

/**
 * 无文件 mod 的订阅版本行：结构与 ModFileRow 对齐，但只记录版本、不下载文件。
 * 订阅后按翻译版本检测更新；用户通过其他渠道更新后可用「设置版本号」消除可更新提示。
 */
export function ModSubscriptionRow({
  langCode,
  category,
  name,
  version,
  subscription,
  busy,
  onSubscribe,
  onSetVersion,
  onRequestUnsubscribe,
}) {
  const styles = useStyles()
  const { t } = useTranslation()
  const { isMobile } = usePlatform()
  const subscribed = !!subscription && subscription.langCode === langCode
  const hasUpdate = subscribed && compareSemver(subscription.version, version) < 0
  const baseState = subscribed ? resolveLocalInstallState(subscription.version, version, hasUpdate) : null
  const installState = baseState ? { ...baseState, subscriptionOnly: true } : null

  return (
    <FileRow langCode={langCode} category={category} name={name} version={version}>
      <div className={styles.actions}>
        {subscribed && installState && (
          <InstalledVersionBadge installState={installState} />
        )}
        {isMobile && (
          <Text className={styles.meta}>{t('workshop.mobileBrowseOnly')}</Text>
        )}
        {!isMobile && !subscribed && (
          <Button
            size="small"
            appearance="primary"
            icon={<Add24Regular />}
            disabled={!!busy}
            onClick={(e) => {
              e.stopPropagation()
              onSubscribe?.()
            }}
          >
            {t('workshop.subscribe')}
          </Button>
        )}
        {!isMobile && subscribed && (
          <>
            <Button
              size="small"
              appearance={hasUpdate ? 'primary' : 'outline'}
              icon={<Edit24Regular />}
              disabled={!!busy}
              onClick={(e) => {
                e.stopPropagation()
                onSetVersion?.()
              }}
            >
              {t('workshop.setVersion')}
            </Button>
            <Button
              size="small"
              appearance="outline"
              icon={<Delete24Regular />}
              disabled={!!busy}
              onClick={(e) => {
                e.stopPropagation()
                onRequestUnsubscribe?.()
              }}
            >
              {t('workshop.uninstall')}
            </Button>
          </>
        )}
      </div>
    </FileRow>
  )
}

export default ModSubscriptionRow