// 总结缓存测试：按 bvid:cid 读写、points/digest 保留、损坏数据丢弃、空 summary 视为无缓存、
// cid 缺失不读不写、超上限按 savedAt LRU 淘汰（与章节缓存同一套存储语义，键独立）。
import { describe, expect, it } from 'vitest'
import {
  SUMMARY_CACHE_LIMIT,
  SUMMARY_CACHE_STORAGE_KEY,
  readSummaryCache,
  summaryCacheKey,
  writeSummaryCache,
} from './summary-cache'
import type { SummarySegment } from '../ai/port'

const SEGMENTS: SummarySegment[] = [
  {
    start: 0,
    end: 120,
    label: '开场',
    digest: '介绍横评背景。',
    points: [
      { start: 10, text: '封面结论' },
      { start: 60, text: '评测维度' },
    ],
  },
  { start: 120, end: 300, label: '正片' },
]

describe('summaryCacheKey', () => {
  it('bvid:cid；cid 缺失/非有限数返回 null（不同分 P 不能混用）', () => {
    expect(summaryCacheKey('BV1aa', 11)).toBe('BV1aa:11')
    expect(summaryCacheKey('BV1aa', undefined)).toBeNull()
    expect(summaryCacheKey('BV1aa', null)).toBeNull()
    expect(summaryCacheKey('BV1aa', Number.NaN)).toBeNull()
  })
})

describe('writeSummaryCache / readSummaryCache', () => {
  it('写入后按 bvid:cid 读回，正文、digest 与段内要点都保留', async () => {
    await writeSummaryCache('BV1aa', 11, '# 一句话总结\n横评八款耳机', SEGMENTS)
    const entry = await readSummaryCache('BV1aa', 11)
    expect(entry).not.toBeNull()
    expect(entry?.bvid).toBe('BV1aa')
    expect(entry?.cid).toBe(11)
    expect(entry?.summary).toBe('# 一句话总结\n横评八款耳机')
    expect(entry?.segments).toEqual(SEGMENTS)
    expect(entry?.savedAt).toBeGreaterThan(0)

    // 同 bvid 不同 cid：互不串味。
    expect(await readSummaryCache('BV1aa', 22)).toBeNull()
    // cid 缺失（页面分 P 信息未就绪）：不读。
    expect(await readSummaryCache('BV1aa', undefined)).toBeNull()
  })

  it('cid 缺失或 summary 为空/空白不写入（避免占位脏数据）', async () => {
    await writeSummaryCache('BV1bb', undefined, '总结', SEGMENTS)
    await writeSummaryCache('BV1bb', 1, '', SEGMENTS)
    await writeSummaryCache('BV1bb', 2, '   \n ', SEGMENTS)
    const raw = (await chrome.storage.local.get(SUMMARY_CACHE_STORAGE_KEY)) as Record<string, unknown>
    expect(raw[SUMMARY_CACHE_STORAGE_KEY]).toBeUndefined()
  })

  it('写入侧归一：坏分段丢弃，合法分段与要点保留', async () => {
    await writeSummaryCache('BV1cc', 3, '正文', [
      { start: 0, end: 120, label: ' 开场 ', digest: ' 小结 ', points: [{ start: 10, text: ' 要点 ' }] },
      { start: 120, end: 120, label: '零长度' },
      { start: 0, end: 60, label: '   ' },
      { start: Number.NaN, end: 60, label: '坏时间' },
      'junk' as unknown as SummarySegment,
    ])
    const entry = await readSummaryCache('BV1cc', 3)
    expect(entry?.segments).toEqual([
      { start: 0, end: 120, label: '开场', digest: '小结', points: [{ start: 10, text: '要点' }] },
    ])
  })

  it('读侧防御：storage 里的脏形状（非对象/缺 bvid/空 summary/坏分段）丢弃', async () => {
    await chrome.storage.local.set({
      [SUMMARY_CACHE_STORAGE_KEY]: {
        'BV1dd:1': { bvid: 'BV1dd', cid: 1, segments: SEGMENTS, savedAt: 1 }, // 缺 summary
        'BV1dd:2': { bvid: 'BV1dd', cid: 2, summary: '   ', segments: [], savedAt: 2 }, // 空 summary
        'BV1dd:3': { cid: 3, summary: '正文', segments: [], savedAt: 3 }, // 缺 bvid
        'BV1dd:4': { bvid: 'BV1dd', cid: 4, summary: '正文', segments: 'nope', savedAt: 4 },
        'BV1dd:5': 'garbage',
      },
    })
    expect(await readSummaryCache('BV1dd', 1)).toBeNull()
    expect(await readSummaryCache('BV1dd', 2)).toBeNull()
    expect(await readSummaryCache('BV1dd', 3)).toBeNull()
    // segments 坏 → 空数组，但正文可用，条目保留（时间线不是复用的前提）。
    expect((await readSummaryCache('BV1dd', 4))?.segments).toEqual([])
    expect(await readSummaryCache('BV1dd', 5)).toBeNull()
  })

  it('超上限按 savedAt 淘汰最旧（LRU）', async () => {
    for (let index = 0; index < SUMMARY_CACHE_LIMIT + 3; index += 1) {
      const raw = (await chrome.storage.local.get(SUMMARY_CACHE_STORAGE_KEY)) as Record<
        string,
        unknown
      >
      const map = (raw[SUMMARY_CACHE_STORAGE_KEY] ?? {}) as Record<string, unknown>
      map[summaryCacheKey(`BV1ee${index}`, index)!] = {
        bvid: `BV1ee${index}`,
        cid: index,
        summary: `总结 ${index}`,
        segments: [],
        savedAt: index, // 越小越旧
      }
      await chrome.storage.local.set({ [SUMMARY_CACHE_STORAGE_KEY]: map })
    }
    // 一次写入触发淘汰。
    await writeSummaryCache('BV1last', 99, '最新总结', [])
    const raw = (await chrome.storage.local.get(SUMMARY_CACHE_STORAGE_KEY)) as Record<string, unknown>
    const map = raw[SUMMARY_CACHE_STORAGE_KEY] as Record<string, unknown>
    expect(Object.keys(map)).toHaveLength(SUMMARY_CACHE_LIMIT)
    expect(map[summaryCacheKey('BV1ee0', 0)!]).toBeUndefined() // 最旧的已被淘汰
    expect(map[summaryCacheKey('BV1last', 99)!]).toBeDefined()
    expect(await readSummaryCache('BV1last', 99)).toMatchObject({ summary: '最新总结' })
  })
})
