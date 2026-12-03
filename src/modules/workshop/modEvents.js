/**
 * mod 生命周期事件（跨页签广播）。
 *
 * 创意工坊各页签常驻挂载：在「我的」删除一个自己发布的 mod 后，「云」页签里
 * 可能仍开着同一条 mod 的详情覆盖层。删除只改了云端与 SQLite 缓存，组件内存
 * 里的详情快照不会自己失效，需要事件把删除结果广播给其他视图处理。
 */

export const MOD_DELETED_EVENT = 'sfmmm:workshop-mod-deleted'

/**
 * 广播 mod 已删除。
 * @param {{id:number|string, authorId?:number|string}} mod 被删除的 mod；
 *   authorId 供其他页面判断「是不是当前登录用户自己发布的那条」
 *   （只有自己的 mod 被删才自动退回列表，避免误关他人详情）。
 */
export function emitModDeleted({ id, authorId } = {}) {
  const modId = Number(id) || 0
  if (!modId || typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(MOD_DELETED_EVENT, {
    detail: { id: modId, authorId: Number(authorId) || 0 },
  }))
}

/**
 * 订阅 mod 删除事件；返回取消订阅函数。
 * @param {(detail:{id:number, authorId:number}) => void} handler
 */
export function subscribeModDeleted(handler) {
  if (typeof window === 'undefined') return () => {}
  const listener = (event) => handler?.(event.detail || {})
  window.addEventListener(MOD_DELETED_EVENT, listener)
  return () => window.removeEventListener(MOD_DELETED_EVENT, listener)
}
