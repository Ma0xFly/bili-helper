import { describe, expect, it } from 'vitest'
import { readSummaryProgress, SummaryStreamTracker } from './summary-stream'

const FULL = JSON.stringify({
  summary: '一句话总结：这期讲 T3、Orca、Paseo 三款工具。\n\n- 要点一\n- 要点二',
  segments: [
    {
      start: 0,
      end: 120,
      label: '开场与背景',
      digest: '介绍三款工具。',
      points: [
        { start: 10, text: 'T3 介绍' },
        { start: 60, text: 'Orca 介绍' },
      ],
    },
    { start: 120, end: 240, label: '横向对比' },
  ],
})

describe('readSummaryProgress（容错增量解析）', () => {
  it('完整 JSON：总结与全部分段（含 digest/points）', () => {
    const progress = readSummaryProgress(FULL)
    expect(progress.summary).toContain('一句话总结')
    expect(progress.segments.map((segment) => segment.label)).toEqual(['开场与背景', '横向对比'])
    expect(progress.segments[0]?.points).toEqual([
      { start: 10, text: 'T3 介绍' },
      { start: 60, text: 'Orca 介绍' },
    ])
  })

  it('截断在分段中间：只返回已闭合的段，坏段不占位', () => {
    const cut = FULL.slice(0, FULL.indexOf('横向对比') + 4)
    const progress = readSummaryProgress(cut)
    expect(progress.summary).toContain('一句话总结')
    expect(progress.segments.map((segment) => segment.label)).toEqual(['开场与背景'])
  })

  it('截断在 summary 字符串中间：暂无总结，已闭合分段仍可读', () => {
    const cut = FULL.slice(0, FULL.indexOf('三款工具') + 4)
    const progress = readSummaryProgress(cut)
    expect(progress.summary).toBeUndefined()
    expect(progress.segments).toEqual([])
  })

  it('summary 字符串闭合并含转义引号/换行时正确解码', () => {
    const progress = readSummaryProgress(
      '{"summary":"他说\\"先跑通\\"\\n再优化\\\\路径","segments":[]}',
    )
    expect(progress.summary).toBe('他说"先跑通"\n再优化\\路径')
    expect(progress.segments).toEqual([])
  })

  it('兼容 ```json 围栏、前后废话与非 JSON 输出', () => {
    expect(readSummaryProgress('```json\n' + FULL + '\n```').summary).toContain('一句话总结')
    expect(readSummaryProgress('模型直接说了一段总结').summary).toBeUndefined()
    expect(readSummaryProgress('').segments).toEqual([])
  })

  it('空 summary 与非法段被丢弃，不产出脏进度', () => {
    const progress = readSummaryProgress(
      '{"summary":"   ","segments":[{"start":0,"end":1},{"start":0,"end":10,"label":"   "},{"start":0,"end":30,"label":"有效"}]}',
    )
    expect(progress.summary).toBeUndefined()
    expect(progress.segments.map((segment) => segment.label)).toEqual(['有效'])
  })

  it('多个连续顶层对象：跨对象提取 summary 与 segments', () => {
    const split =
      JSON.stringify({ summary: '跨对象总结' }) +
      '\n' +
      JSON.stringify({
        segments: [
          { start: 0, end: 120, label: '开场与背景', digest: '介绍背景。' },
          { start: 120, end: 240, label: '横向对比' },
        ],
      })
    const progress = readSummaryProgress(split)
    expect(progress.summary).toBe('跨对象总结')
    expect(progress.segments.map((segment) => segment.label)).toEqual(['开场与背景', '横向对比'])
    expect(progress.segments[0]?.digest).toBe('介绍背景。')
  })

  it('多对象带围栏、空白与对象间口水同样可读', () => {
    const split =
      '```json\n' +
      JSON.stringify({ summary: '围栏跨对象总结' }) +
      '\n\n下面是分段：\n' +
      JSON.stringify({ segments: [{ start: 0, end: 60, label: '开场' }] }) +
      '\n```'
    const progress = readSummaryProgress(split)
    expect(progress.summary).toBe('围栏跨对象总结')
    expect(progress.segments.map((segment) => segment.label)).toEqual(['开场'])
  })

  it('第二个对象被截断时已闭合分段仍可读', () => {
    const split =
      JSON.stringify({ summary: '跨对象总结' }) +
      '\n{"segments":[{"start":0,"end":120,"label":"开场"},{"start":120,"end":240,"label":"半截'
    const progress = readSummaryProgress(split)
    expect(progress.summary).toBe('跨对象总结')
    expect(progress.segments.map((segment) => segment.label)).toEqual(['开场'])
  })
})

describe('SummaryStreamTracker（只在有新增时回调）', () => {
  it('先到 summary、随后逐段回调，累计 segments', () => {
    const events: { summary?: string; labels: string[] }[] = []
    const tracker = new SummaryStreamTracker((progress) => {
      events.push({ summary: progress.summary, labels: progress.segments.map((segment) => segment.label) })
    })
    // 逐字符灌入：覆盖字符串分块、对象分块的所有边界。
    for (const char of FULL) tracker.push(char)
    expect(events.length).toBeGreaterThan(2)
    expect(events[0]?.summary).toContain('一句话总结')
    expect(events.at(-1)?.labels).toEqual(['开场与背景', '横向对比'])
    // 同一进度不重复回调：最后一段之后不再新增事件。
    const before = events.length
    tracker.push('   \n')
    expect(events.length).toBe(before)
  })

  it('输出非 JSON 时不回调，也不抛错', () => {
    const events: unknown[] = []
    const tracker = new SummaryStreamTracker((progress) => events.push(progress))
    tracker.push('模型直接输出的一段总结。')
    expect(events).toEqual([])
  })

  it('逐字符灌入两个连续对象：summary 先出，segments 逐段累计', () => {
    const split =
      JSON.stringify({ summary: '一句话总结' }) +
      '\n' +
      JSON.stringify({
        segments: [
          { start: 0, end: 120, label: '开场与背景' },
          { start: 120, end: 240, label: '横向对比' },
        ],
      })
    const events: { summary?: string; labels: string[] }[] = []
    const tracker = new SummaryStreamTracker((progress) => {
      events.push({ summary: progress.summary, labels: progress.segments.map((segment) => segment.label) })
    })
    for (const char of split) tracker.push(char)
    expect(events[0]?.summary).toBe('一句话总结')
    expect(events[0]?.labels).toEqual([])
    expect(events.filter((event) => event.labels.length > 0).map((event) => event.labels)).toEqual([
      ['开场与背景'],
      ['开场与背景', '横向对比'],
    ])
  })

  it('第二个对象截断时仍回调已闭合分段', () => {
    const split =
      JSON.stringify({ summary: '一句话总结' }) +
      '\n{"segments":[{"start":0,"end":120,"label":"开场"},{"start":120,"end":240,"label":"半截'
    const events: { summary?: string; labels: string[] }[] = []
    const tracker = new SummaryStreamTracker((progress) => {
      events.push({ summary: progress.summary, labels: progress.segments.map((segment) => segment.label) })
    })
    for (const char of split) tracker.push(char)
    expect(events.at(-1)?.summary).toBe('一句话总结')
    expect(events.at(-1)?.labels).toEqual(['开场'])
  })
})
