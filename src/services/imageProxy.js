import { invoke } from '@tauri-apps/api/core'

/**
 * 图片图种本地代理地址。
 *
 * Rust 在 setup 阶段同步 bind 环回端口，前端启动时拉一次 base；之后所有
 * 图床图片都走 `http://127.0.0.1:<port>/image?u=...`。代理只接受白名单图床
 * 域名，其它 http(s) URL 由代理 302 回原地址，不会破坏外链图片。
 */
let base = ''

export async function initImageProxy() {
  if (base) return base
  try {
    base = await invoke('image_proxy_base')
  } catch {
    base = ''
  }
  return base
}

export function imageProxyUrl(url) {
  if (!url || !base || !/^http(s)?:\/\//i.test(url)) return url
  if (url.startsWith(base)) return url
  try {
    const proxy = new URL(base)
    proxy.pathname = '/image'
    proxy.searchParams.set('u', url)
    return proxy.toString()
  } catch {
    return url
  }
}
