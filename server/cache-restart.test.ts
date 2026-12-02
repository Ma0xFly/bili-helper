// 「重启命中」验收：缓存落盘后重新打开同一文件，窗口向量直接命中、不再调 /embeddings 全量重算。
//
// 用 vi.resetModules() 模拟进程重启：modules/shared/browser 在 Node 里把 @wxt-dev/browser
// 的常量解析推迟到首次访问，但模块求值时仍会快照 globalThis.chrome；重置模块注册表后重新
// installStorageShim + import，等价于「新进程里先装替身、再跑 RAG」的真实顺序。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Subtitle } from '../modules/video/types'

const originalChrome = (globalThis as { chrome?: unknown }).chrome

function tempFile(): { file: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'bh-cache-restart-'))
  return { dir, file: join(dir, 'cache.json') }
}

function embeddingResponse(inputs: string[]): Response {
  return new Response(
    JSON.stringify({ data: inputs.map((_input, index) => ({ index, embedding: [1, 0] })) }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

const SUBTITLES: Subtitle[] = [{ start: 0, end: 5, text: '恰饭时间到了' }]
const ENDPOINT = { baseUrl: 'https://emb.example/v1', model: 'emb-m', apiKey: '' }

afterEach(() => {
  ;(globalThis as { chrome?: unknown }).chrome = originalChrome
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('向量缓存重启命中（落盘 → 重开同一文件）', () => {
  it('重启后窗口向量命中缓存，不再重新嵌入', async () => {
    const { file, dir } = tempFile()
    try {
      const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] }
        return embeddingResponse(body.input)
      })
      vi.stubGlobal('fetch', fetchMock)

      // —— 进程 1：装落盘存储 + 跑一次窗口嵌入，写缓存并落盘 ——
      const { installStorageShim } = await import('./storage')
      const storage1 = installStorageShim({ file })
      vi.resetModules()
      const vector1 = await import('../modules/ai/rag/vector')
      const windows1 = vector1.chunkSubtitleWindows(SUBTITLES)
      await vector1.getWindowVectors(windows1, 'BV1:1', ENDPOINT)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await storage1.flush()

      // —— 进程 2：重启，重新读同一文件；同输入应直接命中（fetch 计数不增）——
      const { installStorageShim: install2 } = await import('./storage')
      install2({ file })
      vi.resetModules()
      const vector2 = await import('../modules/ai/rag/vector')
      const windows2 = vector2.chunkSubtitleWindows(SUBTITLES)
      const vectors = await vector2.getWindowVectors(windows2, 'BV1:1', ENDPOINT)

      expect(fetchMock).toHaveBeenCalledTimes(1) // 没有重新嵌入 = 缓存命中
      expect(vectors).toEqual([[1, 0]])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('重启后文本哈希不一致（字幕被修正）仍按未命中重算', async () => {
    const { file, dir } = tempFile()
    try {
      const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] }
        return embeddingResponse(body.input)
      })
      vi.stubGlobal('fetch', fetchMock)

      const { installStorageShim } = await import('./storage')
      const storage1 = installStorageShim({ file })
      vi.resetModules()
      const vector1 = await import('../modules/ai/rag/vector')
      await vector1.getWindowVectors(vector1.chunkSubtitleWindows(SUBTITLES), 'BV1:1', ENDPOINT)
      await storage1.flush()

      const { installStorageShim: install2 } = await import('./storage')
      install2({ file })
      vi.resetModules()
      const vector2 = await import('../modules/ai/rag/vector')
      const corrected = vector2.chunkSubtitleWindows([
        { start: 0, end: 5, text: '修正之后的恰饭时间到了' },
      ])
      await vector2.getWindowVectors(corrected, 'BV1:1', ENDPOINT)

      // 进程 1 一次 + 进程 2 修正后重算一次。
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
