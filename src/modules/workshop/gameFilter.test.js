import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { classifyMod, classifyPost, filterGame } from './gameFilter'

describe('工坊游戏分区', () => {
  beforeEach(() => { vi.stubGlobal('localStorage', { getItem: () => null }) })
  afterEach(() => vi.unstubAllGlobals())

  it('旧模组兼容标记和名称，标题优先于简介', () => {
    expect(classifyMod({})).toBe('sfm')
    expect(classifyMod({ mod_key: 'RoshutsuHgugu' })).toBe('roshutsu_h')
    expect(classifyMod({ display_name: 'Ｒｏｓｈｕｔｓｕ Ｈ' })).toBe('roshutsu_h')
    expect(classifyMod({ display_name: '塞雷卡', description: 'Roshutsu_H' })).toBe('sfm')
    expect(classifyMod({ description: '适用 Roshutsu-H', is_sfm: false })).toBe('roshutsu_h')
    expect(classifyMod({ display_name: '非 SFM', is_sfm: false })).toBe('other')
  })

  it('非 SFM 优先采用发布时保存的游戏，存储不可用时仍能筛选', () => {
    const mod = { id: 7, is_sfm: false, mod_key: 'Roshutsu' }
    vi.stubGlobal('localStorage', { getItem: key => key === 'sfmmm:mod-game:7' ? 'other' : null })
    expect(classifyMod(mod)).toBe('other')
    vi.stubGlobal('localStorage', { getItem() { throw new Error('blocked') } })
    expect(classifyMod(mod)).toBe('roshutsu_h')
  })

  it('保持原顺序，空结果不修改分页源数据', () => {
    const mods = [{ id: 1 }, { id: 2, is_sfm: false }, { id: 3 }]
    expect(filterGame(mods, 'sfm')).toEqual([mods[0], mods[2]])
    expect(filterGame(mods, 'other')).toEqual([mods[1]])
    expect(filterGame(mods, 'roshutsu_h')).toEqual([])
    expect(filterGame(mods, 'all')).toBe(mods)
    expect(mods).toHaveLength(3)
  })

  it('帖子先看主题，缺少游戏信息时使用来源默认值', () => {
    expect(classifyPost('Secret Flasher Manaka', 'Roshutsu')).toBe('sfm')
    expect(classifyPost('问题', 'ROSHUTSU_H')).toBe('roshutsu_h')
    expect(classifyPost('问题')).toBe('other')
    expect(classifyPost('问题', '', 'sfm')).toBe('sfm')
  })
})
