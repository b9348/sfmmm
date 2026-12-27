import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  readRequestCache: vi.fn(),
  readRequestCacheIgnoringDevice: vi.fn(),
  writeRequestCache: vi.fn(),
  invalidateRequestCache: vi.fn(),
  dbRequestStart: vi.fn(),
  dbRequestEnd: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('./requestCache', () => ({
  makeCacheKey: (command, args) => `${command}:${JSON.stringify(args)}`,
  readRequestCache: mocks.readRequestCache,
  readRequestCacheIgnoringDevice: mocks.readRequestCacheIgnoringDevice,
  writeRequestCache: mocks.writeRequestCache,
  invalidateRequestCache: mocks.invalidateRequestCache,
}))
vi.mock('./netStatus', () => ({
  dbRequestStart: mocks.dbRequestStart,
  dbRequestEnd: mocks.dbRequestEnd,
}))
vi.mock('./appError', () => ({
  normalizeError: (e) => ({ code: 'NETWORK', message: String(e?.message || e) }),
  isConnectivityError: () => true,
  describeError: (e) => String(e?.message || e),
}))

import { dbCall, initDbTimeouts } from './dbCall'

beforeEach(() => {
  Object.values(mocks).forEach((fn) => fn.mockReset())
  mocks.invoke.mockImplementation((cmd) => {
    if (cmd === 'db_timeouts') {
      return Promise.resolve({ queueWaitTimeoutMs: 1, callSoftTimeoutMs: 1, poolAcquireTimeoutMs: 1 })
    }
    return Promise.resolve({ result: { success: true, data: {} }, not_modified: false, etag: '"e1"' })
  })
  mocks.writeRequestCache.mockResolvedValue(undefined)
  mocks.readRequestCache.mockResolvedValue(null)
  mocks.readRequestCacheIgnoringDevice.mockResolvedValue(null)
})

async function init() {
  await initDbTimeouts()
}

describe('楼中楼命令网络优先', () => {
  it('db_get_replies 命中本地缓存时仍先请求网络，不返回旧缓存', async () => {
    await init()
    mocks.readRequestCache.mockResolvedValue({
      payload: { success: true, data: { replies: [{ id: 1 }], total: 1 } },
      etag: '"old"',
      cachedAt: 1,
    })
    mocks.invoke.mockImplementation((cmd) => {
      if (cmd === 'db_timeouts') {
        return Promise.resolve({ queueWaitTimeoutMs: 1, callSoftTimeoutMs: 1, poolAcquireTimeoutMs: 1 })
      }
      return Promise.resolve({
        result: { success: true, data: { replies: [{ id: 1 }, { id: 2 }], total: 2 } },
        not_modified: false,
        etag: '"new"',
      })
    })

    const data = await dbCall(
      'db_get_replies',
      { comment_id: 7, page: 1, page_size: 10, sort_order: 'asc' },
      (r) => ({ replies: r.data?.replies || [], total: r.data?.total || 0, fromCache: !!r.__fromCache }),
    )

    expect(data.replies.map((r) => r.id)).toEqual([1, 2])
    expect(data.fromCache).toBe(false)
    expect(mocks.invoke).toHaveBeenCalledWith('db_call_cached', expect.objectContaining({
      command: 'db_get_replies',
    }))
  })

  it('网络失败时回退本地缓存（不带 revalidate）', async () => {
    await init()
    mocks.readRequestCache.mockResolvedValue({
      payload: { success: true, data: { replies: [{ id: 1 }], total: 1 } },
      etag: '"old"',
      cachedAt: 1,
    })
    mocks.invoke.mockImplementation((cmd) => {
      if (cmd === 'db_timeouts') {
        return Promise.resolve({ queueWaitTimeoutMs: 1, callSoftTimeoutMs: 1, poolAcquireTimeoutMs: 1 })
      }
      return Promise.reject(new Error('offline'))
    })

    const data = await dbCall(
      'db_get_replies',
      { comment_id: 7, page: 1, page_size: 10, sort_order: 'asc' },
      (r) => ({ replies: r.data?.replies || [], total: r.data?.total || 0, fromCache: !!r.__fromCache, revalidate: !!r.__revalidate }),
    )

    expect(data.replies.map((r) => r.id)).toEqual([1])
    expect(data.fromCache).toBe(true)
    expect(data.revalidate).toBe(false)
  })
})

describe('缓存优先命令的后台刷新', () => {
  it('revalidate 在缓存回写完成后才 resolve，避免紧接着读到旧缓存行', async () => {
    await init()
    let releaseWrite
    const writeDone = new Promise((resolve) => { releaseWrite = resolve })
    mocks.writeRequestCache.mockReturnValue(writeDone)
    mocks.readRequestCache.mockResolvedValue({
      payload: { success: true, data: { comments: [{ id: 1 }], total: 1 } },
      etag: '"old"',
      cachedAt: 1,
    })
    mocks.invoke.mockImplementation((cmd) => {
      if (cmd === 'db_timeouts') {
        return Promise.resolve({ queueWaitTimeoutMs: 1, callSoftTimeoutMs: 1, poolAcquireTimeoutMs: 1 })
      }
      return Promise.resolve({
        result: { success: true, data: { comments: [{ id: 1 }, { id: 2 }], total: 2 } },
        not_modified: false,
        etag: '"new"',
      })
    })

    let revalidated = false
    globalThis.window = { dispatchEvent: vi.fn() }
    const data = await dbCall(
      'db_get_comments',
      { mod_id: 1, page: 1 },
      (r) => ({ comments: r.data?.comments || [], revalidate: r.__revalidate }),
    )
    data.revalidate.then(() => { revalidated = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(revalidated).toBe(false)
    releaseWrite()
    await data.revalidate
    expect(revalidated).toBe(true)
  })
})