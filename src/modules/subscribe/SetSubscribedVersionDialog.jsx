import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Input,
  Text,
  makeStyles,
  tokens,
} from '@fluentui/react-components'
import { useAsyncAction } from '../../hooks/useAsyncAction'
import { localizeError } from '../../services/appError'
import { setSubscribedVersion } from '../../services/installMod'
import { isValidVersion } from '../../utils/version'
import { useUpdateCenter } from '../../contexts/UpdateCenterContext'
import { useMouseBackButton } from '../../hooks/useMouseBackButton'

const useStyles = makeStyles({
  content: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    minWidth: 0,
  },
  hint: {
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeSmall,
  },
  error: {
    color: tokens.colorPaletteRedForeground1,
    fontSize: tokens.fontSizeSmall,
    wordBreak: 'break-word',
  },
})

/**
 * 无文件订阅模组的手动设置版本号弹窗。
 * 用户在网盘等外部渠道自行更新模组后填入当前版本，与云端版本一致即可消除可更新提示。
 */
export function SetSubscribedVersionDialog({
  open,
  onClose,
  modKey,
  displayName,
  currentVersion = '',
  latestVersion = '',
  onChanged,
}) {
  const { t } = useTranslation()
  const styles = useStyles()
  const { reloadInstalled } = useUpdateCenter()
  // 由调用方在打开时条件挂载，卸载即重置输入，不需要 effect 同步 props 到 state
  const [value, setValue] = useState(currentVersion || '')
  const [inputError, setInputError] = useState('')

  const [saving, run] = useAsyncAction(async () => {
    const next = value.trim()
    if (!isValidVersion(next)) {
      setInputError(t('workshop.patchVersionInvalid'))
      return
    }
    setInputError('')
    await setSubscribedVersion(modKey, next)
    await onChanged?.()
    await reloadInstalled()
    onClose?.()
  }, {
    silent: true,
    onError: (e) => setInputError(localizeError(t, e?.message || String(e))),
  })

  const latest = String(latestVersion || '').trim()
  const submit = () => { run() }

  // 返回键/鼠标侧键：弹窗打开时先关弹窗；保存中忽略
  useMouseBackButton(() => { if (!saving) onClose?.() }, { active: !!open })

  return (
    <Dialog open={open} onOpenChange={(_, data) => { if (!data.open && !saving) onClose?.() }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{t('workshop.setVersionTitle')}</DialogTitle>
          <DialogContent>
            <div className={styles.content}>
              {displayName && (
                <Text weight="semibold" style={{ wordBreak: 'break-word' }}>{displayName}</Text>
              )}
              <Text className={styles.hint}>{t('workshop.setVersionHint')}</Text>
              {latest && (
                <Text className={styles.hint}>{t('workshop.setVersionLatestHint', { version: latest })}</Text>
              )}
              <Input
                value={value}
                autoFocus
                placeholder={t('workshop.setVersionPlaceholder')}
                onChange={(_, data) => {
                  setValue(data.value)
                  if (inputError) setInputError('')
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') submit()
                }}
              />
              {inputError && <Text className={styles.error}>{inputError}</Text>}
            </div>
          </DialogContent>
          <DialogActions>
            <Button size="small" appearance="secondary" disabled={saving} onClick={onClose}>
              {t('workshop.cancel')}
            </Button>
            <Button size="small" appearance="primary" disabled={saving || !value.trim()} onClick={submit}>
              {saving ? t('workshop.saving') : t('workshop.save')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  )
}

export default SetSubscribedVersionDialog