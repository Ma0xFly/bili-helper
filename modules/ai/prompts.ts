// AI 提示词单一维护点：总结与提问的 system 提示词、视频上下文装配、JSON 输出解析全部集中于此。
// 措辞红线：只依据给定资料、禁止编造；资料不足明说；提问回答必须带溯源标注。
// 总结输出协议为 JSON 对象；解析顺序为「先解析 → 字段级恢复 → 退化」：合法/围栏/多对象 JSON
// 按结构解析；JSON 形态的脏语法或缺字段输出按字段恢复 summary 与可解析的 segments；
// 普通纯文本或无法恢复时才把原始文本整体作为 summary、segments 为空，保证能力层永不因输出格式问题悬挂。

import type { AiContext } from './port'
import type { AdSegment, ChatInput, SummarizeInput, SummarizeResult, SummaryPoint, SummarySegment } from './port'
import type { OpenAiChatMessage } from './llm/client'

/** 时间码 mm:ss（提示词/溯源标注内部使用）；HH:MM:SS 只在 UI 层格式化。 */
export function formatTimecode(seconds: number): string {
  // NaN/Infinity 保护：坏时间戳不得产出「NaN:NaN」这类破文案。
  if (!Number.isFinite(seconds)) return '00:00'
  const total = Math.max(0, Math.floor(seconds))
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
}

// 输出协议在提示词里给模型展示一遍、解析时再校验一遍，两处共用同一条字符串避免漂移。
const SUMMARY_SCHEMA_TEXT = '{"summary": "Markdown 文本：先一句话总结，再列核心要点（- 列表）", "segments": [{"start": 0, "end": 0, "label": "分章标题", "digest": "本段小结，1-2 句", "points": [{"start": 0, "text": "段内要点，不超过 40 字"}]}]}'

const SUMMARY_SYSTEM_PROMPT = [
  '你是 B 站视频 AI 总结助手，擅长把学习向视频整理成可跳转、可复习的笔记。你的任务是根据给定的视频资料（字幕、弹幕）产出一份精炼的中文总结。',
  '',
  '铁律：',
  '1. 只依据给定资料总结，严禁编造资料中不存在的内容；资料不足以支撑总结时，直接说明「资料不足」，并只总结已有内容。',
  '2. 时间一律以秒为单位，且只能取自资料中出现的时间戳；不确定的时间不要写。',
  '3. 字幕中若出现明显的商业推广（恰饭、带货、口播广告），在对应分段的 label 最前面加「广告：」前缀（如「广告：某品牌推广」）；非推广分段不要以「广告」开头。',
  '4. 不评价视频质量，不复述无关内容。',
  '',
  '分段规则（segments 是用户跳转复习的导航，精度优先）：',
  '1. 按知识点/话题的切换分段，不按等时长机械切；跟随讲解脉络（如：引入 → 概念 → 推导/步骤 → 示例 → 常见坑 → 总结）。',
  '2. 每段通常覆盖 1–8 分钟的内容；短于 30 秒的段并入相邻段，超过 15 分钟的长讲解要拆开。',
  '3. 段按时间顺序衔接、覆盖视频主体内容；纯片头/片尾过场可跳过，但相邻段之间不留超过约 60 秒的未覆盖空隙。',
  '4. start 取该话题实际开始的时间戳，end 取该话题结束处（下一段 start 与本段 end 相邻或相同即可）。',
  '5. label：不超过 12 字的主题短语，具体可检索（如「二叉树的层序遍历」而不是「第二部分」）。',
  '6. digest：本段小结，1–2 句（共 20–80 字），只依据该段时间范围内的字幕；讲清本段讲了什么，关键概念、步骤、数字、结论要带上，让用户不点开就能决定要不要跳过去看。',
  '7. points：段内要点（子段导航）。段长 ≥ 2 分钟时必须给 2–6 条，短段可给 0–2 条或省略；每条一句话（不超过 40 字），start 取该要点内容实际出现的时间戳，必须落在本段 [start, end) 内，按时间升序；要点要具体到能定位（概念/步骤/例子/结论），不要重复 digest 的原话。',
  '',
  '输出协议：只输出一个 JSON 对象（不要 Markdown 代码块，不要任何其他文字），字段如下：',
  SUMMARY_SCHEMA_TEXT,
  '- summary 用中文 Markdown；segments 按上述分段规则组织，start/end 对齐字幕时间戳（秒），无法可靠分段时返回空数组 []。',
  '- points 只在能取出明确时间点时给；取不到时间就省略该字段，不要编造时间。',
  '- summary 与 segments 必须放在同一个 JSON 对象内，不要拆成多个对象输出。',
].join('\n')

