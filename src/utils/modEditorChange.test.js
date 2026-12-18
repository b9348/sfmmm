import { describe, expect, it } from 'vitest'
import { isSfmOnlyChange, samePermissions, sameTranslationContent } from './modEditorChange'

const initialMod = {
  mod_key: 'example.mod',
  category: 'v1',
  is_original: false,
  is_sfm: false,
}

const initialTranslations = {
  zh: {
    name: '示例',
    description: '描述',
    instructions: '说明',
    instructions_format: 'markdown',
    changelog: '',
    version: '1.2.0',
  },
}

const initialPermissions = {
  mode: 'author_only',
  open_langs: [],
  allow_mod_info: true,
  allow_lang: true,
  apply_langs: [],
}

function current(overrides = {}) {
  return {
    initialMod,
    initialTranslations,
    initialPermissions,
    modKey: initialMod.mod_key,
    category: initialMod.category,
    isOriginal: initialMod.is_original,
    isSfm: true,
    translations: initialTranslations,
    permissions: initialPermissions,
    ...overrides,
  }
}

describe('isSfmOnlyChange', () => {
  it('仅把 is_sfm 从 false 改为 true 时返回 true', () => {
    expect(isSfmOnlyChange(current())).toBe(true)
  })

  it('只改翻译、分类、原创、mod_key 或权限时返回 false', () => {
    expect(isSfmOnlyChange(current({
      translations: { ...initialTranslations, zh: { ...initialTranslations.zh, name: '新名称' } },
    }))).toBe(false)
    expect(isSfmOnlyChange(current({ category: 'v2' }))).toBe(false)
    expect(isSfmOnlyChange(current({ isOriginal: true }))).toBe(false)
    expect(isSfmOnlyChange(current({ modKey: 'another.mod' }))).toBe(false)
    expect(isSfmOnlyChange(current({
      permissions: { ...initialPermissions, mode: 'open' },
    }))).toBe(false)
  })

  it('is_sfm 未变化时返回 false', () => {
    expect(isSfmOnlyChange(current({ isSfm: false }))).toBe(false)
  })

  it('权限语言数组顺序不同视为相同，翻译字段缺失默认值按空值比较', () => {
    expect(samePermissions(
      { ...initialPermissions, mode: 'open_lang', open_langs: ['zh', 'en'] },
      { ...initialPermissions, mode: 'open_lang', open_langs: ['en', 'zh'] },
    )).toBe(true)
    expect(sameTranslationContent(
      { zh: { ...initialTranslations.zh, changelog: undefined } },
      { zh: { ...initialTranslations.zh, changelog: '' } },
    )).toBe(true)
  })
})