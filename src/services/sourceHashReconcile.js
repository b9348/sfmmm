/**
 * 同版本但整包哈希不一致时，用逐文件指纹确认是否只是重新打包（图种/压缩格式变化）：
 * 内容一致 -> 把本地 file_hash 校准成云端新包哈希（幂等），后续启动不再误报；
 * 内容不一致 -> 不动本地记录，继续亮「来源冲突」。
 *
 * 注意：`installed_workshop_mod_files` 只有 file_hash；`file_hashes` 在主表
 * `installed_workshop_mods`，候选行的 file_hashes 必须由调用方从主表带入。
 */

import { invoke } from '@tauri-apps/api/core'
import {
  hasAmbiguousDuplicateBasenames,
  normalizeBasenameHashes,
  sameFileHashes,
} from '../utils/sourceHash'

// 同一批候选（mod_key / 本地哈希 / 云端哈希）只跑一次校准：
// 页面重复挂载时共享同一个 promise，避免重复请求。
let reconcileCache = { key: '', promise: null }

export async function reconcileSourceHashes(db, rows, updates) {
  const localByKey = new Map(rows.map((row) => [row.mod_key, row]))
  const candidates = []
  for (const update of updates) {
    const local = localByKey.get(update.mod_key)
    const localHash = (local?.file_hash || '').trim().toLowerCase()
    const latestHash = (update.latest_file_hash || '').trim().toLowerCase()
    if (!local || !localHash || !latestHash || !local.file_hashes) continue
    if (update.has_update || localHash === latestHash) continue
    candidates.push({ update, local })
  }
  if (candidates.length === 0) return new Map()

  // 排序后生成缓存键，避免云端返回顺序变化导致同一批候选重复请求云端。
  candidates.sort((a, b) => {
    const left = `${a.update.mod_key}\u0000${a.local.lang_code || ''}`
    const right = `${b.update.mod_key}\u0000${b.local.lang_code || ''}`
    return left < right ? -1 : left > right ? 1 : 0
  })
  const key = candidates
    .map(({ update, local }) => `${update.mod_key}\u0000${local.lang_code || ''}\u0000${local.file_hash}\u0000${update.latest_file_hash}`)
    .join('\u0001')
  if (reconcileCache.key === key) return reconcileCache.promise

  let failed = false
  const promise = (async () => {
    const healed = new Map()
    await Promise.all(candidates.map(async ({ update, local }) => {
      try {
        const res = await invoke('db_get_mod_file_hashes', {
          mod_key: update.mod_key,
          lang_code: local.lang_code || 'zh',
        })
        const cloudRaw = res?.data?.file_hashes
        if (hasAmbiguousDuplicateBasenames(cloudRaw)) return
        const cloudHashes = normalizeBasenameHashes(cloudRaw)
        const localHashes = normalizeBasenameHashes(local.file_hashes)
        if (!sameFileHashes(localHashes, cloudHashes)) return
        // 先写逐语言表、再写 mod 级表；两条 UPDATE 都带旧哈希作为乐观锁。
        // 若中途失败/被并发重装改写，mod 级记录仍是旧值，下次检查会重新候选并重试。
        if (local.lang_code) {
          await db.execute(
            'UPDATE installed_workshop_mod_files SET file_hash = $1 WHERE mod_key = $2 AND lang_code = $3 AND file_hash = $4',
            [update.latest_file_hash, update.mod_key, local.lang_code, local.file_hash],
          )
        }
        const result = await db.execute(
          'UPDATE installed_workshop_mods SET file_hash = $1 WHERE mod_key = $2 AND file_hash = $3',
          [update.latest_file_hash, update.mod_key, local.file_hash],
        )
        if (!result || !result.rowsAffected) {
          // 行已被并发改写（或不存在）：清缓存，下次检查按新状态重试。
          failed = true
          return
        }
        healed.set(update.mod_key, update.latest_file_hash)
      } catch (e) {
        failed = true
        console.warn('[update-center] 来源指纹校准失败:', update.mod_key, e)
      }
    }))
    return healed
  })()

  reconcileCache = { key, promise }
  // 失败（网络/写库）时清掉缓存，下次检查重试；成功则复用结果。
  promise.then(() => {
    if (failed && reconcileCache.promise === promise) {
      reconcileCache = { key: '', promise: null }
    }
  })
  return promise
}
