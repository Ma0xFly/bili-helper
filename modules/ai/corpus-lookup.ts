// 「粘贴 BV 号 + 时间点 → 候选广告词」的编排层（设置页补录入口）。
// 采集与候选提取一律复用既有模块：视频元数据/字幕/弹幕走 modules/video/collectors，
// 文本窗口切候选词走 modules/ai/corpus-candidates（与面板「漏检补录」同源口径），
// 不在设置页另写一套解析。本模块只做三件事：输入校验、±30 秒窗口取交集、失败原因可读化。
//
// 为什么窗口固定 ±30 秒：面板漏检补录就是这个口径（当前播放位置前后各 30 秒），
// 同一个广告段从设置页补录与从面板补录应该得到同一批候选词。
//
// 零候选不在这里调模型：模型提取是显式的一次额外 token 花费，由设置页在确认窗口内
// 确实有语料、但词表提取不出候选时才给按钮触发（modules/ai/corpus-suggest）。

import { extractCorpusCandidates } from './corpus-candidates'
import {
  collectDanmaku as collectDanmakuReal,
  collectSubtitles as collectSubtitlesReal,
  collectVideoMeta as collectVideoMetaReal,
} from '../video/collectors'
import type { Danmaku, Subtitle, VideoMeta } from '../video/types'

/** 候选词窗口：时间点前后各 30 秒（与面板漏检补录同口径）。 */
export const CORPUS_LOOKUP_WINDOW_SECONDS = 30

/** BV 号严格形状：BV + 10 位字母数字（GLOSSARY「BV 号」）。 */
const BV_PATTERN = /^BV[0-9A-Za-z]{10}$/

export function parseBvid(source: string): string | null {
  const trimmed = source.trim()
  return BV_PATTERN.test(trimmed) ? trimmed : null
}

/**
 * 时间点解析：支持纯秒数（200）、mm:ss（03:20）、hh:mm:ss（1:02:03）。
 * 冒号写法要求分/秒 < 60；纯秒数不做上限（由视频时长校验兜住）。
 */
export function parseTimePoint(source: string): number | null {
  const trimmed = source.trim()
  if (trimmed === '') return null
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  const match = trimmed.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})$/)
  if (!match) return null
  const minutes = Number(match[2])
  const seconds = Number(match[3])
  if (minutes > 59 || seconds > 59) return null
  const hours = match[1] === undefined ? 0 : Number(match[1])
  return hours * 3600 + minutes * 60 + seconds
}

