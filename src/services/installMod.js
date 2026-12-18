import { exists, remove } from '@tauri-apps/plugin-fs'
import { invoke } from '@tauri-apps/api/core'
import { getGamePath, getDb } from './dbHelper'
import { blockInvalidPath, isSafeModKey, isSafeRelativePath } from './pathCheck'
import { emitModInstallChanged } from './modInstallEvents'
import { isValidVersion } from '../utils/version'

/**
 * 订阅下载（改造为后端执行）：创建后台任务并立即返回 taskId。
 *
 * 改造前：下载/解压/哈希/写库全在前端完成，离开页面即中断（经典 Web 跨端问题）。
 * 改造后：全链路迁至 Rust 后台任务（db/subscribe.rs），与前端组件生命周期解耦，
 *         进度通过全局事件 "subscription-progress" 广播，订阅记录页 listen 即可刷新。
 *
 * @param {object} params - 兼容旧签名的参数集
 * @param {string} [params.displayName] - 冗余存的工坊卡片显示名（订阅记录页离线展示用）
 * @param {string} [params.description] - 冗余存的简介
 * @param {object} [params.translations] - {zh:{name,…},…} 工坊翻译表，原样 JSON.stringify 存表
 * @param {boolean} [params.force] - 用户手动点"重新安装"：跳过后端去重强制重下重装。
 *   用于兜底"文件被误删/被改坏但磁盘探测察觉不到"的场景——后端只校验文件是否存在，
 *   发现不了内容损坏，故需用户显式表达意图。
 * @param {string[]} [params.approvedOverwrite] - 预检弹窗里已批准覆盖的路径（相对游戏根）。
 *   后端落盘前会按真实解压清单再扫一次，已批准的不重复询问；缺省表示预检没拿到明细。
 * @returns {Promise<{ taskId: number, manifest: string|null, deduplicated: boolean }|null>}
 *   deduplicated=true 表示后端命中去重、未新建任务（不会再有 subscription-progress
 *   事件），调用方必须据此避免写"等待中"占位，否则按钮会永久禁用。
 *   返回 null 表示游戏路径含中文等非 ASCII 字符、已弹窗提示且未发起任何任务。
 */
export async function installMod({ modKey, category, fileUrl, version, fileHash, langCode, manifest, displayName, description, translations, force, approvedOverwrite }) {
  // BepInEx 无法在中文路径下注入：安装前先拦下并弹 Windows 警告框，直接结束。
  // 所有安装入口（工坊详情页、模组更新）都走本函数，故在此统一检测。
  if (await blockInvalidPath(await getGamePath())) return null
  const result = await invoke('db_subscribe_mod', {
    mod_key: modKey,
    mod_id: null,
    category,
    lang_code: langCode || '',
    version: version || '',
    file_url: fileUrl,
    file_hash: fileHash || '',
    retry_of: null,
    display_name: displayName || '',
    description: description || '',
    translations: translations ? JSON.stringify(translations) : '',
    force: !!force,
    // 预检弹窗里用户已批准覆盖的路径：后端落盘前二次扫描时，这些不再重复询问，
    // 只有预检没涵盖的冲突（缺云端清单 / 嵌套 zip / 预检后磁盘变化）才二次弹窗。
    approved_overwrite: approvedOverwrite?.length ? JSON.stringify(approvedOverwrite) : null,
  })
  // deduplicated 必须透传：后端命中去重时不会 spawn 任务，也就不会广播任何
  // subscription-progress 事件；调用方若不知情就会写下一个永不被兑现的"等待中"占位。
  // manifest 参数保留兼容旧调用签名，后端会从解压结果自行生成。
  return { taskId: result.taskId, manifest, deduplicated: !!result.deduplicated }
}

