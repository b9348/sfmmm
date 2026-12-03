import { invoke } from '@tauri-apps/api/core'
import APP_VERSION from '../version'

const POLICY_CACHE_KEY = 'sfmmm.clientPolicy.v1'

function readStoredPolicy() {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(POLICY_CACHE_KEY) : null
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function writeStoredPolicy(policy) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(POLICY_CACHE_KEY, JSON.stringify(policy))
    }
  } catch {
    // 存储满/被禁用时忽略：policy 只是 UI 提示，不值得阻断主流程
  }
}

let cache = readStoredPolicy()
let inflight = null

export function compareVersion(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0)
  const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < 3; i++) {
    const da = pa[i] || 0
    const db = pb[i] || 0
    if (da !== db) return da > db ? 1 : -1
  }
  return 0
}

export function currentAppVersion() {
  return APP_VERSION
}

/** 同步读取上次成功策略；首次打开编辑器可立即显示横幅，不必等网络。 */
export function getCachedClientPolicy() {
  return cache
}

export async function fetchClientPolicy({ force = false } = {}) {
  if (cache && !force) return cache
  if (inflight) return inflight
  inflight = invoke('db_client_policy')
    .then((res) => {
      if (!res?.success) throw new Error(res?.message || 'client policy failed')
      cache = res.data || {}
      writeStoredPolicy(cache)
      return cache
    })
    .catch((e) => {
      // 离线/旧客户端门禁错误时沿用上次成功策略，避免发布页因为读不到策略把
      // 本来就过低的版本当成“允许发布”；没有缓存才把错误抛给调用方。
      if (cache) return { ...cache, stale: true }
      throw e
    })
    .finally(() => { inflight = null })
  return inflight
}

export function needsUpdateForPublish(policy) {
  if (!policy?.min_publish_version) return false
  return compareVersion(APP_VERSION, policy.min_publish_version) < 0
}

/**
 * 服务端对 `MIN_CLIENT_VERSION` 是硬门禁（无论 FORCE_UPDATE 是否为 true，
 * 低于该版本的 RPC 一律 426）。发布/编辑入口必须按同一语义提前拦截，
 * 不能只看 force_update，否则 FORCE_UPDATE=0 时按钮可点、提交才报 426。
 */
export function needsUpdateForClient(policy) {
  if (!policy?.min_client_version) return false
  return compareVersion(APP_VERSION, policy.min_client_version) < 0
}

/**
 * 服务端开启强制更新且当前版本低于最低可用版本时，客户端必须在发布/编辑入口
 * 也按“需更新”处理，而不是只依赖 RPC 的 426。
 */
export function needsForceUpdate(policy) {
  if (!policy?.force_update || !policy?.min_client_version) return false
  return compareVersion(APP_VERSION, policy.min_client_version) < 0
}
