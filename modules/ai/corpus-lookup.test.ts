// BV 号 + 时间点 → 候选词提取（设置页补录入口的编排层）：
// 校验输入、复用既有采集器抓字幕/弹幕、按 ±30 秒窗口复用 extractCorpusCandidates。
// 采集器用桩注入，不真打 B 站；模型提取不在此模块（由上层在零候选时显式触发）。
import { describe, expect, it } from 'vitest'
import {
  CORPUS_LOOKUP_WINDOW_SECONDS,
  lookupCorpusCandidates,
  parseBvid,
  parseTimePoint,
  type CorpusLookupDeps,
} from './corpus-lookup'
import type { Danmaku, Subtitle, VideoMeta } from '../video/types'

const VIDEO: VideoMeta = { bvid: 'BV1xx411c7mD', cid: 42, title: '横评：某品牌', duration: 600 }

interface DepsOptions {
  meta?: VideoMeta | null
  metaThrows?: boolean
  subtitles?: Subtitle[]
  danmaku?: Danmaku[]
  subtitlesThrow?: boolean
}

function makeDeps(options: DepsOptions = {}): { deps: CorpusLookupDeps; metaCalls: string[] } {
  const metaCalls: string[] = []
  const deps: CorpusLookupDeps = {
    collectVideoMeta: async (source) => {
      metaCalls.push(String(source ?? ''))
      if (options.metaThrows) throw new Error('网络断了')
      return options.meta === undefined ? VIDEO : options.meta
    },
    collectSubtitles: async () => {
      if (options.subtitlesThrow) throw new Error('字幕接口 500')
      return options.subtitles ?? []
    },
    collectDanmaku: async () => options.danmaku ?? [],
  }
  return { deps, metaCalls }
}

const INPUT = { bvid: 'BV1xx411c7mD', timePoint: '03:20' } // 200 秒 → 窗口 [170, 230)

describe('parseBvid', () => {
  it('接受严格 BV 号（去首尾空白），拒绝其它形状', () => {
    expect(parseBvid('BV1xx411c7mD')).toBe('BV1xx411c7mD')
    expect(parseBvid('  BV1xx411c7mD ')).toBe('BV1xx411c7mD')
    expect(parseBvid('bv1xx411c7mD')).toBeNull()
    expect(parseBvid('BV1xx411c7m')).toBeNull() // 少一位
    expect(parseBvid('BV1xx411c7mDD')).toBeNull() // 多一位
    expect(parseBvid('BV1xx411c7m!')).toBeNull()
    expect(parseBvid('')).toBeNull()
  })
})

describe('parseTimePoint', () => {
  it('支持纯秒数、mm:ss、hh:mm:ss 三种写法', () => {
    expect(parseTimePoint('200')).toBe(200)
    expect(parseTimePoint('0')).toBe(0)
    expect(parseTimePoint('03:20')).toBe(200)
    expect(parseTimePoint('3:20')).toBe(200)
    expect(parseTimePoint('1:02:03')).toBe(3723)
    expect(parseTimePoint(' 03:20 ')).toBe(200)
  })

  it('拒绝空/负数/非法分秒/错误形状', () => {
    expect(parseTimePoint('')).toBeNull()
    expect(parseTimePoint('-5')).toBeNull()
    expect(parseTimePoint('abc')).toBeNull()
    expect(parseTimePoint('03:60')).toBeNull()
    expect(parseTimePoint('1:60:00')).toBeNull()
    expect(parseTimePoint('1:2:3:4')).toBeNull()
    expect(parseTimePoint('3.5')).toBeNull()
  })
})

