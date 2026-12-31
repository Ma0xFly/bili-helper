import { describe, expect, it, vi } from 'vitest'
import {
  endpointOriginPatterns,
  missingEndpointOrigins,
  requestEndpointOrigins,
} from './host-permissions'

type PermissionFn = (permissions: chrome.permissions.Permissions) => Promise<boolean>

/** chrome.permissions mock 来自 tests/setup.ts，按需在用例内覆写。 */
function permissionsApi() {
  return {
    contains: vi.mocked(chrome.permissions.contains as PermissionFn),
    request: vi.mocked(chrome.permissions.request as PermissionFn),
  }
}

describe('endpointOriginPatterns', () => {
  it('带端口与路径的 http(s) URL 归约为 host match pattern，去重并保持顺序', () => {
    expect(
      endpointOriginPatterns([
        'http://127.0.0.1:3425/v1',
        'http://localhost:3425/v1',
        'https://api.example.com/v1/chat?x=1',
        'http://127.0.0.1:9999/other',
      ]),
    ).toEqual(['http://127.0.0.1/*', 'http://localhost/*', 'https://api.example.com/*'])
  })

  it('跳过空串、非法 URL 与非 http(s) 协议', () => {
    expect(
      endpointOriginPatterns([
        '',
        '   ',
        'not a url',
        'ftp://files.example.com/a',
        'file:///tmp/x',
        'javascript:alert(1)',
        ' https://ok.example/v1 ',
      ]),
    ).toEqual(['https://ok.example/*'])
  })
})

describe('missingEndpointOrigins', () => {
  it('逐个 pattern 调 contains，只返回未授予的 patterns', async () => {
    const { contains } = permissionsApi()
    const calls: unknown[] = []
    contains.mockImplementation(async (details: { origins?: string[] }) => {
      calls.push(details)
      const origins = details.origins ?? []
      return origins[0] !== 'http://127.0.0.1/*'
    })

    const missing = await missingEndpointOrigins([
      'https://ok.example/v1',
      'http://127.0.0.1:3425/v1',
      'http://localhost:3425/v1',
      'http://127.0.0.1:9999/other',
    ])

    expect(missing).toEqual(['http://127.0.0.1/*'])
    expect(calls).toEqual([
      { origins: ['https://ok.example/*'] },
      { origins: ['http://127.0.0.1/*'] },
      { origins: ['http://localhost/*'] },
    ])
  })

  it('全部已授予时返回空数组', async () => {
    await expect(missingEndpointOrigins(['https://ok.example/v1'])).resolves.toEqual([])
  })

  it('contains 调用抛错时返回空数组，不向调用方抛错', async () => {
    const { contains } = permissionsApi()
    contains.mockRejectedValue(new Error('permissions unavailable'))
    await expect(missingEndpointOrigins(['https://ok.example/v1'])).resolves.toEqual([])
  })

  it('permissions API 不存在时返回空数组', async () => {
    const chromeApi = globalThis.chrome as unknown as Record<string, unknown>
    const originalPermissions = chromeApi.permissions
    delete chromeApi.permissions
    try {
      await expect(missingEndpointOrigins(['https://ok.example/v1'])).resolves.toEqual([])
    } finally {
      chromeApi.permissions = originalPermissions
    }
  })
})

describe('requestEndpointOrigins', () => {
  it('空 origins 直接返回 granted:true 且不调用 request', async () => {
    const { request } = permissionsApi()
    await expect(requestEndpointOrigins([])).resolves.toEqual({ granted: true })
    expect(request).not.toHaveBeenCalled()
  })

  it('请求成功返回 granted:true', async () => {
    const { request } = permissionsApi()
    request.mockResolvedValue(true)
    await expect(requestEndpointOrigins(['http://127.0.0.1/*'])).resolves.toEqual({
      granted: true,
    })
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith({ origins: ['http://127.0.0.1/*'] })
  })

  it('用户拒绝时返回 granted:false 且不重复弹窗', async () => {
    const { request } = permissionsApi()
    request.mockResolvedValue(false)
    await expect(requestEndpointOrigins(['http://127.0.0.1/*'])).resolves.toEqual({
      granted: false,
    })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('origins 未在 manifest 声明时回退请求 http/https 通配权限一次', async () => {
    const { request } = permissionsApi()
    request.mockRejectedValueOnce(new Error('Origin is not declared in the manifest'))
    request.mockResolvedValueOnce(true)

    await expect(requestEndpointOrigins(['http://127.0.0.1/*'])).resolves.toEqual({
      granted: true,
    })
    expect(request.mock.calls).toEqual([
      [{ origins: ['http://127.0.0.1/*'] }],
      [{ origins: ['http://*/*', 'https://*/*'] }],
    ])
  })

  it('回退通配权限被用户拒绝时返回 granted:false 且只回退一次', async () => {
    const { request } = permissionsApi()
    request.mockRejectedValueOnce(new Error('Invalid value for origin pattern'))
    request.mockResolvedValueOnce(false)

    await expect(requestEndpointOrigins(['http://127.0.0.1/*'])).resolves.toEqual({
      granted: false,
    })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('回退通配请求也抛错时返回 error 而不抛错', async () => {
    const { request } = permissionsApi()
    request.mockRejectedValueOnce(new Error('not declared'))
    request.mockRejectedValueOnce(new Error('wildcard request failed'))

    await expect(requestEndpointOrigins(['http://127.0.0.1/*'])).resolves.toEqual({
      granted: false,
      error: 'wildcard request failed',
    })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('非声明范围类错误不触发通配回退，直接返回 error', async () => {
    const { request } = permissionsApi()
    request.mockRejectedValue(new Error('permission prompt failed'))

    await expect(requestEndpointOrigins(['http://127.0.0.1/*'])).resolves.toEqual({
      granted: false,
      error: 'permission prompt failed',
    })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('permissions API 不存在时返回 error 而不抛错', async () => {
    const chromeApi = globalThis.chrome as unknown as Record<string, unknown>
    const originalPermissions = chromeApi.permissions
    delete chromeApi.permissions
    try {
      const result = await requestEndpointOrigins(['http://127.0.0.1/*'])
      expect(result.granted).toBe(false)
      expect(result.error).toBeTruthy()
    } finally {
      chromeApi.permissions = originalPermissions
    }
  })
})
