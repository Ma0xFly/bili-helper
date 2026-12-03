// AI 能力端口契约：调用方（设置页、内容脚本）只依赖这里的三个方法与锁定形状，
// 后端选择永远经 resolveBackend（modules/ai/backend/resolve），UI 不感知当前后端。
// 时间一律「秒（number）」；一切失败抛 AiError；chat 走 SSE 三事件且必须以 end 收尾。

import type { AiErrorInfo } from '../shared/error'
import type { Comment, Danmaku, Subtitle, VideoMeta } from '../video/types'

/** 端口的统一上下文形状：采集层归一到此，适配器不得各自重新解析原始字段。 */
export interface AiContext {
  video: VideoMeta
  subtitles: Subtitle[]
  danmaku: Danmaku[]
  comments: Comment[]
}

/** 去广告识别策略，与后端选择正交（后端分派由 settings.mode 决定）。 */
export type AdStrategy = 'free' | 'smart' | 'always'

/**
 * 去广告输入：不含评论——评论无时间戳、词面命中多为玩梗/否定（「不恰饭」），
 * 对定界与信号闸门只会引入误报；评论仍保留在提问上下文（AiContext）里。
 */
export interface DetectAdsInput {
  video: VideoMeta
  subtitles: Subtitle[]
  danmaku: Danmaku[]
  strategy: AdStrategy
  signal?: AbortSignal
}

export interface AdSegment {
  /** 广告段起止时间，秒。 */
  start: number
  end: number
  product_name: string
  ad_content: string
  confidence: number
}

/** 结果来源标记（供缓存/调试），不是后端选择器。 */
export type AdSource = 'rag' | 'llm' | 'none'

/**
 * 检测走了哪条路（成本可观测的锚点）：
 * cache=命中结果缓存（0 token）｜consensus=词表+弹幕双源强一致（免 LLM）｜llm=LLM 定界（常规路径）
 * ｜fulltext=召回零命中后的全文兜底｜failed=定界调用失败（本次无结果）｜none=无命中/未执行收尾。
 */
export type DetectPath = 'cache' | 'consensus' | 'llm' | 'fulltext' | 'failed' | 'none'

/** token 用量（端点未回 usage 时缺省）。 */
export interface TokenUsage {
  input: number
  output: number
}

export interface DetectMeta {
  path: DetectPath
  /** 本次检测实际发出的对话请求数（0 = 没花 token）。 */
  llmCalls: number
  usage?: TokenUsage
  /** 送 LLM 的候选窗口数（诊断用）。 */
  spans?: number
  /** 补充说明（如缓存命中的原始路径、双源一致的窗口数）。 */
  note?: string
}

export interface DetectAdsResult {
  ads: AdSegment[]
  source: AdSource
  meta?: DetectMeta
}

export interface SummarizeInput {
  video: VideoMeta
  subtitles: Subtitle[]
  danmaku: Danmaku[]
  signal?: AbortSignal
  /**
   * 渐进进度回调：本地直连模式在同一请求的流式输出里增量解析，逐段回调（ADR-0031）；
   * 服务器模式一次性返回、不回调。失败/中止后不会再回调。
   */
  onProgress?: (progress: SummaryProgress) => void
}

/** 总结渐进进度：一句话总结（解析出即给）+ 已完成分段（按输出顺序累计）。 */
export interface SummaryProgress {
  /** 已完整解析出的总结正文（模型 JSON 的 summary 字符串；未闭合前没有）。 */
  summary?: string
  /** 已完整解析并通过校验的分段（累计，按输出顺序）。 */
  segments: SummarySegment[]
}

export interface SummarySegment {
  /** 分段起止时间，秒。 */
  start: number
  end: number
  label: string
  /** 本段小结（1–2 句，只依据该段时间范围内的资料）；旧缓存/旧输出可能没有。 */
  digest?: string
  /** 段内要点（子段导航）：长段里可定位的关键节点，按时间升序、落在本段范围内；旧输出/短段可能没有。 */
  points?: SummaryPoint[]
}

/** 段内要点：一句话 + 在视频里的出现时间，点击可跳播。 */
export interface SummaryPoint {
  /** 要点出现时间，秒。 */
  start: number
  /** 一句话要点（≤60 字，解析层截断）。 */
  text: string
}

export interface SummarizeResult {
  summary: string
  segments: SummarySegment[]
}

/** 端口的会话消息：调用方只送 user/assistant 轮次，system 提示词由适配器经 prompts 装配。 */
export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface ChatInput {
  messages: ChatMessage[]
  context: AiContext
  /**
   * 该视频已有总结的有界上下文块（提问复用总结缓存，见 ADR-0030）。
   * 调用方按需注入：同一视频生成过总结才有值；无缓存/未生成时省略，请求形状与原来一致。
   * 只影响提问上下文装配，总结/去广告路径不走这个字段。
   */
  summaryContext?: string
  signal?: AbortSignal
}

/** 能力层 SSE 只允许三事件；成功与错误/中止都必须以 end 收尾（错误载入 end.error）。 */
export type AiChatEvent =
  | { type: 'start' }
  | { type: 'message'; chunk: string }
  | { type: 'end'; error?: AiErrorInfo }

export interface ChatHandlers {
  onEvent: (event: AiChatEvent) => void
}

export interface AiCapabilities {
  detectAds(input: DetectAdsInput): Promise<DetectAdsResult>
  summarize(input: SummarizeInput): Promise<SummarizeResult>
  /** 返回的 Promise 在有事件流后总是 resolve（终止性由 end 事件承担）；流开始前的失败会 reject。 */
  chat(input: ChatInput, handlers: ChatHandlers): Promise<void>
}

/**
 * 单次非流式补全输入：低频维护动作（设置页词库模型提取）用。
 * 不塞进 chat 的 SSE 契约——它不是多轮对话，调用方只要一段完整文本。
 */
export interface CompleteTextInput {
  system: string
  user: string
  /** 服务端 /ai/chat 的上下文校验要求 video.bvid；也用于提示词里的视频定位。 */
  video: VideoMeta
  signal?: AbortSignal
}

/**
 * 后端能力全集：三个主能力 + 一个低频单次补全。
 * resolveBackend 返回此类型；调用方仍只经统一入口按 settings.mode 拿后端（ADR-0003）。
 */
export interface AiBackend extends AiCapabilities {
  completeText(input: CompleteTextInput): Promise<string>
}