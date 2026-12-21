import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { anchorElementInView } from './scrollAnchor'

const FOLLOWING = 4

function makeEnv({ targetOffset = 800, targetHeight = 100, containerHeight = 400 } = {}) {
  const listeners = { container: new Map(), window: new Map() }
  const add = (bucket) => (type, fn) => {
    if (!bucket.has(type)) bucket.set(type, new Set())
    bucket.get(type).add(fn)
  }
  const remove = (bucket) => (type, fn) => { bucket.get(type)?.delete(fn) }
  const emit = (bucket, type, event = {}) => {
    for (const fn of bucket.get(type) || []) fn(event)
  }

  const container = {
    scrollTop: 0,
    children: [],
    parentElement: null,
    addEventListener: add(listeners.container),
    removeEventListener: remove(listeners.container),
    getBoundingClientRect: () => ({ top: 0, height: containerHeight }),
    querySelectorAll: () => container.images || [],
  }
  const target = {
    parentElement: container,
    isConnected: true,
    offset: targetOffset,
    height: targetHeight,
    contains: () => false,
    compareDocumentPosition: () => FOLLOWING,
    getBoundingClientRect: () => ({
      top: target.offset - container.scrollTop,
      height: target.height,
    }),
  }
  container.children = [target]

  const resizeObservers = []
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb
      this.observed = new Set()
      this.disconnected = false
      resizeObservers.push(this)
    }

    observe(el) { this.observed.add(el) }

    disconnect() { this.disconnected = true }

    trigger() { this.cb() }
  }

  const mutationObservers = []
  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.disconnected = false
      mutationObservers.push(this)
    }

    observe() {}

    disconnect() { this.disconnected = true }

    trigger() { this.cb() }
  }

  vi.stubGlobal('window', {
    getComputedStyle: () => ({ overflowY: 'auto' }),
    addEventListener: add(listeners.window),
    removeEventListener: remove(listeners.window),
  })
  vi.stubGlobal('document', { body: {}, documentElement: {} })
  vi.stubGlobal('Node', { DOCUMENT_POSITION_FOLLOWING: FOLLOWING })
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  vi.stubGlobal('MutationObserver', FakeMutationObserver)
  vi.stubGlobal('requestAnimationFrame', (cb) => {
    cb()
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', () => {})

  return {
    container,
    target,
    get ro() { return resizeObservers[0] },
    get mo() { return mutationObservers[0] },
    emitContainer: (type, event) => emit(listeners.container, type, event),
  }
}

describe('anchorElementInView', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('首次落点居中，目标上方的布局变化会把目标拉回原位置', () => {
    const env = makeEnv()
    const stop = anchorElementInView(env.target, { settleMs: 100 })

    // 目标内容偏移 800，视口高 400，元素高 100 → 居中时其上沿在 150
    expect(env.container.scrollTop).toBe(650)
    expect(env.target.getBoundingClientRect().top).toBe(150)

    // 模拟目标上方图片加载，目标被顶下 200px
    env.target.offset = 1000
    expect(env.target.getBoundingClientRect().top).toBe(350)
    env.ro.trigger()
    expect(env.container.scrollTop).toBe(850)
    expect(env.target.getBoundingClientRect().top).toBe(150)
    stop()
  })

  it('目标高于容器时贴顶留边距', () => {
    const env = makeEnv({ targetHeight: 600 })
    const stop = anchorElementInView(env.target, { settleMs: 100 })
    expect(env.target.getBoundingClientRect().top).toBe(16)
    stop()
  })

  it('用户主动滚动后停止干预', () => {
    const env = makeEnv()
    const stop = anchorElementInView(env.target, { settleMs: 100 })

    env.emitContainer('wheel')
    env.target.offset = 1200
    env.ro.trigger()
    expect(env.container.scrollTop).toBe(650)
    expect(env.ro.disconnected).toBe(true)
    stop()
  })

  it('目标前面存在未加载完的图片时延迟收尾，加载完成后再静默收尾', () => {
    const env = makeEnv()
    const img = { tagName: 'IMG', complete: false, compareDocumentPosition: () => FOLLOWING }
    env.container.images = [img]
    const stop = anchorElementInView(env.target, { settleMs: 100 })

    vi.advanceTimersByTime(150)
    expect(env.ro.disconnected).toBe(false)

    img.complete = true
    env.emitContainer('load', { target: img })
    vi.advanceTimersByTime(150)
    expect(env.ro.disconnected).toBe(true)
    expect(env.mo.disconnected).toBe(true)
    stop()
  })
})