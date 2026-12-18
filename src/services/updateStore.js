/**
 * 本地模组更新中心的 SQLite 读写：
 * - 安装表（只读）
 * - mod_update_ignores（忽略版本 / 忽略模组）
 * - mod_update_snapshots（最新检查结果快照，离线/启动先用）
 */

import { getDb } from './dbHelper'

export async function loadInstalledRows() {
  const db = await getDb()
  const mainRows = await db.select(
    'SELECT mod_key, installed_version, category, lang_code, manifest, file_hash, file_hashes, subscription_only FROM installed_workshop_mods',
  )
  const fileRows = await db.select(
    'SELECT mod_key, lang_code, installed_version, file_hash, manifest FROM installed_workshop_mod_files',
  )
  return { mainRows, fileRows }
}

export async function loadIgnoreRows() {
  const db = await getDb()
  return db.select('SELECT mod_key, scope, ignored_version FROM mod_update_ignores')
}

export async function loadSnapshotRows() {
  const db = await getDb()
  return db.select(
    'SELECT mod_key, lang_code, latest_version, latest_file_hash, display_name, description, rating_avg, rating_count, checked_at FROM mod_update_snapshots',
  )
}

export async function putIgnore(modKey, scope, version = '') {
  const db = await getDb()
  await db.execute(
    'INSERT INTO mod_update_ignores (mod_key, scope, ignored_version) VALUES ($1, $2, $3) ' +
      'ON CONFLICT(mod_key, scope) DO UPDATE SET ignored_version = excluded.ignored_version, created_at = CURRENT_TIMESTAMP',
    [modKey, scope, version],
  )
}

export async function deleteIgnore(modKey, scope) {
  const db = await getDb()
  await db.execute('DELETE FROM mod_update_ignores WHERE mod_key = $1 AND scope = $2', [modKey, scope])
}

export async function clearIgnores() {
  const db = await getDb()
  await db.execute('DELETE FROM mod_update_ignores')
}

/**
 * 批量 upsert 快照。每 50 行一条 SQL（50 × 9 = 450 个参数，低于 SQLite 默认
 * 999 变量上限），避免 500 行逐条 execute 卡住 SQLite 线程。
 */
export async function saveSnapshots(records) {
  const rows = Array.isArray(records) ? records.filter((r) => r?.mod_key) : []
  if (!rows.length) return 0
  const db = await getDb()
  const checkedAt = new Date().toISOString()
  let written = 0
  for (let start = 0; start < rows.length; start += 50) {
    const chunk = rows.slice(start, start + 50)
    const values = []
    const params = []
    chunk.forEach((row, index) => {
      const base = index * 9
      values.push(
        `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9})`,
      )
      params.push(
        String(row.mod_key),
        String(row.lang_code || ''),
        String(row.latest_version || ''),
        String(row.latest_file_hash || ''),
        String(row.display_name || ''),
        String(row.description || ''),
        Number(row.rating_avg) || 0,
        Number(row.rating_count) || 0,
        checkedAt,
      )
    })
    await db.execute(
      'INSERT INTO mod_update_snapshots ' +
        '(mod_key, lang_code, latest_version, latest_file_hash, display_name, description, rating_avg, rating_count, checked_at) VALUES ' +
        values.join(', ') +
        ' ON CONFLICT(mod_key) DO UPDATE SET ' +
        'lang_code = excluded.lang_code, latest_version = excluded.latest_version, ' +
        'latest_file_hash = excluded.latest_file_hash, display_name = excluded.display_name, ' +
        'description = excluded.description, rating_avg = excluded.rating_avg, ' +
        'rating_count = excluded.rating_count, checked_at = excluded.checked_at',
      params,
    )
    written += chunk.length
  }
  return written
}
