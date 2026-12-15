// 总结渐进解析（ADR-0031）：总结输出是一整份 JSON（summary + segments[]），本地直连模式
// 走 SSE 流式；在等全文收完之前，把「已完整的 summary 字符串」和「数组里已闭合、能通过
// parseSummarySegment 校验的分段」增量提取出来回调给面板，实现边生成边渲染。
//
// 定位：纯容错增强——只认结构完整、形状合法的片段；解析不出就静默跳过（进度条不动）。
// 最终结果仍以 parseSummarizeResponse(全文) 为准，这里绝不产出最终结论。
import { parseSummarySegment } from './prompts'
import type { SummaryProgress, SummarySegment } from './port'

/** 跳过空白，返回下一个非空白字符下标。 */
function skipWhitespace(text: string, index: number): number {
  let i = index
  while (i < text.length) {
    const code = text.charCodeAt(i)
    // 空格 / \t / \n / \r
    if (code === 32 || code === 9 || code === 10 || code === 13) i += 1
    else break
  }
  return i
}

interface StringToken {
  /** 闭引号下标。 */
  end: number
  value: string
}

/** 从引号下标开始读一个完整 JSON 字符串；没闭合/解码失败返回 null。 */
function readStringToken(text: string, quoteIndex: number): StringToken | null {
  let i = quoteIndex + 1
  while (i < text.length) {
    const char = text[i]
    if (char === '\\') {
      i += 2
      continue
    }
    if (char === '"') {
      try {
        return { end: i, value: JSON.parse(text.slice(quoteIndex, i + 1)) as string }
      } catch {
        return null
      }
    }
    i += 1
  }
  return null
}

/**
 * 跳过一个 JSON 值，返回值之后的下标；值不完整返回 null。
 * 用于「找 key」时跳过不关心的字段（嵌套对象/数组/字符串/数字都覆盖）。
 */
function skipValue(text: string, index: number): number | null {
  let i = skipWhitespace(text, index)
  if (i >= text.length) return null
  const char = text[i]
  if (char === '"') {
    const token = readStringToken(text, i)
    return token === null ? null : token.end + 1
  }
  if (char === '{' || char === '[') {
    const stack: string[] = [char === '{' ? '}' : ']']
    i += 1
    while (i < text.length) {
      const current = text[i]
      if (current === '"') {
        const token = readStringToken(text, i)
        if (token === null) return null
        i = token.end + 1
        continue
      }
      if (current === '{' || current === '[') stack.push(current === '{' ? '}' : ']')
      else if (current === '}' || current === ']') {
        if (stack.pop() !== current) return null
        if (stack.length === 0) return i + 1
      }
      i += 1
    }
    return null
  }
  while (i < text.length) {
    const current = text[i]
    if (current === ',' || current === '}' || current === ']') break
    i += 1
  }
  return i
}

/** 在顶层对象里找 key，返回值起点；未出现/对象已结束/不完整返回 null。 */
function findTopLevelValueStart(text: string, objectStart: number, key: string): number | null {
  let i = skipWhitespace(text, objectStart + 1)
  while (i < text.length) {
    i = skipWhitespace(text, i)
    if (i >= text.length) return null
    const char = text[i]
    if (char === '}') return null
    if (char === ',') {
      i += 1
      continue
    }
    if (char !== '"') {
      i += 1
      continue
    }
    const keyToken = readStringToken(text, i)
    if (keyToken === null) return null
    const colon = skipWhitespace(text, keyToken.end + 1)
    if (text[colon] !== ':') return null
    const valueStart = skipWhitespace(text, colon + 1)
    if (keyToken.value === key) return valueStart
    const valueEnd = skipValue(text, valueStart)
    if (valueEnd === null) return null
    i = valueEnd
  }
  return null
}

interface ObjectRange {
  /** 起始 '{' 下标。 */
  start: number
  /** 结束 '}' 下标。 */
  end: number
}

