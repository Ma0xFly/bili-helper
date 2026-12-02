// 零候选时的「一次模型调用、只产候选词」：窗口内词表口径提不出候选，
// 设置页给用户一个显式按钮，把同一批字幕/弹幕文本交给去广告端点（或继承的对话端点），
// 模型只返回候选短语供人工挑选——不写词库、不产生其他副作用。
import { describe, expect, it, vi } from 'vitest'
import {
  MAX_SUGGESTED_CANDIDATES,
  MAX_SUGGESTED_DANMAKU_LINES,
  MAX_SUGGESTED_SUBTITLE_LINES,
  buildCorpusSuggestionMessages,
  parseSuggestedCandidates,
  suggestCorpusCandidates,
  type CorpusSuggestionInput,
} from './corpus-suggest'
import type { CompleteTextInput } from './port'
import { DEFAULT_SETTINGS, STORAGE_KEY, type AiSettings } from '../settings'
import { AiError } from '../shared/error'

const INPUT: CorpusSuggestionInput = {
  bvid: 'BV1xx411c7mD',
  title: '横评：某品牌',
  start: 170,
  end: 230,
  subtitles: ['这个我们待会再说', '某品牌限时折扣'],
  danmaku: ['这也太恰饭了'],
}

function settingsOf(patch: Partial<AiSettings> = {}): AiSettings {
  return {
    ...DEFAULT_SETTINGS,
    apiUrl: 'https://chat.example/v1',
    model: 'm-chat',
    apiKey: 'sk-chat',
    ...patch,
  }
}

describe('parseSuggestedCandidates（模型输出 → 候选词）', () => {
  it('剥编号/项目符号/引号，按行去重，过滤单字与超长内容', () => {
    const raw = [
      '1. 某品牌',
      '- 限时国补',
      '2、以换代修',
      '• “某某科技”',
      '某品牌', // 重复
      '好', // 单字
      '这是一个非常长非常长非常长非常长非常长非常长非常长非常长的句子不该作为候选词',
      '带|竖线',
      '#井号开头',
      '',
    ].join('\n')
    expect(parseSuggestedCandidates(raw)).toEqual(['某品牌', '限时国补', '以换代修', '某某科技'])
  })

  it('封顶 MAX_SUGGESTED_CANDIDATES 条', () => {
    const raw = Array.from({ length: MAX_SUGGESTED_CANDIDATES + 5 }, (_item, index) => `词条${index}`)
    expect(parseSuggestedCandidates(raw.join('\n'))).toHaveLength(MAX_SUGGESTED_CANDIDATES)
  })
})

describe('buildCorpusSuggestionMessages（上下文预算）', () => {
  it('带视频标题、窗口时间与截断后的字幕/弹幕文本', () => {
    const messages = buildCorpusSuggestionMessages({
      ...INPUT,
      subtitles: Array.from({ length: MAX_SUGGESTED_SUBTITLE_LINES + 10 }, (_item, index) => `字幕行${index}`),
      danmaku: Array.from({ length: MAX_SUGGESTED_DANMAKU_LINES + 10 }, (_item, index) => `弹幕行${index}`),
    })
    expect(messages[0]?.role).toBe('system')
    expect(messages[0]?.content).toContain('候选')
    const user = messages[1]?.content ?? ''
    expect(user).toContain('横评：某品牌')
    expect(user).toContain('170')
    expect(user).toContain('230')
    expect(user).toContain(`字幕行${MAX_SUGGESTED_SUBTITLE_LINES - 1}`)
    expect(user).not.toContain(`字幕行${MAX_SUGGESTED_SUBTITLE_LINES}`)
    expect(user).toContain(`弹幕行${MAX_SUGGESTED_DANMAKU_LINES - 1}`)
    expect(user).not.toContain(`弹幕行${MAX_SUGGESTED_DANMAKU_LINES}`)
  })

  it('某一源没有文本时不出现空标题行', () => {
    const messages = buildCorpusSuggestionMessages({ ...INPUT, subtitles: [], danmaku: [] })
    const user = messages[1]?.content ?? ''
    expect(user).not.toContain('字幕：\n\n')
    expect(user).not.toContain('弹幕：\n\n')
  })
})

