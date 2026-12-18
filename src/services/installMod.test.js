import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isSafeModKey } from './pathCheck'

// 卸载链路依赖 Tauri 的文件系统与数据库命令，这里用内存文件树 + 假数据库替身，
// 只验证「按清单删文件 / 回收空目录」的路径推演是否正确。
const mock = vi.hoisted(() => {
  const GAME = 'E:\\GameDir'
  const norm = (p) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  /** 规范化绝对路径 -> 'file' | 'dir' */
  const entries = new Map()
  return {
    GAME,
    norm,
    entries,
    exists: async (p) => entries.has(norm(p)),
    remove: async (p, options) => {
      const key = norm(p)
      const type = entries.get(key)
      if (!type) throw new Error(`not found: ${p}`)
      if (type === 'file') {
        entries.delete(key)
        return
      }
      const children = [...entries.keys()].filter((k) => k.startsWith(`${key}\\`))
      if (options?.recursive) {
        for (const k of children) entries.delete(k)
        entries.delete(key)
        return
      }
      // 与 @tauri-apps/plugin-fs 非 recursive 的语义一致：非空目录删不掉
      if (children.length > 0) throw new Error(`directory not empty: ${p}`)
      entries.delete(key)
    },
  }
})

const db = vi.hoisted(() => ({
  modRows: [],
  langRows: [],
  gamePath: null,
  executed: [],
  rowsAffected: 1,
}))

vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: mock.exists,
  remove: mock.remove,
}))

vi.mock('./dbHelper', () => ({
  getGamePath: async () => (db.gamePath === null ? mock.GAME : db.gamePath),
  getDb: async () => ({
    select: async (sql) =>
      sql.includes('installed_workshop_mod_files') ? db.langRows : db.modRows,
    execute: async (sql, params) => {
      db.executed.push({ sql, params })
      return { rowsAffected: db.rowsAffected }
    },
  }),
}))

// pathCheck 依赖 i18n，node 环境里没有 navigator，替身掉即可
vi.mock('../i18n', () => ({ default: { t: (key) => key } }))

const { uninstallMod, subscribeFilelessMod, setSubscribedVersion } = await import('./installMod')

/** 在内存文件树里放一个目录（顺带补齐不存在的父目录） */
function putDir(path) {
  const parts = mock.norm(path).split('\\')
  for (let i = 2; i <= parts.length; i += 1) {
    mock.entries.set(parts.slice(0, i).join('\\'), 'dir')
  }
}

/** 放一个文件（顺带补齐父目录） */
function putFile(path) {
  const key = mock.norm(path)
  const parent = key.slice(0, key.lastIndexOf('\\'))
  if (parent) putDir(parent)
  mock.entries.set(key, 'file')
}

function has(path) {
  return mock.entries.has(mock.norm(path))
}

beforeEach(() => {
  mock.entries.clear()
  db.modRows = []
  db.langRows = []
  db.gamePath = null
  db.executed = []
  db.rowsAffected = 1
  putDir(mock.GAME)
})

