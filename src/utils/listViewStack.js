/**
 * 列表页内部的浏览历史（翻页 / 搜索 / 筛选 / 排序）。
 *
 * 列表页的状态变化不改 hash，页面级 navHistory 记不到；这里单独维护一份
 * 「列表视图快照」栈：只有鼠标侧键在页面栈上走不动时，才用它在之前浏览过的
 * 列表页之间后退 / 前进。
 */

function serialize(view) {
  if (!view) return ''
  return JSON.stringify(
    Object.keys(view)
      .sort()
      .map((k) => [k, view[k]])
  )
}

/**
 * @param {{max?: number}} options max 为保留的最大列表视图数，超出丢弃最旧记录
 */
export function createListViewStack({ max = 50 } = {}) {
  let entries = []
  let cursor = -1

  return {
    /**
     * 用户把列表切到 next 时调用。
     * @param {object} current 切换前实际生效的列表视图（用来在首次切换时补一条基线）
     * @param {object} next 切换后的列表视图
     */
    record(current, next) {
      if (!next) return false
      const nextKey = serialize(next)
      if (current && serialize(current) === nextKey) return false
      if (cursor < 0) {
        if (!current) return false
        entries = [current]
        cursor = 0
      } else if (cursor < entries.length - 1) {
        // 在历史中间产生了新分支：丢弃原来的前进记录
        entries = entries.slice(0, cursor + 1)
      }
      if (serialize(entries[cursor]) === nextKey) return false
      entries.push(next)
      if (entries.length > max) entries = entries.slice(entries.length - max)
      cursor = entries.length - 1
      return true
    },
    canGoBack() {
      return cursor > 0
    },
    canGoForward() {
      return cursor >= 0 && cursor < entries.length - 1
    },
    /** 离开当前列表（如打开详情）时丢弃前进分支：之后的前进应交给页面栈 */
    truncateForward() {
      if (cursor >= 0 && cursor < entries.length - 1) {
        entries = entries.slice(0, cursor + 1)
      }
    },
    back() {
      if (cursor <= 0) return null
      cursor -= 1
      return entries[cursor]
    },
    forward() {
      if (cursor < 0 || cursor >= entries.length - 1) return null
      cursor += 1
      return entries[cursor]
    },
  }
}