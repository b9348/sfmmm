/**
 * 兼容层：本地模组页面原有的 useInstalledMods 接口保持不变，
 * 实际数据由全局 UpdateCenterProvider 提供，切 tab 不再重复请求 db_check_updates。
 *
 * @returns {{
 *   installed: Set<string>,
 *   updates: Map<string, string>,
 *   modDetails: Map<string, object>,
 *   cloudInfo: Map<string, object>,
 *   loading: boolean
 * }}
 */

import { useUpdateCenter } from '../contexts/UpdateCenterContext'

export function useInstalledMods() {
  const { installed, updates, modDetails, cloudInfo, loading } = useUpdateCenter()
  return { installed, updates, modDetails, cloudInfo, loading }
}
