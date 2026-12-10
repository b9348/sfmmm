import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { getGamePath } from '../../services/dbHelper'
import { usePlatform } from '../../hooks/usePlatform'
import { runTask } from '../../services/appError'

// 进程内缓存：同一 game_path 的 ok/unknown 结果复用（解析含解压操作，虽只读 <1MB 但免重复 IO）。
// blocked 不缓存——用户在设置页升级/换目录后必须能立刻解除提示；game_path 变更天然使缓存失效。
let cache = { gamePath: null, result: null }

/**
 * 游戏版本门控 hook：校验 bundleVersion 是否达到后端要求版本。
 * 判定全部在 Rust 后端（check_game_bundle_version），前端只消费三态结论，
 * blocked 时由 GameVersionBanner 提示并把安装按钮置灰。
 * 后端解析失败/目录未配置返回 unknown → allowed（fail-open）。
 * @returns {{ status: 'checking'|'allowed'|'blocked', version: string|null, required: string }}
 */
export function useGameVersionGuard() {
  // 手机端没有游戏目录，版本校验也没有意义：直接按 allowed 起步且不发 invoke
  const { isMobile } = usePlatform()
  const [gate, setGate] = useState(() => (isMobile
    ? { status: 'allowed', version: null, required: '' }
    : { status: 'checking', version: null, required: '' }))
  useEffect(() => {
    if (isMobile) return
    let cancelled = false
    ;(async () => {
      // invoke 异常（命令未注册等）→ fail-open，与后端 unknown 口径一致
      const res = await runTask(async () => {
        const gamePath = await getGamePath()
        if (cache.gamePath === gamePath && cache.result) return cache.result
        const fresh = await invoke('check_game_bundle_version')
        if (fresh.status === 'ok' || fresh.status === 'unknown') {
          cache = { gamePath, result: fresh }
        }
        return fresh
      }, {
        silent: true,
        onError: () => { if (!cancelled) setGate({ status: 'allowed', version: null, required: '' }) },
      })
      if (res === undefined || cancelled) return
      setGate({
        status: res.status === 'blocked' ? 'blocked' : 'allowed',
        version: res.version,
        required: res.required,
      })
    })()
    return () => { cancelled = true }
  }, [isMobile])
  return gate
}