describe('uninstallMod / composite', () => {
  it('回收 mod 独占的一级目录（Sereca_Acupuncture 的 oo/）', async () => {
    db.modRows = [{ category: 'composite', manifest: JSON.stringify(['oo/Pushpin_mod.7z', 'oo/']) }]
    putFile(`${mock.GAME}\\oo\\Pushpin_mod.7z`)

    await uninstallMod({ modKey: 'Sereca_Acupuncture' })

    expect(has(`${mock.GAME}\\oo\\Pushpin_mod.7z`)).toBe(false)
    expect(has(`${mock.GAME}\\oo`)).toBe(false)
  })

  it('多级子目录逐层回收空目录', async () => {
    db.modRows = [
      { category: 'composite', manifest: JSON.stringify(['assets/models/', 'assets/models/a.fbx']) },
    ]
    putFile(`${mock.GAME}\\assets\\models\\a.fbx`)

    await uninstallMod({ modKey: 'demo' })

    expect(has(`${mock.GAME}\\assets\\models`)).toBe(false)
    expect(has(`${mock.GAME}\\assets`)).toBe(false)
  })

  it('不删游戏自有的顶层目录（BepInEx / CustomMissions）', async () => {
    db.modRows = [
      {
        category: 'composite',
        manifest: JSON.stringify(['BepInEx/plugins/Foo/Foo.dll', 'BepInEx/plugins/Foo/']),
      },
    ]
    putFile(`${mock.GAME}\\BepInEx\\plugins\\Foo\\Foo.dll`)

    await uninstallMod({ modKey: 'demo' })

    expect(has(`${mock.GAME}\\BepInEx\\plugins\\Foo`)).toBe(false)
    expect(has(`${mock.GAME}\\BepInEx`)).toBe(true)
  })

  it('只有目录条目的顶层文件夹也能回收', async () => {
    db.modRows = [{ category: 'composite', manifest: JSON.stringify(['oo/']) }]
    putDir(`${mock.GAME}\\oo`)

    await uninstallMod({ modKey: 'demo' })

    expect(has(`${mock.GAME}\\oo`)).toBe(false)
  })

  it('清单外的文件会让目录保留（不做递归删除）', async () => {
    db.modRows = [{ category: 'composite', manifest: JSON.stringify(['oo/listed.txt']) }]
    putFile(`${mock.GAME}\\oo\\listed.txt`)
    putFile(`${mock.GAME}\\oo\\not-in-manifest.bin`)

    await uninstallMod({ modKey: 'demo' })

    expect(has(`${mock.GAME}\\oo\\listed.txt`)).toBe(false)
    expect(has(`${mock.GAME}\\oo\\not-in-manifest.bin`)).toBe(true)
    expect(has(`${mock.GAME}\\oo`)).toBe(true)
  })

  it('按所有语言的清单并集清理（mod 级行只保留最后一次安装的语言）', async () => {
    db.modRows = [{ category: 'composite', manifest: JSON.stringify(['oo/en.txt']) }]
    db.langRows = [{ manifest: JSON.stringify(['oo/en.txt']) }, { manifest: JSON.stringify(['oo/zh.txt']) }]
    putFile(`${mock.GAME}\\oo\\en.txt`)
    putFile(`${mock.GAME}\\oo\\zh.txt`)

    await uninstallMod({ modKey: 'demo' })

    expect(has(`${mock.GAME}\\oo\\en.txt`)).toBe(false)
    expect(has(`${mock.GAME}\\oo\\zh.txt`)).toBe(false)
    expect(has(`${mock.GAME}\\oo`)).toBe(false)
  })
})

describe('uninstallMod / 恶意 mod_key', () => {
  it('v2 正常 key 删除自己的目录', async () => {
    db.modRows = [{ category: 'v2', manifest: '[]' }]
    putFile(`${mock.GAME}\\CustomMissions2\\MyMod\\a.dll`)

    await uninstallMod({ modKey: 'MyMod' })

    expect(has(`${mock.GAME}\\CustomMissions2\\MyMod`)).toBe(false)
  })

  it('v2 的 "." key 不会连坐删除整个 CustomMissions2', async () => {
    db.modRows = [{ category: 'v2', manifest: '[]' }]
    putFile(`${mock.GAME}\\CustomMissions2\\OtherMod\\Other.dll`)

    await uninstallMod({ modKey: '.' })

    expect(has(`${mock.GAME}\\CustomMissions2\\OtherMod\\Other.dll`)).toBe(true)
    expect(has(`${mock.GAME}\\CustomMissions2`)).toBe(true)
  })

  it('composite 的 ".." key 不会递归删除 plugins', async () => {
    db.modRows = [{ category: 'composite', manifest: '[]' }]
    putFile(`${mock.GAME}\\BepInEx\\plugins\\Other\\Other.dll`)

    await uninstallMod({ modKey: '..' })

    expect(has(`${mock.GAME}\\BepInEx\\plugins\\Other\\Other.dll`)).toBe(true)
  })

  it('带尾分隔符的 key 仍能正常卸载自己的目录', async () => {
    db.modRows = [{ category: 'v2', manifest: '[]' }]
    putFile(`${mock.GAME}\\CustomMissions2\\Foo\\a.dll`)

    await uninstallMod({ modKey: 'Foo/' })

    expect(has(`${mock.GAME}\\CustomMissions2\\Foo`)).toBe(false)
  })
})

