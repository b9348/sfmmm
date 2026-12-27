import { useState } from 'react'
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Spinner,
  Tab,
  TabList,
  Text,
  makeStyles,
  tokens,
} from '@fluentui/react-components'
import { ArrowSync24Regular, Cloud24Regular, Dismiss24Regular, Edit24Regular, Eye24Regular } from '@fluentui/react-icons'
import { useTranslation } from 'react-i18next'
import { InstalledVersionBadge } from '../../components'
import { useUpdateCenter } from '../../contexts/UpdateCenterContext'
import { SetSubscribedVersionDialog } from '../subscribe/SetSubscribedVersionDialog'
import { useMouseBackButton } from '../../hooks/useMouseBackButton'

const useStyles = makeStyles({
  surface: {
    maxWidth: '640px',
    width: 'min(640px, calc(100vw - 32px))',
  },
  content: {
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    minHeight: '220px',
    maxHeight: 'min(58vh, 520px)',
    overflow: 'hidden',
  },
  statusRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  statusText: {
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeSmall,
    flex: '1 1 180px',
    minWidth: 0,
  },
  error: {
    color: tokens.colorPaletteRedForeground1,
    fontSize: tokens.fontSizeSmall,
    wordBreak: 'break-word',
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
    overflowY: 'auto',
    minHeight: 0,
    padding: '2px 2px 4px',
  },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '8px',
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusMedium,
  },
  rowMain: {
    flex: '1 1 auto',
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
  },
  title: {
    fontWeight: tokens.fontWeightSemibold,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  meta: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
    fontSize: tokens.fontSizeSmall,
    color: tokens.colorNeutralForeground3,
  },
  actions: {
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    flexShrink: 0,
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
  },
  empty: {
    padding: '28px 12px',
    textAlign: 'center',
    color: tokens.colorNeutralForeground3,
  },
})

function UpdateRow({ item, onViewMod, onOpenWorkshop, onSetVersion, ignoreVersion, ignoreMod }) {
  const { t } = useTranslation()
  const styles = useStyles()
  return (
    <div className={styles.row}>
      <div className={styles.rowMain}>
        <Text className={styles.title}>{item.displayName}</Text>
        <div className={styles.meta}>
          <InstalledVersionBadge
            installState={{
              status: 'update',
              installed: item.installedVersion,
              latest: item.latestVersion,
              subscriptionOnly: !!item.subscriptionOnly,
            }}
          />
          {item.ratingCount > 0 && <span>★ {Number(item.ratingAvg || 0).toFixed(1)} ({item.ratingCount})</span>}
        </div>
      </div>
      <div className={styles.actions}>
        {item.subscriptionOnly ? (
          <Button size="small" appearance="subtle" icon={<Edit24Regular />} onClick={() => onSetVersion?.(item)}>
            {t('workshop.setVersion')}
          </Button>
        ) : (
          <Button size="small" appearance="subtle" icon={<Eye24Regular />} onClick={() => onViewMod?.(item)}>
            {t('mods.updateCenter.view')}
          </Button>
        )}
        <Button size="small" appearance="subtle" icon={<Cloud24Regular />} onClick={() => onOpenWorkshop?.(item)}>
          {t('mods.updateCenter.openInWorkshop')}
        </Button>
        <Button size="small" appearance="subtle" onClick={() => ignoreVersion(item.modKey, item.latestVersion)}>
          {t('mods.updateCenter.ignoreVersion')}
        </Button>
        <Button size="small" appearance="subtle" onClick={() => ignoreMod(item.modKey)}>
          {t('mods.updateCenter.ignoreMod')}
        </Button>
      </div>
    </div>
  )
}

function IgnoredRow({ item, unignore, onOpenWorkshop }) {
  const { t } = useTranslation()
  const styles = useStyles()
  return (
    <div className={styles.row}>
      <div className={styles.rowMain}>
        <Text className={styles.title}>{item.displayName}</Text>
        <div className={styles.meta}>
          {item.kind === 'mod'
            ? t('mods.updateCenter.ignoredMod')
            : t('mods.updateCenter.ignoredVersion', { version: item.version })}
          {item.installedVersion && (
            <span>· {t(item.subscriptionOnly ? 'mods.updateCenter.subscribedInstalled' : 'mods.updateCenter.installed', { version: item.installedVersion })}</span>
          )}
        </div>
      </div>
      <div className={styles.actions}>
        <Button size="small" appearance="subtle" icon={<Cloud24Regular />} onClick={() => onOpenWorkshop?.(item)}>
          {t('mods.updateCenter.openInWorkshop')}
        </Button>
        <Button size="small" appearance="subtle" onClick={() => unignore(item.modKey, item.kind === 'mod' ? 'mod' : 'version')}>
          {t('mods.updateCenter.unignore')}
        </Button>
      </div>
    </div>
  )
}