/**
 * 下载前预检：用新版本 manifest 与本地文件系统 / 本地安装记录比对。
 *
 * - conflicts：将被覆盖的文件。来自其他 mod / 非 mod 文件必提示；本 mod 自身的
 *   旧文件只有内容确实变了（云端逐文件指纹 ≠ 本地 SHA-256）才提示，内容一致视为幂等
 * - staleFiles：本次语言的旧 manifest 有、新 manifest 没有、磁盘上仍存在的文件，
 *   即作者已在新版本移除但客户端不会自动清理的残留（仅提示，不提供自动删除）
 *
 * 必须在调用 installMod 之前执行：此时尚未下载，预检零流量。
 * manifest 为云端 `mod_files.manifest`（作者上传时生成，目录条目以 "/" 结尾）。
 *
 * @returns {Promise<{checked:boolean, totalFiles:number, conflictCount:number,
 *   conflicts:Array<{path:string,owner:string,ownerName:string,
 *     kind:'other_mod'|'self_update'|'user_file'}>,
 *   hasNestedZip:boolean, staleCount:number,
 *   staleFiles:string[], staleUnknown:boolean, invalidPaths:string[]}>}
 */
export async function checkModOverwrite({ modKey, category, manifest, langCode }) {
  // 预检只用于提示：给整个调用一个短时限兜底（后端已把磁盘扫描挪到 blocking
  // 线程、云端指纹查询限时 3s）。超时抛错，调用方按"放行"继续安装，
  // 不能让预检把安装启动拖到前端超时。
  let timer = null
  try {
    return await Promise.race([
      invoke('db_check_mod_overwrite', {
        mod_key: modKey,
        category: category || '',
        manifest: manifest || '',
        lang_code: langCode || '',
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('OVERWRITE_CHECK_TIMEOUT')), 8000)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * 仅下载不安装：把 mod 压缩包原样存到 `<游戏根目录>\sfmmmDownloads\`。
 *
 * 与 installMod 分开的原因：安装链路要解压到 BepInEx/CustomMisions* 并写
 * installed_workshop_mods；这里只落盘原始 zip，不碰任何安装记录，用户自行取用。
 * 后端同样独立在 db/archive.rs，与订阅安装任务不共享状态。
 *
 * 进度不再由调用方维护：后端广播 archive-download-progress，App 级全局下载中心
 * 统一消费，任何页面（含离开后重新进入的详情页）都能显示同一份进度。
 *
 * @returns {Promise<{status: string, taskId?: number, path: string, dir: string}>}
 *   - "started"     → 已入队，下载在后台跑，用 archive-download-progress 事件看进度；
 *   - "downloading" → 同一文件正在下载，复用了后端既有任务（不会再有新任务事件）；
 *   - "exists"      → 目标文件已存在，后端未重复下载。
 */
export async function downloadModArchive({ modKey, langCode, version, fileUrl, fileName, displayName }) {
  return await invoke('db_download_mod_archive', {
    mod_key: modKey,
    lang_code: langCode || '',
    version: version || '',
    file_url: fileUrl,
    file_name: fileName || '',
    // 悬浮下载条与「离开页面后恢复进度」展示用：后端把它存进任务快照，
    // 恢复查询拿到的是同一份显示名。缺省时前端回退到 mod_key。
    display_name: displayName || '',
  })
}

/**
 * 卸载时不允许清理的游戏 / 程序自有顶层目录（相对游戏根，按小写比较）。
 *
 * composite 的安装根是游戏根，卸载只按 manifest 回收空目录：mod 独占的一级
 * 目录（例如 "oo/" 这种整个包只往一个顶层文件夹里放内容）必须能被回收，
 * 否则退订后会在游戏根留下空文件夹；上面这些目录即使被清空也不能删。
 */
const PROTECTED_TOP_LEVEL_DIRS = new Set([
  'bepinex',
  'custommissions',
  'custommissions2',
  'secretflashermanaka_data',
  'sfmmmdownloads',
  'dotnet',
])

/**
 * 解析安装记录 manifest，并过滤掉非法路径（盘符/含冒号/`..`），同时把前导 `/`
 * 与反斜杠规范化，返回可直接拼接的相对路径。卸载会按这些条目拼本地路径并删除，
 * 历史 manifest 若带非法写法必须跳过，否则可能删到游戏目录之外；跳过的具体路径
 * 打到控制台便于排查。
 */
function safeManifestList(manifest) {
  let parsed
  try {
    parsed = manifest ? JSON.parse(manifest) : []
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out = []
  for (const p of parsed) {
    if (!isSafeRelativePath(p)) {
      console.warn(`[uninstallMod] 跳过非法清单路径: ${p}`)
      continue
    }
    const norm = p.replace(/\\/g, '/').replace(/^\/+/, '')
    if (norm) out.push(norm)
  }
  return out
}

/**
 * 合并多份安装清单（同 mod 的不同语言 / 历史版本），按规范化后的路径去重。
 * 退订删的是整个 mod，因此每个落盘过的路径都要清一遍，不能只看最后一次安装。
 */
function mergeManifestLists(manifests) {
  const out = new Set()
  for (const manifest of manifests) {
    for (const p of safeManifestList(manifest)) {
      out.add(p)
    }
  }
  return [...out]
}

/**
 * 无文件 mod 订阅：仅记录所选语言的版本号，供更新检测使用，不下载/解压任何文件。
 * 同一 mod 只保留一条订阅记录（与更新中心「一个模组一条检查项」一致），
 * 重新订阅会覆盖之前的订阅语言与版本；真实文件安装写回时会把标记重置为 0。
 */
export async function subscribeFilelessMod({ modKey, category, langCode, version }) {
  if (!modKey) throw new Error('缺少模组标识')
  const normalizedVersion = String(version ?? '').trim()
  if (!normalizedVersion) throw new Error('VERSION_INVALID')
  const db = await getDb()
  await db.execute(
    `INSERT INTO installed_workshop_mods
       (mod_key, category, installed_version, file_hash, lang_code, manifest, file_hashes, subscription_only)
     VALUES ($1, $2, $3, '', $4, '', '', 1)
     ON CONFLICT(mod_key) DO UPDATE SET
       category = excluded.category,
       installed_version = excluded.installed_version,
       file_hash = '',
       lang_code = excluded.lang_code,
       manifest = '',
       file_hashes = '',
       subscription_only = 1`,
    [modKey, category || '', normalizedVersion, langCode || ''],
  )
  emitModInstallChanged(modKey)
}

/**
 * 手动设置已订阅无文件 mod 的本地版本号（用户从网盘等渠道自行更新后调用）。
 * 写入后版本一致，更新中心的可更新角标/提示随之消除。
 */
export async function setSubscribedVersion(modKey, version) {
  if (!modKey) throw new Error('缺少模组标识')
  const normalizedVersion = String(version ?? '').trim()
  if (!isValidVersion(normalizedVersion)) throw new Error('VERSION_INVALID')
  const db = await getDb()
  const result = await db.execute(
    'UPDATE installed_workshop_mods SET installed_version = $1 WHERE mod_key = $2 AND subscription_only = 1',
    [normalizedVersion, modKey],
  )
  if (!result?.rowsAffected) throw new Error('未找到订阅记录')
  emitModInstallChanged(modKey)
}

async function removeInstalledFiles({ modKey, db, category, manifest }) {
  const gamePath = await getGamePath()
  if (!gamePath) {
    throw new Error('未配置游戏路径')
  }

  // 同一 mod 的多语言是各自独立安装的（installed_workshop_mod_files 按
  // mod_key+lang_code 存 manifest），而 mod 级行只保留最后一次安装的语言。
  // 退订删的是整个 mod，必须按所有语言清单的并集清理，否则其它语言独有的
  // 文件会留在游戏目录里。
  const langRows = await db.select(
    'SELECT manifest FROM installed_workshop_mod_files WHERE mod_key = $1',
    [modKey]
  )
  const fileList = mergeManifestLists([manifest, ...langRows.map((r) => r.manifest)])
  const base = gamePath.replace(/\/+$/, '')
  const pluginsDir = `${base}\\BepInEx\\plugins`
  // mod_key 由发布端自由填写（服务端只限长度），下面所有按 key 拼路径的递归删除
  // 共用这一道校验：`.` / `..` / 空这类写法会让删除落到别的目录。
  const modKeySafe = isSafeModKey(modKey)

  if (category === 'dll') {
    // DLL: 按 manifest 逐个删除散落在 plugins 目录的文件
    const dirsToCheck = new Set()
    for (const filePath of fileList) {
      const fullPath = `${pluginsDir}\\${filePath}`
      try {
        if (await exists(fullPath)) {
          await remove(fullPath)
        }
        // 收集父目录用于后续清理
        const parts = filePath.split('/')
        if (parts.length > 1) {
          dirsToCheck.add(`${pluginsDir}\\${parts.slice(0, -1).join('\\')}`)
        }
      } catch (e) {
        console.warn(`[uninstallMod] 删除文件失败: ${fullPath}`, e)
      }
    }
    // 尝试清理空目录（从深到浅）
    const sortedDirs = [...dirsToCheck].sort((a, b) => b.length - a.length)
    for (const dir of sortedDirs) {
      try {
        if (await exists(dir)) {
          await remove(dir)
        }
      } catch {
        // 目录非空则忽略
      }
    }
  } else if (category === 'v1') {
    // v1: 按 manifest 中的相对路径逐个删除文件，并清理空目录。
    // 安装记录含目录条目（末尾 /），只收集父目录无法清掉多级空目录链，
    // 这里对每个条目收集「自身 + 所有祖先目录」（不越过 CustomMissions 根）。
    const dirsToCheck = new Set()
    for (const filePath of fileList) {
      const isDir = filePath.endsWith('/')
      const normalizedPath = filePath.replace(/\//g, '\\').replace(/\\+$/, '')
      const fullPath = `${base}\\CustomMissions\\${normalizedPath}`
      try {
        if (!isDir && await exists(fullPath)) {
          await remove(fullPath)
        }
        const parts = normalizedPath.split('\\').filter(Boolean)
        for (let i = parts.length; i > 0; i -= 1) {
          dirsToCheck.add(`${base}\\CustomMissions\\${parts.slice(0, i).join('\\')}`)
        }
      } catch (e) {
        console.warn(`[uninstallMod] 删除文件失败: ${fullPath}`, e)
      }
    }
    const sortedDirs = [...dirsToCheck].sort((a, b) => b.length - a.length)
    for (const dir of sortedDirs) {
      try {
        if (await exists(dir)) {
          await remove(dir)
        }
      } catch {
        // 目录非空则忽略
      }
    }
    // 兼容旧逻辑：尝试删除以 modKey 命名的旧目录。
    // mod_key 由发布端自由填写（服务端只限长度），`.` / `..` / 空这类值会让
    // 下面的递归删除退化成整个 CustomMissions（甚至更上层），拼路径前先拦截。
    if (modKeySafe) {
      try {
        const oldDir = `${base}\\CustomMissions\\${modKey}`
        if (await exists(oldDir)) {
          await remove(oldDir, { recursive: true })
        }
      } catch (e) {
        console.warn(`[uninstallMod] 删除旧目录失败: ${base}\\CustomMissions\\${modKey}`, e)
      }
    } else {
      console.warn(`[uninstallMod] mod_key 不合法，跳过旧目录清理: ${modKey}`)
    }
  } else if (category === 'composite') {
    // composite：manifest 内是相对游戏根目录的全路径
    // （例如 "BepInEx/plugins/CosplayShop/xxx.dll"），逐个删除并清理空目录。
    // 安装记录含目录条目（末尾 /）；这里对每个条目收集「目录条目自身」或
    // 「文件条目的父目录」，一路收到游戏根下的一级目录——mod 独占的一级目录
    // 也必须回收（如 "oo/"），否则整个包都装在某个顶层文件夹里的 mod 退订后
    // 会留下空文件夹。BepInEx 这类公共目录由 PROTECTED_TOP_LEVEL_DIRS 兜住。
    const dirsToCheck = new Set()
    for (const filePath of fileList) {
      const isDir = filePath.endsWith('/')
      const normalizedPath = filePath.replace(/\//g, '\\').replace(/\\+$/, '')
      const fullPath = `${base}\\${normalizedPath}`
      try {
        if (!isDir && await exists(fullPath)) {
          await remove(fullPath)
        }
        const parts = normalizedPath.split('\\').filter(Boolean)
        // 目录条目从自身开始收集；文件条目从父目录开始收集（不含文件自身）
        const start = isDir ? parts.length : parts.length - 1
        for (let i = start; i >= 1; i -= 1) {
          const rel = parts.slice(0, i).join('\\')
          // 一级目录再筛一遍公共目录；二级及以下按原逻辑照常清理
          if (i === 1 && PROTECTED_TOP_LEVEL_DIRS.has(rel.toLowerCase())) continue
          dirsToCheck.add(`${base}\\${rel}`)
        }
      } catch (e) {
        console.warn(`[uninstallMod] 删除文件失败: ${fullPath}`, e)
      }
    }
    // 按层级从深到浅清理：remove 不带 recursive，目录非空会失败并保留
    const sortedDirs = [...dirsToCheck].sort(
      (a, b) => b.split('\\').length - a.split('\\').length
    )
    for (const dir of sortedDirs) {
      try {
        if (await exists(dir)) {
          await remove(dir)
        }
      } catch {
        // 目录非空则忽略
      }
    }
    // 兼容旧版（修复前多套一层 modKey 的残留）。同 v1：mod_key 不可信，
    // 不合法时跳过这条递归删除，避免把 plugins 目录整体删掉。
    if (modKeySafe) {
      try {
        const oldDir = `${pluginsDir}\\${modKey}`
        if (await exists(oldDir)) {
          await remove(oldDir, { recursive: true })
        }
      } catch (e) {
        console.warn(`[uninstallMod] 删除旧目录失败: ${pluginsDir}\\${modKey}`, e)
      }
    } else {
      console.warn(`[uninstallMod] mod_key 不合法，跳过旧目录清理: ${modKey}`)
    }
  } else {
    // v2: 删除整个 modKey 目录。
    // mod_key 不可信（发布端只限长度）：为空或 `.` 时这里的路径会指向
    // CustomMissions2 根目录，递归删除会把所有 mod 一起删掉，必须先拦截。
    if (modKeySafe) {
      const targetDir = `${base}\\CustomMissions2\\${modKey}`
      try {
        if (await exists(targetDir)) {
          await remove(targetDir, { recursive: true })
        }
      } catch (e) {
        console.warn(`[uninstallMod] 删除目录失败: ${targetDir}`, e)
      }
    } else {
      console.warn(`[uninstallMod] mod_key 不合法，跳过 mod 目录清理: ${modKey}`)
    }
  }
}

export async function uninstallMod({ modKey }) {
  const db = await getDb()
  const rows = await db.select(
    'SELECT category, manifest, subscription_only FROM installed_workshop_mods WHERE mod_key = $1',
    [modKey],
  )
  if (rows.length === 0) {
    throw new Error('未找到安装记录')
  }
  const { category, manifest } = rows[0]
  // 无文件订阅没有落盘文件，不需要游戏路径，也不能走按 mod_key 递归清理旧目录的
  // 安装清理分支；只删本地订阅/安装记录即可。
  if (Number(rows[0].subscription_only) !== 1) {
    await removeInstalledFiles({ modKey, db, category, manifest })
  }

  // 删除 SQLite 安装记录
  await db.execute('DELETE FROM installed_workshop_mods WHERE mod_key = $1', [modKey])
  await db.execute('DELETE FROM installed_workshop_mod_files WHERE mod_key = $1', [modKey])
  // 删除落库后广播：列表卡片靠这个事件把已安装徽章摘掉（页签常驻，不会重挂载）
  emitModInstallChanged(modKey)
  // 注意：不置 subscription_tasks 为 cancelled——退订不改任务流表。
  // 重订时 db_subscribe_mod 的去重查询会校验 installed_workshop_mods 是否还在，
  // 不在则视为 done 失效允许新建重下重装；在则直接返回不重下。
  // 这样避免退订→置 cancelled→重订新建→又退订又置 cancelled 累积多条 cancelled 行。
}
