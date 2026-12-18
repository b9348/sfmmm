import { describe, expect, it } from 'vitest'
import { resolveLocalInstallState, resolveModInstallState } from './modInstallState'

const record = (byLang, defaultVersion = '') => ({ byLang, defaultVersion })

describe('resolveModInstallState', () => {
  it('未安装或没有记录：不显示', () => {
    const mod = { mod_key: 'BindKit', files: [{ lang_code: 'zh', version: '1.2.3' }] }
    expect(resolveModInstallState(mod, null, 'zh')).toBeNull()
    expect(resolveModInstallState(mod, record({}), 'zh')).toBeNull()
    expect(resolveModInstallState(mod, record({}, ''), 'zh')).toBeNull()
  })

  it('mod_key 为空（老数据）不显示', () => {
    expect(resolveModInstallState({ mod_key: '', files: [] }, record({ zh: '1.0.0' }), 'zh')).toBeNull()
  })

  it('BindKit：本地 1.2.0、云端 1.2.3 → 可升级', () => {
    const mod = { mod_key: 'BindKit', files: [{ lang_code: 'zh', version: '1.2.3' }] }
    expect(resolveModInstallState(mod, record({ zh: '1.2.0' }), 'zh')).toEqual({
      status: 'update',
      installed: '1.2.0',
      latest: '1.2.3',
    })
  })

  it('同版本（含 v 前缀 / 缺段）→ 已是最新', () => {
    const mod = { mod_key: 'X', files: [{ lang_code: 'zh', version: '1.2.3' }] }
    expect(resolveModInstallState(mod, record({ zh: 'v1.2.3' }), 'zh').status).toBe('latest')
    expect(resolveModInstallState({ mod_key: 'X', files: [{ lang_code: 'zh', version: '1.2' }] }, record({ zh: '1.2.0' }), 'zh').status).toBe('latest')
  })

  it('本地版本高于云端（热修）→ 不提示可升级', () => {
    const mod = { mod_key: 'X', files: [{ lang_code: 'zh', version: '1.2.3' }] }
    expect(resolveModInstallState(mod, record({ zh: '1.2.4' }), 'zh').status).toBe('latest')
  })

  it('列表 DTO 没有 files（SfmPoC 这类）→ 只显示已装版本', () => {
    const mod = { mod_key: 'SfmPoC', files: [] }
    expect(resolveModInstallState(mod, record({ zh: '1.0.0' }), 'zh')).toEqual({
      status: 'unknown',
      installed: '1.0.0',
    })
  })

  it('安装语言不在云端文件里（stage0-polyglot 装 de）→ unknown', () => {
    const mod = { mod_key: 'stage0-polyglot-smoke', files: [{ lang_code: 'zh', version: '1.0.0' }] }
    expect(resolveModInstallState(mod, record({ de: '1.0.4' }), 'zh')).toEqual({
      status: 'unknown',
      installed: '1.0.4',
    })
  })

  it('多语言：任一语言落后即提示可升级，并展示落后那条', () => {
    const mod = {
      mod_key: 'CosplayAsCoat',
      files: [
        { lang_code: 'zh', version: '0.38.1' },
        { lang_code: 'en', version: '0.39.0' },
      ],
    }
    const state = resolveModInstallState(mod, record({ zh: '0.38.1', en: '0.38.0' }), 'zh')
    expect(state).toEqual({ status: 'update', installed: '0.38.0', latest: '0.39.0' })
  })

  it('只装了最新语言，另一种云端更高但未安装 → 仍是最新', () => {
    const mod = {
      mod_key: 'Multi',
      files: [
        { lang_code: 'zh', version: '1.0.0' },
        { lang_code: 'en', version: '2.0.0' },
      ],
    }
    expect(resolveModInstallState(mod, record({ zh: '1.0.0' }), 'zh').status).toBe('latest')
  })

  it('多语言都已最新时，用界面语言选代表行', () => {
    const mod = {
      mod_key: 'Multi',
      files: [
        { lang_code: 'zh', version: '1.1.0' },
        { lang_code: 'en', version: '1.0.0' },
      ],
    }
    const installed = record({ zh: '1.1.0', en: '1.0.0' })
    expect(resolveModInstallState(mod, installed, 'en').installed).toBe('1.0.0')
    expect(resolveModInstallState(mod, installed, 'zh').installed).toBe('1.1.0')
  })

  it('界面语言没装、别的语言落后时仍能提示可升级', () => {
    const mod = {
      mod_key: 'Multi',
      files: [
        { lang_code: 'zh', version: '1.0.0' },
        { lang_code: 'de', version: '1.0.5' },
      ],
    }
    expect(resolveModInstallState(mod, record({ de: '1.0.4' }), 'zh')).toEqual({
      status: 'update',
      installed: '1.0.4',
      latest: '1.0.5',
    })
  })

  it('云端版本号为空 → 不猜最新', () => {
    const mod = { mod_key: 'X', files: [{ lang_code: 'zh', version: '' }] }
    expect(resolveModInstallState(mod, record({ zh: '1.0.0' }), 'zh')).toEqual({
      status: 'unknown',
      installed: '1.0.0',
    })
  })

  it('无文件 mod 订阅：用 translations 版本判断更新并透传 subscriptionOnly', () => {
    const mod = { mod_key: 'SfmPoC', files: [], translations: { zh: { version: '1.2.0' } } }
    expect(resolveModInstallState(mod, record({ zh: '1.0.0' }), 'zh')).toEqual({
      status: 'update',
      installed: '1.0.0',
      latest: '1.2.0',
    })
    const subscribed = { byLang: { zh: '1.0.0' }, subscriptionOnly: true }
    expect(resolveModInstallState(mod, subscribed, 'zh')).toEqual({
      status: 'update',
      installed: '1.0.0',
      latest: '1.2.0',
      subscriptionOnly: true,
    })
    expect(resolveModInstallState({ mod_key: 'SfmPoC', files: [], translations: { zh: { version: '1.0.0' } } }, subscribed, 'zh')).toEqual({
      status: 'latest',
      installed: '1.0.0',
      latest: '1.0.0',
      subscriptionOnly: true,
    })
  })

  it('有 files 时仍以 files 版本为准，忽略 translations 版本', () => {
    const mod = {
      mod_key: 'HasFile',
      files: [{ lang_code: 'zh', version: '2.0.0' }],
      translations: { zh: { version: '9.0.0' } },
    }
    expect(resolveModInstallState(mod, record({ zh: '2.0.0' }), 'zh')).toEqual({
      status: 'latest',
      installed: '2.0.0',
      latest: '2.0.0',
    })
  })

  it('旧数据无 lang_code：按未知处理，不误报最新', () => {
    const mod = { mod_key: 'Old', files: [{ lang_code: 'zh', version: '1.0.0' }] }
    expect(resolveModInstallState(mod, record({}, '1.0.0'), 'zh')).toEqual({
      status: 'unknown',
      installed: '1.0.0',
    })
  })
})

describe('resolveLocalInstallState', () => {
  it('有效更新：返回箭头版本状态', () => {
    expect(resolveLocalInstallState('1.2.0', '1.2.3', true)).toEqual({
      status: 'update',
      installed: '1.2.0',
      latest: '1.2.3',
    })
  })

  it('同版本（含 v 前缀 / 缺段）→ 已是最新', () => {
    expect(resolveLocalInstallState('v1.2.3', '1.2.3', false).status).toBe('latest')
    expect(resolveLocalInstallState('1.2', '1.2.0', false).status).toBe('latest')
  })

  it('已忽略或没有有效更新：不显示箭头，也不误报最新', () => {
    expect(resolveLocalInstallState('1.2.0', '1.2.3', false)).toEqual({
      status: 'unknown',
      installed: '1.2.0',
    })
  })

  it('缺安装版本或云端版本：不猜状态', () => {
    expect(resolveLocalInstallState('', '1.2.3', true)).toBeNull()
    expect(resolveLocalInstallState('1.2.0', '', true)).toEqual({
      status: 'unknown',
      installed: '1.2.0',
    })
  })
})
