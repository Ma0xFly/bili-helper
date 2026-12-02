// RAG 向量缓存的唯一读写口：一律存 browser.storage.local（其他层禁止直接操作这些键）。
// 每个复合键一条独立存储键（无读改写竞态：语料/窗口两路并发写入互不覆盖）；
// 窗口条目额外携带窗口文本哈希参与命中判定（字幕修正后旧向量自动失效）。
// 读失败视为未命中、写失败静默吞掉——缓存是加速器，绝不把检索链路带崩。
import { browser } from '../../shared/browser'

/** 存储键前缀；导出供服务端存储层识别「哪些键算向量缓存」（LRU 只治理这一族键）。 */
export const CACHE_PREFIX = 'biliHelperRagVectorCache:'
const WINDOW_PREFIX = `${CACHE_PREFIX}windows:`
const CORPUS_PREFIX = `${CACHE_PREFIX}corpus:`

/** 缓存条目：窗口向量附文本哈希（语料条目不带哈希）。 */
export interface VectorCacheEntry {
  vectors: number[][]
  /** 窗口文本哈希；与当前字幕切块结果不一致即视为未命中。 */
  textHash?: string
}

export type RagVectorCache = Record<string, VectorCacheEntry>

function storageKey(key: string): string {
  return `${CACHE_PREFIX}${key}`
}

/** 语料向量键：嵌入模型名 + baseUrl + 语料内容哈希，任一变化全量重算。 */
export function corpusVectorKey(params: {
  model: string
  baseUrl: string
  corpusHash: string
}): string {
  return `corpus:${params.model}:${params.baseUrl}:${params.corpusHash}`
}

/** 窗口向量键：bvid:cid + 模型名 + baseUrl；换视频/换模型/换端点即失效。 */
export function windowVectorKey(params: {
  videoKey: string
  model: string
  baseUrl: string
}): string {
  return `windows:${params.videoKey}:${params.model}:${params.baseUrl}`
}

/** bvid 与 cid 合成的视频身份键。 */
export function videoIdentityKey(bvid: string, cid: number | undefined): string {
  return `${bvid}:${String(cid ?? '')}`
}

function isVectorList(value: unknown): value is number[][] {
  return (
    Array.isArray(value) &&
    value.every((vector) => Array.isArray(vector) && vector.every((x) => typeof x === 'number'))
  )
}

export async function readVectors(key: string): Promise<VectorCacheEntry | null> {
  try {
    const result = await browser.storage.local.get(storageKey(key))
    const rawValue = result[storageKey(key)] as unknown
    const value = (typeof rawValue === 'object' && rawValue !== null ? rawValue : null) as {
      vectors?: unknown
      textHash?: unknown
    } | null
    if (!value || !isVectorList(value.vectors)) return null
    return {
      vectors: value.vectors,
      ...(typeof value.textHash === 'string' ? { textHash: value.textHash } : {}),
    }
  } catch {
    return null
  }
}

export async function writeVectors(key: string, entry: VectorCacheEntry): Promise<void> {
  try {
    await browser.storage.local.set({ [storageKey(key)]: entry })
  } catch {
    // 写入失败静默：下次访问重算即可。
  }
}

/**
 * 窗口向量的缓存作用域：嵌入模型 + 端点。同名模型在不同端点其实是不同向量空间（ADR-0005），
 * 所以「按作用域清理」必须两个维度一起比，不能只看模型名。
 */
export interface WindowVectorScope {
  model: string
  baseUrl: string
}

/**
 * 换视频时清理旧窗口向量键：
 * - 默认（浏览器直连）：同一时间只看一个视频，按当前视频清理其他视频的键，避免旧字幕缓存把
 *   `browser.storage.local` 配额打满（配额满会连带用户词库写失败）。
 * - 服务端多用户：传 `keepScope`（当前嵌入模型 + 端点）后改为按模型/端点维度清理——同一 scope 下
 *   各用户的视频窗口向量都保留（不能被别人的换视频清掉），只有换模型/端点后的旧键被回收；
 *   总量由 server 的 LRU 条数上限兜底。
 *
 * 读取失败/清理失败都静默，不影响检索链路。
 */
export async function pruneStaleWindowVectors(
  currentVideoKey: string,
  options: { keepScope?: WindowVectorScope } = {},
): Promise<void> {
  try {
    const keepScope = options.keepScope
    // scope 字段不完整（端点还没配好）时不清理：此时无法判定哪些键属于旧作用域，宁可留到配好后。
    if (keepScope && (keepScope.model === '' || keepScope.baseUrl === '')) return
    const all = await browser.storage.local.get(null)
    const stale = Object.keys(all).filter((key) => {
      if (!key.startsWith(WINDOW_PREFIX)) return false
      if (keepScope) {
        // 键格式 `windows:{bvid}:{cid}:{model}:{baseUrl}`：model/baseUrl 在尾部，按完整后缀判作用域。
        return !key.endsWith(`:${keepScope.model}:${keepScope.baseUrl}`)
      }
      return !key.startsWith(`${WINDOW_PREFIX}${currentVideoKey}:`)
    })
    if (stale.length > 0) {
      await browser.storage.local.remove(stale)
    }
  } catch {
    // 清理失败不影响任何链路。
  }
}

/**
 * 换语料（内容哈希变化）时清理旧语料向量键。
 * 用户补录/删除词条会让哈希高频变化，一条语料缓存就是几百个浮点数组（MB 级）；
 * 只写不清必然打满 browser.storage.local 配额，届时向量缓存静默失效（每次重嵌入），
 * 更糟的是会连带让用户词库自己的写入开始因配额失败。
 * 保留同 model:baseUrl 前缀下的其他哈希（并发检测可能正在读），只清别的端点/模型的旧键。
 */
export async function pruneStaleCorpusVectors(currentKey: string): Promise<void> {
  try {
    const all = await browser.storage.local.get(null)
    const currentStorageKey = storageKey(currentKey)
    const keptPrefix = currentStorageKey.slice(0, currentStorageKey.lastIndexOf(':') + 1)
    const stale = Object.keys(all).filter(
      (key) => key.startsWith(CORPUS_PREFIX) && !key.startsWith(keptPrefix),
    )
    if (stale.length > 0) {
      await browser.storage.local.remove(stale)
    }
  } catch {
    // 清理失败不影响任何链路。
  }
}