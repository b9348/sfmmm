/**
 * Windows 通知中心推送（WinRT toast）的前端适配层。
 *
 * 触发在 Rust 侧 `notify_ws`：只有 WebSocket 实时帧会弹 toast，页面加载/切页时
 * 自己拉的列表不经过那里，所以「打开应用才看到的那批通知」不会被补弹。
 * 前端只负责两件事：
 *   1. 把「开关 + 当前语言文案」同步给 Rust（Rust 不认识语言，只能收已经翻好的句子）；
 *   2. 开发期「发送测试通知」按钮（`pnpm tauri dev` 下才渲染那个按钮）。
 */
import { invoke } from '@tauri-apps/api/core'
import i18n from '../i18n'
import { getConfig, setConfig } from './dbHelper'

/** 落库键：'1' 开、其余/缺失为关（默认关闭）。 */
export const WIN_TOAST_CONFIG_KEY = 'win_toast_enabled'

/**
 * 文案键 → i18n 键。Rust 侧 `copy_keys()` 用同一张表取句子，
 * 增删键必须两边一起改，否则那条通知会退回通用文案。
 */
const TEXT_KEYS = [
  'commentTitle', 'commentBody',
  'discussionCommentTitle', 'discussionCommentBody',
  'replyTitle', 'replyBody',
  'discussionReplyTitle', 'discussionReplyBody',
  'appSubmittedTitle', 'appSubmittedBody',
  'appHandledTitle', 'appHandledBody',
  'messageTitle', 'messageBody',
  'genericTitle', 'genericBody',
  'testTitle', 'testBody',
]

/** 收集当前语言下的全部 toast 文案；缺翻译的键不传，让 Rust 走兜底而不是显示 key。 */
export function collectWinToastTexts() {
  const texts = {}
  for (const key of TEXT_KEYS) {
    const i18nKey = `notifyToast.${key}`
    if (i18n.exists(i18nKey)) texts[key] = i18n.t(i18nKey)
  }
  return texts
}

/** 把开关与文案送进 Rust（只影响进程内快照，不落库）。 */
export async function applyWinToastSettings(enabled) {
  await invoke('win_toast_configure', {
    config: { enabled: Boolean(enabled), texts: collectWinToastTexts() },
  })
}

export async function readWinToastEnabled() {
  return (await getConfig(WIN_TOAST_CONFIG_KEY)) === '1'
}

export async function persistWinToastEnabled(enabled) {
  await setConfig(WIN_TOAST_CONFIG_KEY, enabled ? '1' : '0')
}

/** 开发期测试：不受开关限制，用来确认 AUMID 与系统通知权限这条链路能通。 */
export async function sendTestWinToast() {
  await invoke('win_toast_test')
}
