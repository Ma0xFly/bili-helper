// 零候选时的「一次模型调用、只产候选词」：设置页补录入口的兜底。
//
// 触发条件刻意收紧：只有窗口内确实有字幕/弹幕文本、但既有词表口径（corpus-candidates）
// 一个候选也切不出来时，界面才给「用模型提取」按钮——一次显式点击 = 一次 token 花费，
// 不会因为采集失败/无数据而白调模型。模型只返回候选短语供人工挑选，
// 本模块不写词库、不改任何存储，入库仍走 user-corpus 的逐条校验。
//
// 后端选择与检测链路同源（ADR-0003）：经 resolveBackend(settings) 按 settings.mode 取后端，
// server 模式走服务端转发、local/auto 保持直连（auto 先 server 失败再回退 local）——
// 设置页不能成为绕过模式分派的旁路（否则 server 用户会把浏览器本地端点/Key 发出去用）。
// local 仍按 ADR-0017 的省 token 口径走去广告专用端点（未单独配置时继承对话端点）。

import { readAiSettings } from '../settings'
import type { AiSettings } from '../settings'
import { withDeadline } from './llm/client'
import type { OpenAiChatMessage } from './llm/client'
import { resolveBackend } from './backend/resolve'
import type { CompleteTextInput } from './port'

export const MAX_SUGGESTED_CANDIDATES = 8
/** 送模型的字幕行上限（窗口最多 ±30 秒，120 行足够；防长视频字幕把 prompt 撑爆）。 */
export const MAX_SUGGESTED_SUBTITLE_LINES = 120
/** 送模型的弹幕条数上限（热门视频同窗弹幕可达上千条）。 */
export const MAX_SUGGESTED_DANMAKU_LINES = 80
/** 模型提取的等待上限：设置页交互不能无限挂起。 */
export const SUGGEST_TIMEOUT_MS = 60_000
/** 模型候选词长度上限：比用户层 40 字更严——整句/解释句不是信号短语，宁可丢弃。 */
const MAX_CANDIDATE_LENGTH = 20

export interface CorpusSuggestionInput {
  bvid: string
  title: string
  /** 窗口起止（秒），只用于 prompt 说明与时间定位。 */
  start: number
  end: number
  /** 窗口内字幕行文本（与 lookup 同一批）。 */
  subtitles: readonly string[]
  /** 窗口内弹幕文本（与 lookup 同一批）。 */
  danmaku: readonly string[]
}

export interface CorpusSuggestionDeps {
  readSettings: () => Promise<AiSettings>
  /** 一次非流式补全：默认经 resolveBackend(settings) 走当前模式（local 直连 / server 转发 / auto）。 */
  completeText: (settings: AiSettings, input: CompleteTextInput) => Promise<string>
}

export type CorpusSuggestionResult =
  | { ok: true; candidates: string[] }
  | { ok: false; reason: string }

const SYSTEM_PROMPT = [
  '你是广告词库维护者。用户会给你一段 B 站视频在某个时间窗口里的字幕与弹幕文本，请你提候选词。',
  '请从中提取「可能是恰饭/带货广告信号」的短语：品牌名、促销话术、行业黑话、赞助表述。',
  '要求：一行一个，每条 2-10 个字，不带编号、书名号、引号、标点或任何解释；',
  '不要输出口语泛词（如「我们」「这个」）；宁缺毋滥，提不出来就保持空。',
].join('\n')

/** 截断 + 去空行 + 去重（保序）：模型上下文有预算，不能把整段弹幕原样塞进去。 */
function compactLines(lines: readonly string[], limit: number): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of lines) {
    const text = raw.trim()
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    out.push(text)
    if (out.length >= limit) break
  }
  return out
}

/** 装配模型消息：system 定口径，user 给「视频 + 时间窗 + 两源文本」与输出约束。 */
export function buildCorpusSuggestionMessages(
  input: CorpusSuggestionInput,
): OpenAiChatMessage[] {
  const subtitles = compactLines(input.subtitles, MAX_SUGGESTED_SUBTITLE_LINES)
  const danmaku = compactLines(input.danmaku, MAX_SUGGESTED_DANMAKU_LINES)
  const sections = [
    `视频：${input.title.trim() === '' ? input.bvid : input.title.trim()}（${input.bvid}）`,
    `时间段：${input.start}–${input.end} 秒`,
  ]
  if (subtitles.length > 0) sections.push(`字幕：\n${subtitles.join('\n')}`)
  if (danmaku.length > 0) sections.push(`弹幕：\n${danmaku.join('\n')}`)
  sections.push(`请输出最多 ${MAX_SUGGESTED_CANDIDATES} 个候选词，一行一个。`)
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: sections.join('\n') },
  ]
}

