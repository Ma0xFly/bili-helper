// 直连客户端：直连层的唯一网络出口，流量只发往 settings 指定的 baseUrl/model/key。
// 支持两种 API 协议（settings.apiFormat）：OpenAI 兼容（chat/completions）与
// Anthropic Messages（messages，x-api-key 头 + system 顶层字段 + max_tokens 必填）。
// 统一 fetch + 错误映射：fetch 抛错→network、401/403→auth、其余非 2xx→http（带 status）、
// 坏 JSON/形状不符→parse、未配置→config。凭据只进鉴权头，不落日志。

import { AiError } from '../../shared/error'
import type { TokenUsage } from '../port'
import { netRelayEnabled, netRelayFetch } from './net-relay'

export interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/** 对话协议模式：OpenAI 兼容 / Anthropic Messages（向量接口只有 OpenAI 形态）。 */
export type ApiFormat = 'openai' | 'anthropic'

export interface ChatEndpoint {
  baseUrl: string
  model: string
  apiKey: string
  /** 省略即 openai（向后兼容旧调用点）。 */
  format?: ApiFormat
}

export interface ChatCompletionParams {
  endpoint: ChatEndpoint
  messages: OpenAiChatMessage[]
  signal?: AbortSignal
}

export interface ChatCompletionResult {
  content: string
  /** 端点回传的 token 用量（成本可观测用）；端点不回 usage 时缺省。 */
  usage?: TokenUsage
}

/** 推理模型的思考强度（OpenAI 兼容 reasoning_effort）；none = 关思考换延迟。 */
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high'

export interface ChatCompletionStreamParams extends ChatCompletionParams {
  onChunk: (chunk: string) => void
  /**
   * 仅 OpenAI 兼容协议下发 `reasoning_effort`；Anthropic 协议（thinking 默认关闭）不下发。
   * 严格校验的端点会 400/422 指名该字段——上层自动去掉重试一次，功能优先于延迟。
   */
  reasoningEffort?: ReasoningEffort
}

export interface EmbeddingsParams {
  endpoint: ChatEndpoint
  inputs: string[]
  signal?: AbortSignal
}

const CONFIG_HINT = '先去设置页配置端点'

/** 探测类请求（测试连接/拉取模型）的默认超时：配置台交互不能无限悬挂。 */
export const PROBE_TIMEOUT_MS = 15_000
/** 生成类请求（补全/向量）的默认超时：给足生成时间，但端点静默时必须有界。 */
const REQUEST_TIMEOUT_MS = 120_000

// 与调用方 signal 组合的死线 signal（流式请求不加死线，由消费方 abort）。
export function withDeadline(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const deadline = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}

export function joinApiUrl(baseUrl: string, path: string): string {
  return `${baseUrl.trim().replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`
}

function requireBaseUrl(baseUrl: string): void {
  if (!baseUrl.trim()) throw new AiError('config', CONFIG_HINT)
}

function requireModel(model: string): void {
  if (!model.trim()) throw new AiError('config', '还没配置模型名称，先去设置页填写')
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

export function mapNetworkError(cause: unknown): AiError {
  if (cause instanceof Error && cause.name === 'TimeoutError') {
    return new AiError('network', '请求超时', { cause })
  }
  if (isAbortError(cause)) return new AiError('network', '请求已中止', { cause })
  return new AiError('network', '请求发不出去，请检查端点地址与网络', { cause })
}

export function mapResponseError(response: Response): AiError {
  return statusError(response.status)
}

/** 非 2xx 的统一映射：401/403 → auth，其余 → http（带 status；能带上游原因就带上）。 */
export function statusError(status: number, detail?: string): AiError {
  const kind = status === 401 || status === 403 ? 'auth' : 'http'
  const message = detail ? `端点返回了 ${status}：${detail}` : `端点返回了 ${status}`
  return new AiError(kind, message, { status })
}

/**
 * 提取上游错误响应里的原因（OpenAI 形 {error:{message}} 与 Anthropic 形
 * {type:'error', error:{message}} 都认）：400 这类被拒请求的具体原因（模型名不对、
 * max_tokens 超限等）只在响应体里，不带出来用户就只能瞎猜。
 */
export function extractUpstreamMessage(text: string): string | undefined {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(data)) return undefined
  const error = isRecord(data.error) ? data.error : undefined
  const message = error && typeof error.message === 'string' ? error.message : undefined
  return message && message.trim() !== '' ? message.slice(0, 160) : undefined
}

