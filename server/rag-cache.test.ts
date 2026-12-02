// 服务端转发链路的缓存治理验收（真实 createLocalBackend + 真实 RAG，不注入假能力）：
// ① 多用户：不同视频的窗口向量并存，不沿用浏览器「换视频清旧」的假设；
// ② 换模型：旧模型/端点的窗口向量被回收，且新模型不复用旧向量空间（重新嵌入）；
// ③ 命中：同 scope 重复检测不再重新嵌入窗口（缓存命中，不是全量重算）。
// 存储用 tests/setup.ts 的 chrome.storage mock（modules/shared/browser 在 Node 测试里解析到它）。
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiSettings } from '../modules/settings'
import { DEFAULT_SETTINGS } from '../modules/settings'
import { readVectors, videoIdentityKey, windowVectorKey } from '../modules/ai/rag/cache'
import { createRequestHandler } from './handler'

const realFetch = globalThis.fetch

const SETTINGS: AiSettings = {
  ...DEFAULT_SETTINGS,
  apiUrl: 'https://model.example/v1',
  model: 'chat-model',
  apiKey: 'sk-test',
  mode: 'local',
}

const CONTEXT = {
  video: { bvid: 'BV1xx411c7mD', cid: 7, title: '设备横评', duration: 600 },
  subtitles: [{ start: 492, end: 512, text: '恰饭时间到了' }],
  danmaku: [],
  comments: [],
}

const WINDOW_TEXT = '恰饭时间到了'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

interface ModelStubStats {
  /** 窗口向量嵌入次数（按请求体里的窗口文本识别；语料向量是另一批文本）。 */
  windowEmbedCalls: number
}

/** 假模型端点：/embeddings 回固定向量，/chat/completions 回空广告；本机 HTTP 请求透传给真 fetch。 */
function stubModelEndpoint(): ModelStubStats {
  const stats: ModelStubStats = { windowEmbedCalls: 0 }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith('http://127.0.0.1')) return realFetch(input, init)
      if (url.includes('/embeddings')) {
        const body = JSON.parse(String(init?.body)) as { input: string[] }
        if (body.input.includes(WINDOW_TEXT)) stats.windowEmbedCalls += 1
        return jsonResponse({
          data: body.input.map((_text, index) => ({ index, embedding: [1, 0] })),
        })
      }
      return jsonResponse({ choices: [{ message: { content: '{"ads":[]}' } }] })
    }),
  )
  return stats
}

const openServers: (() => Promise<void>)[] = []

afterEach(async () => {
  while (openServers.length > 0) await openServers.pop()?.()
  vi.unstubAllGlobals()
})

async function startServer(settings: AiSettings): Promise<string> {
  const handler = createRequestHandler({ settings })
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  openServers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return `http://127.0.0.1:${port}`
}

async function detect(baseUrl: string, bvid: string, cid: number): Promise<void> {
  const response = await fetch(`${baseUrl}/ai/ad-detection`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...CONTEXT,
      video: { ...CONTEXT.video, bvid, cid },
      strategy: 'smart',
    }),
  })
  expect(response.status).toBe(200)
}

function cacheKeyFor(bvid: string, cid: number, settings: AiSettings): string {
  return windowVectorKey({
    videoKey: videoIdentityKey(bvid, cid),
    // 向量端点未单独配置时继承对话端点（resolveEmbeddingEndpoint 语义）。
    model: settings.embedModel || settings.model,
    baseUrl: settings.embedBaseUrl || settings.apiUrl,
  })
}

describe('转发服务端窗口缓存治理（真实 RAG 链路）', () => {
  it('多用户：不同视频的窗口向量并存，换视频不再清掉别人的缓存', async () => {
    stubModelEndpoint()
    const baseUrl = await startServer(SETTINGS)

    await detect(baseUrl, 'BV1xx411c7mD', 7)
    await detect(baseUrl, 'BV2yy411c7mE', 8)

    expect(await readVectors(cacheKeyFor('BV1xx411c7mD', 7, SETTINGS))).not.toBeNull()
    expect(await readVectors(cacheKeyFor('BV2yy411c7mE', 8, SETTINGS))).not.toBeNull()
  })

  it('同 scope 重复检测命中窗口缓存，不重新嵌入', async () => {
    const stats = stubModelEndpoint()
    const baseUrl = await startServer(SETTINGS)

    await detect(baseUrl, 'BV1xx411c7mD', 7)
    expect(stats.windowEmbedCalls).toBe(1)
    await detect(baseUrl, 'BV1xx411c7mD', 7)
    expect(stats.windowEmbedCalls).toBe(1)
  })

  it('换模型：旧模型窗口向量被回收，新模型不复用旧向量空间（重新嵌入）', async () => {
    const stats = stubModelEndpoint()
    const modelA = SETTINGS
    const modelB: AiSettings = { ...SETTINGS, model: 'chat-model-b' }

    const baseUrlA = await startServer(modelA)
    await detect(baseUrlA, 'BV1xx411c7mD', 7)
    expect(await readVectors(cacheKeyFor('BV1xx411c7mD', 7, modelA))).not.toBeNull()
    expect(stats.windowEmbedCalls).toBe(1)

    const baseUrlB = await startServer(modelB)
    await detect(baseUrlB, 'BV1xx411c7mD', 7)

    // 旧模型的窗口向量被按「模型 + 端点」维度回收；新模型写入自己的向量空间。
    expect(await readVectors(cacheKeyFor('BV1xx411c7mD', 7, modelA))).toBeNull()
    expect(await readVectors(cacheKeyFor('BV1xx411c7mD', 7, modelB))).not.toBeNull()
    // 新模型是一次未命中重算（不复用旧向量空间），窗口嵌入计数 +1。
    expect(stats.windowEmbedCalls).toBe(2)
  })
})
