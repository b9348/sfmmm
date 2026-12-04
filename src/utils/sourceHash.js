/**
 * 来源冲突校准用的指纹工具（纯函数，便于单测）。
 *
 * 云端 `mod_files.file_hashes` 可能是双键格式：basename 键 + 安装根相对路径键。
 * 本地 `installed_workshop_mods.file_hashes` 只存历史口径的 basename 键，因此
 * 校准时统一按 basename 视图比对；带路径的同名文件若哈希不同，basename 视图
 * 会折叠，必须跳过，避免把内容不同的包误判成同一个。
 */

export function parseHashObject(raw) {
  if (!raw) return null
  let parsed
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  return parsed
}

export function normalizeHashKey(key) {
  return String(key).replace(/\\/g, '/').toLowerCase()
}

/** 归一化成 basename 视图（与 Rust `parse_file_hashes_opt` 口径一致）。 */
export function normalizeBasenameHashes(raw) {
  const parsed = parseHashObject(raw)
  if (!parsed) return null
  const out = Object.create(null)
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') continue
    const normalizedKey = normalizeHashKey(key)
    if (normalizedKey.includes('/')) continue
    out[normalizedKey] = value.toLowerCase()
  }
  return Object.keys(out).length > 0 ? out : null
}

/**
 * 云端双键格式里，同名不同目录（含根目录与子目录）的文件哈希不同时，
 * basename 视图会把它们折叠成一个键，仅凭 basename 相等不足以证明内容一致。
 */
export function hasAmbiguousDuplicateBasenames(raw) {
  const parsed = parseHashObject(raw)
  if (!parsed) return false
  const hashesByBasename = new Map()
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') continue
    const normalizedKey = normalizeHashKey(key)
    const base = normalizedKey.includes('/')
      ? normalizedKey.slice(normalizedKey.lastIndexOf('/') + 1)
      : normalizedKey
    const hashes = hashesByBasename.get(base) || new Set()
    hashes.add(value.toLowerCase())
    hashesByBasename.set(base, hashes)
  }
  for (const hashes of hashesByBasename.values()) {
    if (hashes.size > 1) return true
  }
  return false
}

/** 两个 basename 指纹表是否完全一致（键数量 + 每个键的值）。 */
export function sameFileHashes(left, right) {
  if (!left || !right) return false
  const leftKeys = Object.keys(left)
  if (leftKeys.length !== Object.keys(right).length) return false
  return leftKeys.every((key) => right[key] === left[key])
}
