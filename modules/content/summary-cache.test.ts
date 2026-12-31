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

/** 读侧自愈不能改写 storage（ADR-0032 只读回显）：深拷贝当前缓存 map 供前后对比。 */
async function summaryCacheSnapshot(): Promise<unknown> {
  const raw = (await chrome.storage.local.get(SUMMARY_CACHE_STORAGE_KEY)) as Record<string, unknown>
  return structuredClone(raw[SUMMARY_CACHE_STORAGE_KEY])
}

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

  it('坏缓存读侧自愈：summary 是拆成两个对象的原始 JSON 文本时还原正文与分段', async () => {
    const degraded =
      JSON.stringify({ summary: '# 一句话总结\n横评八款耳机' }) +
      '\n' +
      JSON.stringify({ segments: SEGMENTS })
    await chrome.storage.local.set({
      [SUMMARY_CACHE_STORAGE_KEY]: {
        'BV1ff:6': { bvid: 'BV1ff', cid: 6, summary: degraded, segments: [], savedAt: 6 },
      },
    })
    const entry = await readSummaryCache('BV1ff', 6)
    expect(entry).not.toBeNull()
    expect(entry?.bvid).toBe('BV1ff')
    expect(entry?.cid).toBe(6)
    expect(entry?.savedAt).toBe(6)
    expect(entry?.summary).toBe('# 一句话总结\n横评八款耳机')
    expect(entry?.segments).toEqual(SEGMENTS)
  })

  it('坏缓存自愈时 JSON 无分段则保留已有合法分段，不丢条目', async () => {
    const degraded =
      JSON.stringify({ summary: '真正的正文' }) + '\n' + JSON.stringify({ segments: [] })
    await chrome.storage.local.set({
      [SUMMARY_CACHE_STORAGE_KEY]: {
        'BV1ff:7': { bvid: 'BV1ff', cid: 7, summary: degraded, segments: SEGMENTS, savedAt: 7 },
      },
    })
    const entry = await readSummaryCache('BV1ff', 7)
    expect(entry).not.toBeNull()
    expect(entry?.summary).toBe('真正的正文')
    expect(entry?.segments).toEqual(SEGMENTS)
  })

  it('坏缓存读侧自愈：带前导说明的多对象原始 JSON 也还原正文与分段', async () => {
    const degraded =
      '以下是总结：\n' +
      JSON.stringify({ summary: '# 带前缀的总结\n正文' }) +
      '\n' +
      JSON.stringify({ segments: SEGMENTS })
    await chrome.storage.local.set({
      [SUMMARY_CACHE_STORAGE_KEY]: {
        'BV1ff:9': { bvid: 'BV1ff', cid: 9, summary: degraded, segments: [], savedAt: 9 },
      },
    })
    const entry = await readSummaryCache('BV1ff', 9)
    expect(entry).not.toBeNull()
    expect(entry?.summary).toBe('# 带前缀的总结\n正文')
    expect(entry?.segments).toEqual(SEGMENTS)
  })

  it('坏缓存读侧自愈：错位大括号的脏 JSON 原文（含正文里的键名/括号）还原正文与分段', async () => {
    const summary = '正文提到 "segments" 键、} 与 ] 括号，以及转义引号 \\"。'
    const dirty =
      `{"summary": ${JSON.stringify(summary)}}, "segments": ${JSON.stringify([
        {
          start: 0,
          end: 120,
          label: ' 开场 ',
          digest: ' 介绍横评背景。 ',
          points: [{ start: 10, text: ' 封面结论 ' }],
        },
        { start: 120, end: 300, label: '正片' },
      ])}}`
    await chrome.storage.local.set({
      [SUMMARY_CACHE_STORAGE_KEY]: {
        'BV1ff:11': { bvid: 'BV1ff', cid: 11, summary: dirty, segments: [], savedAt: 11 },
      },
    })
    const beforeRead = await summaryCacheSnapshot()
    const entry = await readSummaryCache('BV1ff', 11)
    expect(await summaryCacheSnapshot()).toEqual(beforeRead)
    expect(entry).not.toBeNull()
    expect(entry?.bvid).toBe('BV1ff')
    expect(entry?.cid).toBe(11)
    expect(entry?.savedAt).toBe(11)
    expect(entry?.summary).toBe(summary)
    expect(entry?.segments).toEqual([
      {
        start: 0,
        end: 120,
        label: '开场',
        digest: '介绍横评背景。',
        points: [{ start: 10, text: '封面结论' }],
      },
      { start: 120, end: 300, label: '正片' },
    ])
  })

  it('坏缓存读侧自愈：合法 JSON 但缺 segments 的旧条目还原正文，segments 为空', async () => {
    const summary = '# 只有正文的旧总结\n- 没有分段字段'
    const degraded = JSON.stringify({ summary })
    await chrome.storage.local.set({
      [SUMMARY_CACHE_STORAGE_KEY]: {
        'BV1ff:12': { bvid: 'BV1ff', cid: 12, summary: degraded, segments: [], savedAt: 12 },
      },
    })
    const beforeRead = await summaryCacheSnapshot()
    const entry = await readSummaryCache('BV1ff', 12)
    expect(await summaryCacheSnapshot()).toEqual(beforeRead)
    expect(entry).not.toBeNull()
    expect(entry?.summary).toBe(summary)
    expect(entry?.segments).toEqual([])
    expect(entry?.savedAt).toBe(12)
  })

  it('正常 Markdown 条目（含示例 JSON 代码块）原样返回，不误自愈', async () => {
    const summary =
      '# 标题\n\n示例：\n```json\n{"summary":"示例","segments":[]}\n```'
    await chrome.storage.local.set({
      [SUMMARY_CACHE_STORAGE_KEY]: {
        'BV1ff:8': { bvid: 'BV1ff', cid: 8, summary, segments: SEGMENTS, savedAt: 8 },
      },
    })
    const entry = await readSummaryCache('BV1ff', 8)
    expect(entry?.summary).toBe(summary)
    expect(entry?.segments).toEqual(SEGMENTS)
  })

  it('带前导说明但只有一个围栏 JSON 示例的 Markdown 原样返回', async () => {
    const summary =
      '以下是说明：\n```json\n{"summary":"示例","segments":[]}\n```'
    await chrome.storage.local.set({
      [SUMMARY_CACHE_STORAGE_KEY]: {
        'BV1ff:10': { bvid: 'BV1ff', cid: 10, summary, segments: SEGMENTS, savedAt: 10 },
      },
    })
    const entry = await readSummaryCache('BV1ff', 10)
    expect(entry?.summary).toBe(summary)
    expect(entry?.segments).toEqual(SEGMENTS)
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