export function UpdateCenterDialog({ open, onOpenChange, onViewMod, onOpenWorkshop }) {
  const { t } = useTranslation()
  const styles = useStyles()
  const {
    updateItems,
    ignoredItems,
    checking,
    error,
    lastCheckedAt,
    refresh,
    ignoreVersion,
    ignoreMod,
    unignore,
    clearAllIgnores,
  } = useUpdateCenter()
  const [tab, setTab] = useState('updates')
  const [versionTarget, setVersionTarget] = useState(null)

  const handleOpenChange = (_, data) => onOpenChange?.(data.open)
  // 返回键/鼠标侧键：弹窗打开时先关弹窗（内部再开的设置版本弹窗会叠在更上层）
  useMouseBackButton(() => onOpenChange?.(false), { active: !!open })
  const checkNow = () => refresh({ force: true, reason: 'manual' })
  const clearAll = () => clearAllIgnores()

  return (
    <>
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogSurface className={styles.surface}>
        <DialogBody>
          <DialogTitle>{t('mods.updateCenter.title')}</DialogTitle>
          <DialogContent>
            <div className={styles.content}>
              <div className={styles.statusRow}>
                <Text className={styles.statusText}>
                  {checking
                    ? t('mods.updateCenter.checking')
                    : lastCheckedAt
                      ? t('mods.updateCenter.lastChecked', { time: new Date(lastCheckedAt).toLocaleString() })
                      : t('mods.updateCenter.neverChecked')}
                </Text>
                {checking && <Spinner size="tiny" />}
                <Button size="small" icon={<ArrowSync24Regular />} disabled={checking} onClick={checkNow}>
                  {t('mods.updateCenter.checkNow')}
                </Button>
              </div>
              {error && <Text className={styles.error}>{t('mods.updateCenter.error', { msg: error })}</Text>}
              <TabList size="small" selectedValue={tab} onTabSelect={(_, data) => setTab(data.value)}>
                <Tab value="updates">{t('mods.updateCenter.updatesTab', { count: updateItems.length })}</Tab>
                <Tab value="ignored">{t('mods.updateCenter.ignoredTab', { count: ignoredItems.length })}</Tab>
              </TabList>
              <div className={styles.list}>
                {tab === 'updates' && updateItems.length === 0 && (
                  <div className={styles.empty}>{t('mods.updateCenter.emptyUpdates')}</div>
                )}
                {tab === 'updates' && updateItems.map((item) => (
                  <UpdateRow
                    key={item.modKey}
                    item={item}
                    onViewMod={onViewMod}
                    onOpenWorkshop={onOpenWorkshop}
                    onSetVersion={(item) => setVersionTarget(item)}
                    ignoreVersion={ignoreVersion}
                    ignoreMod={ignoreMod}
                  />
                ))}
                {tab === 'ignored' && ignoredItems.length === 0 && (
                  <div className={styles.empty}>{t('mods.updateCenter.emptyIgnored')}</div>
                )}
                {tab === 'ignored' && ignoredItems.map((item) => (
                  <IgnoredRow key={`${item.kind}:${item.modKey}`} item={item} unignore={unignore} onOpenWorkshop={onOpenWorkshop} />
                ))}
              </div>
            </div>
          </DialogContent>
          <DialogActions>
            {tab === 'ignored' && ignoredItems.length > 0 && (
              <Button size="small" appearance="subtle" onClick={clearAll}>
                {t('mods.updateCenter.unignoreAll')}
              </Button>
            )}
            <Button size="small" appearance="secondary" icon={<Dismiss24Regular />} onClick={() => onOpenChange?.(false)}>
              {t('mods.updateCenter.close')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
    {versionTarget && (
      <SetSubscribedVersionDialog
        open={!!versionTarget}
        onClose={() => setVersionTarget(null)}
        modKey={versionTarget.modKey}
        displayName={versionTarget.displayName}
        currentVersion={versionTarget.installedVersion}
        latestVersion={versionTarget.latestVersion}
      />
    )}
    </>
  )
}
