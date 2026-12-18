import { describe, expect, it } from 'vitest'
import {
  buildBadgeCounts,
  buildCheckItems,
  buildModDetails,
  computeEffectiveUpdates,
  pickCheckLang,
  tabForCategory,
} from './updateBadge'

const main = (overrides = {}) => ({
  mod_key: 'BindKit',
  installed_version: '1.2.0',
  category: 'dll',
  lang_code: 'zh',
  manifest: '[]',
  file_hash: 'main-hash',
  file_hashes: '{}',
  ...overrides,
})

describe('updateBadge', () => {
  it('分类映射：v1/v2 保留，其余归 mods', () => {
    expect(tabForCategory('v1')).toBe('v1')
    expect(tabForCategory('v2')).toBe('v2')
    expect(tabForCategory('dll')).toBe('mods')
    expect(tabForCategory('')).toBe('mods')
  })

  it('主表语言优先；为空时按 zh → en → ja → 字典序回退', () => {
    expect(pickCheckLang('en', [{ lang_code: 'zh' }])).toBe('en')
    expect(pickCheckLang('', [{ lang_code: 'ja' }, { lang_code: 'zh' }])).toBe('zh')
    expect(pickCheckLang('', [{ lang_code: 'ja' }])).toBe('ja')
    expect(pickCheckLang('', [{ lang_code: 'de' }, { lang_code: 'fr' }])).toBe('de')
  })

  it('一个模组只生成一条检查项，版本/哈希取 checkLang 的逐语言行', () => {
    const items = buildCheckItems(
      [main({ lang_code: 'en' })],
      [
        { mod_key: 'BindKit', lang_code: 'zh', installed_version: '1.1.0', file_hash: 'zh-hash', manifest: 'zh' },
        { mod_key: 'BindKit', lang_code: 'en', installed_version: '1.2.0', file_hash: 'en-hash', manifest: 'en' },
      ],
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      mod_key: 'BindKit',
      lang_code: 'en',
      installed_version: '1.2.0',
      file_hash: 'en-hash',
      file_hashes: '{}',
    })
    expect(buildModDetails(items).get('BindKit').langCode).toBe('en')
  })

  it('逐语言行的版本/哈希为空时回退主表，不把已安装版本误判成 0', () => {
    const items = buildCheckItems(
      [main({ installed_version: '1.2.0', file_hash: 'main-hash' })],
      [{ mod_key: 'BindKit', lang_code: 'zh', installed_version: '', file_hash: '', manifest: '' }],
    )
    expect(items[0]).toMatchObject({
      installed_version: '1.2.0',
      file_hash: 'main-hash',
      manifest: '[]',
    })
  })

  it('无文件订阅项只用主表版本，不被残留逐语言安装行覆盖', () => {
    const items = buildCheckItems(
      [main({ subscription_only: 1, installed_version: '1.0.0', lang_code: 'zh', file_hash: 'stale', manifest: '["old"]' })],
      [{ mod_key: 'BindKit', lang_code: 'zh', installed_version: '9.9.9', file_hash: 'file-hash', manifest: '["file"]' }],
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      mod_key: 'BindKit',
      installed_version: '1.0.0',
      lang_code: 'zh',
      manifest: '',
      file_hash: '',
      file_hashes: '',
      subscription_only: true,
    })
    expect(buildModDetails(items).get('BindKit')).toMatchObject({
      version: '1.0.0',
      subscriptionOnly: true,
      manifest: '',
      fileHash: '',
    })
  })

  it('无文件订阅且主表缺语言时，不借用逐语言行语言', () => {
    const items = buildCheckItems(
      [main({ subscription_only: 1, installed_version: '1.0.0', lang_code: '' })],
      [{ mod_key: 'BindKit', lang_code: 'ja', installed_version: '2.0.0' }],
    )
    expect(items[0].lang_code).toBe('zh')
    expect(items[0].installed_version).toBe('1.0.0')
  })

  it('角标按分类计数，total 为三项之和', () => {
    const items = [
      { mod_key: 'A', category: 'v1' },
      { mod_key: 'B', category: 'v2' },
      { mod_key: 'C', category: 'dll' },
      { mod_key: 'D', category: 'v1' },
    ]
    const updates = new Map([['A', '2'], ['B', '2'], ['C', '2']])
    expect(buildBadgeCounts(items, updates)).toEqual({ mods: 1, v1: 1, v2: 1, total: 3 })
  })

  it('忽略模组全部隐藏；忽略版本只隐藏同版本，新版本自动恢复', () => {
    const raw = new Map([['A', '1.2.3'], ['B', '2.0.0'], ['C', '2.9.0']])
    const ignoredMods = new Set(['B'])
    const ignoredVersions = new Map([['A', 'v1.2.3'], ['C', '2.9.0']])
    expect([...computeEffectiveUpdates(raw, ignoredMods, ignoredVersions).keys()]).toEqual([])
    const next = new Map([['A', '1.2.4'], ['C', '3.0.0']])
    expect([...computeEffectiveUpdates(next, ignoredMods, ignoredVersions).keys()]).toEqual(['A', 'C'])
    const sameC = new Map([['C', '2.9']])
    expect(computeEffectiveUpdates(sameC, ignoredMods, ignoredVersions).has('C')).toBe(false)
  })
})
