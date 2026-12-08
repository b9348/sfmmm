/**
 * 模组安装状态变化事件（页面内广播）。
 *
 * 「云」列表页签常驻挂载，详情是盖在列表上的覆盖层：装完/退订后列表组件不会重新挂载，
 * 卡片的已安装徽章必须靠事件重新读库，否则会停在操作前的状态。
 */

const MOD_INSTALL_EVENT = 'sfmmm:workshop-install-changed'

/**
 * 广播某个模组的安装记录已变化。
 * @param {string} modKey
 */
export function emitModInstallChanged(modKey) {
  const key = String(modKey || '')
  if (!key || typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(MOD_INSTALL_EVENT, { detail: { modKey: key } }))
}

/**
 * 订阅安装状态变化；返回取消订阅函数。
 * @param {(detail:{modKey:string}) => void} handler
 */
export function subscribeModInstallChanged(handler) {
  if (typeof window === 'undefined') return () => {}
  const listener = (event) => handler?.(event.detail || {})
  window.addEventListener(MOD_INSTALL_EVENT, listener)
  return () => window.removeEventListener(MOD_INSTALL_EVENT, listener)
}
