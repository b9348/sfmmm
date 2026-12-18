import { compareSemver } from './version'

/**
 * 本地模组卡片/更新弹窗用的版本徽章状态。
 * hasUpdate 应传「已过滤忽略项」的有效更新状态，避免用户忽略后仍显示升级箭头。
 *
 * @param {string} installedVersion 已安装版本
 * @param {string} latestVersion 云端最新版本
 * @param {boolean} [hasUpdate] 是否存在有效更新
 * @returns {{status:'latest'|'update'|'unknown', installed:string, latest?:string}|null}
 */
export function resolveLocalInstallState(installedVersion, latestVersion, hasUpdate = false) {
  const installed = String(installedVersion ?? '').trim()
  if (!installed) return null
  const latest = String(latestVersion ?? '').trim()
  if (hasUpdate && latest && compareSemver(installed, latest) < 0) {
    return { status: 'update', installed, latest }
  }
  if (latest && compareSemver(installed, latest) === 0) {
    return { status: 'latest', installed, latest }
  }
  return { status: 'unknown', installed }
}

/**
 * 把「本地安装/订阅记录」与「列表 DTO 里的版本」合成卡片徽章状态。
 *
 * 有文件时用 files[] 的逐语言文件最新版本；无文件 mod 用 translations[lang].version
 * 作为云端版本（订阅后靠它判断是否可更新）。本地 config.db 记录当前版本，
 * 因此卡片不需要任何云请求即可判断。
 *
 * @param {{mod_key?:string, files?:Array<{lang_code?:string, version?:string}>, translations?:Record<string,{version?:string}>}} mod
 *   列表页拿到的 mod DTO；mod_key 为空（老数据）时直接不显示
 * @param {{byLang?:Record<string, string>, defaultVersion?:string, subscriptionOnly?:boolean}|null} installed
 *   逐语言安装记录（installed_workshop_mod_files 为主，旧表按 lang_code 兜底）；
 *   defaultVersion 为旧数据里没有 lang_code 的 mod 级记录；subscriptionOnly 为无文件订阅
 * @param {string} [uiLang] 界面语言（zh/en/ja），多语言安装时用它选代表行
 * @returns {{status:'latest'|'update'|'unknown', installed:string, latest?:string, subscriptionOnly?:boolean}|null}
 *   未安装返回 null；unknown 表示云端没有同语言版本，无法判断是否最新
 */
export function resolveModInstallState(mod, installed, uiLang) {
  if (!mod?.mod_key || !installed) return null

  const versionsByLang = new Map()
  const files = Array.isArray(mod.files) ? mod.files : []
  if (files.length > 0) {
    for (const file of files) {
      if (!file?.lang_code) continue
      versionsByLang.set(String(file.lang_code), String(file.version ?? ''))
    }
  } else if (mod.translations && typeof mod.translations === 'object' && !Array.isArray(mod.translations)) {
    // 无文件 mod：订阅的是翻译版本号，作者改翻译版本即为发布更新
    for (const [langCode, tr] of Object.entries(mod.translations)) {
      const version = String(tr?.version ?? '').trim()
      if (langCode && version) versionsByLang.set(langCode, version)
    }
  }

  const byLang = installed.byLang || {}
  const entries = Object.entries(byLang).filter(([, version]) => version)
  const defaultVersion = installed.defaultVersion || ''
  if (entries.length === 0 && !defaultVersion) return null
  const subscriptionFlag = installed.subscriptionOnly ? { subscriptionOnly: true } : {}

  // 多语言安装：界面语言优先，其余按语言码排序保证结果稳定；
  // 旧数据（无 lang_code）只在没有逐语言记录时才当代表行。
  const candidates = entries.length > 0
    ? entries.map(([lang, version]) => ({ lang, version }))
    : [{ lang: '', version: defaultVersion }]
  const ui = (uiLang || '').split('-')[0]
  const rank = (item) => (item.lang === ui ? 0 : item.lang === '' ? 1 : 2)
  candidates.sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b)
    return a.lang < b.lang ? -1 : a.lang > b.lang ? 1 : 0
  })

  // 任意一条已装/已订阅语言落后云端就提示可升级：多语言包常只有一种在维护，
  // 只看界面语言会漏掉「英文包落后」这种真实情况。
  for (const item of candidates) {
    const latest = versionsByLang.get(item.lang)
    if (latest && compareSemver(item.version, latest) < 0) {
      return { status: 'update', installed: item.version, latest, ...subscriptionFlag }
    }
  }

  const primary = candidates[0]
  const primaryLatest = versionsByLang.get(primary.lang)
  // 同语言文件/版本缺失（下架/只装了别的语言）或列表 DTO 没有可比对版本：如实显示已装版本，
  // 不猜测「已是最新」。
  if (!primaryLatest) return { status: 'unknown', installed: primary.version, ...subscriptionFlag }
  return { status: 'latest', installed: primary.version, latest: primaryLatest, ...subscriptionFlag }
}
