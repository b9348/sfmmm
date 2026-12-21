/**
 * 图片自然尺寸缓存（src → 宽高）。
 *
 * 正文图片在加载前拿不到真实比例，`ImageWithLoading` 只能用 120px 最小高度兜底，
 * 图片加载后会突然长高，既有版面的占位跳变，也会把「跳转到指定楼层」的落点顶偏。
 * 这里把加载过的图片自然尺寸记下来（内存 + localStorage），下次渲染同一张图时
 * 直接把 width/height 属性挂到 <img> 上，让浏览器在下载完成前就按真实比例预占位。
 */

const STORAGE_KEY = 'sfmmm_image_size_cache_v1'
const MAX_ENTRIES = 400
const PERSIST_DELAY_MS = 500

let cache = null
let persistTimer = null

function ensureCache() {
  if (cache) return cache
  cache = new Map()
  try {
    if (typeof localStorage === 'undefined') return cache
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return cache
    const rows = JSON.parse(raw)
    if (!Array.isArray(rows)) return cache
    for (const row of rows) {
      if (!Array.isArray(row)) continue
      const [src, w, h] = row
      if (typeof src === 'string' && src && w > 0 && h > 0) {
        cache.set(src, { w: Math.round(w), h: Math.round(h) })
      }
    }
  } catch {
    // localStorage 不可用或缓存数据损坏：按空缓存继续，不影响图片加载
  }
  return cache
}

function schedulePersist() {
  if (persistTimer != null) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    try {
      if (typeof localStorage === 'undefined' || !cache) return
      const rows = Array.from(cache.entries()).map(([src, { w, h }]) => [src, w, h])
      localStorage.setItem(STORAGE_KEY, JSON.stringify(rows))
    } catch {
      // 存储配额不足或隐私模式下写入失败：内存缓存仍然有效
    }
  }, PERSIST_DELAY_MS)
}

/**
 * 读取已记录的图片自然尺寸；没有记录或参数非法时返回 null。
 * @param {string} src
 * @returns {{ w: number, h: number } | null}
 */
export function getImageSize(src) {
  if (!src) return null
  return ensureCache().get(src) || null
}

/**
 * 记录图片自然尺寸（仅在 onLoad 或检测到已完成加载时调用）。
 * @param {string} src
 * @param {number} width
 * @param {number} height
 */
export function rememberImageSize(src, width, height) {
  if (!src || !(width > 0) || !(height > 0)) return
  const map = ensureCache()
  const size = { w: Math.round(width), h: Math.round(height) }
  if (map.has(src)) map.delete(src)
  map.set(src, size)
  // Map 按插入顺序淘汰最久未更新的条目，避免 localStorage 无限增长
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  schedulePersist()
}

/** 仅测试用：重置模块内缓存与待写入定时器 */
export function resetImageSizeCacheForTest() {
  if (persistTimer != null) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  cache = null
}