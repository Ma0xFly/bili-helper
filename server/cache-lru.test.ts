// 服务端向量缓存的 LRU 上限：多用户/长跑时窗口向量按视频累积，必须按「最久未用」有界驱逐。
// 只治理 RAG 向量缓存键（biliHelperRagVectorCache:*），诊断日志/检测结果缓存/用户词库不参与——
// 它们各自已有环形或固定上限，被这里的驱逐误删反而丢排障数据。
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CACHE_PREFIX } from '../modules/ai/rag/cache'
import { createLruLimitedStorage } from './cache-lru'
import { createFileStorage, createMemoryStorage, installStorageShim } from './storage'

function cacheKey(name: string): string {
  return `${CACHE_PREFIX}windows:${name}`
}

/** 取出底层存储里当前的全部缓存键（排序后便于断言）。 */
async function cacheKeys(storage: { get(keys: null): Promise<Record<string, unknown>> }): Promise<string[]> {
  const all = await storage.get(null)
  return Object.keys(all)
    .filter((key) => key.startsWith(CACHE_PREFIX))
    .sort()
}

function tempFile(): { file: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'bh-cache-lru-'))
  return { dir, file: join(dir, 'cache.json') }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createLruLimitedStorage（向量缓存条数上限）', () => {
  it('超过上限按最久未用驱逐：写入最久未读的键先走', async () => {
    const base = createMemoryStorage()
    const storage = createLruLimitedStorage(base, 3)
    await storage.set({ [cacheKey('a')]: 1, [cacheKey('b')]: 2, [cacheKey('c')]: 3 })
    await storage.get(cacheKey('a')) // a 刚被用过，不再是「最久未用」

    await storage.set({ [cacheKey('d')]: 4 })

    expect(await cacheKeys(storage)).toEqual(['a', 'c', 'd'].map(cacheKey).sort())
    expect(await storage.get(cacheKey('b'))).toEqual({})
    // 读取不影响命中值本身。
    expect(await storage.get(cacheKey('a'))).toEqual({ [cacheKey('a')]: 1 })
  })

  it('一次写入多个键也收敛到上限', async () => {
    const base = createMemoryStorage()
    const storage = createLruLimitedStorage(base, 2)
    await storage.set({ [cacheKey('a')]: 1, [cacheKey('b')]: 2, [cacheKey('c')]: 3 })
    expect(await cacheKeys(storage)).toHaveLength(2)
    // 最新写入的 c 一定保留；a/b 中淘汰最旧的一个。
    expect(await storage.get(cacheKey('c'))).toEqual({ [cacheKey('c')]: 3 })
  })

  it('只统计向量缓存键：诊断日志/检测结果缓存等键不占名额、也不被驱逐', async () => {
    const base = createMemoryStorage({
      aiFailureLog: [{ time: 1, message: '上游认证失败' }],
      'biliHelperDetectCache:BV1:1': { ads: [] },
    })
    const storage = createLruLimitedStorage(base, 2)
    await storage.set({ [cacheKey('a')]: 1, [cacheKey('b')]: 2 })
    await storage.set({ [cacheKey('c')]: 3 })
    const all = await storage.get(null)
    expect(all.aiFailureLog).toBeDefined()
    expect(all['biliHelperDetectCache:BV1:1']).toBeDefined()
    expect(await cacheKeys(storage)).toHaveLength(2)
  })

  it('remove 与 clear 同步维护索引，不会把已删键算进上限', async () => {
    const base = createMemoryStorage()
    const storage = createLruLimitedStorage(base, 2)
    await storage.set({ [cacheKey('a')]: 1, [cacheKey('b')]: 2 })
    await storage.remove(cacheKey('a'))
    await storage.set({ [cacheKey('c')]: 3, [cacheKey('d')]: 4 })
    // 已删的 a 不再占名额：c、d 写入后应只淘汰 b。
    expect(await cacheKeys(storage)).toEqual(['c', 'd'].map(cacheKey).sort())
  })

  it('重启后命中已有缓存，并按落盘顺序继续 LRU；上限调小后启动即收敛', async () => {
    const { file, dir } = tempFile()
    try {
      const first = createLruLimitedStorage(createFileStorage({ file }), 3)
      await first.set({ [cacheKey('a')]: 1, [cacheKey('b')]: 2, [cacheKey('c')]: 3 })
      await first.flush()
      expect(existsSync(file)).toBe(true)

      // 重启：上限调小为 2，首次访问即按落盘顺序把最旧的 a 收敛掉；b/c 仍命中（不全量重算）。
      const second = createLruLimitedStorage(createFileStorage({ file }), 2)
      expect(await second.get(cacheKey('b'))).toEqual({ [cacheKey('b')]: 2 })
      expect(await cacheKeys(second)).toEqual(['b', 'c'].map(cacheKey).sort())

      await second.set({ [cacheKey('d')]: 4 })
      // b 刚被读过（最近使用），本轮淘汰的是重启后最久未用的 c。
      expect(await cacheKeys(second)).toEqual(['b', 'd'].map(cacheKey).sort())
      await second.flush()

      // 再次重启：上限内的条目仍在，且值没被落盘过程破坏。
      const third = createLruLimitedStorage(createFileStorage({ file }), 2)
      expect(await third.get(cacheKey('d'))).toEqual({ [cacheKey('d')]: 4 })
      expect(JSON.parse(readFileSync(file, 'utf8'))[cacheKey('d')]).toBe(4)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('脏数据容错：缓存键值形状任意也能计数/驱逐，不抛错', async () => {
    const { file, dir } = tempFile()
    try {
      const base = createFileStorage({ file })
      await base.set({
        [cacheKey('broken')]: null,
        [cacheKey('weird')]: 'not-an-entry',
      })
      await base.flush()

      const storage = createLruLimitedStorage(createFileStorage({ file }), 1)
      await storage.set({ [cacheKey('fresh')]: 1 })
      expect(await cacheKeys(storage)).toEqual([cacheKey('fresh')])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('文件损坏时按空缓存启动，上限照常生效', async () => {
    const { file, dir } = tempFile()
    try {
      const base = createFileStorage({ file })
      await base.set({ [cacheKey('a')]: 1 })
      await base.flush()
      // 模拟进程在写一半时被杀留下的截断文件。
      writeFileSync(file, '{"截断', 'utf8')

      const storage = createLruLimitedStorage(createFileStorage({ file }), 1)
      await storage.set({ [cacheKey('b')]: 2 })
      expect(await cacheKeys(storage)).toEqual([cacheKey('b')])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('installStorageShim 接线（LRU + 落盘）', () => {
  it('配置上限后 chrome.storage.local 自动按上限驱逐，flush 落盘的是驱逐后的快照', async () => {
    const originalChrome = (globalThis as { chrome?: unknown }).chrome
    const { file, dir } = tempFile()
    try {
      const local = installStorageShim({ file, maxCacheEntries: 2 })
      await local.set({ [cacheKey('a')]: 1, [cacheKey('b')]: 2, [cacheKey('c')]: 3 })
      await local.flush()
      const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
      expect(Object.keys(persisted).sort()).toEqual(['b', 'c'].map(cacheKey).sort())
    } finally {
      ;(globalThis as { chrome?: unknown }).chrome = originalChrome
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
