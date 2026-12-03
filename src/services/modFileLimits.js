/**
 * mod 上传体积上限：服务端按图种外层（封面 + AES-256 7z）限制 20MiB，
 * 前端只拿得到普通 ZIP 的 size，因此必须先从上限里扣掉封面/加密头开销。
 *
 * Rust 侧 `MAX_POLYGLOT_SIZE` 是最终防线；这里保证用户在选择/压缩阶段
 * 不会先通过预检、再在上传末尾被服务端拒绝。
 */
export const MAX_MOD_UPLOAD_BYTES = 20 * 1024 * 1024
export const POLYGLOT_COVER_OVERHEAD_BYTES = 16 * 1024
export const MAX_PLAIN_MOD_FILE_BYTES = MAX_MOD_UPLOAD_BYTES - POLYGLOT_COVER_OVERHEAD_BYTES

export function isPlainModFileTooLarge(size) {
  return Number(size) > MAX_PLAIN_MOD_FILE_BYTES
}
