// 现有 RPC 仅保存 is_sfm。非 SFM 的具体游戏按模组 ID 在本机回填，
// 空值表示尚未指定游戏的历史记录，不根据名称猜测。
const storageKey = id => `sfmmm:mod-game:${id}`

export function readModGame(mod) {
  if (mod?.is_sfm !== false) return 'sfm'
  try {
    const value = localStorage.getItem(storageKey(mod.id))
    return value === 'roshutsu_h' || value === 'other' ? value : ''
  } catch {
    return ''
  }
}

export function rememberModGame(id, game) {
  if (!id || !game) return
  if (game === 'sfm') localStorage.removeItem(storageKey(id))
  else localStorage.setItem(storageKey(id), game)
}

export const NON_SFM_CATEGORIES = ['dll', 'composite']

export function categoryForGame(game, category) {
  return game === 'sfm' || NON_SFM_CATEGORIES.includes(category) ? category : 'dll'
}