describe('lookupCorpusCandidates：输入校验', () => {
  it('BV 号非法：明确提示且不发起采集', async () => {
    const { deps, metaCalls } = makeDeps()
    const result = await lookupCorpusCandidates({ bvid: 'not-a-bv', timePoint: '03:20' }, deps)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('invalid')
    expect(result.reason).toContain('BV 号格式不对')
    expect(metaCalls).toEqual([])
  })

  it('时间点非法：明确提示且不发起采集', async () => {
    const { deps, metaCalls } = makeDeps()
    const result = await lookupCorpusCandidates({ bvid: 'BV1xx411c7mD', timePoint: '99:99' }, deps)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('invalid')
    expect(result.reason).toContain('时间点格式不对')
    expect(metaCalls).toEqual([])
  })

  it('时间点超出视频时长：提示实际时长', async () => {
    const { deps } = makeDeps()
    const result = await lookupCorpusCandidates(
      { bvid: 'BV1xx411c7mD', timePoint: '10:01' }, // 601s > 600s
      deps,
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('invalid')
    expect(result.reason).toContain('超出视频时长')
    expect(result.reason).toContain('10:00')
  })
})

describe('lookupCorpusCandidates：采集失败不静默', () => {
  it('拿不到视频元数据：报采集失败', async () => {
    const { deps, metaCalls } = makeDeps({ meta: null })
    const result = await lookupCorpusCandidates(INPUT, deps)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('collect')
    expect(result.reason).toContain('没拿到视频信息')
    // 入口只需要用户粘贴的 BV 号：用规范视频 URL 复用既有 collectVideoMeta。
    expect(metaCalls[0]).toContain('/video/BV1xx411c7mD')
  })

  it('元数据缺 cid：报播放器接口失败，避免拿 0 去拼请求', async () => {
    // 有标题/时长却缺 cid：是播放器接口异常，不是 BV 不存在。
    const { deps } = makeDeps({ meta: { bvid: 'BV1xx411c7mD', cid: undefined, title: '横评：某品牌', duration: 600 } })
    const result = await lookupCorpusCandidates(INPUT, deps)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('collect')
    expect(result.reason).toContain('cid')
  })

  it('采集器抛错：把原因转成可读提示', async () => {
    const { deps } = makeDeps({ metaThrows: true })
    const result = await lookupCorpusCandidates(INPUT, deps)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('collect')
    expect(result.reason).toContain('采集失败')
    expect(result.reason).toContain('网络断了')
  })

  it('字幕与弹幕都为空：报没有可用语料', async () => {
    const { deps } = makeDeps()
    const result = await lookupCorpusCandidates(INPUT, deps)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('collect')
    expect(result.reason).toContain('字幕或弹幕')
  })
})

describe('lookupCorpusCandidates：±30 秒窗口候选词', () => {
  it('窗口取时间点前后 30 秒，只收交叠字幕行；常量与窗口一起返回', async () => {
    expect(CORPUS_LOOKUP_WINDOW_SECONDS).toBe(30)
    const subtitles: Subtitle[] = [
      { start: 160, end: 169, text: '窗口外的闲聊' },
      { start: 171, end: 175, text: '某某品牌限时折扣' },
      { start: 225, end: 229, text: '真的很好用' },
      { start: 230, end: 235, text: '窗口结束后的内容' }, // start == end 边界：不收
    ]
    const { deps } = makeDeps({ subtitles })
    const result = await lookupCorpusCandidates(INPUT, deps)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.bvid).toBe('BV1xx411c7mD')
    expect(result.title).toBe('横评：某品牌')
    expect(result.start).toBe(170)
    expect(result.end).toBe(230)
    expect(result.sourceTexts.subtitles).toEqual(['某某品牌限时折扣', '真的很好用'])
    expect(result.candidates).toEqual(['某某品牌限时折扣', '真的很好用'])
  })

  it('时间点靠近片头时窗口起点夹到 0', async () => {
    const { deps } = makeDeps({
      subtitles: [{ start: 0, end: 5, text: '片头广告' }],
    })
    const result = await lookupCorpusCandidates({ bvid: 'BV1xx411c7mD', timePoint: '00:10' }, deps)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.start).toBe(0)
    expect(result.end).toBe(40)
  })

  it('没有字幕时退回窗口内弹幕提取（复用同一套候选词口径）', async () => {
    const { deps } = makeDeps({
      danmaku: [
        { time: 100, text: '窗口外弹幕' },
        { time: 199, text: '这波恰饭广告' },
      ],
    })
    const result = await lookupCorpusCandidates(INPUT, deps)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.sourceTexts.subtitles).toEqual([])
    expect(result.sourceTexts.danmaku).toEqual(['这波恰饭广告'])
    expect(result.candidates).toEqual(['这波恰饭广告'])
  })

  it('窗口内没有可提取的候选词但语料存在：成功返回空候选，由上层决定是否用模型', async () => {
    const { deps } = makeDeps({
      subtitles: [{ start: 180, end: 185, text: '我们' }], // 泛词被过滤
    })
    const result = await lookupCorpusCandidates(INPUT, deps)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.candidates).toEqual([])
    expect(result.sourceTexts.subtitles).toEqual(['我们'])
  })

  it('窗口内连字幕/弹幕文本都没有：报空窗口而不是空候选', async () => {
    const { deps } = makeDeps({
      subtitles: [{ start: 0, end: 5, text: '片头' }],
      danmaku: [{ time: 400, text: '别处弹幕' }],
    })
    const result = await lookupCorpusCandidates(INPUT, deps)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('empty')
    expect(result.reason).toContain('窗口内没有字幕或弹幕')
  })
})
