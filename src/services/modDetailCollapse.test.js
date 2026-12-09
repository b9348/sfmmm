import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  execute: vi.fn(),
}))

vi.mock('./dbHelper', () => ({
  getDb: async () => ({ select: mocks.select, execute: mocks.execute }),
}))

import {
  getModDetailCollapse,
  listModDetailCollapse,
  setModDetailCollapse,
} from './modDetailCollapse'

beforeEach(() => {
  mocks.select.mockReset()
  mocks.execute.mockReset()
})

describe('listModDetailCollapse', () => {
  it('整表读取时归一化 mod_key 和 SQLite 布尔值', async () => {
    mocks.select.mockResolvedValue([
      { mod_key: ' ModA ', description_collapsed: 1, instructions_collapsed: '0' },
      { mod_key: '', description_collapsed: 1, instructions_collapsed: 1 },
    ])

    await expect(listModDetailCollapse()).resolves.toEqual([
      { key: 'ModA', description: true, instructions: false },
    ])
    expect(mocks.select).toHaveBeenCalledWith(
      expect.stringContaining('FROM mod_detail_collapse'),
      [],
    )
  })
})

describe('getModDetailCollapse', () => {
  it('没有记录时返回默认展开', async () => {
    mocks.select.mockResolvedValue([])

    await expect(getModDetailCollapse('ModA')).resolves.toEqual({
      description: false,
      instructions: false,
    })
  })
})

describe('setModDetailCollapse', () => {
  it('只 UPSERT 当前区块对应的列，并写入 0/1', async () => {
    await setModDetailCollapse('ModA', 'description', true)

    const [sql, params] = mocks.execute.mock.calls[0]
    expect(sql).toContain('description_collapsed = excluded.description_collapsed')
    expect(sql).not.toContain('INSERT OR REPLACE')
    expect(params).toEqual(['ModA', 1])
  })
})
