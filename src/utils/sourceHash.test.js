import { describe, expect, it } from 'vitest'
import {
  hasAmbiguousDuplicateBasenames,
  normalizeBasenameHashes,
  sameFileHashes,
} from './sourceHash'

describe('normalizeBasenameHashes', () => {
  it('丢弃路径键、键和值统一小写', () => {
    const raw = JSON.stringify({
      'BepInEx/plugins/ToyActions/toyactions.dll': 'AAAA',
      'toyactions.dll': 'AAAA',
      'README.MD': 'BBBB',
    })
    expect(normalizeBasenameHashes(raw)).toEqual({
      'toyactions.dll': 'aaaa',
      'readme.md': 'bbbb',
    })
  })

  it('非法/空输入返回 null', () => {
    expect(normalizeBasenameHashes('')).toBeNull()
    expect(normalizeBasenameHashes('not-json')).toBeNull()
    expect(normalizeBasenameHashes('[]')).toBeNull()
    expect(normalizeBasenameHashes('{}')).toBeNull()
    expect(normalizeBasenameHashes({ 'a.dll': 1 })).toBeNull()
  })
})

describe('hasAmbiguousDuplicateBasenames', () => {
  it('同名同哈希可以安全折叠', () => {
    const raw = JSON.stringify({
      'a/config.json': '1111',
      'b/config.json': '1111',
      'config.json': '1111',
    })
    expect(hasAmbiguousDuplicateBasenames(raw)).toBe(false)
  })

  it('同名不同哈希视为歧义（含根目录与子目录）', () => {
    const nested = JSON.stringify({
      'a/config.json': '1111',
      'b/config.json': '2222',
    })
    expect(hasAmbiguousDuplicateBasenames(nested)).toBe(true)

    const rootAndNested = JSON.stringify({
      'readme.txt': '1111',
      'sub/readme.txt': '2222',
    })
    expect(hasAmbiguousDuplicateBasenames(rootAndNested)).toBe(true)
  })

  it('旧格式没有路径键时无法判定歧义', () => {
    expect(hasAmbiguousDuplicateBasenames(JSON.stringify({ 'a.dll': '1111' }))).toBe(false)
  })
})

describe('sameFileHashes', () => {
  it('键数量与每个值都必须一致', () => {
    const left = normalizeBasenameHashes(JSON.stringify({ 'a.dll': '1111', 'b.dll': '2222' }))
    const right = normalizeBasenameHashes(JSON.stringify({ 'A.DLL': '1111', 'B.DLL': '2222' }))
    expect(sameFileHashes(left, right)).toBe(true)
    expect(sameFileHashes(left, normalizeBasenameHashes(JSON.stringify({ 'a.dll': '1111' })))).toBe(false)
    expect(sameFileHashes(left, normalizeBasenameHashes(JSON.stringify({ 'a.dll': '1111', 'b.dll': '3333' })))).toBe(false)
  })
})