describe('suggestCorpusCandidates', () => {
  it('未配置对话端点：明确提示先配置，不发模型请求', async () => {
    let called = false
    const result = await suggestCorpusCandidates(INPUT, {
      readSettings: async () => settingsOf({ apiUrl: '', model: '' }),
      completeText: async () => {
        called = true
        return '某品牌'
      },
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('连接')
    expect(called).toBe(false)
  })

  it('把设置窗口与文本折成统一补全入参（system/user 分开，携带视频定位）', async () => {
      const seen: { settings: AiSettings; request: CompleteTextInput }[] = []
      const result = await suggestCorpusCandidates(INPUT, {
        readSettings: async () =>
          settingsOf({
            detectApiUrl: 'https://detect.example/v1',
            detectModel: 'm-detect',
          }),
        completeText: async (settings, request) => {
          seen.push({ settings, request })
          return '1. 某品牌\n2. 限时折扣\n'
        },
      })
      expect(result).toEqual({ ok: true, candidates: ['某品牌', '限时折扣'] })
      expect(seen).toHaveLength(1)
      expect(seen[0]?.settings.detectApiUrl).toBe('https://detect.example/v1')
      expect(seen[0]?.request.system).toContain('候选')
      expect(seen[0]?.request.user).toContain('某品牌限时折扣')
      expect(seen[0]?.request.video).toMatchObject({
        bvid: 'BV1xx411c7mD',
        title: '横评：某品牌',
        duration: 230,
      })
    })

  it('server 模式只要求服务端端点：本地对话端点留空也能走通', async () => {
    const result = await suggestCorpusCandidates(INPUT, {
      readSettings: async () =>
        settingsOf({ mode: 'server', serverBaseUrl: 'https://relay.example', apiUrl: '', model: '' }),
      completeText: async () => '某品牌',
    })
    expect(result).toEqual({ ok: true, candidates: ['某品牌'] })
  })

  it('server 模式未配服务器端点：提示配置服务端而不是对话端点', async () => {
    const result = await suggestCorpusCandidates(INPUT, {
      readSettings: async () => settingsOf({ mode: 'server', serverBaseUrl: '', apiUrl: '', model: '' }),
      completeText: async () => '某品牌',
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('服务器端点')
  })

  it('模型调用失败：把可读原因带回，不抛给 UI', async () => {
    const result = await suggestCorpusCandidates(INPUT, {
      readSettings: async () => settingsOf(),
      completeText: async () => {
        throw new AiError('http', '端点返回了 500')
      },
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('模型提取失败')
    expect(result.reason).toContain('端点返回了 500')
  })

  it('模型没给出可用候选词：同样明确提示', async () => {
    const result = await suggestCorpusCandidates(INPUT, {
      readSettings: async () => settingsOf(),
      completeText: async () => '抱歉，我无法从这段文本里提取候选词。',
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('没有给出')
  })
})

describe('默认后端分派（ADR-0003）：设置页词库提取不能旁路 mode', () => {
  it('server 模式：默认依赖请求服务端 /ai/chat，不直连浏览器本地端点', async () => {
    const settings: AiSettings = settingsOf({
      mode: 'server',
      serverBaseUrl: 'https://relay.example/',
      serverToken: 'tok',
      apiUrl: 'https://browser-local.example/v1',
    })
    await chrome.storage.sync.set({ [STORAGE_KEY]: settings })
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL) =>
        new Response('data: {"type":"message","chunk":"某品牌"}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    )
    vi.stubGlobal('fetch', fetchSpy)
    try {
      const result = await suggestCorpusCandidates(INPUT) // 不注入依赖：走 defaultDeps
      expect(result).toEqual({ ok: true, candidates: ['某品牌'] })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('https://relay.example/ai/chat')
      expect(String(fetchSpy.mock.calls[0]?.[0])).not.toContain('browser-local')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('local 模式：默认依赖仍直连浏览器对话/检测端点，不产生服务端请求', async () => {
    const settings: AiSettings = settingsOf({ mode: 'local' })
    await chrome.storage.sync.set({ [STORAGE_KEY]: settings })
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL) =>
        new Response(JSON.stringify({ choices: [{ message: { content: '某品牌' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', fetchSpy)
    try {
      const result = await suggestCorpusCandidates(INPUT)
      expect(result).toEqual({ ok: true, candidates: ['某品牌'] })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      const url = String(fetchSpy.mock.calls[0]?.[0])
      expect(url).toContain('chat.example')
      expect(url).not.toContain('/ai/chat')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
