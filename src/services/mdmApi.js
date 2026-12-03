/**
 * MDM（Mister Download Manager）外部下载器集成。
 *
 * 走 MDM 自己的自动化 API：MDM 运行时把 `ipc.json`（端口 + 每次启动都变的 token）
 * 写进它的数据目录，后端 `commands/mdm.rs` 读这个文件，连本机 TCP 端口后发一行
 * JSON `{token, url, silent: true}`。加下载这条命令在 API 关闭时也有效，
 * 不需要用户手动执行 `misterdownloadmanager-cli api on`。
 *
 * 和浏览器扩展一样，只能在 MDM **已经运行**时推送任务——不会去查找或拉起它。
 * 便携版的 ipc.json 藏在 MDM 自己的程序目录，无从得知，也不去猜安装路径。
 */

import { invoke } from '@tauri-apps/api/core'

/**
 * 探测 MDM 是否在运行（ipc.json 有效且本地端口在监听）。
 * @returns {Promise<{running: boolean}>}
 */
export async function getMdmStatus() {
  try {
    return await invoke('mdm_status')
  } catch {
    // 探测失败按"没在运行"处理：宁可提示用户先打开 MDM，也不要误报可用后点了没反应
    return { running: false }
  }
}

/**
 * 把下载任务交给 MDM。
 *
 * 传原始图床地址即可：后端会用与内置下载相同的 CDN 线路改写，
 * 保证用户在设置里选的「原始线路 / CDN 加速」对 MDM 同样生效。
 *
 * @returns {Promise<{running: boolean, sent: boolean, url: string, error: string|null}>}
 *   - sent=true：已交给 MDM，软件内不再显示进度
 *   - running=false：MDM 没在运行，url 为改写后的地址，调用方应提示并复制到剪贴板
 *   - error：MDM 在运行但推送失败（同样降级为复制地址）
 */
export async function sendToMdm(fileUrl) {
  return await invoke('mdm_send_download', { url: fileUrl })
}

/**
 * 复制文本到剪贴板。
 *
 * 用 navigator.clipboard 而不是额外插件：Tauri 的 WebView 以安全上下文运行，
 * 该 API 可用且不需要申请权限。失败时回退到隐藏 textarea + execCommand，
 * 覆盖剪贴板 API 被系统策略禁用的少数环境。
 */
export async function copyText(text) {
  try {
    // 个别 WebView 在窗口未聚焦时 clipboard.writeText 会长期 pending；
    // 不允许它阻塞后续 toast/兜底提示，2 秒内未完成就走 execCommand 回退。
    await Promise.race([
      navigator.clipboard.writeText(text),
      new Promise((_, reject) => setTimeout(() => reject(new Error('clipboard timeout')), 2000)),
    ])
    return true
  } catch {
    // 回退路径：老式选区复制，仅在上面的 API 不可用时走到
    try {
      const el = document.createElement('textarea')
      el.value = text
      el.setAttribute('readonly', '')
      el.style.position = 'fixed'
      el.style.opacity = '0'
      document.body.appendChild(el)
      el.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(el)
      return ok
    } catch {
      return false
    }
  }
}
