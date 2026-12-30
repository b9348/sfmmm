import { afterEach, describe, expect, it, vi } from 'vitest'
import { categoryForGame, NON_SFM_CATEGORIES, readModGame, rememberModGame } from './modGame'

describe('发布页游戏与类型', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('新建和未标记的旧模组默认为 SFM，支持原有四种类型', () => {
    expect(readModGame()).toBe('sfm')
    expect(readModGame({})).toBe('sfm')
    for (const type of ['v1', 'v2', 'dll', 'composite']) {
      expect(categoryForGame('sfm', type)).toBe(type)
    }
  })

  it.each(['roshutsu_h', 'other'])('%s 不提供任务类型，切换时保留组合', game => {
    expect(NON_SFM_CATEGORIES).toEqual(['dll', 'composite'])
    expect(categoryForGame(game, 'v1')).toBe('dll')
    expect(categoryForGame(game, 'v2')).toBe('dll')
    expect(categoryForGame(game, 'dll')).toBe('dll')
    expect(categoryForGame(game, 'composite')).toBe('composite')
  })

  it('按模组 ID 回填游戏，服务端 SFM 标记优先', () => {
    const entries = new Map()
    vi.stubGlobal('localStorage', {
      getItem: key => entries.get(key),
      setItem: (key, value) => entries.set(key, value),
      removeItem: key => entries.delete(key),
    })
    const mod = { id: 12, is_sfm: false, category: 'v1' }
    expect(readModGame(mod)).toBe('')
    rememberModGame(12, 'roshutsu_h')
    rememberModGame(13, 'other')
    expect(readModGame(mod)).toBe('roshutsu_h')
    expect(readModGame({ ...mod, id: 13 })).toBe('other')
    expect(readModGame({ ...mod, is_sfm: true })).toBe('sfm')
    rememberModGame(12, 'sfm')
    expect(readModGame(mod)).toBe('')
  })
})
