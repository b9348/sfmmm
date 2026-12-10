/**
 * 统一错误出口。
 *
 * 数据层（dbCall）已经把后端的 `[DBERR:<CODE>] xxx` 解析成带 dbErrorCode 的 Error；
 * 这里负责剩下两件事，且只在这里做：
 *   1. 文案：错误码 / 后端业务码 → 当前语言的用户可读文案（describeError）
 *   2. 提示：需要打扰用户的失败 → 统一走底部 toast（reportError）
 *
 * 页面层不再自己拼 Toast JSX，也不再 catch 之后只 console.*（那会让失败静默）。
 * 需要就地展示的场景（如安装结果）继续用 AsyncView / NoticeBar，文案同样取自 describeError。
 */
import i18n from '../i18n'
import { showBottomToast } from '../components/common/bottomToast'

// 后端错误类别前缀：`[DBERR:<CODE>] <人类可读信息>`（见 src-tauri/src/db.rs）
const DBERR_RE = /^\[DBERR:([A-Z_]+)\]\s*/

/** 错误类别 → i18n key。无类别（前端超时兜底等）走通用失败文案。 */
const DBERR_I18N_KEY = {
  TOO_MANY_CONNECTIONS: 'errors.tooManyConnections',
  QUEUE_TIMEOUT: 'errors.serverBusy',
  QUERY_TIMEOUT: 'errors.queryTimeout',
  POOL_BUSY: 'errors.serverBusy',
  AUTH_FAILED: 'errors.authFailed',
  CLIENT_PUBLISH_OUTDATED: 'errors.clientPublishOutdated',
  NETWORK: 'errors.network',
}

/** Rust 后台任务抛出的稳定业务码 → i18n key（原 utils/localizeError.js 的表）。 */
const CODE_I18N_KEY = {
  GAME_DIR_INVALID: 'subscriptions.gameDirInvalid',
  VERSION_INVALID: 'workshop.patchVersionInvalid',
  EMPTY_MANIFEST: 'workshop.patchEmptyManifestRejected',
}

/** 视为「云端暂时不可达」的类别：业务层可据此用本地缓存补详情。 */
const CONNECTIVITY_CODES = new Set([
  'TOO_MANY_CONNECTIONS', 'QUEUE_TIMEOUT', 'QUERY_TIMEOUT', 'POOL_BUSY', 'OFFLINE_DEV', 'NETWORK',
])

function extractError(e) {
  if (typeof e === 'string') return e
  if (e?.message) return e.message
  return String(e)
}

/**
 * 归一化任意错误：返回 { code, message }。
 * 兼容三种输入：dbCall 抛出的结构化 Error（读 dbErrorCode）、原始错误串（解析前缀）、普通 Error。
 * code 为 null 表示非结构化错误（前端超时兜底、本地文件错误等）。
 */
export function normalizeError(raw) {
  if (raw && typeof raw === 'object' && raw.dbErrorCode !== undefined) {
    return { code: raw.dbErrorCode, message: raw.message }
  }
  const text = typeof raw === 'string' ? raw : extractError(raw)
  const m = text.match(DBERR_RE)
  if (!m) return { code: null, message: text }
  return { code: m[1], message: text.replace(DBERR_RE, '') }
}

/**
 * 错误 → 面向用户的文案（已翻译）。
 * @param {*} raw 任意错误
 * @param {(k: string) => string} [t] i18n 翻译函数；省略则用全局 i18n 实例
 */
export function describeError(raw, t) {
  const translate = t || ((k) => i18n.t(k))
  const { code, message } = normalizeError(raw)

  const errKey = code && DBERR_I18N_KEY[code]
  if (errKey) {
    const translated = translate(errKey)
    if (translated && translated !== errKey) return translated
  }

  // 后端业务码（Rust 侧直接抛的稳定标识）与草稿过期前缀
  const codeKey = CODE_I18N_KEY[message]
  if (codeKey) {
    const translated = translate(codeKey)
    if (translated && translated !== codeKey) return translated
  }
  if (typeof message === 'string' && message.startsWith('DRAFT_STALE')) {
    return translate('workshop.patchDraftStale')
  }

  return message
}

/** 是否为「云端暂时不可达」类错误（允许业务层用缓存兜底）。 */
export function isConnectivityError(raw) {
  if (raw && typeof raw === 'object' && raw.isTimeout) return true
  const { code } = normalizeError(raw)
  return !!code && CONNECTIVITY_CODES.has(code)
}

/**
 * 后台任务错误码 → 文案（t 在前的既有签名）。
 * 只是 describeError 的参数顺序适配，映射表仍只有 appError.js 这一份。
 */
export function localizeError(t, error) {
  return describeError(error, t)
}

/**
 * 上报一次失败：统一打日志 + 弹底部 toast。
 * 用户主动触发的操作（点赞、安装、申请、删除…）失败都必须调用它，
 * 否则失败会只剩一条 console.warn，用户看不到任何反馈。
 *
 * @param {*} raw 错误
 * @param {{ title?: string, silent?: boolean }} [opts]
 *   title 已翻译的标题，缺省用「操作失败」；silent 只记日志不弹提示（后台任务用）
 * @returns {string} 已翻译的错误文案，便于调用方就地展示
 */
export function reportError(raw, { title, silent = false } = {}) {
  const text = describeError(raw)
  // 保留原始对象，避免只留下字符串后丢失堆栈与 dbErrorCode；日志插件会收集 console 输出
  console.warn('[error]', title || '', raw)
  if (silent) return text
  showBottomToast({
    title: title || i18n.t('errors.operationFailed'),
    body: text,
    intent: 'error',
  })
  return text
}

/**
 * 非组件环境（Provider、hook、模块级流程）的统一执行入口。
 *
 * 和组件里的 useAsyncAction 共用同一个出口：成功拿到返回值，失败自动提示 + 交给 onError 收尾。
 * 调用方看到的永远是"成功路径"，不需要再包 try/catch。
 */
export async function runTask(task, { errorTitle, onError, silent = false } = {}) {
  try {
    return await task()
  } catch (e) {
    if (silent) console.warn('[runTask]', errorTitle || '', e)
    else reportError(e, { title: errorTitle })
    onError?.(e)
    return undefined
  }
}

/**
 * 后台杂务（持久化、缓存、预取、清理、埋点）专用：
 * 这类失败既不该打断主流程，也不该弹提示打扰用户，只需要留一条日志。
 * 全库唯一允许「吞掉」异常的地方，页面与 hook 里不再写空 catch。
 *
 * 两种传法都支持，但传法决定兜得住什么：
 * - `bestEffort(() => promise)`：连同步抛错一起兜住；await 之后仍有必须执行的收尾
 *   （复位 in-flight 锁、loading 标志等）时必须用这种，否则同步抛错会让收尾整段被跳过。
 * - `bestEffort(promise)`：只兜 Promise 的拒绝分支，且表达式会立即求值。
 *
 * 返回 null 表示失败；成功值本身就是 null 的命令（Rust `()` / `Option::None`，
 * 如 `db_clear_update`）要包一层 `async () => { await invoke(...) }` 再传，
 * 否则会把成功当失败。
 */
export function bestEffort(task, label = '') {
  return Promise.resolve()
    .then(() => (typeof task === 'function' ? task() : task))
    .catch((e) => {
      console.warn(`[bestEffort]${label ? ` ${label}` : ''} 失败:`, e)
      return null
    })
}
