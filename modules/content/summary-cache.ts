// 总结缓存（提问复用）：总结成功后的 Markdown 正文 + 分段（含 digest/points）按「bvid:cid」持久化，
// 提问时读回来拼成有界上下文块（ADR-0030）。与章节缓存分开两个存储键：
// biliHelperChapterCache 只保留时间线骨架（进度条用，points/正文不存也不该存），
// 这里的正文与要点只服务「提问可以直接引用已有总结」，两者生命周期与归一化口径不同，故不合并。
//
// 读侧全防御：storage 是用户可手改、跨版本残留的数据，损坏条目/坏分段丢弃，summary 空串视为无缓存；
// cid 缺失（分 P 信息未就绪）不读不写——不同分 P 的总结不能混用。

import type { SummarySegment } from '../ai/port'
import {
  countTopLevelJsonObjects,
  parseDigest,
  parsePoints,
  parseSummarizeResponse,
} from '../ai/prompts'
import { browser } from '../shared/browser'

export const SUMMARY_CACHE_STORAGE_KEY = 'biliHelperSummaryCache'
/**
 * 缓存视频数上限：按 savedAt 从最旧淘汰。总结只由用户手动触发（多为知识类长视频），
 * 条目远少于广告检测；100 条 × 约 3–8KB ≈ 1MB 以内，对 storage.local 配额友好（ADR-0032）。
 */
export const SUMMARY_CACHE_LIMIT = 100

export interface SummaryCacheEntry {
  bvid: string
  cid: number
  /** 总结 Markdown 正文（缓存复用的主内容）。 */
  summary: string
  /** 总结分段：保留 points（段内要点）供提问引用；坏条目在归一化时丢弃。 */
  segments: SummarySegment[]
  /** 写入时刻（ms），LRU 淘汰依据。 */
  savedAt: number
}

interface SummaryCacheShape {
  [videoKey: string]: SummaryCacheEntry
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 已确认 cid 存在时的键（内部用：避免 write 侧对可选 cid 再判空）。 */
function entryKey(bvid: string, cid: number): string {
  return `${bvid}:${cid}`
}

/** 缓存键（导出给备份/排障用）：cid 缺失返回 null，调用方据此不读不写。 */
export function summaryCacheKey(bvid: string, cid: number | undefined | null): string | null {
  if (cid === undefined || cid === null) return null
  if (!Number.isFinite(cid)) return null
  return entryKey(bvid, cid)
}

/** 分段归一：起止有限且 end > start、label 非空；digest 与 points（含越界/坏条目）复用总结解析口径。 */
function normalizeSegments(raw: unknown): SummarySegment[] {
  if (!Array.isArray(raw)) return []
  const segments: SummarySegment[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const segment = item as Record<string, unknown>
    const start = asFiniteNumber(segment.start)
    const end = asFiniteNumber(segment.end)
    const label = typeof segment.label === 'string' ? segment.label.trim() : ''
    if (start === null || end === null || end <= start || label === '') continue
    segments.push({
      start,
      end,
      label,
      ...parseDigest(segment.digest),
      ...parsePoints(segment.points, start, end),
    })
  }
  return segments
}

/**
 * 旧版本把模型拆成多个对象的原始 JSON 退化成 summary 落盘；读取时用修复后的解析还原。
 * 整条 summary 本身是 JSON 文本（或只包着 JSON 的围栏），或普通文本里含 >=2 个顶层 JSON 对象
 * （如「以下是总结：」+ 两个对象）才尝试；只夹带单个 JSON 示例的正常 Markdown 条目原样保留。
 */
function healDegradedSummary(
  summary: string,
): { summary: string; segments: SummarySegment[] } | null {
  const trimmed = summary.trim()
  const startsWithJson = trimmed.startsWith('{') || /^```(?:json)?\s*\{/.test(trimmed)
  if (!startsWithJson && countTopLevelJsonObjects(trimmed) < 2) return null
  const parsed = parseSummarizeResponse(summary)
  const segments = normalizeSegments(parsed.segments)
  if (parsed.summary.trim() === trimmed && segments.length === 0) return null
  return { summary: parsed.summary, segments }
}

/** 条目归一：形状/类型不对，或 summary 为空串 → 整体丢弃（视为无缓存）。 */
function normalizeEntry(raw: unknown): SummaryCacheEntry | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  const bvid = typeof record.bvid === 'string' ? record.bvid : ''
  const cid = asFiniteNumber(record.cid)
  const summary = typeof record.summary === 'string' ? record.summary : ''
  if (bvid === '' || cid === null || summary.trim() === '') return null
  const savedAt = asFiniteNumber(record.savedAt) ?? 0
  const storedSegments = normalizeSegments(record.segments)
  const healed = healDegradedSummary(summary)
  return {
    bvid,
    cid,
    summary: healed?.summary ?? summary,
    segments: healed && healed.segments.length > 0 ? healed.segments : storedSegments,
    savedAt,
  }
}

function normalizeMap(raw: unknown): SummaryCacheShape {
  if (typeof raw !== 'object' || raw === null) return {}
  const out: SummaryCacheShape = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const entry = normalizeEntry(value)
    if (entry !== null) out[key] = entry
  }
  return out
}

async function readMap(): Promise<SummaryCacheShape> {
  const result = (await browser.storage.local.get(SUMMARY_CACHE_STORAGE_KEY)) as Record<
    string,
    unknown
  >
  return normalizeMap(result[SUMMARY_CACHE_STORAGE_KEY])
}

/** 读某视频的总结缓存；cid 缺失/无缓存/损坏一律返回 null（提问侧按无缓存降级）。 */
export async function readSummaryCache(
  bvid: string,
  cid: number | undefined | null,
): Promise<SummaryCacheEntry | null> {
  const key = summaryCacheKey(bvid, cid)
  if (key === null) return null
  const map = await readMap()
  return map[key] ?? null
}

/** 写入并按 savedAt LRU 淘汰到上限；cid 缺失或 summary 为空不写（避免占位脏数据）。 */
export async function writeSummaryCache(
  bvid: string,
  cid: number | undefined | null,
  summary: string,
  segments: SummarySegment[],
): Promise<void> {
  if (cid === undefined || cid === null || !Number.isFinite(cid)) return
  if (summary.trim() === '') return
  const key = entryKey(bvid, cid)
  const map = await readMap()
  map[key] = { bvid, cid, summary, segments: normalizeSegments(segments), savedAt: Date.now() }
  const keys = Object.keys(map)
  if (keys.length > SUMMARY_CACHE_LIMIT) {
    const byOldest = keys.sort((a, b) => map[a]!.savedAt - map[b]!.savedAt)
    for (const oldest of byOldest.slice(0, keys.length - SUMMARY_CACHE_LIMIT)) delete map[oldest]
  }
  await browser.storage.local.set({ [SUMMARY_CACHE_STORAGE_KEY]: map })
}
