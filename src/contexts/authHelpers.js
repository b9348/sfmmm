import { deleteConfigs, getConfigs, setConfig } from '../services/dbHelper'
import { bestEffort } from '../services/appError'

const USER_CONFIG_KEYS = ['cloud_user_id', 'cloud_username', 'cloud_r2_enabled', 'cloud_avatar']

export async function loadUserFromDb() {
  // 本地配置读不出来只意味着「没有登录态」，不该阻断启动
  const map = await bestEffort(getConfigs(USER_CONFIG_KEYS), '读取云账号')
  if (map?.cloud_user_id && map?.cloud_username) {
    return {
      user_id: Number(map.cloud_user_id),
      username: map.cloud_username,
      r2_enabled: map.cloud_r2_enabled === '1',
      avatar: map.cloud_avatar || null,
    }
  }
  return null
}

export async function saveUserToDb(user) {
  await bestEffort(async () => {
    await setConfig('cloud_user_id', String(user.user_id))
    await setConfig('cloud_username', user.username)
    await setConfig('cloud_r2_enabled', user.r2_enabled ? '1' : '0')
    await setConfig('cloud_avatar', user.avatar || '')
  }, '持久化云账号')
}

export async function clearUserFromDb() {
  await bestEffort(deleteConfigs(USER_CONFIG_KEYS), '清除云账号')
}
