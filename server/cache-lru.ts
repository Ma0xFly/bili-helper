// 向量缓存的 LRU 条数上限（服务端专用）：多用户/长跑时窗口向量按「视频 × 模型 × 端点」累积，
// 条数必须有界，超出按「最久未用」驱逐。只治理 RAG 向量缓存键（CACHE_PREFIX），
// 诊断日志/检测结果缓存/用户词库各自已有环形或固定上限，不参与这里的计数与驱逐。
//
// 「最近使用」在进程内精确维护（显式点名读 + 写入都算一次使用），重启后按落盘文件的键顺序
// 近似为写入先后——只影响淘汰顺序，不影响正确性（被驱逐的条目下次访问重算即可）。
//
// 为什么包在存储层而不是改 cache.ts 的读写口：端上与服务端要跑同一份缓存代码（键构造/命中
// 判定零分叉，见 storage.ts 注释），有界性只是服务端部署形态才需要的策略，放这一层职责最清。

import { CACHE_PREFIX } from '../modules/ai/rag/cache'
import type { FileStorage } from './storage'

/**
 * 给存储加 LRU 条数上限。`maxEntries` 必须是正整数（由 config 保证）；非正数时不做限制，
 * 返回原存储（防御性：配置写错也不能把缓存全清空）。
 */
export function createLruLimitedStorage(base: FileStorage, maxEntries: number): FileStorage {
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) return base

  /** 缓存键 → 最近一次使用/写入的逻辑时钟。 */
  const lastUsed = new Map<string, number>()
  let clock = 0
  let ready: Promise<void> | null = null

  function isManaged(key: string): boolean {
    return key.startsWith(CACHE_PREFIX)
  }

  function touch(key: string): void {
    if (lastUsed.has(key)) lastUsed.set(key, ++clock)
  }

  async function enforce(): Promise<void> {
    while (lastUsed.size > maxEntries) {
      let oldestKey: string | undefined
      let oldestTick = Number.POSITIVE_INFINITY
      for (const [key, tick] of lastUsed) {
        if (tick < oldestTick) {
          oldestTick = tick
          oldestKey = key
        }
      }
      if (oldestKey === undefined) return
      lastUsed.delete(oldestKey)
      await base.remove(oldestKey)
    }
  }

  /**
   * 首次访问时从底层存储建立索引：落盘文件可能来自旧版本（条目多于当前上限），
   * 建立索引后立刻收敛到上限，避免「上限调小了却要等下一次写入才生效」。
   */
  function ensureReady(): Promise<void> {
    ready ??= (async () => {
      const all = await base.get(null)
      for (const key of Object.keys(all)) {
        if (isManaged(key)) lastUsed.set(key, ++clock)
      }
      await enforce()
    })()
    return ready
  }

  return {
    async get(keys) {
      await ensureReady()
      const result = await base.get(keys)
      // 只有「明确点名」的读才算使用；get(null) 是清理/扫描用的全量读，不能把整个缓存刷热
      //（否则每次检测前的 prune 扫描都会让 LRU 退化为插入顺序）。
      if (typeof keys === 'string') touch(keys)
      else if (Array.isArray(keys)) for (const key of keys) touch(key)
      return result
    },
    async set(items) {
      await ensureReady()
      await base.set(items)
      for (const key of Object.keys(items)) {
        if (isManaged(key)) lastUsed.set(key, ++clock)
      }
      await enforce()
    },
    async remove(keys) {
      await ensureReady()
      await base.remove(keys)
      for (const key of Array.isArray(keys) ? keys : [keys]) lastUsed.delete(key)
    },
    async clear() {
      await ensureReady()
      await base.clear()
      lastUsed.clear()
    },
    async flush() {
      try {
        await ensureReady()
      } finally {
        // ensureReady 出错也要把底层已有的去抖写入冲出去（缓存落盘兜底优先）。
        await base.flush()
      }
    },
  }
}
