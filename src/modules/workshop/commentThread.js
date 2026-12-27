/**
 * 楼中楼是否还有未加载的回复。
 *
 * 已加载列表由「一楼预览 2 条 + 分页结果 + 跨页补回的祖先回复」合并而成，来源可能是不同时刻的
 * 响应：评论列表网络刷新后 reply_count 已变成最新值，而 replyState 里的分页/rs.hasMore 仍是上一次
 * 的旧值（或离线回退到了旧缓存）。只信 rs.hasMore 会把“加载更多”按钮藏掉，新回复就永远看不到，
 * 所以再用最新 reply_count 兜底比对一次去重后的已加载条数。
 *
 * @param {{ replyCount?: number, hasMore?: boolean, replies?: Array<{ id?: number|string }> }} p
 * @returns {boolean}
 */
export function threadHasMoreReplies({ replyCount, hasMore, replies }) {
  if (hasMore) return true
  const ids = new Set()
  for (const r of replies || []) {
    if (r && r.id != null) ids.add(Number(r.id))
  }
  return ids.size < (Number(replyCount) || 0)
}