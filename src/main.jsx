import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import { initImageProxy } from './services/imageProxy'
import { primeModDetailCollapseCache } from './hooks/useModDetailCollapse'

// 图片代理端口在 Rust setup 阶段已绑定；这里拿到 base 后再挂载首屏，
// 避免第一屏图片已经用直链渲染后又无法自动切回代理 URL。
// 折叠态是详情页首帧就要用的同步状态，和图片代理一起预热：
// 否则冷启动首次打开已折叠的 Mod 会先按默认展开渲染一帧再收起。
Promise.all([
  initImageProxy().catch(() => {}),
  primeModDetailCollapseCache(),
]).finally(() => {
  // 不使用 StrictMode：开发模式下它会双重调用 useEffect/渲染（首次挂载-卸载-再挂载），
  // 导致页面查询、事件监听等副作用重复执行两次；本项目以发布版行为为准，直接单次挂载。
  createRoot(document.getElementById('root')).render(
    <App />
  )
})