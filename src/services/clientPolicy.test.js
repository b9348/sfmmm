import { describe, expect, it, vi } from 'vitest'
import { compareVersion, needsForceUpdate, needsUpdateForClient, needsUpdateForPublish } from './clientPolicy'
import APP_VERSION from '../version'

const NEXT_VERSION = (() => {
  const parts = String(APP_VERSION).split('.').map((x) => parseInt(x, 10) || 0)
  return `${parts[0] || 0}.${parts[1] || 0}.${(parts[2] || 0) + 1}`
})()

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
import { invoke } from '@tauri-apps/api/core'

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
  }
}

describe('clientPolicy', () => {
  it('compares dotted versions numerically', () => {
    expect(compareVersion('1.2.13', '1.2.14')).toBe(-1)
    expect(compareVersion('1.2.14', '1.2.14')).toBe(0)
    expect(compareVersion('1.10.0', '1.9.9')).toBe(1)
  })

  it('blocks publishing below min_publish_version', () => {
    expect(needsUpdateForPublish({ min_publish_version: NEXT_VERSION })).toBe(true)
    expect(needsUpdateForPublish({ min_publish_version: APP_VERSION })).toBe(false)
    expect(needsUpdateForPublish({})).toBe(false)
  })

  it('blocks publishing when force_update is on and client is below min_client_version', () => {
    expect(needsForceUpdate({ force_update: true, min_client_version: NEXT_VERSION })).toBe(true)
    expect(needsForceUpdate({ force_update: false, min_client_version: NEXT_VERSION })).toBe(false)
    expect(needsForceUpdate({ force_update: true, min_client_version: APP_VERSION })).toBe(false)
    expect(needsForceUpdate({ force_update: true })).toBe(false)
  })

  it('blocks publishing when client is below min_client_version regardless of force_update', () => {
    expect(needsUpdateForClient({ force_update: false, min_client_version: NEXT_VERSION })).toBe(true)
    expect(needsUpdateForClient({ min_client_version: APP_VERSION })).toBe(false)
    expect(needsUpdateForClient({})).toBe(false)
  })

  it('falls back to cached policy when refresh fails offline', async () => {
    const cached = { force_update: true, min_client_version: '1.2.14', min_publish_version: '1.2.14' }
    vi.stubGlobal('localStorage', memoryStorage({ 'sfmmm.clientPolicy.v1': JSON.stringify(cached) }))
    invoke.mockRejectedValueOnce(new Error('offline'))
    vi.resetModules()
    const mod = await import('./clientPolicy')
    await expect(mod.fetchClientPolicy({ force: true })).resolves.toEqual({ ...cached, stale: true })
    expect(mod.getCachedClientPolicy()).toEqual(cached)
    vi.unstubAllGlobals()
  })

  it('writes successful policy into localStorage', async () => {
    const storage = memoryStorage()
    vi.stubGlobal('localStorage', storage)
    invoke.mockResolvedValueOnce({
      success: true,
      data: { force_update: false, min_client_version: '1.2.14' },
    })
    vi.resetModules()
    const mod = await import('./clientPolicy')
    await expect(mod.fetchClientPolicy({ force: true })).resolves.toEqual({
      force_update: false,
      min_client_version: '1.2.14',
    })
    expect(JSON.parse(storage.getItem('sfmmm.clientPolicy.v1'))).toEqual({
      force_update: false,
      min_client_version: '1.2.14',
    })
    vi.unstubAllGlobals()
  })
})
