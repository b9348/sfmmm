/**
 * 版本号比较：返回负数 / 0 / 正数，调用方按符号判断。
 *
 * 规则与 updateApi / modFileUtils 的历史实现保持一致：可带 `v` 前缀，
 * 段数不同时缺省段按 0 处理，非数字段按 0 处理。
 *
 * @param {string} a
 * @param {string} b
 * @param {number} [maxSegments] 只比较前 N 段；传 3 可保留客户端策略的旧口径
 */
/** 版本号格式（与 Rust 端 is_valid_version / 编辑页校验同一口径）。 */
export const VERSION_PATTERN = /^[0-9A-Za-z._-]{1,64}$/

export function isValidVersion(version) {
  return VERSION_PATTERN.test(String(version ?? '').trim())
}

export function compareSemver(a, b, maxSegments = Infinity) {
  const parse = (value) => String(value ?? '').replace(/^v/i, '').split('.').map((x) => Number(x) || 0)
  const pa = parse(a)
  const pb = parse(b)
  const segments = Math.min(Math.max(pa.length, pb.length), maxSegments)
  for (let i = 0; i < segments; i += 1) {
    const va = pa[i] || 0
    const vb = pb[i] || 0
    if (va !== vb) return va - vb
  }
  return 0
}
