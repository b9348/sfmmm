/**
 * 构建 sfmmm CLI 并复制为 Tauri externalBin 要求的命名格式。
 *
 *   pnpm cli:build
 *
 * Tauri 的 externalBin `"binaries/sfmmm"` 会按
 * `sfmmm-<target-triple>[.exe]` 查找文件，并在打包时去掉 triple 后缀，
 * 安装后得到 `sfmmm.exe`。本脚本负责：
 *   1. cargo build --release --bin sfmmm
 *   2. 把 target/release/sfmmm.exe 复制到 src-tauri/binaries/ 下并加上 triple。
 *
 * 产物位于 .gitignore 的 src-tauri/binaries/，不入库。
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// 先创建 externalBin 占位，满足 tauri-build 的校验（dev/build 都会检查）
await import('./prepare-cli-bin.mjs')

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const CARGO = process.platform === 'win32' ? 'cargo.exe' : 'cargo'

// 当前构建目标的 triple：优先显式环境变量，其次用 rustc -vV 探测，最后按平台兜底。
function targetTriple() {
  if (process.env.SFMMM_CLI_TARGET) return process.env.SFMMM_CLI_TARGET.trim()
  try {
    const out = execFileSync('rustc', ['-vV'], { encoding: 'utf8' })
    const hit = out.match(/^host:\s*(\S+)/m)
    if (hit) return hit[1]
  } catch {
    // rustc 不在 PATH 时走兜底
  }
  if (process.platform === 'win32') return 'x86_64-pc-windows-msvc'
  if (process.platform === 'darwin') return 'x86_64-apple-darwin'
  return 'x86_64-unknown-linux-gnu'
}

const triple = targetTriple()
const exe = process.platform === 'win32' ? 'sfmmm.exe' : 'sfmmm'
const built = path.join(ROOT, 'src-tauri', 'target', 'release', exe)
const binariesDir = path.join(ROOT, 'src-tauri', 'binaries')
const named = process.platform === 'win32' ? `sfmmm-${triple}.exe` : `sfmmm-${triple}`

const dest = path.join(binariesDir, named)

console.log(`[cli] cargo build --release --bin sfmmm（目标 ${triple}）`)
execFileSync(CARGO, ['build', '--release', '--bin', 'sfmmm'], {
  cwd: path.join(ROOT, 'src-tauri'),
  stdio: 'inherit',
})

if (!existsSync(built)) {
  throw new Error(`[cli] 未找到构建产物：${built}`)
}
copyFileSync(built, dest)
console.log(`[cli] 已复制 CLI 到 ${path.relative(ROOT, dest)}`)