/** 坏 JSON 的映射附带原始响应摘录：设置页诊断控制台能直接看到端点回了什么。 */
export function mapJsonFailure(cause: unknown, rawExcerpt?: string): AiError {
  return new AiError('parse', '响应不是合法 JSON，请确认端点是否 OpenAI 兼容', {
    cause,
    ...(rawExcerpt === undefined ? {} : { rawResponse: rawExcerpt }),
  })
}

/** 统一的响应形状：直连取自 fetch Response；中继路径为端口桥接流（body/text 语义一致）。 */
interface HttpResponseLike {
  ok: boolean
  status: number
  contentType: string
  body: ReadableStream<Uint8Array> | undefined
  text(): Promise<string>
}

interface PerformFetchInit {
  method: string
  headers: Record<string, string>
  body?: string
}

/**
 * 直连层的唯一网络出口：内容脚本里装配了中继（setNetRelayConnect）就走后台代取
 * （后台带 host_permissions，不受页面 CORS 约束）；扩展页/后台/测试里未装配则直接
 * fetch（这些上下文本就豁免 CORS）。timeoutMs：直连路径折进 fetch 死线 signal，
 * 中继路径由宿主侧死线兜底；省略即不限时（流式请求，由消费方 abort）。
 */
async function performFetch(
  url: string,
  init: PerformFetchInit,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<HttpResponseLike> {
  if (netRelayEnabled()) {
    const result = await netRelayFetch(
      {
        url,
        method: init.method,
        headers: init.headers,
        ...(init.body === undefined ? {} : { body: init.body }),
        ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      },
      opts.signal,
    )
    return {
      ok: result.ok,
      status: result.status,
      contentType: result.contentType,
      body: result.body,
      text: () => streamToText(result.body),
    }
  }
  let response: Response
  try {
    response = await fetch(url, {
      method: init.method,
      headers: init.headers,
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: opts.timeoutMs === undefined ? opts.signal : withDeadline(opts.signal, opts.timeoutMs),
    })
  } catch (cause) {
    throw mapNetworkError(cause)
  }
  return {
    ok: response.ok,
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    body: response.body ?? undefined,
    text: () => response.text(),
  }
}

async function streamToText(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let text = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value !== undefined) text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function authHeaders(apiKey: string, withContentType = true): Record<string, string> {
  const headers: Record<string, string> = {}
  if (withContentType) headers['Content-Type'] = 'application/json'
  const key = apiKey.trim()
  if (key) headers.Authorization = `Bearer ${key}`
  return headers
}

const ANTHROPIC_VERSION = '2023-06-01'
/** Anthropic Messages 的 max_tokens 必填：给足总结/定界/问答的输出预算，又不越过旧模型上限。 */
const ANTHROPIC_MAX_TOKENS = 4096

function isAnthropic(endpoint: ChatEndpoint): boolean {
  return endpoint.format === 'anthropic'
}

/** Anthropic 鉴权头：x-api-key + 固定版本号（不用 Authorization: Bearer）。 */
function anthropicHeaders(apiKey: string, withContentType = true): Record<string, string> {
  const headers: Record<string, string> = { 'anthropic-version': ANTHROPIC_VERSION }
  if (withContentType) headers['Content-Type'] = 'application/json'
  const key = apiKey.trim()
  if (key) headers['x-api-key'] = key
  return headers
}

/** Anthropic 的 Bearer 形态：Claude Code 类网关（如火山方舟 Coding）只认 ANTHROPIC_AUTH_TOKEN 的 Bearer。 */
function anthropicBearerHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = { 'anthropic-version': ANTHROPIC_VERSION, 'Content-Type': 'application/json' }
  const key = apiKey.trim()
  if (key) headers.Authorization = `Bearer ${key}`
  return headers
}

/**
 * OpenAI 消息 → Anthropic Messages 体：system 角色提到顶层 system 字段（Anthropic 不收 system 消息），
 * user/assistant 轮次原样搬移；max_tokens 是必填项。
 */
function anthropicBody(
  endpoint: ChatEndpoint,
  messages: OpenAiChatMessage[],
  stream: boolean,
): Record<string, unknown> {
  const system = messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content)
    .join('\n\n')
  const rounds = messages
    .filter((message) => message.role !== 'system')
    .map((message) => ({ role: message.role, content: message.content }))
  return {
    model: endpoint.model,
    max_tokens: ANTHROPIC_MAX_TOKENS,
    messages: rounds,
    ...(system === '' ? {} : { system }),
    ...(stream ? { stream: true } : {}),
  }
}

