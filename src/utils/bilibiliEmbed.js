/**
 * 详细说明里的 B 站视频：把「嵌入代码」或「视频直链」解析成可播放的播放器。
 *
 * 为什么要自己解析：正文渲染走 `htmlToReact`，其中 `iframe` 属于
 * HTML_SKIP_TAGS，直接粘进来的嵌入代码会被整段丢弃（作者看到的是空白）。
 * 这里只认 B 站播放器域，用固定模板重建 iframe，既不放开任意 iframe，
 * 也保证 `//player.bilibili.com/...` 这种协议相对写法能正常播放。
 *
 * 支持：
 * - `<iframe src="//player.bilibili.com/player.html?bvid=...">…</iframe>` 嵌入代码
 * - `https://www.bilibili.com/video/BV…`、`/video/av…`（可带 `?p=` `?t=`）
 * - `https://player.bilibili.com/player.html?bvid=…`
 * - 上面这些链接包在 Markdown 链接或富文本 `<a>` 里
 *
 * 不支持 `b23.tv` 短链：解析目标需要联网跟随跳转，渲染期做同步解析不可行，
 * 短链保持普通链接展示。
 */

const BV_PATTERN = /BV[0-9A-Za-z]{10}/
const BV_IN_PATH = /\/video\/(BV[0-9A-Za-z]{10})/
const AV_IN_PATH = /\/video\/av(\d+)/i

/** 允许播放的域名：B 站站内视频页与官方播放器 */
const ALLOWED_HOSTS = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com', 'player.bilibili.com'])

const PLAYER_BASE = 'https://player.bilibili.com/player.html'

/** 占位符用 Unicode 私用区包裹：正常正文不会出现，切分时不会与用户文本冲突 */
const TOKEN_START = '\uE000bili'
const TOKEN_END = '\uE001'
const TOKEN_RE = /\uE000bili(\d+)\uE001/g

const IF_BRACKET = /\[([^\]\n]*)\]\(\s*((?:https?:)?\/\/[^\s)]+?)\s*\)/gi
const ANCHOR_TAG = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
const BARE_URL = /(?:https?:)?\/\/(?:[\w-]+\.)*bilibili\.com\/(?:video\/|player\.html)[^\s"'<>()[\]，。；：！？、]*/gi

function normalizePage(value) {
  const n = Number.parseInt(value, 10)
  return Number.isFinite(n) && n > 0 ? n : 1
}

/** 起播时间：支持 `90`、`90s`、`1m30s`、`1h2m3s`（B 站分享链接两种写法都有） */
function parseStart(value) {
  const raw = String(value || '').trim()
  if (!raw) return 0
  if (/^\d+$/.test(raw)) {
    const seconds = Number.parseInt(raw, 10)
    return seconds > 0 ? seconds : 0
  }
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(raw)
  if (!m) return 0
  const total = Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)
  return total > 0 ? total : 0
}

/**
 * 从链接或嵌入代码的 src 解析出播放器参数。
 *
 * @param {string} input
 * @returns {{key:string,bvid:string,aid:string,page:number,start:number,src:string}|null}
 *   非 B 站视频链接返回 null
 */
export function parseBilibiliVideo(input) {
  const raw = String(input || '').trim().replace(/&amp;/g, '&')
  if (!raw) return null
  let url
  try {
    url = new URL(raw.startsWith('//') ? `https:${raw}` : raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase())) return null

  const query = url.searchParams
  const bvid = (query.get('bvid') || '').match(BV_PATTERN)?.[0]
    || url.pathname.match(BV_IN_PATH)?.[1]
    || ''
  const aidQuery = query.get('aid') || query.get('avid') || ''
  const aid = /^\d+$/.test(aidQuery)
    ? aidQuery
    : url.pathname.match(AV_IN_PATH)?.[1] || ''
  // 列表页、UP 主主页等挂着 /video/ 但没有视频号的一律不嵌入
  if (!bvid && !aid) return null

  const page = normalizePage(query.get('p') || query.get('page'))
  // `t` 是起播时间，缺省为 0；不能按页码口径归一
  const start = parseStart(query.get('t'))

  const params = new URLSearchParams()
  if (bvid) params.set('bvid', bvid)
  else params.set('aid', aid)
  params.set('page', String(page))
  params.set('autoplay', '0')
  params.set('high_quality', '1')
  params.set('danmaku', '0')
  if (start > 0) params.set('t', String(start))

  return {
    key: `${bvid || `av${aid}`}:${page}`,
    bvid,
    aid,
    page,
    start,
    src: `${PLAYER_BASE}?${params.toString()}`,
  }
}

