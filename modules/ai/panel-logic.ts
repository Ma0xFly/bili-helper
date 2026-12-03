// AI 面板的纯逻辑单点：分段时间线 × 广告区间合并打标、〔字幕/弹幕〕溯源解析（秒数提取）、
// 多轮消息裁剪（上限 20 保留上下文首条）、AiError kind → 面板文案映射。
// 全部纯函数、不碰 DOM 与 chrome API，可单测；SummaryTab/ChatTab 只消费这里的结果。

import { buildChatMessages, formatTimecode } from './prompts'
import type { AdSegment, AiContext, ChatMessage, SummaryPoint, SummarySegment } from './port'
import type { AiErrorInfo } from '../shared/error'
import type { AiMode } from '../settings'

// ---------- 分段时间线 × 广告区间合并 ----------

/** 分段时间线条目：按 start 排序；isAd 由与广告区间的重叠判定；digest 为每段小结、points 为段内要点（均可选）。 */
export interface PanelSegment {
  start: number
  end: number
  label: string
  digest?: string
  points?: SummaryPoint[]
  isAd: boolean
}

/** 区间重叠判定：分段与广告区间有任何交叠即算落入广告区间（含广告完全处于段内）。 */
export function overlapsAd(start: number, end: number, ad: Pick<AdSegment, 'start' | 'end'>): boolean {
  return start < ad.end && end > ad.start
}

/** 总结 segments × 去广告 ads 合并：重叠分段标 isAd；无 ads 时返回纯分段（按时序）。 */
export function mergeSegmentsWithAds(
  segments: SummarySegment[],
  ads: AdSegment[],
): PanelSegment[] {
  return segments
    .map((segment) => ({
      ...segment,
      isAd: ads.some((ad) => overlapsAd(segment.start, segment.end, ad)),
    }))
    .sort((a, b) => a.start - b.start)
}

// ---------- 时间格式化（面板内自足，不依赖 content 层） ----------

