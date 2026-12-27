import { describe, expect, it } from 'vitest'
import { threadHasMoreReplies } from './commentThread'

describe('threadHasMoreReplies', () => {
  it('hasMore 为真时始终可继续加载', () => {
    expect(threadHasMoreReplies({ replyCount: 3, hasMore: true, replies: [] })).toBe(true)
  })

  it('旧 hasMore 为假但已加载去重条数少于最新 reply_count 时仍可加载', () => {
    // 典型场景：缓存里的旧分页 total=10 算出 hasMore=false，网络刷新后 reply_count=11
    const replies = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }, { id: 6 }, { id: 7 }, { id: 8 }, { id: 9 }, { id: 10 }]
    expect(threadHasMoreReplies({ replyCount: 11, hasMore: false, replies })).toBe(true)
  })

  it('预览、分页、祖先回复重复时不重复计数', () => {
    const replies = [{ id: 1 }, { id: 2 }, { id: 2 }, { id: 3 }, { id: '3' }]
    expect(threadHasMoreReplies({ replyCount: 3, hasMore: false, replies })).toBe(false)
    expect(threadHasMoreReplies({ replyCount: 4, hasMore: false, replies })).toBe(true)
  })

  it('缺失 replyCount 或 replies 时安全返回', () => {
    expect(threadHasMoreReplies({})).toBe(false)
    expect(threadHasMoreReplies({ hasMore: false, replies: null, replyCount: 0 })).toBe(false)
  })
})