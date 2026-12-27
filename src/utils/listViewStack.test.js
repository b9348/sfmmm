import { describe, expect, it } from 'vitest'
import { createListViewStack } from './listViewStack'

const view = (page, extra = {}) => ({ page, search: '', sortBy: 'created_at', ...extra })

describe('createListViewStack', () => {
  it('首次翻页把翻页前的视图补为基线，可后退/前进', () => {
    const stack = createListViewStack()
    const p1 = view(1)
    const p2 = view(2)

    expect(stack.canGoBack()).toBe(false)
    expect(stack.record(p1, p2)).toBe(true)
    expect(stack.canGoBack()).toBe(true)
    expect(stack.canGoForward()).toBe(false)

    expect(stack.back()).toEqual(p1)
    expect(stack.canGoBack()).toBe(false)
    expect(stack.canGoForward()).toBe(true)

    expect(stack.forward()).toEqual(p2)
    expect(stack.canGoForward()).toBe(false)
    expect(stack.forward()).toBe(null)
  })

  it('后退后切到新状态会丢弃原来的前进记录', () => {
    const stack = createListViewStack()
    const p1 = view(1)
    const p2 = view(2)
    const filtered = view(1, { search: 'foo' })

    stack.record(p1, p2)
    expect(stack.back()).toEqual(p1)
    expect(stack.canGoForward()).toBe(true)

    expect(stack.record(p1, filtered)).toBe(true)
    expect(stack.canGoForward()).toBe(false)
    expect(stack.forward()).toBe(null)
    expect(stack.back()).toEqual(p1)
  })

  it('视图没变时不产生新记录', () => {
    const stack = createListViewStack()
    const p1 = view(1)
    expect(stack.record(p1, view(1))).toBe(false)
    expect(stack.canGoBack()).toBe(false)

    const p2 = view(2)
    stack.record(p1, p2)
    expect(stack.record(p2, view(2))).toBe(false)
    expect(stack.canGoForward()).toBe(false)
  })

  it('离开列表时截断前进分支，保留当前页与后退记录', () => {
    const stack = createListViewStack()
    const p1 = view(1)
    const p2 = view(2)
    stack.record(p1, p2)
    stack.record(p2, view(3))
    expect(stack.back()).toEqual(p2)
    expect(stack.canGoForward()).toBe(true)

    stack.truncateForward()
    expect(stack.canGoForward()).toBe(false)
    expect(stack.forward()).toBe(null)
    expect(stack.back()).toEqual(p1)
  })

  it('超过上限时丢弃最旧记录', () => {
    const stack = createListViewStack({ max: 3 })
    let prev = view(1)
    for (const page of [2, 3, 4]) {
      const next = view(page)
      stack.record(prev, next)
      prev = next
    }
    expect(stack.canGoBack()).toBe(true)
    expect(stack.back()).toEqual(view(3))
    expect(stack.back()).toEqual(view(2))
    expect(stack.back()).toBe(null)
  })
})