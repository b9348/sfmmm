import { useState, useEffect, useCallback, useRef } from 'react'
import { listen } from '@tauri-apps/api/event'
import { getDb } from '../services/dbHelper'
import { subscribeModInstallChanged } from '../services/modInstallEvents'
import { bestEffort } from '../services/appError'

/**
 * 读取本地已安装模组的版本号（按 mod_key 聚合），供列表卡片显示安装状态。
 *
 * 与 useInstalledMods 的区别：这里只读两张安装记录表，不发 db_check_updates
 * 云请求、不改写 file_hash——列表页每次挂载都要用，不能背网络请求与写库副作用。
 *
 * @param {{active?:boolean}} [options] active=false 时暂停读取（页签不可见），
 *   切回可见会重读：工坊各页签常驻挂载，从本地模组页装完再切回云页不会重新挂载
 * @returns {{installedByKey: Map<string, {byLang: Record<string,string>, defaultVersion: string}>}}
 */
export function useInstalledVersions({ active = true } = {}) {
  const [installedByKey, setInstalledByKey] = useState(() => new Map())
  const seqRef = useRef(0)

  const reload = useCallback(async () => {
    // 安装完成事件可能连续触发：只让最后一次查询的结果生效
    const seq = ++seqRef.current
    // 读取失败（无库/无权限）不弹错：卡片只是不显示徽章，列表照常可用
    await bestEffort(async () => {
      const db = await getDb()
      const byKey = new Map()
      const ensure = (modKey) => {
        let rec = byKey.get(modKey)
        if (!rec) {
          rec = { byLang: {}, defaultVersion: '' }
          byKey.set(modKey, rec)
        }
        return rec
      }

      // 无文件订阅记录优先：只认主表里的订阅语言/版本，忽略可能残留的逐语言安装行
      const modRows = await bestEffort(
        db.select('SELECT mod_key, lang_code, installed_version, subscription_only FROM installed_workshop_mods'),
        '读取旧安装表',
      )
      const subscribedKeys = new Set()
      for (const row of modRows || []) {
        const key = String(row.mod_key || '')
        const version = String(row.installed_version || '')
        if (!key || !version) continue
        if (Number(row.subscription_only) === 1) {
          subscribedKeys.add(key)
          const lang = String(row.lang_code || '')
          const rec = ensure(key)
          rec.subscriptionOnly = true
          if (lang) rec.byLang[lang] = version
          else rec.defaultVersion = version
        }
      }

      // 逐语言表是文件安装的主数据源：同一 mod 多语言安装各有独立版本；
      // 已被无文件订阅覆盖的 mod 跳过，避免旧文件记录盖住订阅版本。
      const langRows = await bestEffort(
        db.select('SELECT mod_key, lang_code, installed_version FROM installed_workshop_mod_files'),
        '读取 installed_workshop_mod_files',
      )
      for (const row of langRows || []) {
        // 不做 trim：mod_key 必须与列表 DTO 逐字节一致才能对上，安装/退订也是按原值写库
        const key = String(row.mod_key || '')
        const version = String(row.installed_version || '')
        if (!key || !version || subscribedKeys.has(key)) continue
        const lang = String(row.lang_code || '')
        const rec = ensure(key)
        if (lang) {
          if (!rec.byLang[lang]) rec.byLang[lang] = version
        } else if (!rec.defaultVersion) {
          // 老数据的逐语言行也可能没有 lang_code：当作「任意语言」的默认版本
          rec.defaultVersion = version
        }
      }

      // 旧表兜底：只在逐语言表没有该 mod 的记录时使用，避免覆盖更精确的版本
      for (const row of modRows || []) {
        // 不做 trim：mod_key 必须与列表 DTO 逐字节一致才能对上，安装/退订也是按原值写库
        const key = String(row.mod_key || '')
        const version = String(row.installed_version || '')
        if (!key || !version || subscribedKeys.has(key)) continue
        const existing = byKey.get(key)
        if (existing && Object.keys(existing.byLang).length > 0) continue
        const rec = ensure(key)
        const lang = String(row.lang_code || '')
        // 订阅行已在上面处理；这里只兜底普通文件安装的旧表记录。
        if (lang) {
          if (!rec.byLang[lang]) rec.byLang[lang] = version
        } else if (!rec.defaultVersion) {
          rec.defaultVersion = version
        }
      }

      // 迟到的旧查询结果不能盖住新结果
      if (seq === seqRef.current) setInstalledByKey(byKey)
    }, '查询安装记录')
  }, [])

  useEffect(() => {
    if (!active) return () => {}
    reload()
    const unsubscribe = subscribeModInstallChanged(() => { reload() })
    // 窗口重新获得焦点时兜底重读（跨窗口操作、系统安装等事件覆盖不到的场景）
    const onFocus = () => { reload() }
    window.addEventListener('focus', onFocus)

    // 后台安装任务完成也刷新：任务可能由「订阅记录」「本地模组」页发起，
    // Rust 侧在写回 installed_workshop_mods 之后才发 done，读到的一定是新记录。
    let cancelled = false
    let unlistenInstall = null
    listen('subscription-progress', (event) => {
      if (event?.payload?.status === 'done') reload()
    })
      .then((fn) => {
        if (cancelled) fn()
        else unlistenInstall = fn
      })
      .catch(() => {})

    return () => {
      cancelled = true
      unsubscribe()
      window.removeEventListener('focus', onFocus)
      unlistenInstall?.()
    }
  }, [active, reload])

  return { installedByKey }
}
