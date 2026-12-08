import { describe, expect, it } from 'vitest'
import { formatBytes } from './formatSpeed'

describe('formatBytes', () => {
  it('按量级切换单位', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1024)).toBe('1.0 KB')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(1024 * 1024 * 1.5)).toBe('1.5 MB')
    expect(formatBytes(1024 ** 3)).toBe('1.00 GB')
  })

  it('未知大小时返回占位文案', () => {
    expect(formatBytes(null, { unknown: '—' })).toBe('—')
    expect(formatBytes(undefined, { unknown: '—' })).toBe('—')
    expect(formatBytes(null)).toBe('0 B')
  })
})