const CHAT_SYSTEM_PROMPT = [
  '你是 B 站视频 AI 助手，回答用户关于这期视频的问题。',
  '',
  '铁律：',
  '1. 只依据下面提供的视频资料（字幕/弹幕/评论）回答，严禁编造资料中没有的信息，也不要用你自己的外部知识补充；资料不足以回答时，直接说明「资料不足，无法回答」。',
  '2. 引用资料原文必须带溯源标注，格式统一为：',
  '   - 字幕引用：〔字幕 mm:ss–mm:ss〕',
  '   - 弹幕引用：〔弹幕 123s〕（123s 为弹幕出现时刻，单位秒）',
  '   - 评论引用：〔评论〕',
  '3. 回答用中文 Markdown，简洁直接，先结论后细节；用户多轮追问时，每一轮都只依据资料。',
  '4. 不要输出道歉、免责声明之类的多余文字。',
].join('\n')

/** 有总结缓存时追加的引用规则；无缓存时不追加，system 提示词与升级前逐字节一致。 */
const CACHED_SUMMARY_SYSTEM_RULE =
  '5. 下文若给出「该视频已有总结（缓存）」，可以直接引用其中的结论、分段与要点（它来自同一期视频的总结）；但仍不得编造总结里没有的信息。'

/** 把端口上下文渲染成提示词正文：标题 + 字幕（带时间码）+ 弹幕 + 评论。 */
export function renderAiContext(context: AiContext): string {
  const parts: string[] = []
  const title = context.video.title.trim()
  const heading = title ? `视频「${title}」（BV 号 ${context.video.bvid}）` : `视频 BV 号 ${context.video.bvid}`
  parts.push(heading)
  if (context.subtitles.length > 0) {
    const lines = context.subtitles
      .map((subtitle) => `[${formatTimecode(subtitle.start)}] ${subtitle.text}`)
      .join('\n')
    parts.push(`字幕：\n${lines}`)
  }
  if (context.danmaku.length > 0) {
    const lines = context.danmaku.map((danmaku) => `[${danmaku.time}s] ${danmaku.text}`).join('\n')
    parts.push(`弹幕（方括号内为出现时刻，单位秒）：\n${lines}`)
  }
  if (context.comments.length > 0) {
    const commentLines: string[] = []
    for (const comment of context.comments) {
      const text = comment.top?.text?.trim()
      if (text) commentLines.push(`- ${text}`)
    }
    if (commentLines.length > 0) parts.push(`评论：\n${commentLines.join('\n')}`)
  }
  return parts.join('\n\n')
}

// ---------- 提问复用已有总结（ADR-0030） ----------

/** 已有总结块的标题：模型可见，写明可直接引用，避免它把缓存当外部知识拒答。 */
export const SUMMARY_CONTEXT_HEADING = '## 该视频已有总结（缓存，可直接引用）'
/** 摘要正文截断上限（字符）：缓存是复用的旁证，不是无限上下文。 */
export const SUMMARY_CONTEXT_SUMMARY_MAX_CHARS = 4000
/** 整块字符上限：摘要 + 分段 + 要点一起卡死，防止 token 爆。 */
export const SUMMARY_CONTEXT_TOTAL_MAX_CHARS = 5000
/** 分段条数上限。 */
export const SUMMARY_CONTEXT_SEGMENTS_MAX = 40
/** 每段最多列出的要点数（与总结解析的 6 条/段对齐）。 */
export const SUMMARY_CONTEXT_POINTS_PER_SEGMENT_MAX = 6
/** 分段标题 / digest / 单条要点的单行字符上限。 */
export const SUMMARY_CONTEXT_LINE_MAX_CHARS = 40