/** 秒 → mm:ss（≥1 小时才带小时位）：只用于窗口/时长提示，与 UI 的完整时间码无关。 */
function formatSeconds(totalSeconds: number): string {
  const total = Math.max(0, Math.floor(totalSeconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`
}

/** 采集依赖：默认走真实采集器；单测注入桩，避免真打 B 站。 */
export interface CorpusLookupDeps {
  collectVideoMeta: (source?: string) => Promise<VideoMeta | null>
  collectSubtitles: (video: VideoMeta) => Promise<Subtitle[]>
  collectDanmaku: (video: VideoMeta) => Promise<Danmaku[]>
}

/** 窗口内原始文本：词表提取不出候选时交给模型提取复用同一批上下文。 */
export interface CorpusLookupSourceTexts {
  subtitles: string[]
  danmaku: string[]
}

export interface CorpusLookupInput {
  bvid: string
  /** 用户输入的时间点原文（如 03:20 / 200）。 */
  timePoint: string
}

export interface CorpusLookupSuccess {
  ok: true
  bvid: string
  title: string
  /** 窗口起止（秒），已夹到 [0, ∞) 与视频时长之外不裁（只是取交集用）。 */
  start: number
  end: number
  /** 窗口内候选词（可能为空：语料存在但词表口径提不出候选，由上层决定是否用模型）。 */
  candidates: string[]
  sourceTexts: CorpusLookupSourceTexts
}

export interface CorpusLookupFailure {
  ok: false
  /** invalid=输入不合法；collect=采集失败；empty=窗口内没有可提取语料。 */
  kind: 'invalid' | 'collect' | 'empty'
  reason: string
}

export type CorpusLookupResult = CorpusLookupSuccess | CorpusLookupFailure

const defaultDeps: CorpusLookupDeps = {
  collectVideoMeta: (source) => collectVideoMetaReal(source),
  collectSubtitles: (video) => collectSubtitlesReal(video),
  collectDanmaku: (video) => collectDanmakuReal(video),
}

function overlapsWindow(line: Subtitle, start: number, end: number): boolean {
  return line.end > start && line.start < end
}

/**
 * 抓视频的 ±30 秒窗口并切候选词。失败一律返回可读原因（设置页直接展示），绝不静默空结果。
 * 采集器本身对单个数据源是「失败→空数组」语义，所以「字幕与弹幕都空」只能报
 * 「没有可用语料（可能未登录/无字幕轨/接口失败）」——不假装区分得出是哪一种。
 */
export async function lookupCorpusCandidates(
  input: CorpusLookupInput,
  deps: CorpusLookupDeps = defaultDeps,
): Promise<CorpusLookupResult> {
  const bvid = parseBvid(input.bvid)
  if (bvid === null) {
    return {
      ok: false,
      kind: 'invalid',
      reason: 'BV 号格式不对：应为 BV + 10 位字母数字（如 BV1xx411c7mD）',
    }
  }
  const timePoint = parseTimePoint(input.timePoint)
  if (timePoint === null) {
    return {
      ok: false,
      kind: 'invalid',
      reason: '时间点格式不对：填秒数（如 200）或 mm:ss（如 03:20）',
    }
  }
  let meta: VideoMeta | null
  let subtitles: Subtitle[]
  let danmaku: Danmaku[]
  try {
    // 入口只有 BV 号：拼成规范视频 URL 复用采集器既有的 bvid 解析（页面状态在设置页不存在，
    // 采集器自然走 view 接口）。
    meta = await deps.collectVideoMeta(`https://www.bilibili.com/video/${bvid}/`)
    if (meta === null) {
      return {
        ok: false,
        kind: 'collect',
        reason: '没拿到视频信息：BV 号不存在、接口请求失败或当前网络不可用',
      }
    }
    if (meta.cid === undefined) {
      // view 接口失败时 collectVideoMeta 返回 {cid:undefined,title:'',duration:0} 的基线形状；
      // 有标题/时长却缺 cid 才是播放器接口异常，两者提示分开，用户才知道该重试还是换 BV。
      if (meta.title === '' && meta.duration === 0) {
        return {
          ok: false,
          kind: 'collect',
          reason: '没拿到视频信息：BV 号不存在、接口请求失败或当前网络不可用',
        }
      }
      return {
        ok: false,
        kind: 'collect',
        reason: '没拿到播放器 cid：视频信息接口请求失败（可能未登录或接口限流）',
      }
    }
    if (meta.duration > 0 && timePoint > meta.duration) {
      return {
        ok: false,
        kind: 'invalid',
        reason: `时间点超出视频时长（本片约 ${formatSeconds(meta.duration)}），填视频里的时间点`,
      }
    }
    ;[subtitles, danmaku] = await Promise.all([
      deps.collectSubtitles(meta),
      deps.collectDanmaku(meta),
    ])
  } catch (error) {
    return {
      ok: false,
      kind: 'collect',
      reason: `采集失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const start = Math.max(0, timePoint - CORPUS_LOOKUP_WINDOW_SECONDS)
  const end = timePoint + CORPUS_LOOKUP_WINDOW_SECONDS
  const subtitleTexts = subtitles
    .filter((line) => overlapsWindow(line, start, end))
    .map((line) => line.text)
  const danmakuTexts = danmaku
    .filter((item) => item.time >= start && item.time < end)
    .map((item) => item.text)
  if (subtitles.length === 0 && danmaku.length === 0) {
    return {
      ok: false,
      kind: 'collect',
      reason: '这个视频没有可用的字幕或弹幕（可能未登录、无字幕轨或接口请求失败）',
    }
  }
  // 候选优先取字幕（信号最密）；字幕窗口提不出时才用窗口内弹幕文本走同一套切分口径。
  let candidates = extractCorpusCandidates(subtitles, start, end)
  if (candidates.length === 0 && danmakuTexts.length > 0) {
    const danmakuLines: Subtitle[] = danmaku
      .filter((item) => item.time >= start && item.time < end)
      .map((item) => ({ start: item.time, end: item.time + 1, text: item.text }))
    candidates = extractCorpusCandidates(danmakuLines, start, end)
  }
  if (subtitleTexts.length === 0 && danmakuTexts.length === 0) {
    return {
      ok: false,
      kind: 'empty',
      reason: `窗口内没有字幕或弹幕（±30 秒：${formatSeconds(start)}–${formatSeconds(end)}），换个时间点试试`,
    }
  }
  return {
    ok: true,
    bvid,
    title: meta.title,
    start,
    end,
    candidates,
    sourceTexts: { subtitles: subtitleTexts, danmaku: danmakuTexts },
  }
}