/** 富文本锚文本转纯文本，用作播放器标题（仅取标题，不参与渲染） */
function plainText(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 把一段说明切成「文本 / 视频」片段，视频按出现位置保留，便于就地嵌入。
 *
 * @param {string} text Markdown 或富文本 HTML
 * @param {{allowBareUrls?:boolean}} [options]
 *   `allowBareUrls` 只对 Markdown 打开：富文本里裸链接可能落在属性中，
 *   提前切分会撕裂标签，因此富文本只处理嵌入代码与 `<a>` 链接。
 * @returns {Array<{type:'text',text:string}|{type:'video',video:object}>}
 */
export function splitBilibiliEmbeds(text, { allowBareUrls = true } = {}) {
  const source = String(text || '')
  if (!source) return []

  const videos = []
  const stash = (video, title = '') => {
    videos.push({ ...video, title })
    return `${TOKEN_START}${videos.length - 1}${TOKEN_END}`
  }

  let work = source

  // ① 嵌入代码：成对标签整段替换；src 不是 B 站播放器时原样保留
  work = work.replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, (block) => {
    const src = block.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1] || ''
    const video = parseBilibiliVideo(src)
    return video ? stash(video) : block
  })
  // 未闭合 / 自闭合写法
  work = work.replace(/<iframe\b[^>]*\/?>(?![\s\S]*?<\/iframe>)/gi, (tag) => {
    const src = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1] || ''
    const video = parseBilibiliVideo(src)
    return video ? stash(video) : tag
  })

  // ② 富文本锚链接：链接文字当标题（B 站链接常写成「攻略视频」）
  work = work.replace(ANCHOR_TAG, (whole, href, inner) => {
    const video = parseBilibiliVideo(href)
    return video ? stash(video, plainText(inner)) : whole
  })

  // ③ Markdown 链接：整段替换，避免留下空链接
  work = work.replace(IF_BRACKET, (whole, label, url, offset, all) => {
    // `![alt](…)` 是图片语法，整段留给 Markdown 渲染，别只吞掉方括号部分
    if (all[offset - 1] === '!') return whole
    const video = parseBilibiliVideo(url)
    return video ? stash(video, String(label || '').trim()) : whole
  })

  // ④ 自动链接 `<https://…>`：连同尖括号一起替换，否则会留下孤立的 <>
  if (allowBareUrls) {
    work = work.replace(/<((?:https?:)?\/\/[^\s<>]+)>/g, (whole, url) => {
      const video = parseBilibiliVideo(url)
      return video ? stash(video) : whole
    })
  }

  // ⑤ 裸链接：只处理 Markdown，富文本的裸链接可能位于属性中
  if (allowBareUrls) {
    work = work.replace(BARE_URL, (matched, offset, all) => {
      // `![alt](url)` 的图片目标：留给 Markdown 渲染，避免拆碎图片语法
      if (all.slice(Math.max(0, offset - 2), offset) === '](') return matched
      const trimmed = matched.replace(/[.,;:!?]+$/, '')
      const video = parseBilibiliVideo(trimmed)
      if (!video) return matched
      return stash(video) + matched.slice(trimmed.length)
    })
  }

  const segments = []
  const pushText = (chunk) => {
    const value = String(chunk || '')
    if (!value.trim()) return
    segments.push({ type: 'text', text: value })
  }
  let cursor = 0
  TOKEN_RE.lastIndex = 0
  let match
  while ((match = TOKEN_RE.exec(work)) !== null) {
    pushText(work.slice(cursor, match.index))
    const video = videos[Number(match[1])]
    if (video) segments.push({ type: 'video', video })
    cursor = match.index + match[0].length
  }
  pushText(work.slice(cursor))
  return segments
}