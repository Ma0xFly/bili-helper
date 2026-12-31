import { beforeEach, vi } from 'vitest'

// chrome.storage mock —— 对象形 get 只返回「请求键 + 默认值」，贴合 Chrome StorageArea.get
// 的真实语义（未请求键不回显），避免 mock 语义污染单测断言。运行环境为 Node，扩展 API 需显式注入。

type StorageKeys = string | string[] | Record<string, unknown> | null | undefined

/** chrome.storage.onChanged 的变更项（只覆盖测试用到的形状）。 */
interface StorageChange {
  oldValue?: unknown
  newValue?: unknown
}

type ChangeListener = (changes: Record<string, StorageChange>, areaName: string) => void

// chrome.storage.onChanged 是 chrome.storage 级的（不分 sync/local/session 重复注册），
// 广播时把 areaName 带给监听者——与真实扩展 API 同形。
const storageListeners = new Set<ChangeListener>()

function createStorageArea(areaName: string) {
  const store = new Map<string, unknown>()

  // 真实 chrome 在 set/remove/clear 后向监听者广播变更；同步触发即可，
  // 用例里 await set(...) 之后读到的状态与广播顺序一致。
  function emit(changes: Record<string, StorageChange>): void {
    if (Object.keys(changes).length === 0) return
    for (const listener of storageListeners) listener(changes, areaName)
  }

  const get = vi.fn(async (keys?: StorageKeys): Promise<Record<string, unknown>> => {
    if (keys == null) return Object.fromEntries(store)
    if (typeof keys === 'string') return store.has(keys) ? { [keys]: store.get(keys) } : {}
    if (Array.isArray(keys)) {
      const out: Record<string, unknown> = {}
      for (const key of keys) if (store.has(key)) out[key] = store.get(key)
      return out
    }
    // 对象形：默认值打底，已存键覆盖，不返回未请求键。
    const out: Record<string, unknown> = { ...keys }
    for (const key of Object.keys(keys)) if (store.has(key)) out[key] = store.get(key)
    return out
  })

  const set = vi.fn(async (items: Record<string, unknown>): Promise<void> => {
    const changes: Record<string, StorageChange> = {}
    for (const [key, value] of Object.entries(items)) {
      changes[key] = { oldValue: store.get(key), newValue: value }
      store.set(key, value)
    }
    emit(changes)
  })

  const remove = vi.fn(async (keys: string | string[]): Promise<void> => {
    const changes: Record<string, StorageChange> = {}
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      if (store.has(key)) changes[key] = { oldValue: store.get(key), newValue: undefined }
      store.delete(key)
    }
    emit(changes)
  })

  const clear = vi.fn(async (): Promise<void> => {
    const changes: Record<string, StorageChange> = {}
    for (const [key, value] of store) changes[key] = { oldValue: value, newValue: undefined }
    store.clear()
    emit(changes)
  })

  return { get, set, remove, clear, _store: store }
}

const sync = createStorageArea('sync')
const local = createStorageArea('local')
const session = createStorageArea('session')

// host 权限 mock：默认「都已授予/请求即同意」，单测按需覆写 contains / request。
// 覆写只影响当前用例，beforeEach 重置回默认值防止串扰。
const permissionsContains = vi.fn(async () => true)
const permissionsRequest = vi.fn(async () => true)

;(globalThis as unknown as { chrome: unknown }).chrome = {
  storage: {
    sync,
    local,
    session,
    onChanged: {
      addListener: vi.fn((listener: ChangeListener): void => {
        storageListeners.add(listener)
      }),
      removeListener: vi.fn((listener: ChangeListener): void => {
        storageListeners.delete(listener)
      }),
    },
  },
  permissions: {
    contains: permissionsContains,
    request: permissionsRequest,
  },
}

// 每个用例前清空存储与 mock 调用历史，避免用例间状态与调用次数串扰；
// 已安装的 storage 对象引用保持不变。
beforeEach(() => {
  vi.clearAllMocks()
  permissionsContains.mockReset()
  permissionsContains.mockResolvedValue(true)
  permissionsRequest.mockReset()
  permissionsRequest.mockResolvedValue(true)
  sync._store.clear()
  local._store.clear()
  session._store.clear()
  storageListeners.clear()
})