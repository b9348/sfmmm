import { compareSemver } from './version'

/** 本地模组一级/子级导航对应的分类映射。 */
const TAB_BY_CATEGORY = { v1: 'v1', v2: 'v2' }

export function tabForCategory(category) {
  return TAB_BY_CATEGORY[category] || 'mods'
}

/** 角标显示值：0 不显示，>99 折叠为 99+。 */
export function formatBadge(count) {
  if (!Number.isFinite(count) || count <= 0) return undefined
  return count > 99 ? '99+' : count
}

export function normalizeVersion(version) {
  return String(version ?? '').trim().replace(/^v/i, '').trim()
}

export function sameVersion(left, right) {
  const a = normalizeVersion(left)
  const b = normalizeVersion(right)
  return !!a && !!b && compareSemver(a, b) === 0
}

/**
 * 一个模组只选一条检查记录，语言必须与 MissionFolder.handleUpdate 实际更新的
 * 主表语言一致；主表语言为空时才按 zh → en → ja → 字典序回退。
 */
export function pickCheckLang(mainLang, fileRows = []) {
  const main = String(mainLang || '').trim()
  if (main) return main
  const rows = Array.isArray(fileRows) ? fileRows : []
  for (const lang of ['zh', 'en', 'ja']) {
    if (rows.some((row) => String(row.lang_code || '') === lang)) return lang
  }
  const sorted = [...new Set(rows.map((row) => String(row.lang_code || '')).filter(Boolean))].sort()
  return sorted[0] || 'zh'
}

/**
 * 把安装主表与逐语言表合成「每个模组一条」的检查项。
 * 返回项同时给 Provider 做 modDetails / 卡片展示，字段沿用 useInstalledMods。
 */
export function buildCheckItems(mainRows = [], fileRows = []) {
  const filesByKey = new Map()
  for (const row of Array.isArray(fileRows) ? fileRows : []) {
    if (!row?.mod_key || !row?.lang_code) continue
    const key = String(row.mod_key)
    if (!filesByKey.has(key)) filesByKey.set(key, [])
    filesByKey.get(key).push(row)
  }

  const seen = new Set()
  const items = []
  for (const row of Array.isArray(mainRows) ? mainRows : []) {
    const modKey = String(row?.mod_key || '').trim()
    if (!modKey || seen.has(modKey)) continue
    seen.add(modKey)
    const subscriptionOnly = Number(row?.subscription_only) === 1
    // 无文件订阅不存在本地文件清单，忽略可能残留的逐语言安装行，
    // 始终以订阅主表的版本/语言为准（手动设置版本号也只改这一行）。
    const files = subscriptionOnly ? [] : filesByKey.get(modKey) || []
    const langCode = pickCheckLang(row.lang_code, files)
    const file = files.find((entry) => String(entry.lang_code) === langCode)
    const detail = {
      mod_key: modKey,
      installed_version: String((subscriptionOnly ? row.installed_version : file?.installed_version || row.installed_version) || ''),
      category: String(row.category || ''),
      lang_code: langCode,
      manifest: subscriptionOnly ? '' : (file?.manifest || row.manifest || ''),
      file_hash: subscriptionOnly ? '' : (file?.file_hash || row.file_hash || ''),
      file_hashes: subscriptionOnly ? '' : (row.file_hashes || ''),
      ...(subscriptionOnly ? { subscription_only: true } : {}),
    }
    items.push(detail)
  }
  return items
}

export function buildModDetails(checkItems = []) {
  const details = new Map()
  for (const item of checkItems) {
    details.set(item.mod_key, {
      version: item.installed_version,
      category: item.category,
      langCode: item.lang_code,
      manifest: item.manifest,
      fileHash: item.file_hash || '',
      fileHashes: item.file_hashes || '',
      ...(item.subscription_only ? { subscriptionOnly: true } : {}),
    })
  }
  return details
}

/** 按一级/子级 page tab 统计可更新数量；saves 不参与。 */
export function buildBadgeCounts(checkItems = [], effectiveUpdates = new Map()) {
  const counts = { mods: 0, v1: 0, v2: 0, total: 0 }
  for (const item of checkItems) {
    if (!effectiveUpdates.has(item.mod_key)) continue
    counts[tabForCategory(item.category)] += 1
    counts.total += 1
  }
  return counts
}

/** 过滤「忽略模组」「忽略此版本」后的可更新集合。 */
export function computeEffectiveUpdates(rawUpdates, ignoredMods, ignoredVersions) {
  const updates = new Map()
  for (const [modKey, latestVersion] of rawUpdates || []) {
    if (ignoredMods?.has(modKey)) continue
    const ignored = ignoredVersions?.get(modKey)
    if (ignored && sameVersion(ignored, latestVersion)) continue
    updates.set(modKey, latestVersion)
  }
  return updates
}
