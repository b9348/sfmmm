/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState, useCallback, useEffect, useRef } from 'react'
import { listen } from '@tauri-apps/api/event'
import { invoke } from '@tauri-apps/api/core'
import { getUnreadCount } from '../services/workshopApi'
import { useAuth } from './useAuth'
import { setWsState as pushWsState } from '../services/netStatus'
import { bestEffort } from '../services/appError'
import { detectPlatform } from '../hooks/usePlatform'
import i18n from '../i18n'
import {
  applyWinToastSettings,
  persistWinToastEnabled,
  readWinToastEnabled,
} from '../services/winToast'

const NotificationContext = createContext(null)

export function NotificationProvider({ children }) {
  const { user } = useAuth()
  // 分类未读数：{ applications, notifications, messages }（点赞/评分无未读概念）
  const [unread, setUnread] = useState({ applications: 0, notifications: 0, messages: 0 })
  // 每次收到推送或重连成功 +1：通知页据此刷新可见列表（不做业务去重）
  const [notifySeq, setNotifySeq] = useState(0)
  // 通知长连接状态；同时写入 netStatus 信号灯，不单独做诊断入口
  const [wsState, setWsState] = useState(null)
  // Windows 通知中心开关（默认关）；Rust 侧只有进程内快照，这里是唯一真源
  const [winToastEnabled, setWinToastEnabled] = useState(false)
  const winToastEnabledRef = useRef(false)

  const refreshUnread = useCallback(async (userId) => {
    if (!userId) {
      setUnread({ applications: 0, notifications: 0, messages: 0 })
      return
    }
    const res = await bestEffort(getUnreadCount(userId), '拉取未读数')
    if (!res) return
    setUnread({
      applications: res.applications || 0,
      notifications: res.notifications || 0,
      messages: res.messages || 0,
    })
  }, [])

  // 事件回调里不直接依赖最新闭包：用 ref 拿当前登录用户与刷新函数
  const userRef = useRef(user)
  const refreshRef = useRef(refreshUnread)
  useEffect(() => {
    userRef.current = user
  }, [user])
  useEffect(() => {
    refreshRef.current = refreshUnread
  }, [refreshUnread])

  useEffect(() => {
    let disposed = false
    let unNotify = null
    let unState = null
    let timer = null

    const bump = () => {
      if (disposed) return
      const userId = userRef.current?.user_id
      if (!userId) return
      setNotifySeq((seq) => seq + 1)
      refreshRef.current(userId)
    }
    // 一次事件风暴（多人同时评论）合并成一次刷新
    const scheduleRefresh = () => {
      if (!userRef.current?.user_id) return
      clearTimeout(timer)
      timer = setTimeout(bump, 500)
    }

    listen('cloud-notify', (ev) => {
      // 公告广播复用同一通道，但只触发公告重拉，不刷新通知未读数。
      if (ev.payload?.scope === 'announcements') return
      scheduleRefresh()
    })
      .then((un) => {
        if (disposed) un()
        else unNotify = un
      })
      .catch((e) => console.warn('[notify] 通知事件监听失败:', e))

    listen('cloud-notify-state', (ev) => {
      if (disposed) return
      const payload = ev.payload || {}
      setWsState(payload.state || null)
      // 复用全局信号灯：推送掉线/鉴权失效直接反映到同一颗灯
      pushWsState(payload)
      // 重连成功后补偿一次：断线期间的事件已经丢了
      if (payload.state === 'connected') scheduleRefresh()
    })
      .then((un) => {
        if (disposed) un()
        else unState = un
      })
      .catch((e) => console.warn('[notify] 连接状态监听失败:', e))

    // 网络恢复：提前结束退避，不必等满 60s
    const onOnline = () => {
      invoke('notify_ws_wake').catch(() => {})
    }
    window.addEventListener('online', onOnline)
    // React 可能晚于 Rust 建连才订阅：主动取一次最近状态，避免信号灯停在 unknown
    onOnline()

    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
      unNotify?.()
      unState?.()
      window.removeEventListener('online', onOnline)
    }
  }, [])

  // 桌面通知：挂载时把落库的开关与当前语言文案同步给 Rust；切语言时只重送文案。
  // 开关本身不跟随语言，切语言不会把开关状态改掉。
  const isWindows = detectPlatform().isWindows
  useEffect(() => {
    if (!isWindows) return undefined
    let disposed = false

    const apply = (enabled) => {
      winToastEnabledRef.current = enabled
      if (!disposed) setWinToastEnabled(enabled)
    }

    // 读库与推 Rust 合成一步：只有推成功才把开关显示成「开」，
    // 否则会出现「界面开着、实际不弹」的静默错位。
    bestEffort(async () => {
      const enabled = await readWinToastEnabled()
      await applyWinToastSettings(enabled)
      return enabled
    }, '读取桌面通知开关').then((enabled) => {
      if (disposed || typeof enabled !== 'boolean') return
      apply(enabled)
    })

    const onLanguageChanged = () => {
      bestEffort(() => applyWinToastSettings(winToastEnabledRef.current), '同步桌面通知文案')
    }
    i18n.on('languageChanged', onLanguageChanged)
    return () => {
      disposed = true
      i18n.off('languageChanged', onLanguageChanged)
    }
  }, [isWindows])

  // 先改 Rust（真正决定弹不弹），再落库；落库失败就把 Rust 拨回去，
  // 避免出现「界面开着、实际不弹」的静默错位。
  const toggleWinToast = useCallback(async (next) => {
    const want = Boolean(next)
    await applyWinToastSettings(want)
    try {
      await persistWinToastEnabled(want)
    } catch (e) {
      await applyWinToastSettings(!want).catch(() => {})
      throw e
    }
    winToastEnabledRef.current = want
    setWinToastEnabled(want)
  }, [])

  return (
    <NotificationContext.Provider
      value={{ unread, refreshUnread, notifySeq, wsState, winToastEnabled, toggleWinToast }}
    >
      {children}
    </NotificationContext.Provider>
  )
}

export function useNotification() {
  const ctx = useContext(NotificationContext)
  if (!ctx) throw new Error('useNotification must be used within NotificationProvider')
  return ctx
}