/** Anthropic 补全响应 → 文本：content 是分块数组，取全部 text 块拼接。 */
function parseAnthropicContent(data: unknown): string {
  const root = isRecord(data) ? data : undefined
  const blocks = root && Array.isArray(root.content) ? root.content : undefined
  if (!blocks) {
    throw new AiError('parse', '补全响应缺少 content 数组，请确认端点是否 Anthropic Messages 兼容')
  }
  const text = blocks
    .map((block) => (isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('')
  return text
}

async function requestJson(
  url: string,
  init: PerformFetchInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  const response = await performFetch(url, init, { timeoutMs, signal })
  if (!response.ok) throw statusError(response.status, extractUpstreamMessage(await response.text()))
  const text = await response.text()
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch (cause) {
    throw mapJsonFailure(cause, text.slice(0, 400))
  }
  return data
}

/**
 * 补全请求按序尝试两个维度：
 * - 路径拼法：官方文档的 baseUrl 自带 /v1（…/v1/messages、…/v1/chat/completions），
 *   而 Claude Code 类网关（如火山方舟 Coding 端点）按 ANTHROPIC_BASE_URL 不带 /v1、
 *   路由挂在 /v1/messages。404/405 意味着「这一段路由不存在」，换下一段；
 * - 鉴权头（仅 anthropic）：官方是 x-api-key，Claude Code 类网关只认
 *   ANTHROPIC_AUTH_TOKEN 的 Bearer 形态。401/403 换下一种头再试（未生成不烧 token）。
 * 其余状态与两个维度无关，原样返回交给上层映射——用户粘贴哪种形态的地址和网关都能直接用。
 */
async function postChat(
  endpoint: ChatEndpoint,
  body: string,
  timeoutMs: number | undefined,
  signal?: AbortSignal,
): Promise<HttpResponseLike> {
  const anthropic = isAnthropic(endpoint)
  const key = endpoint.apiKey.trim()
  const headerVariants: Record<string, string>[] = anthropic
    ? [anthropicHeaders(endpoint.apiKey), ...(key === '' ? [] : [anthropicBearerHeaders(endpoint.apiKey)])]
    : [authHeaders(endpoint.apiKey)]
  const paths = anthropic ? ['messages', 'v1/messages'] : ['chat/completions', 'v1/chat/completions']
  let response: HttpResponseLike | undefined
  for (const path of paths) {
    for (let variant = 0; variant < headerVariants.length; variant++) {
      const attempt = await performFetch(
        joinApiUrl(endpoint.baseUrl, path),
        { method: 'POST', headers: headerVariants[variant] as Record<string, string>, body },
        timeoutMs === undefined ? {} : { timeoutMs, signal },
      )
      response = attempt
      // 还有别的鉴权头形态可试时才在 401/403 上换头重试；只剩一种说明就是 Key 的问题。
      if ((attempt.status === 401 || attempt.status === 403) && variant < headerVariants.length - 1) {
        continue
      }
      if (attempt.status === 404 || attempt.status === 405) break // 这段路由不存在，换下一段路径
      return attempt
    }
  }
  return response as HttpResponseLike
}

export async function chatCompletion(params: ChatCompletionParams): Promise<ChatCompletionResult> {
  requireBaseUrl(params.endpoint.baseUrl)
  requireModel(params.endpoint.model)
  const anthropic = isAnthropic(params.endpoint)
  const response = await postChat(
    params.endpoint,
    JSON.stringify(
      anthropic
        ? anthropicBody(params.endpoint, params.messages, false)
        : { model: params.endpoint.model, messages: params.messages },
    ),
    REQUEST_TIMEOUT_MS,
    params.signal,
  )
  if (!response.ok) throw statusError(response.status, extractUpstreamMessage(await response.text()))
  const text = await response.text()
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch (cause) {
    throw mapJsonFailure(cause, text.slice(0, 400))
  }
  // JSON 补全体先做一次统一检查：上游错误体与「只有思考过程」都能报出真实原因。
  const inspected = inspectJsonBody(text, anthropic)
  if (inspected !== null) {
    // 只有「正文为空且确有思考过程」才在这里抛：缺字段与单纯空串保持原有契约（调用方决定）。
    if (inspected.content.trim() === '' && inspected.reasoning) {
      throw emptyAnswerError({ reasoning: true, rawText: text, streamed: false })
    }
    return {
      content: inspected.content,
      ...(inspected.usage === undefined ? {} : { usage: inspected.usage }),
    }
  }
  // 非补全形状：保留原有精确报错（缺 choices/content / 缺 content 数组）。
  const content = anthropic
    ? parseAnthropicContent(data)
    : parseOpenAiContent(data)
  const usage = parseTokenUsage(data)
  return { content, ...(usage === undefined ? {} : { usage }) }
}

/**
 * token 用量解析：OpenAI 形状 usage.prompt_tokens/completion_tokens，
 * Anthropic 形状 usage.input_tokens/output_tokens；缺字段或非数字一律视为没有。
 */
export function parseTokenUsage(data: unknown): TokenUsage | undefined {
  const root = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {}
  const usage = typeof root.usage === 'object' && root.usage !== null ? (root.usage as Record<string, unknown>) : {}
  const input = usage.prompt_tokens ?? usage.input_tokens
  const output = usage.completion_tokens ?? usage.output_tokens
  if (typeof input !== 'number' || !Number.isFinite(input)) return undefined
  if (typeof output !== 'number' || !Number.isFinite(output)) return undefined
  return { input: Math.max(0, Math.round(input)), output: Math.max(0, Math.round(output)) }
}

function parseOpenAiContent(data: unknown): string {
  const root = isRecord(data) ? data : undefined
  const choices = root && Array.isArray(root.choices) ? root.choices : undefined
  const message = choices && choices.length > 0 && isRecord(choices[0]) ? choices[0].message : undefined
  const content = isRecord(message) ? message.content : undefined
  if (typeof content !== 'string') {
    throw new AiError('parse', '补全响应缺少 choices[0].message.content，请确认端点是否 OpenAI 兼容')
  }
  return content
}

/**
 * 上游 JSON 错误体识别：国内网关常见 `{code, message}`（HTTP 200 但业务失败）、
 * OpenAI 形 `{error: {message, code}}` 与 `{error: "文本"}`。返回可读文案，识别不出返回 null。
 */
export function extractJsonError(data: unknown): string | null {
  if (!isRecord(data)) return null
  const error = data.error
  if (typeof error === 'string' && error.trim() !== '') return error.trim()
  if (isRecord(error)) {
    const message = typeof error.message === 'string' ? error.message : ''
    const code = error.code ?? error.type
    const codeText = typeof code === 'string' || typeof code === 'number' ? `（${String(code)}）` : ''
    if (message !== '') return `${message}${codeText}`
  }
  const code = data.code
  const message =
    typeof data.message === 'string' ? data.message : typeof data.msg === 'string' ? data.msg : ''
  const failureCode =
    (typeof code === 'number' && code !== 0) ||
    (typeof code === 'string' && code !== '' && code !== '0' && code !== 'success')
  if (failureCode && message !== '') return `${message}（code ${String(code)}）`
  return null
}

interface BodyInspection {
  content: string
  /** 正文为空但存在思考过程块/字段（推理模型）。 */
  reasoning: boolean
  usage?: TokenUsage
}

/**
 * 把一段 JSON 响应体读成补全结果，顺带解决两件事：
 *   ① 网关忽略 stream:true 直接回一次性补全 → 流式路径照样能收下正文；
 *   ② HTTP 200 + JSON 错误体 → 抛带上游文案的 http 错误（比「空回复」可读得多）。
 * 返回 null = 不是补全形状（交给空回复诊断/原有精确报错）。
 */
function inspectJsonBody(rawText: string, anthropic: boolean): BodyInspection | null {
  const text = rawText.trim()
  if (text === '' || !text.startsWith('{')) return null
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  const upstream = extractJsonError(data)
  if (upstream !== null) throw new AiError('http', upstream)
  if (!isRecord(data)) return null
  const usage = parseTokenUsage(data)
  const withUsage = (body: Omit<BodyInspection, 'usage'>): BodyInspection =>
    usage === undefined ? body : { ...body, usage }

  if (anthropic) {
    if (!Array.isArray(data.content)) return null
    const blocks = data.content.filter(isRecord)
    const hasText = blocks.some((block) => block.type === 'text')
    const hasThinking = blocks.some((block) => block.type === 'thinking')
    // 既无正文块也无思考块：不是我们认识的补全形状（保留原有的精确报错）。
    if (!hasText && !hasThinking) return null
    return withUsage({
      content: blocks
        .map((block) => (block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
        .join(''),
      reasoning: hasThinking,
    })
  }
  const choices = Array.isArray(data.choices) ? data.choices[0] : undefined
  const message = isRecord(choices) && isRecord(choices.message) ? choices.message : null
  if (message === null || typeof message.content !== 'string') return null
  const reasoningText = message.reasoning_content ?? message.reasoning
  return withUsage({
    content: message.content,
    reasoning: typeof reasoningText === 'string' && reasoningText !== '',
  })
}

/**
 * 正文为空的统一诊断：把三种完全不同的故障分开报，并附原始摘录（设置页诊断控制台直接可见）——
 *   推理模型只回思考过程（或输出预算被思考过程吃光）→ 说清模型类型与出路；
 *   端点回了空体 → 指向 Key / 配额 / 地址；
 *   其余（错误页 / 未知网关行为）→ 空回复 + 原始响应摘录。
 */
function emptyAnswerError(input: {
  reasoning: boolean
  finishReason?: string
  rawText: string
  streamed: boolean
}): AiError {
  const excerpt = input.rawText.trim().slice(0, 300)
  const raw = excerpt === '' ? {} : { rawResponse: excerpt }
  if (input.reasoning) {
    const budget =
      input.finishReason === 'length' || input.finishReason === 'max_tokens'
        ? '输出预算被思考过程吃光了'
        : '只返回了思考过程（reasoning_content），没有正式回答'
    return new AiError(
      'parse',
      `端点${budget}——这是推理模型的行为。请在设置里改用非推理模型，或在该端点上关闭思考模式`,
      raw,
    )
  }
  if (excerpt === '') {
    return new AiError(
      'parse',
      '端点返回了空响应体（HTTP 200 但没有任何内容）——请检查 Key、配额与端点地址',
    )
  }
  return new AiError(
    'parse',
    `端点返回了空回复（可能回了错误页或非流式内容），原始响应见设置页诊断控制台`,
    raw,
  )
}

const STREAM_DONE = Symbol('stream-done')

/**
 * SSE 单行解析结果：正文增量 / 只有思考过程 / 结束原因 / 终止标记 / 忽略。
 * 单把「思考过程」区分出来是必要的：推理模型会把输出全放在 reasoning_content 里、
 * 正文恒为空——这种「空回复」必须报出真实原因，不能和「端点回了错误页」混为一谈。
 */
type SseLineResult =
  | { kind: 'delta'; text: string }
  | { kind: 'reasoning' }
  | { kind: 'finish'; reason: string }
  /** token 用量快照（OpenAI 的 usage chunk / Anthropic 的 message_start+message_delta）；
   *  字段是**累计值**，消费方覆盖式记录。 */
  | { kind: 'usage'; input?: number; output?: number }
  | typeof STREAM_DONE

// 解析一行 OpenAI SSE data：返回事件列表（一个 chunk 可同时携带用量与增量）；
// 非 data 行/脏 JSON 返回空数组；[DONE] 返回终止标记；
// 事件携带 error 对象（OpenAI 流内错误约定）时抛 http，由上层以 end{error} 收束。
function parseOpenAiSseLine(line: string): SseLineResult[] {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return []
  const payload = trimmed.slice('data:'.length).trim()
  if (payload === '[DONE]') return [STREAM_DONE]
  let event: unknown
  try {
    event = JSON.parse(payload)
  } catch {
    return []
  }
  if (!isRecord(event)) return []
  if (event.error) {
    const message =
      isRecord(event.error) && typeof event.error.message === 'string'
        ? event.error.message
        : '流式响应返回错误'
    throw new AiError('http', message)
  }
  const results: SseLineResult[] = []
  // 用量 chunk（stream_options.include_usage 时最后一个 chunk 携带，choices 为空数组）。
  const usage = parseTokenUsage(event)
  if (usage !== undefined) results.push({ kind: 'usage', input: usage.input, output: usage.output })
  const choices = Array.isArray(event.choices) ? event.choices[0] : undefined
  const choice = isRecord(choices) ? choices : undefined
  const delta = choice && isRecord(choice.delta) ? choice.delta : undefined
  const chunk = delta ? delta.content : undefined
  if (typeof chunk === 'string' && chunk !== '') {
    results.push({ kind: 'delta', text: chunk })
    return results
  }
  // 推理模型的思考过程：正文可以为空，但这里必须留痕，否则空回复无法归因。
  const reasoning = delta ? (delta.reasoning_content ?? delta.reasoning) : undefined
  if (typeof reasoning === 'string' && reasoning !== '') {
    results.push({ kind: 'reasoning' })
    return results
  }
  const finish = choice ? choice.finish_reason : undefined
  if (typeof finish === 'string' && finish !== '') {
    results.push({ kind: 'finish', reason: finish })
  }
  return results
}

// Anthropic SSE：content_block_delta.delta.text 是增量；message_stop 是终止；
// message_start 带输入用量、message_delta 带累计输出用量与收尾原因；error 事件抛 http。
function parseAnthropicSseLine(line: string): SseLineResult[] {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return []
  const payload = trimmed.slice('data:'.length).trim()
  let event: unknown
  try {
    event = JSON.parse(payload)
  } catch {
    return []
  }
  if (!isRecord(event)) return []
  if (event.type === 'error') {
    const message =
      isRecord(event.error) && typeof event.error.message === 'string'
        ? event.error.message
        : '流式响应返回错误'
    throw new AiError('http', message)
  }
  if (event.type === 'message_stop') return [STREAM_DONE]
  if (event.type === 'message_start') {
    // 输入用量在 message.usage（output_tokens 此时只是一两 token 的起步值，随后续增量覆盖）。
    const message = isRecord(event.message) ? event.message : undefined
    const usage = message ? parseTokenUsage(message) : undefined
    return usage === undefined ? [] : [{ kind: 'usage', input: usage.input, output: usage.output }]
  }
  const delta = isRecord(event.delta) ? event.delta : undefined
  if (event.type === 'message_delta') {
    const results: SseLineResult[] = []
    // message_delta 只带累计 output_tokens（没有 input）——parseTokenUsage 要求两字段
    // 齐全（非流式用），这里单独取输出值；覆盖式记录，收尾即最终值。
    const usage = isRecord(event.usage) ? event.usage : undefined
    const output = usage ? usage.output_tokens : undefined
    if (typeof output === 'number' && Number.isFinite(output)) {
      results.push({ kind: 'usage', output: Math.max(0, Math.round(output)) })
    }
    // 收尾原因（end_turn / max_tokens），供空回复归因。
    const stop = delta ? delta.stop_reason : undefined
    if (typeof stop === 'string' && stop !== '') results.push({ kind: 'finish', reason: stop })
    return results
  }
  if (event.type !== 'content_block_delta') return []
  if (delta && delta.type === 'thinking_delta') return [{ kind: 'reasoning' }]
  const chunk = isRecord(delta) && delta.type === 'text_delta' ? delta.text : undefined
  return typeof chunk === 'string' && chunk !== '' ? [{ kind: 'delta', text: chunk }] : []
}

function parseSseLine(line: string, anthropic: boolean): SseLineResult[] {
  return anthropic ? parseAnthropicSseLine(line) : parseOpenAiSseLine(line)
}

async function readStreamChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  try {
    return await reader.read()
  } catch (cause) {
    if (isAbortError(cause) || signal?.aborted) throw new AiError('network', '请求已中止', { cause })
    throw new AiError('network', '流式响应在传输中中断', { cause })
  }
}

export async function chatCompletionStream(
  params: ChatCompletionStreamParams,
): Promise<ChatCompletionResult> {
  requireBaseUrl(params.endpoint.baseUrl)
  requireModel(params.endpoint.model)
  const anthropic = isAnthropic(params.endpoint)
  // 扩展字段的自适应回退：严格校验的端点会 400/422 指名不认识的参数——逐个去掉重试，
  // 功能可用永远优先于「拿到 usage」与「关思考」这两个增强。Anthropic 协议不带这些字段。
  let withUsage = true
  let withReasoning = !anthropic && params.reasoningEffort !== undefined
  const buildBody = (): string =>
    JSON.stringify(
      anthropic
        ? anthropicBody(params.endpoint, params.messages, true)
        : {
            model: params.endpoint.model,
            messages: params.messages,
            stream: true,
            // include_usage 让端点回传 token 用量（成本可观测）。
            ...(withUsage ? { stream_options: { include_usage: true } } : {}),
            ...(withReasoning && params.reasoningEffort !== undefined
              ? { reasoning_effort: params.reasoningEffort }
              : {}),
          },
    )
  // 流式不加死线：由消费方 abort；路径回退与一次性请求同规则。
  let response = await postChat(params.endpoint, buildBody(), undefined, params.signal)
  if (!response.ok) {
    let failureText = await response.text()
    for (let attempt = 0; attempt < 2; attempt++) {
      if (anthropic || (response.status !== 400 && response.status !== 422)) break
      const dropUsage = withUsage && /stream_options|include_usage/i.test(failureText)
      const dropReasoning = withReasoning && /reasoning/i.test(failureText)
      if (!dropUsage && !dropReasoning) break
      if (dropUsage) withUsage = false
      if (dropReasoning) withReasoning = false
      response = await postChat(params.endpoint, buildBody(), undefined, params.signal)
      if (response.ok) break
      failureText = await response.text()
    }
    if (!response.ok) throw statusError(response.status, extractUpstreamMessage(failureText))
  }
  // 200 也可能是代理/网关的 HTML 错误页：按解析失败处理，而不是把空流当成功。
  if (response.contentType.toLowerCase().includes('text/html')) {
    throw new AiError('parse', '端点返回了 HTML 页面而不是流式响应，请确认端点地址是否正确')
  }
  const body = response.body
  if (!body) throw new AiError('parse', '端点没有返回流式响应体，请确认是否支持流式输出')
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let content = ''
  /** 原始响应全文（空回复归因/摘录用）：SSE 与非 SSE 都留，诊断控制台才看得到端点回了什么。 */
  let rawText = ''
  let sawReasoning = false
  let finishReason = ''
  let done = false
  let usageInput: number | undefined
  let usageOutput: number | undefined
  const consumeLine = (line: string): void => {
    for (const parsed of parseSseLine(line, anthropic)) {
      if (parsed === STREAM_DONE) {
        done = true
      } else if (parsed.kind === 'reasoning') {
        sawReasoning = true
      } else if (parsed.kind === 'finish') {
        finishReason = parsed.reason
      } else if (parsed.kind === 'usage') {
        // 累计快照覆盖记录（两家协议的 usage 都是收尾累计值）。
        if (parsed.input !== undefined) usageInput = parsed.input
        if (parsed.output !== undefined) usageOutput = parsed.output
      } else {
        content += parsed.text
        params.onChunk(parsed.text)
      }
    }
  }
  try {
    while (!done) {
      const { done: streamDone, value } = await readStreamChunk(reader, params.signal)
      if (streamDone) break
      const text = decoder.decode(value, { stream: true })
      rawText += text
      buffer += text
      // 按行切分（SSE data 事件单行），跨 TCP 分片由 buffer 组装；残行留到下一轮。
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        consumeLine(line)
        if (done) break
      }
    }
    // 收尾兜底：部分实现省略 [DONE]/message_stop 直接关流（按正常收束）；末行无换行时补解析一次。
    if (!done && buffer.trim() !== '') consumeLine(buffer)
    // 某些实现对已中止的流以 done 代替 reject，此处补检信号，消费方不悬挂。
    if (params.signal?.aborted) throw new AiError('network', '请求已中止')
    if (content.trim() !== '') {
      const usage =
        usageInput === undefined && usageOutput === undefined
          ? undefined
          : { input: usageInput ?? 0, output: usageOutput ?? 0 }
      return usage === undefined ? { content } : { content, usage }
    }
    // 正文为空：先看是不是「网关忽略 stream 直接回了一次性补全 JSON」——能救就救回来。
    const inspected = inspectJsonBody(rawText, anthropic)
    if (inspected !== null && inspected.content.trim() !== '') {
      console.info('[bili-helper] 端点未按流式返回（回了一次性补全体），已直接采用该结果')
      return {
        content: inspected.content,
        ...(inspected.usage === undefined ? {} : { usage: inspected.usage }),
      }
    }
    throw emptyAnswerError({
      reasoning: sawReasoning || inspected?.reasoning === true,
      finishReason,
      rawText,
      streamed: true,
    })
  } finally {
    reader.cancel().catch(() => {
      // 连接已断开或已读完时 cancel 会失败，忽略即可。
    })
  }
}

export async function embeddings(params: EmbeddingsParams): Promise<number[][]> {
  requireBaseUrl(params.endpoint.baseUrl)
  requireModel(params.endpoint.model)
  const data = await requestJson(
    joinApiUrl(params.endpoint.baseUrl, 'embeddings'),
    {
      method: 'POST',
      headers: authHeaders(params.endpoint.apiKey),
      body: JSON.stringify({ model: params.endpoint.model, input: params.inputs }),
    },
    REQUEST_TIMEOUT_MS,
    params.signal,
  )
  const root = isRecord(data) ? data : undefined
  const list = root && Array.isArray(root.data) ? root.data : undefined
  if (!list || list.length !== params.inputs.length) {
    throw new AiError('parse', '向量响应与输入数量不一致，请确认端点是否 OpenAI 兼容')
  }
  // OpenAI 约定按 index 对齐输入顺序，服务端乱序也恢复原序。
  const sorted = [...list].sort((a, b) => indexOfVector(a) - indexOfVector(b))
  return sorted.map((item) => {
    const vector = isRecord(item) ? item.embedding : undefined
    if (!Array.isArray(vector) || vector.some((x) => typeof x !== 'number')) {
      throw new AiError('parse', '向量响应形状不符合 OpenAI 约定')
    }
    return vector as number[]
  })
}

function indexOfVector(item: unknown): number {
  const index = isRecord(item) ? item.index : undefined
  return typeof index === 'number' ? index : 0
}

export interface ListModelsParams {
  baseUrl: string
  apiKey: string
  signal?: AbortSignal
  /** 省略即 openai。Anthropic 同样有 GET /models，但鉴权头不同。 */
  format?: ApiFormat
}

/**
 * 拉取模型列表（设置页「拉取模型」）。
 * 容错对齐开源客户端的通行做法（LibreChat / Cherry Studio 的探测链）：
 * - 路径两种拼法按序试：/models 与 /v1/models（base 带 /v1 与不带都覆盖）；
 * - 鉴权头按序试：anthropic 先 x-api-key（官方约定）再 Bearer（Claude Code 类网关只认
 *   ANTHROPIC_AUTH_TOKEN 的 Bearer 形态），openai 只试 Bearer；401/403 换下一种，
 *   最后再试一次无鉴权（部分中转/本地服务的 /models 不收 Key）；
 * - 响应形状多认几种：{data:[{id}]}、{data:["id"]}、{models:[{name|model|id}]}、裸数组；
 * - 失败时把 HTTP 状态码带进文案；404 明说「专用 Messages 网关常不提供列表接口」，
 *   用户能判断是该手动填模型名，还是 Key/网络问题。
 */
export async function listModels(params: ListModelsParams): Promise<string[]> {
  requireBaseUrl(params.baseUrl)
  const anthropic = params.format === 'anthropic'
  const key = params.apiKey.trim()

  const authVariants: Record<string, string>[] = []
  if (key !== '') {
    if (anthropic) {
      authVariants.push({ 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION })
      authVariants.push({ Authorization: `Bearer ${key}` })
    } else {
      authVariants.push({ Authorization: `Bearer ${key}` })
    }
  }
  authVariants.push({})

  const parse = async (response: HttpResponseLike): Promise<string[]> => {
    const text = await response.text()
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch (cause) {
      throw mapJsonFailure(cause, text.slice(0, 400))
    }
    const ids = parseModelIds(data)
    if (ids.length === 0) {
      throw new AiError('parse', '模型列表响应里没有可用条目：该端点可能不支持 /models，可手动输入模型名')
    }
    return ids
  }

  // 一条死线覆盖整条探测链（两个路径 × 若干鉴权头变体），超时算一次失败。
  const deadline = withDeadline(params.signal, PROBE_TIMEOUT_MS)
  let lastStatus = 0
  for (const path of ['models', 'v1/models']) {
    for (const headers of authVariants) {
      const response = await performFetch(
        joinApiUrl(params.baseUrl, path),
        { method: 'GET', headers },
        { signal: deadline },
      )
      if (response.ok) {
        // 去重保序：下拉列表以 id 为 key，重复会触发 Vue 重复 key 告警。
        const seen: string[] = []
        for (const id of await parse(response)) if (!seen.includes(id)) seen.push(id)
        return seen
      }
      lastStatus = response.status
      if (response.status === 401 || response.status === 403) continue // 换下一种鉴权头再试
      if (response.status === 404 || response.status === 405) break // 这段路由不存在，换下一段路径
      throw new AiError(
        'http',
        `模型列表拉取失败（HTTP ${response.status}）${suffixOf(await response.text())}`,
        { status: response.status },
      )
    }
  }
  const hint =
    lastStatus === 404 || lastStatus === 405
      ? '：该端点可能不提供模型列表接口（专用 Messages 网关常见，如火山方舟 Coding），请手动填写模型名'
      : ''
  throw new AiError('http', `模型列表拉取失败（HTTP ${lastStatus}）${hint}`, {
    status: lastStatus,
  })
}

/** 上游原因的短后缀（有就带，没有就空串）。 */
function suffixOf(text: string): string {
  const message = extractUpstreamMessage(text)
  return message ? `：${message}` : ''
}

function parseModelIds(data: unknown): string[] {
  // isRecord 不排除数组：裸数组形态要先按数组取，不能被当成 record 吞掉。
  const root = isRecord(data) && !Array.isArray(data) ? data : undefined
  const candidates = root
    ? Array.isArray(root.data)
      ? root.data
      : Array.isArray(root.models)
        ? root.models
        : undefined
    : Array.isArray(data)
      ? data
      : undefined
  if (!candidates) return []
  const ids: string[] = []
  for (const item of candidates) {
    if (typeof item === 'string') {
      ids.push(item)
      continue
    }
    if (!isRecord(item)) continue
    const id = typeof item.id === 'string' ? item.id : typeof item.name === 'string' ? item.name : typeof item.model === 'string' ? item.model : ''
    if (id !== '') ids.push(id)
  }
  return ids
}