/** 从 '{' 开始找配对的 '}'；字符串感知，嵌套对象/数组都算；不完整返回 null。 */
function matchObject(text: string, objectStart: number): ObjectRange | null {
  const stack: string[] = []
  let i = objectStart
  while (i < text.length) {
    const char = text[i]
    if (char === '"') {
      const token = readStringToken(text, i)
      if (token === null) return null
      i = token.end + 1
      continue
    }
    if (char === '{' || char === '[') stack.push(char === '{' ? '}' : ']')
    else if (char === '}' || char === ']') {
      if (stack.pop() !== char) return null
      if (stack.length === 0) return { start: objectStart, end: i }
    }
    i += 1
  }
  return null
}

/** 顶层 summary 字符串（闭引号后才算数；空串不算）。 */
function readSummary(text: string, objectStart: number): string | undefined {
  const valueStart = findTopLevelValueStart(text, objectStart, 'summary')
  if (valueStart === null || text[valueStart] !== '"') return undefined
  const token = readStringToken(text, valueStart)
  if (token === null) return undefined
  const summary = token.value.trim()
  return summary === '' ? undefined : summary
}

/** 顶层 segments 数组里已闭合的分段（坏段丢弃，不占位）。 */
function readSegments(text: string, objectStart: number): SummarySegment[] {
  const valueStart = findTopLevelValueStart(text, objectStart, 'segments')
  if (valueStart === null || text[valueStart] !== '[') return []
  const segments: SummarySegment[] = []
  let i = valueStart + 1
  while (i < text.length) {
    i = skipWhitespace(text, i)
    if (i >= text.length) break
    const char = text[i]
    if (char === ']') break
    if (char === ',') {
      i += 1
      continue
    }
    if (char !== '{') {
      const valueEnd = skipValue(text, i)
      if (valueEnd === null) break
      i = valueEnd
      continue
    }
    const range = matchObject(text, i)
    if (range === null) break
    try {
      const segment = parseSummarySegment(JSON.parse(text.slice(range.start, range.end + 1)))
      if (segment !== null) segments.push(segment)
    } catch {
      // 结构上闭合但内容非法：跳过该段，等全文解析兜底。
    }
    i = range.end + 1
  }
  return segments
}

/** 从当前已收到的全文里尽力读进度；只返回结构完整/合法的片段。 */
export function readSummaryProgress(text: string): SummaryProgress {
  let summary: string | undefined
  const segments: SummarySegment[] = []
  let cursor = 0
  while (cursor < text.length) {
    const objectStart = text.indexOf('{', cursor)
    if (objectStart < 0) break
    const range = matchObject(text, objectStart)
    const currentSummary = readSummary(text, objectStart)
    if (currentSummary !== undefined) summary = currentSummary
    segments.push(...readSegments(text, objectStart))
    // 当前对象还没闭合（截断）：尽力读出已闭合字段后停止，后续内容都属于它内部。
    if (range === null) break
    cursor = range.end + 1
  }
  return { summary, segments }
}

/**
 * 流式进度追踪器：push 每个 SSE 正文增量，只在「总结首次可读 / 新分段闭合」时回调，
 * 回调携带累计进度（segments 为已解析的全部完整分段）。回调异常不打断上游解析。
 */
export class SummaryStreamTracker {
  private buffer = ''
  private summary: string | undefined
  private segmentCount = 0

  constructor(private readonly onProgress: (progress: SummaryProgress) => void) {}

  push(chunk: string): void {
    this.buffer += chunk
    const progress = readSummaryProgress(this.buffer)
    const summaryChanged = progress.summary !== undefined && progress.summary !== this.summary
    const segmentsGrew = progress.segments.length > this.segmentCount
    if (!summaryChanged && !segmentsGrew) return
    this.summary = progress.summary ?? this.summary
    this.segmentCount = progress.segments.length
    this.onProgress({ summary: this.summary, segments: progress.segments })
  }
}
