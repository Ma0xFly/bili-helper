// 端点 host 权限检测与恢复：Chrome 可能回收扩展的 host permissions（withholding），
// 此后任何对端点的 fetch 都会被浏览器直接拒绝，容易被误判成代理/网络问题。
// 这里只做两件事：把端点 URL 归约成 match pattern，并按 pattern 查/请求权限。
// 权限请求必须在用户点击手势内发起，调用方负责先同步进入 request，再做其它 await。

import { browser } from '../shared/browser'

type PermissionsApi = typeof browser.permissions

/** 本扩展 manifest 声明的 required host_permissions，作为按域名请求被拒时的回退。 */
const WILDCARD_ORIGINS = ['http://*/*', 'https://*/*']

// 未声明 origin 的报错文案因 Chromium 版本而异（not declared / invalid / only permissions
// specified in the manifest），用宽松匹配识别后只回退一次通配请求。
const UNDECLARED_ORIGIN_ERROR = /not declared|manifest|invalid/i

function permissionsApi(): PermissionsApi | undefined {
  try {
    return browser.permissions
  } catch {
    return undefined
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const { message } = error
    if (typeof message === 'string') return message
  }
  return String(error)
}

/** 从有效 http(s) URL 推导 Chrome match pattern（忽略端口与路径），去重、保序。 */
export function endpointOriginPatterns(urls: string[]): string[] {
  const patterns: string[] = []
  const seen = new Set<string>()
  for (const raw of urls) {
    const input = raw.trim()
    if (input === '') continue
    let url: URL
    try {
      url = new URL(input)
    } catch {
      continue
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue
    const pattern = `${url.protocol}//${url.hostname}/*`
    if (seen.has(pattern)) continue
    seen.add(pattern)
    patterns.push(pattern)
  }
  return patterns
}

/**
 * 逐个 pattern 检查 permissions.contains（contains 传多个 origins 是「全部满足才 true」，
 * 所以不能批量查）。API 不存在或调用异常时返回空数组，不抛错也不吓用户。
 */
export async function missingEndpointOrigins(urls: string[]): Promise<string[]> {
  const patterns = endpointOriginPatterns(urls)
  if (patterns.length === 0) return []
  const api = permissionsApi()
  if (!api) return []
  try {
    const missing: string[] = []
    for (const pattern of patterns) {
      const granted = await api.contains({ origins: [pattern] })
      if (!granted) missing.push(pattern)
    }
    return missing
  } catch {
    return []
  }
}

/** 权限请求结果：被用户拒绝时 granted=false（无 error）；异常时附带 error 文案。 */
export interface EndpointPermissionResult {
  granted: boolean
  error?: string
}

/**
 * 请求指定 origins 的 host 权限；空列表直接视为成功。
 * origins 不在声明范围时回退请求 manifest 的 http/https 通配权限一次；用户拒绝返回
 * {granted:false}（不重复弹窗），真正异常才带 error 文案。
 */
export async function requestEndpointOrigins(
  origins: string[],
): Promise<EndpointPermissionResult> {
  if (origins.length === 0) return { granted: true }
  const api = permissionsApi()
  if (!api || typeof api.request !== 'function') {
    return { granted: false, error: '站点访问权限 API 不可用' }
  }
  try {
    const granted = await api.request({ origins })
    return granted ? { granted: true } : { granted: false }
  } catch (error) {
    const message = errorMessage(error)
    if (!UNDECLARED_ORIGIN_ERROR.test(message)) {
      return { granted: false, error: message }
    }
    try {
      const granted = await api.request({ origins: WILDCARD_ORIGINS })
      return granted ? { granted: true } : { granted: false }
    } catch (fallbackError) {
      return { granted: false, error: errorMessage(fallbackError) }
    }
  }
}
