import { describe, expect, it } from 'vitest'
import {
  MAX_MOD_UPLOAD_BYTES,
  POLYGLOT_COVER_OVERHEAD_BYTES,
  MAX_PLAIN_MOD_FILE_BYTES,
  isPlainModFileTooLarge,
} from './modFileLimits'

describe('modFileLimits', () => {
  it('reserves cover/encryption overhead inside the 20MiB outer limit', () => {
    expect(MAX_MOD_UPLOAD_BYTES).toBe(20 * 1024 * 1024)
    expect(MAX_PLAIN_MOD_FILE_BYTES).toBe(MAX_MOD_UPLOAD_BYTES - POLYGLOT_COVER_OVERHEAD_BYTES)
  })

  it('accepts a plain ZIP exactly at the preflight limit', () => {
    expect(isPlainModFileTooLarge(MAX_PLAIN_MOD_FILE_BYTES)).toBe(false)
  })

  it('rejects one byte over the preflight limit', () => {
    expect(isPlainModFileTooLarge(MAX_PLAIN_MOD_FILE_BYTES + 1)).toBe(true)
  })

  it('rejects a plain ZIP already at the outer server limit', () => {
    expect(isPlainModFileTooLarge(MAX_MOD_UPLOAD_BYTES)).toBe(true)
  })
})
