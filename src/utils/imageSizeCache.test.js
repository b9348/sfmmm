import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getImageSize,
  rememberImageSize,
  resetImageSizeCacheForTest,
} from './imageSizeCache'

function installStorage() {
  const store = new Map()
  vi.stubGlobal('localStorage', {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)) },
  })
  return store
}

describe('imageSizeCache', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetImageSizeCacheForTest()
  })

  afterEach(() => {
    resetImageSizeCacheForTest()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('记录并读取图片自然尺寸，忽略非法尺寸', () => {
    installStorage()
    rememberImageSize('https://img.example/a.png', 1920, 1080)
    rememberImageSize('https://img.example/b.png', 0, 100)
    rememberImageSize('https://img.example/c.png', 100, -1)
    expect(getImageSize('https://img.example/a.png')).toEqual({ w: 1920, h: 1080 })
    expect(getImageSize('https://img.example/b.png')).toBeNull()
    expect(getImageSize('https://img.example/c.png')).toBeNull()
  })

  it('延迟合并写入 localStorage，并在重新初始化后恢复', () => {
    const store = installStorage()
    rememberImageSize('https://img.example/a.png', 800, 600)
    expect(store.has('sfmmm_image_size_cache_v1')).toBe(false)
    vi.advanceTimersByTime(500)
    expect(store.has('sfmmm_image_size_cache_v1')).toBe(true)

    resetImageSizeCacheForTest()
    expect(getImageSize('https://img.example/a.png')).toEqual({ w: 800, h: 600 })
  })

  it('容量超限时淘汰最旧条目', () => {
    installStorage()
    for (let i = 0; i < 401; i += 1) {
      rememberImageSize(`https://img.example/${i}.png`, 100, 100)
    }
    expect(getImageSize('https://img.example/0.png')).toBeNull()
    expect(getImageSize('https://img.example/400.png')).toEqual({ w: 100, h: 100 })
  })
})