/** UI 层时间格式化：秒 → HH:MM:SS（端口内时间一律秒，只有 UI 层才格式化）。 */
export function formatPanelTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds)) return '00:00:00'
  const total = Math.max(0, Math.floor(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  return [hours, minutes, rest].map((part) => String(part).padStart(2, '0')).join(':')
}

/** 广告段标题区间提示（EXPERIENCE：广告段标题含区间提示）：无「至」字时补「（至 HH:MM:SS）」。 */
/** 缓存回显的年龄文案（不跑 ticker，打开时算一次即可）：刚刚/分钟/小时/昨天/天。 */
export function cacheAgeLabel(savedAt: number, now: number): string {
  if (!Number.isFinite(savedAt)) return '未知时间'
  const diff = Math.max(0, now - savedAt)
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  return days === 1 ? '昨天' : `${days} 天前`
}

export function adSegmentLabel(label: string, end: number): string {
  return label.includes('至') ? label : `${label}（至 ${formatPanelTimestamp(end)}）`
}

/**
 * 摘要折叠切分：默认只露「一句话总结」所在的首段（或列表/标题前的导语），
 * 其余正文交给「展开全文」。只有真正存在后文时才返回折叠用的 rest，避免单段短文也出开关。
 */
export function splitSummaryLead(summary: string): { lead: string; rest: string } {
  const trimmed = summary.trim()
  if (trimmed === '') return { lead: '', rest: '' }
  // 第一个块级结构（列表/标题）之前的部分算导语；纯列表开头不折叠。
  const match = /\r?\n(?=\s*(?:[-*+]\s|\d+\.\s|#{1,6}\s))/.exec(trimmed)
  if (match === null) return { lead: trimmed, rest: '' }
  const lead = trimmed.slice(0, match.index).trim()
  const rest = trimmed.slice(match.index).trim()
  // 整段以列表/标题开头时没有「一句话总结」可露，保持全文展示。
  if (lead === '' || rest === '' || /^(?:[-*+]\s|\d+\.\s|#{1,6}\s)/.test(lead)) {
    return { lead: trimmed, rest: '' }
  }
  return { lead, rest }
}

// ---------- 溯源标注解析 ----------

export type CitationKind = 'subtitle' | 'danmaku'

export interface Citation {
  kind: CitationKind
  /** 跳播目标秒数。 */
  seconds: number
  /** chip 展示文案（字幕 mm:ss / 弹幕 123s）。 */
  label: string
}

/** 回答内容切分产物：markdown 段与可点击溯源 chip 交替。 */
export type AnswerPart =
  | { type: 'markdown'; markdown: string }
  | { type: 'citation'; citation: Citation }

// 〔〕全角括号为准的溯源记法；⧸ 之后是引用行自身的起止范围（跳播取引用点的首个时间码）。
const CITATION_PATTERN = /〔\s*(字幕|弹幕)\s*([^〕]*?)\s*〕/g

const MMTIME_PATTERN = /^(\d{1,2}):(\d{2})/
const SECONDS_PATTERN = /^(\d+(?:\.\d+)?)s?/

/** 解析单条溯源记法内容（不含全角括号）；无法取出秒数返回 null（回退为普通文字）。 */
export function parseCitation(kindText: string, contentText: string): Citation | null {
  const content = contentText.split('⧸')[0] ?? contentText
  if (kindText === '字幕') {
    const match = MMTIME_PATTERN.exec(content)
    if (!match) return null
    const minutes = Number(match[1])
    const seconds = Number(match[2])
    if (!Number.isFinite(minutes) || !Number.isFinite(seconds) || seconds > 59) return null
    const total = minutes * 60 + seconds
    return { kind: 'subtitle', seconds: total, label: `字幕 ${formatTimecode(total)}` }
  }
  if (kindText === '弹幕') {
    const match = SECONDS_PATTERN.exec(content)
    if (!match) return null
    const value = Number(match[1])
    if (!Number.isFinite(value) || value < 0) return null
    return { kind: 'danmaku', seconds: value, label: `弹幕 ${value}s` }
  }
  return null
}

/** 把回答 Markdown 按溯源记法切成 markdown 段与 citation 交替序列；无效记法保持原文走 markdown。 */
export function splitCitations(markdown: string): AnswerPart[] {
  const parts: AnswerPart[] = []
  let lastIndex = 0

  // 相邻 markdown 段合并，避免无效记法把一段文字切得稀碎。
  function pushMarkdown(text: string): void {
    if (text === '') return
    const last = parts[parts.length - 1]
    if (last && last.type === 'markdown') last.markdown += text
    else parts.push({ type: 'markdown', markdown: text })
  }

  for (const match of markdown.matchAll(CITATION_PATTERN)) {
    const index = match.index ?? 0
    const raw = match[0] ?? ''
    if (index > lastIndex) {
      pushMarkdown(markdown.slice(lastIndex, index))
    }
    const citation = parseCitation(match[1] ?? '', match[2] ?? '')
    if (citation) parts.push({ type: 'citation', citation })
    else pushMarkdown(raw)
    lastIndex = index + raw.length
  }
  if (lastIndex < markdown.length) {
    pushMarkdown(markdown.slice(lastIndex))
  }
  return parts
}

// ---------- 多轮消息裁剪 ----------

/** 多轮轮次上限：装配列表（含上下文首条）超过该数即裁剪最旧轮次。 */
export const CHAT_TURN_LIMIT = 20

/**
 * 从端口上下文装配「上下文首条」user 消息：复用 prompts.buildChatMessages 的装配口径，
 * 保证面板与能力层的上下文表述一致（后端随后仍会自行装配，面板只取这条做裁剪基准）。
 */
export function buildContextUserMessage(context: AiContext): ChatMessage {
  const assembled = buildChatMessages({ messages: [], context })
  const contextUser = assembled.find((message) => message.role === 'user')
  return { role: 'user', content: contextUser?.content ?? '' }
}

/**
 * 多轮消息裁剪：列表以「上下文首条 + 各轮 user/assistant」形态装配，
 * 超过 limit 条时裁剪最旧轮次、保留上下文首条（索引 0 永不被裁）。
 */
export function trimChatHistory(messages: ChatMessage[], limit = CHAT_TURN_LIMIT): ChatMessage[] {
  if (messages.length <= limit) return [...messages]
  if (limit <= 0) return []
  // limit===1：只保留上下文首条（索引 0 永不被裁），而非取末尾消息。
  if (limit === 1) return [messages[0]!]
  return [messages[0]!, ...messages.slice(messages.length - (limit - 1))]
}

// ---------- AiError kind → 面板文案（EXPERIENCE.md State Patterns 表） ----------

export interface PanelErrorCopy {
  /** 主文案（错误卡标题）。 */
  title: string
  /** 去向提示（错误卡副行）。 */
  hint: string
  /** 是否提供「去看看设置」入口（config 直跳选项，其余也给入口指向 AI 助手组）。 */
  withSettingsLink: boolean
}

/** 失败时的运行上下文：auto 模式要知道「流是否已开始」，才能给出与 ADR-0003 一致的去向提示。 */
export interface PanelErrorContext {
  /** 当前运行模式；local/server 不追加 auto 口径。 */
  mode: AiMode
  /** 本次失败的流是否已输出过事件（start/message）。非流式能力（总结/检测）恒为 false。 */
  streamStarted?: boolean
}

/**
 * auto 模式失败口径（ADR-0003）：流开始前失败会自动回退本地，所以看到错误卡说明
 * 本地也失败了；流已开始后的失败是终态，不会自动重试或换源。这两句必须能和设置页
 * 说明、后端分派注释对上，别让用户以为流中断也会换源。
 */
function withAutoContext(copy: PanelErrorCopy, context?: PanelErrorContext): PanelErrorCopy {
  if (context?.mode !== 'auto') return copy
  const prefix = context.streamStarted
    ? '流已开始输出，中途失败不会自动重试或换源（auto 只在流开始前回退）'
    : '服务器失败后已自动回退到浏览器直连，但直连也失败了'
  return { ...copy, hint: `${prefix}；${copy.hint}` }
}

/** 面板文案映射表。 */
const ERROR_COPY: Record<AiErrorInfo['kind'], Omit<PanelErrorCopy, 'withSettingsLink'>> = {
  network: {
    title: 'AI 掉线了，去看看端点设置？',
    hint: '查地址与网络；请求走系统代理——本地代理工具（如 Clash）需放行端点域名，或改用「服务器转发」绕过',
  },
  http: {
    title: '端点返回了错误，去设置里看看？',
    hint: '附状态码；5xx 建议稍后重试',
  },
  auth: {
    title: 'API Key 好像不对，去设置里核对一下？',
    hint: '检查 Key 及向量端点继承关系',
  },
  parse: {
    title: 'AI 的回答没看懂（格式不对），再试一次？',
    hint: '建议重试；原始回复可在设置页「诊断记录」里直接查看',
  },
  config: {
    title: '还没配置端点，先去设置页填一下？',
    hint: '直跳设置页 · AI 助手分组',
  },
}

/**
 * AiError kind → 用户文案映射（文案基调 = 轻盈俏皮但给明确去向）。
 * 传 context 时叠加运行模式口径：auto 的两类失败要能区分（流开始前已回退 / 流已开始是终态）。
 */
export function panelErrorCopy(info: AiErrorInfo, context?: PanelErrorContext): PanelErrorCopy {
  const base = ERROR_COPY[info.kind]
  let copy: PanelErrorCopy
  if (info.kind === 'http') {
    // 有状态码报状态码；没有（HTTP 200 + 业务错误体，如国内网关的 {code,message}）用 base 文案。
    copy =
      typeof info.status !== 'number'
        ? { ...base, withSettingsLink: true }
        : {
            title: `端点返回了 ${info.status}，去设置里看看？`,
            hint: info.status >= 500 ? '5xx 建议稍后重试' : base.hint,
            withSettingsLink: true,
          }
  } else if (info.kind === 'parse' && info.message.trim() !== '') {
    // 解析失败的具体原因（推理模型只回思考过程 / 上游错误体…）就是最有用的那句：
    // 直接放进面板提示，别让用户只能去翻诊断控制台。
    copy = { ...base, hint: info.message, withSettingsLink: true }
  } else {
    copy = { ...base, withSettingsLink: true }
  }
  return withAutoContext(copy, context)
}

// ---------- 流式自动滚底判定 ----------

/** 滚动近底容差（px）：距底该值内视为「在底部」。 */
export const SCROLL_STICK_TOLERANCE_PX = 24

/**
 * 流式回答自动滚底的近底判定：用户上滚（离开近底带）后暂停自动滚底，
 * 滚回底部（重新进入近底带）恢复。
 */
export function isNearBottom(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  tolerance = SCROLL_STICK_TOLERANCE_PX,
): boolean {
  return scrollTop + clientHeight >= scrollHeight - tolerance
}