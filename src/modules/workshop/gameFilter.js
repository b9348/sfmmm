import { readModGame } from './modEditor/modGame'

function identify(text) {
  const normalized = String(text ?? '').normalize('NFKC')
  if (/roshutsu/i.test(normalized)) return 'roshutsu_h'
  if (/塞雷卡|secret[\s_-]*flasher[\s_-]*manaka|(?:^|[^a-z])sfm(?:$|[^a-z])/i.test(normalized)) return 'sfm'
}

// 人工选择优先。旧记录可能没有非 SFM 标记，先看标识和标题，再看简介。
export function classifyMod(mod) {
  const nonSfm = mod.is_sfm === false
  const saved = nonSfm && readModGame(mod)
  if (saved) return saved
  const primary = identify([mod.mod_key, mod.display_name].join(' '))
  if (primary === 'roshutsu_h' || (primary === 'sfm' && !nonSfm)) return primary
  if (identify(mod.description) === 'roshutsu_h') return 'roshutsu_h'
  return nonSfm ? 'other' : 'sfm'
}

// 帖子和订阅记录没有 is_sfm。无明确标识时，只有 F95 来源默认归入 SFM。
export function classifyPost(title, text, fallback = 'other') {
  return identify(title) || identify(text) || fallback
}

export function filterGame(items, game, classify = classifyMod) {
  return game === 'all' ? items : items.filter(item => classify(item) === game)
}
