/* eslint-disable react-refresh/only-export-components */
/**
 * 本地模组更新中心：
 * - 全局只读一次安装表，侧栏角标、本地模组弹窗、MissionFolder 卡片共用状态；
 * - 单飞 + 指纹校验，切 tab 不再重复发 db_check_updates；
 * - 忽略只落本地 SQLite；检查结果写 mod_update_snapshots，离线/启动先用。
 */

import { createContext, useContext, useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { getDb } from '../services/dbHelper'
import { bestEffort, runTask } from '../services/appError'
import {
  deleteIgnore,
  clearIgnores as clearIgnoreRows,
  loadIgnoreRows,
  loadInstalledRows,
  loadSnapshotRows,
  putIgnore,
  saveSnapshots,
} from '../services/updateStore'
import { reconcileSourceHashes } from '../services/sourceHashReconcile'
import { subscribeModInstallChanged } from '../services/modInstallEvents'
import { compareSemver } from '../utils/version'
import {
  buildBadgeCounts,
  buildCheckItems,
  buildModDetails,
  computeEffectiveUpdates,
  normalizeVersion,
} from '../utils/updateBadge'

const START_DELAY_MS = 5_000
const PERIOD_MS = 3 * 60 * 60_000
const FOCUS_STALE_MS = 30 * 60_000
const STARTUP_STALE_MS = 30 * 60_000
const ONLINE_DELAY_MS = 30_000
const INSTALL_DEBOUNCE_MS = 3_000
const MANUAL_DEBOUNCE_MS = 10_000
const AUTO_MIN_INTERVAL_MS = 60_000

// 2m → 5m → 15m → 30m，之后封顶 30m。
const RETRY_DELAYS = [2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000]

const UpdateCenterContext = createContext(null)

function parseDbTime(value) {
  if (!value) return 0
  const text = String(value)
  const iso = text.includes('T') ? text : `${text.replace(' ', 'T')}Z`
  const time = Date.parse(iso)
  return Number.isFinite(time) ? time : 0
}

function snapshotCloud(snapshotRows, items) {
  const snapshots = new Map(snapshotRows.map((row) => [String(row.mod_key), row]))
  const rawUpdates = new Map()
  const cloudInfo = new Map()
  for (const item of items) {
    const snapshot = snapshots.get(item.mod_key)
    if (!snapshot) continue
    if (String(snapshot.lang_code || '') !== item.lang_code) continue
    const latestVersion = String(snapshot.latest_version || '')
    const hasUpdate = !!latestVersion && compareSemver(item.installed_version, latestVersion) < 0
    cloudInfo.set(item.mod_key, {
      displayName: snapshot.display_name || undefined,
      description: snapshot.description || undefined,
      latestVersion,
      latestFileHash: snapshot.latest_file_hash || undefined,
      ratingAvg: Number(snapshot.rating_avg) || 0,
      ratingCount: Number(snapshot.rating_count) || 0,
      hasUpdate,
      sourceMismatch: false,
    })
    if (hasUpdate) rawUpdates.set(item.mod_key, latestVersion)
  }
  return { snapshots, rawUpdates, cloudInfo }
}

function applyIgnoreRows(rows) {
  const ignoredVersions = new Map()
  const ignoredMods = new Set()
  for (const row of rows) {
    const modKey = String(row.mod_key || '')
    if (!modKey) continue
    if (row.scope === 'mod') ignoredMods.add(modKey)
    else if (row.scope === 'version' && row.ignored_version) {
      ignoredVersions.set(modKey, normalizeVersion(row.ignored_version))
    }
  }
  return { ignoredVersions, ignoredMods }
}

export function UpdateCenterProvider({ children, enabled = true }) {
  const [checkItems, setCheckItems] = useState([])
  const [installed, setInstalled] = useState(new Set())
  const [modDetails, setModDetails] = useState(new Map())
  const [rawUpdates, setRawUpdates] = useState(new Map())
  const [cloudInfo, setCloudInfo] = useState(new Map())
  const [ignoredVersions, setIgnoredVersions] = useState(new Map())
  const [ignoredMods, setIgnoredMods] = useState(new Set())
  const [loading, setLoading] = useState(true)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState(null)
  const [lastCheckedAt, setLastCheckedAt] = useState(null)

  const mountedRef = useRef(true)
  const checkItemsRef = useRef([])
  const lastAttemptRef = useRef(0)
  const lastSuccessRef = useRef(0)
  const nextRetryAtRef = useRef(0)
  const retryIndexRef = useRef(0)
  const retryTimerRef = useRef(null)
  const manualLastRef = useRef(0)
  const inFlightRef = useRef(null)
  const pendingRerunRef = useRef(false)
  const refreshRef = useRef(null)
  const ignoredVersionsRef = useRef(new Map())

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
    }
  }, [])

  useEffect(() => {
    ignoredVersionsRef.current = ignoredVersions
  }, [ignoredVersions])

  const applyLocal = useCallback((mainRows, fileRows, snapshotRows) => {
    const items = buildCheckItems(mainRows, fileRows)
    checkItemsRef.current = items
    setCheckItems(items)
    setInstalled(new Set(items.map((item) => item.mod_key)))
    setModDetails(buildModDetails(items))

    const { rawUpdates: snapUpdates, cloudInfo: snapCloud } = snapshotCloud(snapshotRows, items)
    setRawUpdates(snapUpdates)
    setCloudInfo(snapCloud)
    const snapshotByKey = new Map(snapshotRows.map((row) => [String(row.mod_key), row]))
    let newest = 0
    // 快照“整体新鲜度”必须覆盖当前每一个已安装模组。只看 max(checked_at) 会被
    // 刚装/上次检查失败、还没有快照的模组钻空子：其它模组的近期快照会误让启动
    // 检查以为整批都新鲜，结果新模组要等页面 15 分钟或周期 3 小时才检查。
    let allSnapshotted = items.length > 0
    for (const item of items) {
      const snapshot = snapshotByKey.get(item.mod_key)
      if (!snapshot || String(snapshot.lang_code || '') !== item.lang_code) {
        allSnapshotted = false
        continue
      }
      newest = Math.max(newest, parseDbTime(snapshot.checked_at))
    }
    lastSuccessRef.current = allSnapshotted ? newest : 0
    setLastCheckedAt(newest || null)
    return { items }
  }, [])

  const loadAll = useCallback(({ initial = false } = {}) => {
    if (!enabled) return Promise.resolve(null)
    // IIFE + finally：收尾动作跟着整段流程走，失败照常抛给调用方，这里不吞
    return (async () => {
      const [{ mainRows, fileRows }, ignoreRows, snapshotRows] = await Promise.all([
        loadInstalledRows(),
        initial ? loadIgnoreRows() : Promise.resolve(null),
        loadSnapshotRows(),
      ])
      if (initial) {
        const ignores = applyIgnoreRows(ignoreRows || [])
        ignoredVersionsRef.current = ignores.ignoredVersions
        setIgnoredVersions(ignores.ignoredVersions)
        setIgnoredMods(ignores.ignoredMods)
      }
      return applyLocal(mainRows, fileRows, snapshotRows)
    })().finally(() => {
      if (initial) setLoading(false)
    })
  }, [applyLocal, enabled])

  const scheduleRetry = useCallback(() => {
    const delay = RETRY_DELAYS[Math.min(retryIndexRef.current, RETRY_DELAYS.length - 1)]
    retryIndexRef.current = Math.min(retryIndexRef.current + 1, RETRY_DELAYS.length - 1)
    const next = Date.now() + delay
    nextRetryAtRef.current = next
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
    retryTimerRef.current = setTimeout(() => {
      refreshRef.current?.({ force: true, reason: 'retry' })
    }, delay)
  }, [])

  const resetRetry = useCallback(() => {
    retryIndexRef.current = 0
    nextRetryAtRef.current = 0
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
    retryTimerRef.current = null
  }, [])

  const pruneIgnoredVersions = useCallback(async (latestMap, ignoredMap) => {
    const removed = []
    for (const [modKey, ignored] of ignoredMap) {
      const latest = latestMap.get(modKey) || ''
      if (latest && compareSemver(latest, ignored) > 0) {
        // 清理失败只影响"忽略记录还在"，不影响本次检查结果
        // 包一层 async 箭头，避免 deleteIgnore 未来改成返回 null 时被误判为失败
        const ok = await bestEffort(async () => {
          await deleteIgnore(modKey, 'version')
        }, `清理忽略版本 ${modKey}`)
        if (ok !== null) removed.push(modKey)
      }
    }
    if (removed.length) {
      setIgnoredVersions((prev) => {
        const next = new Map(prev)
        for (const key of removed) next.delete(key)
        ignoredVersionsRef.current = next
        return next
      })
    }
  }, [])

  const runCheck = useCallback(async (reason) => {
    const items = checkItemsRef.current
    if (!items.length) {
      setRawUpdates(new Map())
      setCloudInfo(new Map())
      setChecking(false)
      return
    }

    const fingerprint = [...items]
      .sort((a, b) => `${a.mod_key}\u0000${a.lang_code}`.localeCompare(`${b.mod_key}\u0000${b.lang_code}`))
      .map((item) => `${item.mod_key}\u0000${item.lang_code}\u0000${item.installed_version}`)
      .join('\u0001')

    setChecking(true)
    if (reason === 'manual') setError(null)
    try {
      const db = await getDb()
      const res = await invoke('db_check_updates', {
        installed: items.map((item) => ({
          mod_key: item.mod_key,
          installed_version: item.installed_version,
          lang_code: item.lang_code,
        })),
      })
      if (!mountedRef.current) return

      const current = checkItemsRef.current
      const currentFingerprint = [...current]
        .sort((a, b) => `${a.mod_key}\u0000${a.lang_code}`.localeCompare(`${b.mod_key}\u0000${b.lang_code}`))
        .map((item) => `${item.mod_key}\u0000${item.lang_code}\u0000${item.installed_version}`)
        .join('\u0001')
      if (currentFingerprint !== fingerprint) {
        pendingRerunRef.current = true
        return
      }

      const updates = res?.data?.updates || res?.updates || []
      const detailByKey = new Map(current.map((item) => [item.mod_key, item]))
      const rawMap = new Map()
      const cloudMap = new Map()
      for (const update of updates) {
        const modKey = String(update.mod_key || '')
        if (!modKey) continue
        const local = detailByKey.get(modKey)
        const localHash = (local?.file_hash || '').trim().toLowerCase()
        const latestHash = (update.latest_file_hash || '').trim().toLowerCase()
        const hashMismatch = !!(localHash && latestHash && localHash !== latestHash)
        if (update.has_update && update.latest_version) rawMap.set(modKey, update.latest_version)
        cloudMap.set(modKey, {
          displayName: update.display_name || undefined,
          description: update.description || undefined,
          latestVersion: update.latest_version || '',
          latestFileHash: update.latest_file_hash || undefined,
          ratingAvg: update.rating_avg || 0,
          ratingCount: update.rating_count || 0,
          hasUpdate: !!update.has_update,
          sourceMismatch: hashMismatch && !update.has_update,
        })
      }

      setRawUpdates(rawMap)
      setCloudInfo(cloudMap)

      // 同版本整包哈希不一致时，用逐文件指纹校准来源冲突。
      const healed = await reconcileSourceHashes(db, current, updates)
      if (healed.size > 0 && mountedRef.current) {
        setCloudInfo((prev) => {
          const next = new Map(prev)
          for (const [modKey, latestHash] of healed) {
            const value = next.get(modKey)
            if (value) next.set(modKey, { ...value, latestFileHash: latestHash, sourceMismatch: false })
          }
          return next
        })
        setModDetails((prev) => {
          const next = new Map(prev)
          for (const [modKey, latestHash] of healed) {
            const value = next.get(modKey)
            if (value) next.set(modKey, { ...value, fileHash: latestHash })
          }
          return next
        })
      }

      const snapshotRecords = updates.map((update) => {
        const local = detailByKey.get(String(update.mod_key || ''))
        return {
          mod_key: update.mod_key,
          lang_code: local?.lang_code || 'zh',
          latest_version: update.latest_version || '',
          latest_file_hash: update.latest_file_hash || '',
          display_name: update.display_name || '',
          description: update.description || '',
          rating_avg: update.rating_avg || 0,
          rating_count: update.rating_count || 0,
        }
      })
      await bestEffort(saveSnapshots(snapshotRecords), '写入更新快照')

      await pruneIgnoredVersions(cloudMap, ignoredVersionsRef.current)

      const now = Date.now()
      lastSuccessRef.current = now
      setLastCheckedAt(now)
      setError(null)
      resetRetry()
      if (reason !== 'manual') {
        console.debug(`[update-center] ${reason} 检查完成: ${updates.length} 条`)
      }
    } catch (e) {
      const message = e?.message || String(e)
      if (reason === 'manual') setError(message)
      else console.warn('[update-center] 自动检查失败:', message)
      scheduleRetry()
    } finally {
      if (mountedRef.current) setChecking(false)
    }
  }, [pruneIgnoredVersions, resetRetry, scheduleRetry])

  const refresh = useCallback(async ({ force = false, reason = 'auto', staleAfter = 0 } = {}) => {
    if (!enabled) return
    const now = Date.now()
    if (reason === 'manual') {
      if (now - manualLastRef.current < MANUAL_DEBOUNCE_MS) return
      manualLastRef.current = now
    }
    if (!force) {
      if (nextRetryAtRef.current && now < nextRetryAtRef.current) return
      if (lastAttemptRef.current && now - lastAttemptRef.current < AUTO_MIN_INTERVAL_MS) return
      if (staleAfter && lastSuccessRef.current && now - lastSuccessRef.current < staleAfter) return
    }
    if (inFlightRef.current) {
      pendingRerunRef.current = true
      return inFlightRef.current
    }
    // 本地表还没读完（例如 App 首屏刚挂载页面）时不要占用 lastAttempt，
    // 否则 5 秒后的启动检查会被 60 秒自动最小间隔挡掉。
    if (!checkItemsRef.current.length) return

    lastAttemptRef.current = now
    const promise = runCheck(reason)
    inFlightRef.current = promise
    await promise.finally(() => {
      if (inFlightRef.current === promise) inFlightRef.current = null
      if (pendingRerunRef.current) {
        pendingRerunRef.current = false
        setTimeout(() => refreshRef.current?.({ force: true, reason: 'rerun' }), 0)
      }
    })
  }, [enabled, runCheck])

  useEffect(() => {
    refreshRef.current = refresh
  }, [refresh])

  // 首屏：先读本地，5 秒后启动检查；快照 30 分钟内有效，避免每次启动都重复请求。
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!enabled) {
      setLoading(false)
      setCheckItems([])
      checkItemsRef.current = []
      setRawUpdates(new Map())
      setCloudInfo(new Map())
      setChecking(false)
      return undefined
    }
    let cancelled = false
    let timer = null
    loadAll({ initial: true })
      .then(() => {
        if (cancelled) return
        timer = setTimeout(() => {
          refreshRef.current?.({ reason: 'startup', staleAfter: STARTUP_STALE_MS })
        }, START_DELAY_MS)
      })
      .catch((e) => {
        console.warn('[update-center] 本地状态读取失败:', e)
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [enabled, loadAll])
  /* eslint-enable react-hooks/set-state-in-effect */

  // 周期检查：页面不可见时不跑；窗口恢复/聚焦按 30 分钟过期补一次。
  useEffect(() => {
    if (!enabled) return undefined
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      refreshRef.current?.({ reason: 'periodic', staleAfter: PERIOD_MS })
    }, PERIOD_MS)
    const onVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        refreshRef.current?.({ reason: 'focus', staleAfter: FOCUS_STALE_MS })
      }
    }
    const onFocus = () => refreshRef.current?.({ reason: 'focus', staleAfter: FOCUS_STALE_MS })
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onFocus)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onFocus)
    }
  }, [enabled])

  // 断网恢复：延迟 30 秒再补一次，避免和启动请求/退避撞车。
  useEffect(() => {
    if (!enabled) return undefined
    let timer = null
    const onOnline = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        refreshRef.current?.({ reason: 'online', staleAfter: FOCUS_STALE_MS })
      }, ONLINE_DELAY_MS)
    }
    window.addEventListener('online', onOnline)
    return () => {
      if (timer) clearTimeout(timer)
      window.removeEventListener('online', onOnline)
    }
  }, [enabled])

  // 安装/退订后重读安装表；debounce 3 秒，批量安装只发一次检查。
  useEffect(() => {
    if (!enabled) return undefined
    let timer = null
    const unsubscribe = subscribeModInstallChanged(() => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(async () => {
        // 批量安装后的重读失败不打扰用户：下一次检查会自己补上
        await bestEffort(async () => {
          await loadAll({ initial: false })
          refreshRef.current?.({ force: true, reason: 'install' })
        }, '安装后刷新')
      }, INSTALL_DEBOUNCE_MS)
    })
    return () => {
      if (timer) clearTimeout(timer)
      unsubscribe()
    }
  }, [enabled, loadAll])

  const updates = useMemo(
    () => computeEffectiveUpdates(rawUpdates, ignoredMods, ignoredVersions),
    [rawUpdates, ignoredMods, ignoredVersions],
  )

  // 订阅 / 手动设置版本号 / 退订后的即时刷新入口：
  // 先重读本地安装表并立即用快照重算，可更新角标和提示同步消失；
  // 云端校验用 force 立即补一次，不等待结果以免拖慢弹窗关闭。
  const reloadInstalled = useCallback(async () => {
    if (!enabled) return
    await bestEffort(async () => {
      await loadAll({ initial: false })
    }, '刷新安装记录')
    refreshRef.current?.({ force: true, reason: 'install' })
  }, [enabled, loadAll])
  const counts = useMemo(() => buildBadgeCounts(checkItems, updates), [checkItems, updates])

  const itemsByKey = useMemo(() => new Map(checkItems.map((item) => [item.mod_key, item])), [checkItems])

  const updateItems = useMemo(() => {
    const result = []
    for (const [modKey, latestVersion] of updates) {
      const item = itemsByKey.get(modKey)
      if (!item) continue
      const cloud = cloudInfo.get(modKey)
      result.push({
        modKey,
        latestVersion,
        installedVersion: item.installed_version,
        displayName: cloud?.displayName || modKey,
        description: cloud?.description || '',
        category: item.category,
        ratingAvg: cloud?.ratingAvg || 0,
        ratingCount: cloud?.ratingCount || 0,
        subscriptionOnly: !!item.subscription_only,
      })
    }
    result.sort((a, b) => a.displayName.localeCompare(b.displayName))
    return result
  }, [updates, itemsByKey, cloudInfo])

  const ignoredItems = useMemo(() => {
    const result = []
    for (const modKey of ignoredMods) {
      const item = itemsByKey.get(modKey)
      if (!item) continue
      result.push({
        kind: 'mod',
        modKey,
        version: '',
        latestVersion: cloudInfo.get(modKey)?.latestVersion || '',
        installedVersion: item.installed_version,
        displayName: cloudInfo.get(modKey)?.displayName || modKey,
        category: item.category,
        subscriptionOnly: !!item.subscription_only,
      })
    }
    for (const [modKey, version] of ignoredVersions) {
      if (ignoredMods.has(modKey)) continue
      const item = itemsByKey.get(modKey)
      if (!item) continue
      const latest = cloudInfo.get(modKey)?.latestVersion || ''
      // 新版本已发布时，旧忽略自动失效（等待 prune 落库）；这里先不展示。
      if (latest && compareSemver(latest, version) > 0) continue
      result.push({
        kind: 'version',
        modKey,
        version,
        latestVersion: latest,
        installedVersion: item.installed_version,
        displayName: cloudInfo.get(modKey)?.displayName || modKey,
        category: item.category,
        subscriptionOnly: !!item.subscription_only,
      })
    }
    result.sort((a, b) => a.displayName.localeCompare(b.displayName))
    return result
  }, [ignoredMods, ignoredVersions, itemsByKey, cloudInfo])

  const ignoreVersion = useCallback(async (modKey, version) => {
    const normalized = normalizeVersion(version)
    if (!modKey || !normalized) return
    await runTask(async () => {
      await putIgnore(modKey, 'version', normalized)
      // 同一模组的「忽略模组」优先级更高；切到版本忽略时清掉旧的模组忽略。
      await bestEffort(deleteIgnore(modKey, 'mod'), '清除旧的模组忽略')
      setIgnoredMods((prev) => {
        const next = new Set(prev)
        next.delete(modKey)
        return next
      })
      setIgnoredVersions((prev) => {
        const next = new Map(prev)
        next.set(modKey, normalized)
        ignoredVersionsRef.current = next
        return next
      })
    }, { silent: true, onError: (e) => setError(e?.message || String(e)) })
  }, [])

  const ignoreMod = useCallback(async (modKey) => {
    if (!modKey) return
    await runTask(async () => {
      await putIgnore(modKey, 'mod', '')
      await bestEffort(deleteIgnore(modKey, 'version'), '清除旧的版本忽略')
      setIgnoredVersions((prev) => {
        const next = new Map(prev)
        next.delete(modKey)
        ignoredVersionsRef.current = next
        return next
      })
      setIgnoredMods((prev) => {
        const next = new Set(prev)
        next.add(modKey)
        return next
      })
    }, { silent: true, onError: (e) => setError(e?.message || String(e)) })
  }, [])

  const unignore = useCallback(async (modKey, scope = 'version') => {
    if (!modKey) return
    await runTask(async () => {
      await deleteIgnore(modKey, scope)
      if (scope === 'mod') {
        setIgnoredMods((prev) => {
          const next = new Set(prev)
          next.delete(modKey)
          return next
        })
      } else {
        setIgnoredVersions((prev) => {
          const next = new Map(prev)
          next.delete(modKey)
          ignoredVersionsRef.current = next
          return next
        })
      }
    }, { silent: true, onError: (e) => setError(e?.message || String(e)) })
  }, [])

  const clearAllIgnores = useCallback(async () => {
    await runTask(async () => {
      await clearIgnoreRows()
      const emptyVersions = new Map()
      const emptyMods = new Set()
      ignoredVersionsRef.current = emptyVersions
      setIgnoredVersions(emptyVersions)
      setIgnoredMods(emptyMods)
    }, { silent: true, onError: (e) => setError(e?.message || String(e)) })
  }, [])

  const value = useMemo(() => ({
    installed,
    updates,
    modDetails,
    cloudInfo,
    loading,
    checking,
    error,
    lastCheckedAt,
    counts,
    updateItems,
    ignoredItems,
    refresh,
    reloadInstalled,
    ignoreVersion,
    ignoreMod,
    unignore,
    clearAllIgnores,
  }), [
    installed, updates, modDetails, cloudInfo, loading, checking, error, lastCheckedAt,
    counts, updateItems, ignoredItems, refresh, reloadInstalled, ignoreVersion, ignoreMod, unignore, clearAllIgnores,
  ])

  return <UpdateCenterContext.Provider value={value}>{children}</UpdateCenterContext.Provider>
}

export function useUpdateCenter() {
  const ctx = useContext(UpdateCenterContext)
  if (!ctx) throw new Error('useUpdateCenter must be used within UpdateCenterProvider')
  return ctx
}
