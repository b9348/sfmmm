import { describe, expect, it } from 'vitest'
import { compareSemver } from './version'

describe('compareSemver', () => {
  it('逐段比较，缺省段按 0', () => {
    expect(compareSemver('1.2.3', '1.2.4')).toBeLessThan(0)
    expect(compareSemver('1.2', '1.2.0')).toBe(0)
    expect(compareSemver('2.0', '1.9.9')).toBeGreaterThan(0)
  })

  it('忽略 v 前缀', () => {
    expect(compareSemver('v1.2.3', '1.2.3')).toBe(0)
  })

  it('maxSegments=3 时忽略第四段（客户端策略旧口径）', () => {
    expect(compareSemver('1.2.3.4', '1.2.3.5', 3)).toBe(0)
    expect(compareSemver('1.2.4.1', '1.2.3.9', 3)).toBeGreaterThan(0)
  })
})