describe('uninstallMod / 无文件订阅', () => {
  it('无需游戏路径、不删文件，只清订阅记录', async () => {
    db.modRows = [{ category: 'v1', manifest: '', subscription_only: 1 }]
    db.gamePath = ''
    putFile(`${mock.GAME}\\CustomMissions\\SfmPoC\\keep.txt`)

    await uninstallMod({ modKey: 'SfmPoC' })

    expect(has(`${mock.GAME}\\CustomMissions\\SfmPoC\\keep.txt`)).toBe(true)
    expect(db.executed.some((e) => e.sql.includes('DELETE FROM installed_workshop_mods'))).toBe(true)
    expect(db.executed.some((e) => e.sql.includes('DELETE FROM installed_workshop_mod_files'))).toBe(true)
  })
})

describe('subscribeFilelessMod', () => {
  it('写入 subscription_only=1 的订阅记录并去除版本首尾空白', async () => {
    await subscribeFilelessMod({ modKey: 'SfmPoC', category: 'v1', langCode: 'zh', version: ' 1.2.3 ' })

    const call = db.executed.find((e) => e.sql.includes('INSERT INTO installed_workshop_mods'))
    expect(call).toBeTruthy()
    expect(call.sql).toContain('subscription_only')
    expect(call.sql).toContain('ON CONFLICT(mod_key) DO UPDATE')
    expect(call.params).toEqual(['SfmPoC', 'v1', '1.2.3', 'zh'])
  })

  it('拒绝空版本号', async () => {
    await expect(
      subscribeFilelessMod({ modKey: 'SfmPoC', category: 'v1', langCode: 'zh', version: '  ' }),
    ).rejects.toThrow('VERSION_INVALID')
    expect(db.executed).toHaveLength(0)
  })
})

describe('setSubscribedVersion', () => {
  it('只更新订阅行的版本号', async () => {
    await setSubscribedVersion('SfmPoC', '2.0.0')

    const call = db.executed.find((e) => e.sql.includes('UPDATE installed_workshop_mods'))
    expect(call.sql).toContain('subscription_only = 1')
    expect(call.params).toEqual(['2.0.0', 'SfmPoC'])
  })

  it('拒绝非法版本号；未命中订阅行时抛错', async () => {
    await expect(setSubscribedVersion('SfmPoC', 'bad version')).rejects.toThrow('VERSION_INVALID')

    db.rowsAffected = 0
    await expect(setSubscribedVersion('SfmPoC', '2.0.0')).rejects.toThrow('未找到订阅记录')
  })
})

describe('isSafeModKey', () => {
  it('拒绝会落到安装根或穿出安装根的写法', () => {
    for (const key of ['', '   ', '.', '..', '...', ' .. ', 'a/../b', 'a\\..\\b', '/', '//', ' / ']) {
      expect(isSafeModKey(key), key).toBe(false)
    }
  })

  it('放行真实 mod_key 与只多一层空目录的写法', () => {
    for (const key of [
      'Sereca_Acupuncture',
      'Freer  1.1.4.4',
      '真香菜淫水姬 / Manaka: Lewd Juice Hime',
      'v1.2.3',
      'Foo/',
      'Foo//Bar',
      '/Foo',
    ]) {
      expect(isSafeModKey(key), key).toBe(true)
    }
  })
})
