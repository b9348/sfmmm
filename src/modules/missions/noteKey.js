// 禁用时最后一个扩展名的分隔符会改为 [ban]，启用后仍指向同一条备注。
export function noteKey(path, folder) {
  const normalized = path.replaceAll('\\', '/').toLowerCase()
  return 'sfmmm.preview.note.v1.' + (folder ? 'dir:' + normalized : 'file:' + normalized.replace(/\[ban\]([a-z0-9]+)$/, '.$1'))
}
