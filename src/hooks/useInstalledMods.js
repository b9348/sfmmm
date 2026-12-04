import { useState, useEffect } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { getDb } from '../services/dbHelper'
import {
  hasAmbiguousDuplicateBasenames,
  normalizeBasenameHashes,
  sameFileHashes,
} from '../utils/sourceHash'

// 同一批候选（mod_key / 本地哈希 / 云端哈希）只跑一次校准：
// MissionFolder 与 ModList 同时挂载时共享结果，避免重复请求。
let reconcileCache = { key: '', promise: null }

/**
 * 同版本但整包哈希不一致时，用逐文件指纹确认是否只是重新打包（图种/压缩格式变化）：
 * 内容一致 -> 把本地 file_hash 校准成云端新包哈希（幂等），后续启动不再误报；
 * 内容不一致 -> 不动本地记录，继续亮「来源冲突」。
 */
async function reconcileSourceHashes(db, rows, updates) {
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
        // 若中途失败/被并发重装改写，mod 级记录仍是旧值，下次挂载会重新候选并重试。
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
          // 行已被并发改写（或不存在）：清缓存，下次挂载按新状态重试。
          failed = true
          return
        }
        healed.set(update.mod_key, update.latest_file_hash)
      } catch (e) {
        failed = true
        console.warn('[useInstalledMods] 来源指纹校准失败:', update.mod_key, e)
      }
    }))
    return healed
  })()

  reconcileCache = { key, promise }
  // 失败（网络/写库）时清掉缓存，下次挂载重试；成功则复用结果，
  // 避免 healed 行写入后其它页面重复拉云端指纹。
  promise.then(() => {
    if (failed && reconcileCache.promise === promise) {
      reconcileCache = { key: '', promise: null }
    }
  })
  return promise
}

/**
 * 读取本地已安装的创意工坊模组，检测是否有更新 / 来源冲突
 * @returns {{
 *   installed: Set<string>,
 *   updates: Map<string, string>,
 *   modDetails: Map<string, object>,
 *   cloudInfo: Map<string, {
 *     displayName?: string,
 *     description?: string,
 *     latestVersion: string,
 *     latestFileHash?: string,
 *     hasUpdate: boolean,
 *     sourceMismatch: boolean
 *   }>,
 *   loading: boolean
 * }}
 */
export function useInstalledMods() {
  const [installed, setInstalled] = useState(new Set())
  const [updates, setUpdates] = useState(new Map())
  const [modDetails, setModDetails] = useState(new Map())
  const [cloudInfo, setCloudInfo] = useState(new Map())
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false

    const load = async () => {
      try {
        const db = await getDb()
        const rows = await db.select('SELECT mod_key, installed_version, category, lang_code, manifest, file_hash, file_hashes FROM installed_workshop_mods')
        if (cancelled) return

        const installedSet = new Set(rows.map(r => r.mod_key))
        setInstalled(installedSet)

        const detailsMap = new Map()
        for (const r of rows) {
          detailsMap.set(r.mod_key, {
            version: r.installed_version,
            category: r.category,
            langCode: r.lang_code,
            manifest: r.manifest,
            fileHash: r.file_hash || '',
            fileHashes: r.file_hashes || '',
          })
        }
        setModDetails(detailsMap)

        if (rows.length > 0) {
          // 检测更新 + 云端当前版本/hash（用于与本地对比、撞车识别）
          const res = await invoke('db_check_updates', {
            installed: rows.map(r => ({
              mod_key: r.mod_key,
              installed_version: r.installed_version,
              lang_code: r.lang_code,
            })),
          })
          if (!cancelled && res?.data?.updates) {
            const updateMap = new Map()
            const cloudMap = new Map()
            for (const u of res.data.updates) {
              if (u.has_update) updateMap.set(u.mod_key, u.latest_version)
              const detail = detailsMap.get(u.mod_key)
              const localHash = (detail?.fileHash || '').trim().toLowerCase()
              const latestHash = (u.latest_file_hash || '').trim().toLowerCase()
              // 同版本但整包哈希不一致 = 待校准的来源冲突；
              // 有更新时只是「本地是旧版」，不算来源冲突。
              const hashMismatch = !!(localHash && latestHash && localHash !== latestHash)
              cloudMap.set(u.mod_key, {
                displayName: u.display_name || undefined,
                description: u.description || undefined,
                latestVersion: u.latest_version || '',
                latestFileHash: u.latest_file_hash || undefined,
                ratingAvg: u.rating_avg || 0,
                ratingCount: u.rating_count || 0,
                hasUpdate: !!u.has_update,
                sourceMismatch: hashMismatch && !u.has_update,
              })
            }
            setUpdates(updateMap)
            setCloudInfo(cloudMap)

            // 同版本哈希不一致的，再用逐文件指纹确认是否只是重新打包；
            // 内容一致则顺手把本地 file_hash 校准成云端值（只改验证通过的行）。
            const healed = await reconcileSourceHashes(db, rows, res.data.updates)
            if (!cancelled && healed.size > 0) {
              setCloudInfo((prev) => {
                const next = new Map(prev)
                for (const [modKey, latestHash] of healed) {
                  const current = next.get(modKey)
                  if (current) next.set(modKey, { ...current, latestFileHash: latestHash, sourceMismatch: false })
                }
                return next
              })
              setModDetails((prev) => {
                const next = new Map(prev)
                for (const [modKey, latestHash] of healed) {
                  const current = next.get(modKey)
                  if (current) next.set(modKey, { ...current, fileHash: latestHash })
                }
                return next
              })
            }
          }
        }
      } catch (e) {
        console.warn('[useInstalledMods] 读取失败:', e)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    load()
    return () => { cancelled = true }
  }, [])

  return { installed, updates, modDetails, cloudInfo, loading }
}
