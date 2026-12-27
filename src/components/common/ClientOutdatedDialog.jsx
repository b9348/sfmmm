import { useSyncExternalStore } from 'react'
import { Button } from '@fluentui/react-components'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { useTranslation } from 'react-i18next'
import { useMouseBackButton } from '../../hooks/useMouseBackButton'
import {
  getClientOutdatedDetail,
  subscribeClientOutdated,
} from '../../services/dbCall'
import { GITHUB_RELEASES_URL } from '../../services/updateApi'
import { openExternalUrl } from '../../utils/externalLinks'

/**
 * 服务端 426（CLIENT_OUTDATED）全局拦截。
 * 只要任一云 API 返回版本门禁，就在窗口最上层盖住整个应用：
 * 旧客户端继续操作只会不断收到 426，页面局部错误提示无法解释“为什么全挂了”。
 */
export function ClientOutdatedDialog() {
  const { t } = useTranslation()
  // 426 可能早于组件挂载就先发生；useSyncExternalStore 同时覆盖「补读快照」和后续事件。
  const detail = useSyncExternalStore(
    subscribeClientOutdated,
    getClientOutdatedDetail,
    () => null,
  )
  // 版本门禁全屏遮罩没有「关闭」，返回键拦掉，避免在遮罩下面切页/退出
  useMouseBackButton(() => {}, { active: !!detail })

  if (!detail) return null

  const minVersion = detail.message?.match(
    /(?:升级到|update to|upgrade to)\s*([0-9]+\.[0-9]+\.[0-9]+)/i,
  )?.[1]
  const body = minVersion
    ? t('clientOutdated.bodyWithVersion', { version: minVersion })
    : t('clientOutdated.body')

  const quit = async () => {
    try {
      await getCurrentWindow().close()
    } catch {
      window.close()
    }
  }

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-label={t('clientOutdated.title')}
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        width: '100vw',
        height: '100vh',
        boxSizing: 'border-box',
        zIndex: 2147483001,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        background: '#161616',
      }}
    >
      <div
        style={{
          width: 'min(460px, 100%)',
          borderRadius: 12,
          padding: '22px 24px',
          background: 'var(--colorNeutralBackground1, #fff)',
          color: 'var(--colorNeutralForeground1, #242424)',
          boxShadow: '0 18px 48px rgba(0, 0, 0, 0.28)',
        }}
      >
        <div style={{ fontSize: 20, fontWeight: 600, marginBottom: 10 }}>
          {t('clientOutdated.title')}
        </div>
        <div style={{ fontSize: 14, lineHeight: 1.7, color: 'var(--colorNeutralForeground2, #424242)' }}>
          {body}
        </div>
        {detail.message && (
          <div
            style={{
              marginTop: 10,
              fontSize: 12,
              lineHeight: 1.6,
              color: 'var(--colorNeutralForeground3, #616161)',
              userSelect: 'text',
              wordBreak: 'break-word',
            }}
          >
            {detail.message}
          </div>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 22 }}>
          {GITHUB_RELEASES_URL && (
            <Button appearance="primary" onClick={() => openExternalUrl(GITHUB_RELEASES_URL)}>
              {t('clientOutdated.openUpdate')}
            </Button>
          )}
          <Button onClick={quit}>{t('clientOutdated.quit')}</Button>
        </div>
      </div>
    </div>
  )
}
