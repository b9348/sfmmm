/**
 * 评论附件：BepInEx 日志仍由固定路径探测（快速定位），也支持用户自由选择任意文件。
 * 两者都走图床的 R2 预签名直传，服务端统一按 `sfm/logs` 的 2 MiB / 7 天策略登记与清理。
 */

import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { dbCall } from './dbCall'

export const GAME_LOG_RELATIVE_PATH = 'BepInEx\\LogOutput.log'
export const MAX_GAME_LOG_BYTES = 2 * 1024 * 1024

/** @returns {Promise<{game_path:string,path:string,exists:boolean,size:number,modified_at:number|null}>} */
export function inspectGameLog() {
  return invoke('inspect_game_log')
}

/**
 * 上传固定路径的日志文件；`onProgress(loaded,total,speed)` 与图床上传同一事件。
 * @returns {Promise<{url:string,size:number,file_name:string}>}
 */
export async function uploadGameLog(onProgress) {
  const uploadId = `log_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
  let unlisten
  try {
    if (onProgress) {
      unlisten = await listen('imgbed-upload-progress', (event) => {
        const { upload_id: id, loaded, total, speed } = event.payload || {}
        if (id !== uploadId || !total) return
        onProgress(loaded, total, speed || 0)
      })
    }
    const res = await invoke('upload_game_log', { upload_id: uploadId })
    return res
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err))
  } finally {
    unlisten?.()
  }
}

/** 移除尚未提交的日志（已落库的日志由服务端 7 天任务回收）。 */
export async function deleteGameLog(url) {
  if (!url) return
  try {
    await dbCall('db_delete_imgbed_file', { file_url: url })
  } catch (e) {
    console.warn('删除未提交日志失败:', url, e)
  }
}
