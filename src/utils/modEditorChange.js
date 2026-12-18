const TRANSLATION_FIELDS = [
  'name',
  'description',
  'instructions',
  'instructions_format',
  'changelog',
  'version',
]

function normalizePermissions(value) {
  const p = value || {}
  return {
    mode: p.mode || 'author_only',
    open_langs: Array.isArray(p.open_langs) ? [...p.open_langs].sort() : [],
    allow_mod_info: p.allow_mod_info !== false,
    allow_lang: p.allow_lang !== false,
    apply_langs: Array.isArray(p.apply_langs) ? [...p.apply_langs].sort() : [],
  }
}

export function sameTranslationContent(a, b) {
  const left = a || {}
  const right = b || {}
  const leftLangs = Object.keys(left).sort()
  const rightLangs = Object.keys(right).sort()
  if (leftLangs.length !== rightLangs.length) return false
  return leftLangs.every((lang, index) => {
    if (lang !== rightLangs[index]) return false
    const lt = left[lang] || {}
    const rt = right[lang] || {}
    return TRANSLATION_FIELDS.every(field => (lt[field] || '') === (rt[field] || ''))
  })
}

export function samePermissions(a, b) {
  return JSON.stringify(normalizePermissions(a)) === JSON.stringify(normalizePermissions(b))
}

/**
 * 编辑页是否只改了 `is_sfm`、其它可提交内容与进入编辑页时完全一致。
 * 用于走轻量保存，避免触发清单自愈/文件发布等会刷新 updated_at 的链路。
 */
export function isSfmOnlyChange({
  initialMod,
  initialTranslations,
  initialPermissions,
  modKey,
  category,
  isOriginal,
  isSfm,
  translations,
  permissions,
}) {
  if (!initialMod) return false
  const initialKey = String(initialMod.mod_key || '').trim()
  const currentKey = String(modKey || '').trim()
  return !!isSfm !== (initialMod.is_sfm !== false)
    && currentKey === initialKey
    && (category || 'v1') === (initialMod.category || 'v1')
    && !!isOriginal === !!initialMod.is_original
    && sameTranslationContent(translations, initialTranslations)
    && samePermissions(permissions, initialPermissions)
}