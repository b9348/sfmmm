import { getDb } from './dbHelper'

/**
 * 详情页「简介 / 详细说明」折叠态的本地持久化。
 *
 * 表由 migration 28 创建，mod_key 是主键（服务端保证唯一）。两个区块分列存，
 * 写单个区块时只 UPSERT 对应列，避免把另一个区块的状态重置为默认值。
 */

const SECTION_COLUMNS = {
  description: 'description_collapsed',
  instructions: 'instructions_collapsed',
}

const DEFAULT_COLLAPSE = { description: false, instructions: false }

function normalizeRow(row) {
  // SQLite 整数在不同驱动层可能以 number 或字符串返回，直接 !! 会把 '0' 当 true。
  return {
    description: Number(row?.description_collapsed) === 1,
    instructions: Number(row?.instructions_collapsed) === 1,
  }
}

function normalizeKey(modKey) {
  return String(modKey || '').trim()
}

/** 读取整张表的折叠态，供冷启动时一次性预热到内存缓存。 */
export async function listModDetailCollapse() {
  const db = await getDb()
  const rows = await db.select(
    'SELECT mod_key, description_collapsed, instructions_collapsed FROM mod_detail_collapse',
    [],
  )
  return rows
    .map(row => {
      const key = normalizeKey(row?.mod_key)
      return key ? { key, ...normalizeRow(row) } : null
    })
    .filter(Boolean)
}

/** 读取某个 mod 两个区块的折叠态；没记录时默认展开。 */
export async function getModDetailCollapse(modKey) {
  const key = normalizeKey(modKey)
  if (!key) return { ...DEFAULT_COLLAPSE }
  const db = await getDb()
  const rows = await db.select(
    'SELECT description_collapsed, instructions_collapsed FROM mod_detail_collapse WHERE mod_key = $1',
    [key],
  )
  return rows.length > 0 ? normalizeRow(rows[0]) : { ...DEFAULT_COLLAPSE }
}

/** 写单个区块的折叠态；另一列保持不变。 */
export async function setModDetailCollapse(modKey, section, collapsed) {
  const key = normalizeKey(modKey)
  const column = SECTION_COLUMNS[section]
  if (!key || !column) return
  const db = await getDb()
  await db.execute(
    `INSERT INTO mod_detail_collapse (mod_key, ${column}) VALUES ($1, $2)
     ON CONFLICT(mod_key) DO UPDATE SET
       ${column} = excluded.${column},
       updated_at = CURRENT_TIMESTAMP`,
    [key, collapsed ? 1 : 0],
  )
}
