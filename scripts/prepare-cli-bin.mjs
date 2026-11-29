/**
 * 轻量准备 Tauri externalBin 占位文件，满足 tauri-build 在 dev/build 时
 * 对 `bundle.externalBin` 路径存在性的校验。
 *
 * 不编译 CLI（那由 build-cli.mjs 完成）；只创建空占位。用于：
 *   - beforeDevCommand：全新克隆后 `pnpm tauri dev` 也能启动；
 *   - build-cli.mjs：cargo build 前先满足 build.rs 校验。
 *
 * 产物位于 .gitignore 的 src-tauri/binaries/，不入库。
 */
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

function targetTriple() {
  if (process.env.SFMMM_CLI_TARGET) return process.env.SFMMM_CLI_TARGET.trim()
  if (process.platform === 'win32') return 'x86_64-pc-windows-msvc'
  if (process.platform === 'darwin') return 'x86_64-apple-darwin'
  return 'x86_64-unknown-linux-gnu'
}

const triple = targetTriple()
const named = process.platform === 'win32' ? `sfmmm-${triple}.exe` : `sfmmm-${triple}`
const binariesDir = path.join(ROOT, 'src-tauri', 'binaries')
mkdirSync(binariesDir, { recursive: true })
const dest = path.join(binariesDir, named)
if (!existsSync(dest)) closeSync(openSync(dest, 'w'))