/** 项目符号/编号前缀（「1. 」「- 」「• 」）；只剥明确的列表标记，不碰正文数字。 */
const BULLET_PREFIX = /^\s*(?:[-*•·]|\d{1,2}[.、)）])\s*/u
const WRAPPING_QUOTES = /^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/gu
/** 含句读/冒号的是解释句而不是短语；`|`/`#` 会破坏 md 词库格式（与 user-corpus 校验同口径）。 */
const NON_PHRASE_PATTERN = /[:：。！？；|]/u

/**
 * 模型原文 → 候选词：逐行清洗、过滤解释句与非法字符、去重、封顶。
 * 只做展示前的收敛；最终入库还会经 user-corpus 的完整校验（内置重复/上限/品类）。
 */
export function parseSuggestedCandidates(
  raw: string,
  limit: number = MAX_SUGGESTED_CANDIDATES,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const line of raw.split(/\r?\n/u)) {
    const text = line.replace(BULLET_PREFIX, '').trim().replace(WRAPPING_QUOTES, '').trim()
    if (text.length < 2 || text.length > MAX_CANDIDATE_LENGTH) continue
    if (text.startsWith('#') || NON_PHRASE_PATTERN.test(text)) continue
    if (seen.has(text)) continue
    seen.add(text)
    out.push(text)
    if (out.length >= limit) break
  }
  return out
}

const defaultDeps: CorpusSuggestionDeps = {
  readSettings: readAiSettings,
  completeText: (settings, input) =>
    resolveBackend(settings).completeText({
      ...input,
      signal: withDeadline(input.signal, SUGGEST_TIMEOUT_MS),
    }),
}

/** 按模式检查后端是否配置好：server 模式只看服务端端点，local/auto 看对话端点。 */
function missingBackendReason(settings: AiSettings): string | null {
  const localReady = settings.apiUrl.trim() !== '' && settings.model.trim() !== ''
  const serverReady = settings.serverBaseUrl.trim() !== ''
  if (settings.mode === 'server') {
    return serverReady ? null : '模型提取需要先在「连接」页配置服务器端点（当前未配置）'
  }
  if (settings.mode === 'auto') {
    return localReady || serverReady
      ? null
      : '模型提取需要先在「连接」页配置对话端点或服务器端点（当前未配置）'
  }
  return localReady ? null : '模型提取需要先在「连接」页配置对话端点（当前未配置）'
}

/** 把已装配的消息折进统一的后端补全入参（system/user 分开，服务端适配器自行处理）。 */
function buildCompleteTextRequest(input: CorpusSuggestionInput): CompleteTextInput {
  const messages = buildCorpusSuggestionMessages(input)
  return {
    system: messages[0]?.content ?? '',
    user: messages[1]?.content ?? '',
    video: {
      bvid: input.bvid,
      cid: undefined,
      title: input.title,
      duration: input.end,
    },
  }
}

/**
 * 用模型从窗口文本里提一次候选词。所有失败都返回可读原因（设置页直接展示），
 * 不抛异常也不写入任何东西——取消/失败时词库必然不变。
 */
export async function suggestCorpusCandidates(
  input: CorpusSuggestionInput,
  deps: CorpusSuggestionDeps = defaultDeps,
): Promise<CorpusSuggestionResult> {
  let settings: AiSettings
  try {
    settings = await deps.readSettings()
  } catch {
    return { ok: false, reason: '读取连接配置失败，请重试' }
  }
  const missing = missingBackendReason(settings)
  if (missing !== null) return { ok: false, reason: missing }
  if (
    compactLines(input.subtitles, MAX_SUGGESTED_SUBTITLE_LINES).length === 0 &&
    compactLines(input.danmaku, MAX_SUGGESTED_DANMAKU_LINES).length === 0
  ) {
    return { ok: false, reason: '窗口内没有可交给模型的字幕或弹幕文本' }
  }
  let raw: string
  try {
    raw = await deps.completeText(settings, buildCompleteTextRequest(input))
  } catch (error) {
    return {
      ok: false,
      reason: `模型提取失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const candidates = parseSuggestedCandidates(raw)
  if (candidates.length === 0) {
    return { ok: false, reason: '模型没有给出可用的候选词，换个时间点或手动补录' }
  }
  return { ok: true, candidates }
}