export interface CachedSummaryContextInput {
  summary: string
  segments: SummarySegment[]
}

/** 单行归一：折叠空白；超长截断补省略号（保证结果 ≤ maxChars，模型看到一行一句）。 */
function oneLineText(value: string, maxChars: number): string {
  const text = value.replace(/\s+/g, ' ').trim()
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`
}

/**
 * 把总结缓存渲染成「提问」用的有界上下文块；空摘要返回空串（调用方据此视为无缓存）。
 * 分段/要点逐行按剩余预算追加：整行放不下就停，宁缺不截半行；块总长恒 ≤ 5000 字符。
 */
export function renderCachedSummaryContext(input: CachedSummaryContextInput): string {
  const summary = input.summary.trim().slice(0, SUMMARY_CONTEXT_SUMMARY_MAX_CHARS)
  if (summary === '') return ''
  let block = `${SUMMARY_CONTEXT_HEADING}\n\n${summary}`
  const sectionHeader = '\n\n### 分段'
  const lines: string[] = []
  let size = block.length + sectionHeader.length
  for (const segment of input.segments.slice(0, SUMMARY_CONTEXT_SEGMENTS_MAX)) {
    const label = oneLineText(segment.label, SUMMARY_CONTEXT_LINE_MAX_CHARS)
    if (label === '') continue
    const digest =
      typeof segment.digest === 'string'
        ? oneLineText(segment.digest, SUMMARY_CONTEXT_LINE_MAX_CHARS)
        : ''
    let line = `- [${formatTimecode(segment.start)}–${formatTimecode(segment.end)}] ${label}`
    if (digest !== '') line += `：${digest}`
    if (size + line.length + 1 > SUMMARY_CONTEXT_TOTAL_MAX_CHARS) break
    size += line.length + 1
    lines.push(line)
    for (const point of (segment.points ?? []).slice(0, SUMMARY_CONTEXT_POINTS_PER_SEGMENT_MAX)) {
      const text = oneLineText(point.text, SUMMARY_CONTEXT_LINE_MAX_CHARS)
      if (text === '') continue
      const pointLine = `  - [${formatTimecode(point.start)}] ${text}`
      if (size + pointLine.length + 1 > SUMMARY_CONTEXT_TOTAL_MAX_CHARS) break
      size += pointLine.length + 1
      lines.push(pointLine)
    }
  }
  if (lines.length > 0) block += `${sectionHeader}\n${lines.join('\n')}`
  // 兜底硬上限：正常走不到，防御未来改渲染规则时把 token 预算撑破。
  return block.length > SUMMARY_CONTEXT_TOTAL_MAX_CHARS
    ? block.slice(0, SUMMARY_CONTEXT_TOTAL_MAX_CHARS)
    : block
}

export function buildSummaryMessages(input: SummarizeInput): OpenAiChatMessage[] {
  const context = renderAiContext({
    video: input.video,
    subtitles: input.subtitles,
    danmaku: input.danmaku,
    comments: [],
  })
  const user = context === ''
    ? '请根据给定视频资料输出 JSON 总结。'
    : `${context}\n\n请根据以上资料按输出协议输出 JSON 总结。`
  return [
    { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
    { role: 'user', content: user },
  ]
}

export function buildChatMessages(input: ChatInput): OpenAiChatMessage[] {
  const contextText = renderAiContext(input.context)
  // 已有总结块也是「资料」的一部分（ADR-0030）：与字幕/弹幕/评论装同一条 user 消息，
  // 多轮追问时资料仍在最前、不被稀释；无缓存时 summaryContext 缺省，拼装结果与原来完全一致。
  const summaryContext = input.summaryContext?.trim() ?? ''
  const materialParts = [contextText, summaryContext].filter((part) => part !== '')
  // 上下文单独作为一条 user 消息装载：多轮追问时资料仍在最前，回答约束不被后续轮次稀释。
  const contextMessage =
    materialParts.length === 0
      ? '（本期视频没有可用的字幕/弹幕/评论资料，回答时请注明资料不足）'
      : `以下是本期视频的资料，你的回答只能依据这些资料：\n\n${materialParts.join('\n\n')}`
  const messages: OpenAiChatMessage[] = [
    {
      role: 'system',
      content:
        summaryContext === ''
          ? CHAT_SYSTEM_PROMPT
          : `${CHAT_SYSTEM_PROMPT}\n${CACHED_SUMMARY_SYSTEM_RULE}`,
    },
    { role: 'user', content: contextMessage },
  ]
  for (const message of input.messages) {
    messages.push({ role: message.role, content: message.content })
  }
  return messages
}

/** 从引号下标找配对闭引号（只按反斜杠跳过转义，不校验 JSON 转义）；未闭合返回 null。 */
function findJsonStringEnd(text: string, quoteIndex: number): number | null {
  let i = quoteIndex + 1
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] === '"') return i
    i += 1
  }
  return null
}

function matchJsonContainerEnd(text: string, start: number): number | null {
  const stack: string[] = []
  let i = start
  while (i < text.length) {
    const char = text[i]
    if (char === '"') {
      const end = findJsonStringEnd(text, i)
      if (end === null) return null
      i = end + 1
      continue
    }
    if (char === '{' || char === '[') stack.push(char === '{' ? '}' : ']')
    else if (char === '}' || char === ']') {
      if (stack.pop() !== char) return null
      if (stack.length === 0) return i
    }
    i += 1
  }
  return null
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface JsonStringToken {
  /** 闭引号下标。 */
  end: number
  value: string
}

/** 从引号下标读一个完整 JSON 字符串（转义感知）；未闭合/解码失败返回 null。 */
function readJsonStringToken(text: string, quoteIndex: number): JsonStringToken | null {
  const end = findJsonStringEnd(text, quoteIndex)
  if (end === null) return null
  try {
    const value: unknown = JSON.parse(text.slice(quoteIndex, end + 1))
    return typeof value === 'string' ? { end, value } : null
  } catch {
    return null
  }
}

/** 跳过空白，返回下一个非空白字符下标。 */
function skipWhitespace(text: string, start: number): number {
  let i = start
  while (i < text.length && /\s/.test(text[i] ?? '')) i += 1
  return i
}

/** 总结输出是否呈 JSON 形态：trim 后以 '{' 开始，或任意围栏块正文 trim 后以 '{' 开始。 */
function isJsonLikeSummaryOutput(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) return true
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/)
  return fenced?.[1]?.trim().startsWith('{') ?? false
}

interface RecoveredSummaryFields {
  summary: string | null
  segments: unknown[] | null
}

/**
 * 脏 JSON 字段级恢复：模型偶尔把 summary 后的 '}' 写早（`{"summary": "..."}, "segments": [...]}`），
 * extractJson 只拿得到 summary 对象。这里字符串感知地扫顶层键，单独解出 summary 字面量与
 * 配对完整的 segments 数组；正文里的键名/括号/转义引号不会误判，截断的数组只放弃分段。
 */
function recoverSummaryFields(text: string): RecoveredSummaryFields {
  let summary: string | null = null
  let segments: unknown[] | null = null
  let depth = 0
  let i = 0
  while (i < text.length) {
    const char = text[i]
    if (char === '"') {
      const key = readJsonStringToken(text, i)
      if (key === null) break
      const cursor = skipWhitespace(text, key.end + 1)
      // 错位 '}' 会把后续 segments 键降到 depth 0，故接受 depth <= 1；嵌套对象里的同名键被 depth 挡住。
      const isTargetKey =
        text[cursor] === ':' && depth <= 1 && (key.value === 'summary' || key.value === 'segments')
      if (isTargetKey) {
        const valueStart = skipWhitespace(text, cursor + 1)
        if (key.value === 'summary' && summary === null && text[valueStart] === '"') {
          const value = readJsonStringToken(text, valueStart)
          if (value !== null) {
            if (value.value.trim() !== '') summary = value.value
            i = value.end + 1
            continue
          }
        } else if (key.value === 'segments' && segments === null && text[valueStart] === '[') {
          const end = matchJsonContainerEnd(text, valueStart)
          if (end === null) break
          try {
            const parsed: unknown = JSON.parse(text.slice(valueStart, end + 1))
            if (Array.isArray(parsed)) segments = parsed
          } catch {
            // 数组本身非法：保留已拿到的 summary，不因分段损坏整段退化。
          }
          i = end + 1
          continue
        }
      }
      i = key.end + 1
      continue
    }
    if (char === '{' || char === '[') depth += 1
    else if (char === '}' || char === ']') depth = Math.max(0, depth - 1)
    i += 1
  }
  return { summary, segments }
}

/**
 * 顺序收集文本里的顶层 JSON 对象（字符串感知）：
 * 顶层数组整体跳过，解析失败的外层对象整段跳过，绝不向内层下钻。
 */
function collectTopLevelJsonObjects(text: string): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = []
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char !== '{' && char !== '[') {
      index += 1
      continue
    }
    const end = matchJsonContainerEnd(text, index)
    if (end === null) break
    if (char === '{') {
      try {
        const parsed: unknown = JSON.parse(text.slice(index, end + 1))
        if (isPlainJsonObject(parsed)) objects.push(parsed)
      } catch {
        // 外层对象本身非法：整段跳过，不把内部嵌套对象误当顶层。
      }
    }
    index = end + 1
  }
  return objects
}

/** 统计文本里真正顶层 JSON 对象的数量（供坏缓存自愈等调用方判断是否多对象）。 */
export function countTopLevelJsonObjects(text: string): number {
  return collectTopLevelJsonObjects(text).length
}

/** 跨对象合并顶层字段：同名数组按出现顺序累计（与渐进解析口径一致），其他字段后者覆盖前者。 */
function mergeTopLevelJsonObjects(objects: Record<string, unknown>[]): Record<string, unknown> {
  const merged: Record<string, unknown> = {}
  for (const object of objects) {
    for (const [key, value] of Object.entries(object)) {
      const previous = merged[key]
      if (Array.isArray(previous) && Array.isArray(value)) {
        merged[key] = [...previous, ...value]
      } else {
        merged[key] = value
      }
    }
  }
  return merged
}

// 从模型输出中尽力挖出 JSON：先整段解析，再解析围栏（围栏内是数组/标量直接返回；
// 是对象则继续与围栏外顶层对象合并），最后收集顶层对象按顶层字段合并；
// 模型偶尔拆成多个连续或分别围栏的顶层对象，跳过非法容器后能收集到多个就合并，避免整段退化。
export function extractJson(text: string): unknown {
  const trimmed = text.trim()
  if (trimmed === '') return null
  try {
    return JSON.parse(trimmed)
  } catch {
    // 继续走退化路径。
  }
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fenced && fenced[1] !== undefined) {
    try {
      const parsed: unknown = JSON.parse(fenced[1].trim())
      if (!isPlainJsonObject(parsed)) return parsed
      const objects = collectTopLevelJsonObjects(trimmed)
      if (objects.length >= 2) return mergeTopLevelJsonObjects(objects)
      return parsed
    } catch {
      // 围栏内不是单个合法 JSON（可能含多个对象或前后夹带对象），继续走顶层对象收集。
    }
  }
  const objects = collectTopLevelJsonObjects(trimmed)
  if (objects.length === 1) return objects[0]
  if (objects.length >= 2) return mergeTopLevelJsonObjects(objects)
  return null
}

/** 每段小结：字符串 trim 后截到 200 字；缺/非字符串不给字段（旧输出兼容）。 */
export function parseDigest(value: unknown): { digest?: string } {
  if (typeof value !== 'string') return {}
  const digest = value.trim().slice(0, 200)
  return digest === '' ? {} : { digest }
}

const POINT_TEXT_MAX = 60
const POINTS_PER_SEGMENT_MAX = 6

/**
 * 段内要点：只收 start 有限且落在本段 ±1s 内的条目（模型偶尔越界），text 截 60 字；
 * 按时间升序、同时间同文本去重，最多 6 条。坏条目静默丢弃——要点是增强，不该拖垮整段。
 */
export function parsePoints(value: unknown, segmentStart: number, segmentEnd: number): { points?: SummaryPoint[] } {
  if (!Array.isArray(value)) return {}
  const points: SummaryPoint[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const start = typeof record.start === 'number' ? record.start : NaN
    if (!Number.isFinite(start) || start < segmentStart - 1 || start > segmentEnd + 1) continue
    if (typeof record.text !== 'string') continue
    const text = record.text.trim().slice(0, POINT_TEXT_MAX)
    if (text === '') continue
    points.push({ start: Math.max(segmentStart, Math.min(segmentEnd, start)), text })
  }
  points.sort((a, b) => a.start - b.start)
  const unique = points.filter(
    (point, index) =>
      index === 0 || point.start !== points[index - 1]!.start || point.text !== points[index - 1]!.text,
  )
  if (unique.length === 0) return {}
  return { points: unique.slice(0, POINTS_PER_SEGMENT_MAX) }
}

/**
 * 总结输出「先解析 → 字段级恢复 → 退化」：完整 JSON 形状取其结构；JSON 形态输出缺字段或脏语法时
 * 按字段恢复 summary 与可解析的 segments；纯文本或无法恢复时原文整体作为 summary、segments 为空。
 */
export function parseSummarizeResponse(raw: string): SummarizeResult {
  const parsed = extractJson(raw)
  const candidate =
    typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null
  const candidateSummary =
    candidate && typeof candidate.summary === 'string' && candidate.summary.trim() !== ''
      ? candidate.summary
      : null
  const candidateSegments = candidate && Array.isArray(candidate.segments) ? candidate.segments : null
  // 结构化 candidate 缺 summary 或缺 segments 数组时，仅对 JSON 形态文本做字段级恢复；
  // 普通纯文本即使提到 "summary" 字样也不会被当 JSON 字段截走。
  const recovered =
    isJsonLikeSummaryOutput(raw) && (candidateSummary === null || candidateSegments === null)
      ? recoverSummaryFields(raw)
      : null
  const summary = candidateSummary ?? recovered?.summary ?? null
  if (summary === null) {
    return { summary: raw.trim(), segments: [] }
  }
  const rawSegments = candidateSegments ?? recovered?.segments ?? null
  const segments: SummarySegment[] = []
  if (rawSegments !== null) {
    for (const item of rawSegments) {
      const segment = parseSummarySegment(item)
      if (segment !== null) segments.push(segment)
    }
  }
  return { summary, segments }
}

/** 单段校验/归一化（完整解析与流式增量解析共用同一口径）；坏段返回 null。 */
export function parseSummarySegment(item: unknown): SummarySegment | null {
  if (typeof item !== 'object' || item === null) return null
  const segment = item as Record<string, unknown>
  const start = typeof segment.start === 'number' ? segment.start : NaN
  const end = typeof segment.end === 'number' ? segment.end : NaN
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  if (typeof segment.label !== 'string' || segment.label.trim() === '') return null
  return {
    start,
    end,
    label: segment.label.trim(),
    ...parseDigest(segment.digest),
    ...parsePoints(segment.points, start, end),
  }
}

// ---------- 去广告定界提示词与解析 ----------

/** 定界输出协议：system 提示词与解析层共用同一条 schema 文案，避免两处漂移。 */
const DETECT_SCHEMA_TEXT =
  '{"ads": [{"start": 0, "end": 0, "product_name": "产品/品牌名", "ad_content": "一句话概括广告内容", "confidence": 0.5}]}'

/** Stage 2 定界 system：只依据给定窗口与信号判断；无可辨认返回空数组。 */
const DETECT_BOUNDS_SYSTEM_PROMPT = [
  '你是 B 站视频「恰饭广告」定界助手。给定若干候选窗口（含字幕行与时间码），你的任务是对商业推广片段做精确定界。',
  '',
  '铁律：',
  '1. 只依据给定窗口内的字幕内容与信号词判断，严禁编造窗口外的时间与内容。',
  '2. 时间一律以秒为单位；start/end 只能落在给定资料覆盖的时间范围内，且 start < end。',
  '3. 只有明显在推广/带货/介绍特定产品、含感谢赞助/优惠/购买引导等信号的内容才算广告；普通提及品牌（客观对比、评测语境）不要标。',
  '4. product_name 填推广的产品/品牌名，取不到就写空字符串；ad_content 用一句话概括（不超过 40 字）。',
  '5. confidence 是 0 到 1 的把握度，只在内容确实像广告时才大于 0.5。',
  '6. 弹幕只作旁证，时间定位一律以字幕时间码为准。',
  '',
  '输出协议：只输出一个 JSON 对象（不要 Markdown 代码块，不要任何其他文字），字段如下：',
  DETECT_SCHEMA_TEXT,
  '- 没有任何可辨认的广告时返回：{"ads": []}。',
].join('\n')

/** 兜底全文 system：字幕整段交模型找广告；输出协议与定界一致。 */
const DETECT_FULLTEXT_SYSTEM_PROMPT = [
  '你是 B 站视频「恰饭广告」识别助手。给定视频完整字幕（含时间码），找出其中的商业推广片段并给出精确起止时间。',
  '',
  '铁律：',
  '1. 只依据给定字幕判断，严禁编造字幕中不存在的内容。',
  '2. 时间一律以秒为单位；start/end 只能取自字幕中出现的时间戳，且 start < end。',
  '3. 只有明显在推广/带货/介绍特定产品、含感谢赞助/优惠/购买引导等信号的内容才算广告；普通提及品牌（客观对比、评测语境）不要标。',
  '4. product_name 填推广的产品/品牌名，取不到就写空字符串；ad_content 用一句话概括（不超过 40 字）。',
  '5. confidence 是 0 到 1 的把握度，只在内容确实像广告时才大于 0.5。',
  '',
  '输出协议：只输出一个 JSON 对象（不要 Markdown 代码块，不要任何其他文字），字段如下：',
  DETECT_SCHEMA_TEXT,
  '- 没有任何可辨认的广告时返回：{"ads": []}。',
].join('\n')

/** 候选窗口（含父级上下文）在提示词里的行形状；弹幕为窗口范围内的旁证。 */
export interface DetectCandidateSpan {
  start: number
  end: number
  lines: { start: number; text: string }[]
  danmaku: { time: number; text: string }[]
}

function renderDetectHeading(video: AiContext['video']): string {
  const title = video.title.trim()
  return title ? `视频「${title}」（BV 号 ${video.bvid}）` : `视频 BV 号 ${video.bvid}`
}

/** Stage 2 定界消息：标题 + 候选窗口（字幕行 + 窗口内弹幕旁证）。 */
export function buildDetectBoundsMessages(
  video: AiContext['video'],
  spans: DetectCandidateSpan[],
): OpenAiChatMessage[] {
  const windowBlocks = spans.map((span, index) => {
    const lines = span.lines
      .map((line) => `[${formatTimecode(line.start)}] ${line.text}`)
      .join('\n')
    const danmaku = span.danmaku.length > 0
      ? `\n弹幕（旁证）：\n${span.danmaku.map((item) => `[${Math.round(item.time)}s] ${item.text}`).join('\n')}`
      : ''
    return `候选窗口 ${index + 1}（${formatTimecode(span.start)}–${formatTimecode(span.end)}）：\n${lines}${danmaku}`
  })
  const user = `${renderDetectHeading(video)}\n\n候选窗口如下，请只在这些窗口内做广告定界：\n\n${windowBlocks.join('\n\n')}`
  return [
    { role: 'system', content: DETECT_BOUNDS_SYSTEM_PROMPT },
    { role: 'user', content: user },
  ]
}

/** 均匀采样：跨全片取 ≤ maxLines 行（覆盖头中尾），避免前段截断漏掉后半段广告。 */
export function sampleSubtitlesEvenly(
  lines: { start: number; text: string }[],
  maxLines: number,
): { start: number; text: string }[] {
  if (lines.length <= maxLines) return lines
  const sampled: { start: number; text: string }[] = []
  for (let index = 0; index < maxLines; index += 1) {
    const sourceIndex = Math.floor((index * lines.length) / maxLines)
    const line = lines[sourceIndex]
    if (line) sampled.push(line)
  }
  return sampled
}

/** 兜底全文消息：完整字幕经均匀采样（限长）整段交模型找广告。 */
export function buildDetectFulltextMessages(
  video: AiContext['video'],
  subtitles: { start: number; text: string }[],
  maxLines = 600,
): OpenAiChatMessage[] {
  const lines = sampleSubtitlesEvenly(subtitles, maxLines)
    .map((line) => `[${formatTimecode(line.start)}] ${line.text}`)
    .join('\n')
  const user = `${renderDetectHeading(video)}\n\n完整字幕如下（头中尾均匀取样），请找出其中的恰饭广告片段：\n\n${lines}`
  return [
    { role: 'system', content: DETECT_FULLTEXT_SYSTEM_PROMPT },
    { role: 'user', content: user },
  ]
}

/** 松限定界解析：从非 JSON 的模型输出里挖 mm:ss–mm:ss 或 start/end 数字对。 */
export function looseParseAdBounds(raw: string, maxEnd: number): AdSegment[] {
  const ads: AdSegment[] = []
  const mmss = /\b(\d{1,2}):(\d{2})\s*[–—~～-]\s*(\d{1,2}):(\d{2})\b/g
  for (const match of raw.matchAll(mmss)) {
    const m1 = Number(match[1])
    const s1 = Number(match[2])
    const m2 = Number(match[3])
    const s2 = Number(match[4])
    if (![m1, s1, m2, s2].every(Number.isFinite) || s1 > 59 || s2 > 59) continue
    const start = m1 * 60 + s1
    const end = m2 * 60 + s2
    if (!(end > start) || (maxEnd > 0 && start > maxEnd)) continue
    ads.push({ start, end, product_name: '', ad_content: '', confidence: 0.45 })
  }
  if (ads.length > 0) return ads
  const fieldPairs = /\bstart\s*[:=]?\s*(\d+(?:\.\d+)?)\D{0,24}end\s*[:=]?\s*(\d+(?:\.\d+)?)\b/gi
  for (const match of raw.matchAll(fieldPairs)) {
    const start = Number(match[1])
    const end = Number(match[2])
    if (!Number.isFinite(start) || !Number.isFinite(end) || !(end > start)) continue
    if (maxEnd > 0 && start > maxEnd) continue
    ads.push({ start, end, product_name: '', ad_content: '', confidence: 0.45 })
  }
  return ads
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** 数字强转：接受数字与数字字符串（模型偶发 "start":"492"），无效返回 NaN。 */
function finiteNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : NaN
  }
  return NaN
}

/**
 * 定界输出「先 JSON 后宽松」：JSON 形状完整取其结构（字段先数字强转），否则宽松文本解析时间对；
 * 都失败返回空（不再退回召回窗口——未经定界的窗口误报多，宁可不显示），回调只用于留日志。
 */
export function parseDetectAdResponse(
  raw: string,
  maxEnd: number,
  onUnparsed?: (excerpt: string) => void,
): AdSegment[] {
  const parsed = extractJson(raw)
  const root = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null
  if (root && Array.isArray(root.ads)) {
    const ads: AdSegment[] = []
    for (const item of root.ads) {
      if (typeof item !== 'object' || item === null) continue
      const entry = item as Record<string, unknown>
      const start = finiteNumber(entry.start)
      const end = finiteNumber(entry.end)
      if (!(end > start)) continue
      if (maxEnd > 0 && start > maxEnd) continue
      const confidence = finiteNumber(entry.confidence)
      ads.push({
        start,
        end,
        product_name: typeof entry.product_name === 'string' ? entry.product_name : '',
        ad_content: typeof entry.ad_content === 'string' ? entry.ad_content : '',
        confidence: clamp(Number.isFinite(confidence) ? confidence : 0.5, 0, 1),
      })
    }
    if (ads.length > 0) return ads
    // JSON 整齐但明确回答「无广告」：尊重模型的 empt 判定，不再拿召回窗口硬凑。
    if (raw.trim() !== '') return []
  }
  const loose = looseParseAdBounds(raw, maxEnd)
  if (loose.length > 0) return loose
  // 严格+宽松都解析失败：本次无结果（回调供上层留里程碑日志）。
  onUnparsed?.(raw.trim().slice(0, 120))
  return []
}