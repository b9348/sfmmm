// 为 Android release 注入只放行环回地址的 network security config。
//
// 图片图种代理监听 127.0.0.1 的明文 HTTP；Tauri 模板默认 release
// usesCleartextTraffic=false，WebView 会拦掉代理请求，前端回退到图种直链后
// 只能看到外层封面。这里只放行 127.0.0.1 / localhost，其它域名仍按 targetSdk
// 默认禁止明文，不把整个 APK 的明文开关打开。
//
// 用法：在 `pnpm tauri android init` 之后、`pnpm tauri android build` 之前执行。

import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const androidMain = path.join(root, 'src-tauri', 'gen', 'android', 'app', 'src', 'main')
const manifestPath = path.join(androidMain, 'AndroidManifest.xml')
const xmlDir = path.join(androidMain, 'res', 'xml')
const configPath = path.join(xmlDir, 'network_security_config.xml')

const config = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <!-- 仅图片图种代理的环回地址允许明文；其余域名沿用平台默认（targetSdk 28+ 禁止明文）。 -->
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="false">127.0.0.1</domain>
        <domain includeSubdomains="false">localhost</domain>
    </domain-config>
</network-security-config>
`

if (!fs.existsSync(manifestPath)) {
  console.error(`[android-patch] 找不到 ${manifestPath}，请先执行 pnpm tauri android init`)
  process.exit(1)
}

fs.mkdirSync(xmlDir, { recursive: true })
fs.writeFileSync(configPath, config, 'utf8')

let manifest = fs.readFileSync(manifestPath, 'utf8')
if (!manifest.includes('android:networkSecurityConfig')) {
  if (!/<application\b/.test(manifest)) {
    console.error('[android-patch] AndroidManifest.xml 里没有 <application> 标签')
    process.exit(1)
  }
  manifest = manifest.replace(
    /<application\b/,
    '<application\n        android:networkSecurityConfig="@xml/network_security_config"'
  )
  fs.writeFileSync(manifestPath, manifest, 'utf8')
  console.log('[android-patch] 已写入 loopback network security config 并挂到 <application>')
} else {
  console.log('[android-patch] AndroidManifest.xml 已有 networkSecurityConfig，跳过')
}
