import { deleteConfigs, getConfigs, setConfig } from '../services/dbHelper'

const USER_CONFIG_KEYS = ['cloud_user_id', 'cloud_username', 'cloud_r2_enabled', 'cloud_avatar']

export async function loadUserFromDb() {
  try {
    const map = await getConfigs(USER_CONFIG_KEYS)
    if (map.cloud_user_id && map.cloud_username) {
      return { user_id: Number(map.cloud_user_id), username: map.cloud_username, r2_enabled: map.cloud_r2_enabled === '1', avatar: map.cloud_avatar || null }
    }
    return null
  } catch {
    return null
  }
}

export async function saveUserToDb(user) {
  try {
    await setConfig('cloud_user_id', String(user.user_id))
    await setConfig('cloud_username', user.username)
    await setConfig('cloud_r2_enabled', user.r2_enabled ? '1' : '0')
    await setConfig('cloud_avatar', user.avatar || '')
  } catch (e) {
    console.error('Failed to persist cloud user:', e)
  }
}

export async function clearUserFromDb() {
  try {
    await deleteConfigs(USER_CONFIG_KEYS)
  } catch (e) {
    console.error('Failed to clear cloud user:', e)
  }
}
