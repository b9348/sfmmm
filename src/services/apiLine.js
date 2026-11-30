/**
 * 云接口线路（主域名 / 备用域名）。
 *
 * 线路选择与首次探测都在 Rust 侧完成（src-tauri/src/api.rs）：首次启动并行探测
 * `/health`，可用且最快者生效并落盘；之后启动直接沿用，不再探测。
 * 这里只做 invoke 封装，不缓存状态，避免与后端不一致。
 */

import { invoke } from '@tauri-apps/api/core'

export function getApiLineStatus() {
  return invoke('api_line_status')
}

/** mode: 'auto'（重新探测）/ 'primary'（线路 1）/ 'alt'（线路 2） */
export function setApiLineMode(mode) {
  return invoke('api_line_set', { mode })
}
