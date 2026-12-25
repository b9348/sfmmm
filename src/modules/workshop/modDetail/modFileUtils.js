export { compareSemver } from '../../../utils/version'
import { compareSemver } from '../../../utils/version'

/**
 * 详情页版本行主按钮的状态（文案 key + 外观）。
 *
 * - 正在安装：安装中...（outline）
 * - 已安装（磁盘校验通过）或仍有 SQLite 安装记录，且记录版本落后于该文件版本：
 *   更新（primary）。磁盘文件被移动/删除/禁用时 `installed` 为空，但列表卡片
 *   仍显示可升级，此时不能退回「安装」；
 * - 已安装（磁盘校验通过）且不落后：已安装, 重新安装（outline）；
 * - 其余：安装（primary）。
 *
 * @param {object} args
 * @param {boolean} args.installing 当前行是否正在安装
 * @param {{installed_version?:string}|undefined} args.installed 磁盘校验通过的安装记录
 * @param {{installed_version?:string}|undefined} args.installRecord SQLite 原始安装记录
 * @param {string} args.version 该文件行发布的版本
 * @returns {{labelKey:string, appearance:'primary'|'outline'}}
 */
export function resolveInstallAction({ installing, installed, installRecord, version }) {
  if (installing) return { labelKey: 'workshop.installing', appearance: 'outline' }
  const recordedVersion = String(
    installed?.installed_version ?? installRecord?.installed_version ?? '',
  ).trim()
  if (recordedVersion && compareSemver(recordedVersion, version) < 0) {
    return { labelKey: 'workshop.update', appearance: 'primary' }
  }
  if (installed) return { labelKey: 'workshop.reinstall', appearance: 'outline' }
  return { labelKey: 'workshop.install', appearance: 'primary' }
}

/**
 * 保存 meta 时实际写库的翻译版本：以「这次真正发布出去的版本」为准。
 *
 * 发布补丁包有三种结果：
 * - 内容有变化：res.version 就是作者填写、并用于上传对象路径的新版本；
 * - 幂等（内容没变）/ 清单自愈：后端保持基线版本，不会按作者填的版本发布；
 * - 历史包条目未归一而触发的重新打包：同样落回基线版本。
 *
 * 后两种如果不覆盖，就会出现「界面提示版本保持 v1.1.0，写完库却变成表单里的
 * v2.0.0（甚至更低版本）」的静默降级。只覆盖本次成功发布过的语言，其余语言
 * 仍按作者输入写库。
 */
export function applyPublishedVersions(translations, publishedVersions) {
  const out = { ...translations }
  for (const [lang, version] of Object.entries(publishedVersions || {})) {
    if (version == null) continue
    const cur = out[lang]
    if (!cur) continue
    out[lang] = { ...cur, version }
  }
  return out
}

// manifest 是文件路径列表（JSON 字符串），用于安装记录与文件列表预览
function parseManifest(raw) {
  try {
    const list = JSON.parse(raw || '[]')
    return Array.isArray(list) ? list.filter(p => typeof p === 'string' && p) : []
  } catch {
    return []
  }
}

// 与 Rust 端 category_install_components 同一口径：条目在安装时相对哪个目录记录。
// composite 的条目本来就相对游戏根，返回空数组表示「无需剥前缀」。
function installRootComponents(category, modKey) {
  const key = String(modKey || '').trim()
  switch (category) {
    case 'dll':
      return ['BepInEx', 'plugins']
    case 'v1':
      return ['CustomMissions']
    case 'v2':
      if (!key || key.includes('/') || key.includes('\\') || key.includes('..')) return []
      return ['CustomMissions2', key]
    default:
      return []
  }
}

function eqComponent(a, b) {
  return a.toLowerCase() === b.toLowerCase()
}

function startsWithComponents(path, prefix) {
  return path.length >= prefix.length
    && prefix.every((seg, i) => eqComponent(seg, path[i]))
}

/**
 * 把 manifest 条目归一为「相对安装 target_dir」的键，和 Rust 端
 * normalize_entry_path 保持同一套规则（按路径段比较，不做字符串截断）：
 * 1. 反斜杠统一成 `/`，折叠空段与 `.`；
 * 2. 重复剥掉安装根前缀（`BepInEx/plugins/BepInEx/plugins/x` 这类叠加）；
 * 3. 安装根的上级/本身（`BepInEx/`、`BepInEx/plugins/`）归一为空并丢弃；
 * 4. 已经相对安装根的条目原样返回。
 */
function normalizeManifestEntryPath(raw, category, modKey) {
  const norm = String(raw || '').replace(/\\/g, '/')
  const isDir = norm.endsWith('/')
  const comps = norm.split('/').filter(seg => seg && seg !== '.')
  if (!comps.length) return ''
  const prefix = installRootComponents(category, modKey)
  if (!prefix.length) {
    const joined = comps.join('/')
    return isDir ? `${joined}/` : joined
  }
  while (startsWithComponents(comps, prefix)) {
    comps.splice(0, prefix.length)
    if (!comps.length) break
  }
  if (!comps.length) return ''
  if (isDir && comps.length < prefix.length && startsWithComponents(prefix, comps)) return ''
  const joined = comps.join('/')
  return isDir ? `${joined}/` : joined
}

/**
 * 「查看文件列表」用：归一后只保留「相对安装根」的文件条目（dll / v1 为安装
 * 目标目录，v2 为 CustomMissions2/<mod_key>，composite 为游戏根）。
 * 目录条目（末尾 `/`）只是压缩包结构，不参与文件匹配，也不在文件列表里重复展示。
 * dll 安装端会把条目平铺到 BepInEx/plugins 根目录（只取 basename），这里同样
 * 只保留文件名，保证列表里展示的就是实际落盘的文件名。
 */
export function normalizeManifestFiles(raw, category, modKey) {
  return parseManifest(raw)
    .map(p => normalizeManifestEntryPath(p, category, modKey))
    .filter(p => p && !p.endsWith('/'))
    .map(p => (category === 'dll' ? p.split('/').pop() : p))
}

/**
 * 打开目录时的高亮项：files 是相对 base 的文件列表，dirSegments 是即将打开的
 * 目录相对同一 base 的路径段（[] 表示 base 本身）。非 composite 的 base 是安装
 * 根（files 本来就相对安装根）；composite 的 base 是游戏根，收窄到首文件父目录
 * 时传入该父目录的路径段（如 ['BepInEx','plugins','CosplayShop']）。
 * Windows 资源管理器只显示打开目录的【直接子项】，深层文件在当前视图中不可见、
 * 无法高亮，故只取位于该目录下的第一段并去重——文件夹型 mod 高亮文件夹本身，
 * 平铺的单/多文件高亮文件名，保证高亮目标在视图中可见、可被选中。
 */
export function openDirHighlightItems(files, dirSegments = []) {
  const prefix = (dirSegments || []).map(seg => String(seg).toLowerCase())
  const seen = new Set()
  const items = []
  for (const f of files || []) {
    const segs = String(f || '').split(/[/\\]/).filter(Boolean)
    if (segs.length <= prefix.length) continue
    let inDir = true
    for (let i = 0; i < prefix.length; i += 1) {
      if (segs[i].toLowerCase() !== prefix[i]) {
        inDir = false
        break
      }
    }
    if (!inDir) continue
    const first = segs[prefix.length]
    if (first && !seen.has(first)) {
      seen.add(first)
      items.push(first)
    }
  }
  return items
}
