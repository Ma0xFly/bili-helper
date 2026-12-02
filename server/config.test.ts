import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CACHE_MAX_ENTRIES,
  DEFAULT_HOST,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_PORT,
  missingConfigReasons,
  readServerConfig,
} from './config'

describe('readServerConfig（环境变量 → 设置）', () => {
  it('六个 AI_* 变量按端上同一套字段落位，mode 强制 local', () => {
    const config = readServerConfig({
      AI_API_URL: ' https://chat.example/v1 ',
      AI_MODEL: 'gpt-4o-mini',
      AI_API_KEY: 'sk-chat',
      AI_EMBED_BASE_URL: 'https://emb.example',
      AI_EMBED_MODEL: 'bge-m3',
      AI_EMBED_API_KEY: 'sk-emb',
      AI_SERVER_TOKEN: 'tok',
    })
    expect(config.settings).toMatchObject({
      apiUrl: 'https://chat.example/v1', // 首尾空白被 trim
      model: 'gpt-4o-mini',
      apiKey: 'sk-chat',
      embedBaseUrl: 'https://emb.example',
      embedModel: 'bge-m3',
      embedKey: 'sk-emb',
      mode: 'local',
      serverBaseUrl: '',
      serverToken: '',
    })
    expect(config.token).toBe('tok')
  })

  it('mode 永远是 local：即使环境里写了 server/auto 也不能让服务端转发给自己', () => {
    // 环境变量里没有 mode 入口，这里钉死结果，防止有人日后把 mode 做成可配。
    expect(readServerConfig({ AI_API_URL: 'https://a', AI_MODEL: 'm' }).settings.mode).toBe('local')
  })

  it('缺省值：端口/监听地址/请求体上限/放行来源', () => {
    const config = readServerConfig({})
    expect(config.port).toBe(DEFAULT_PORT)
    expect(config.host).toBe(DEFAULT_HOST)
    expect(config.maxBodyBytes).toBe(DEFAULT_MAX_BODY_BYTES)
    expect(config.allowOrigin).toBe('*')
    expect(config.token).toBe('')
    expect(config.storageFile).toBe('')
  })

  it('请求体上限只认显式正整数：0/负数/非数字/小数回落默认（1.5 不截断成 1 字节）', () => {
    expect(readServerConfig({ AI_SERVER_MAX_BODY_BYTES: '1048576' }).maxBodyBytes).toBe(1_048_576)
    expect(readServerConfig({ AI_SERVER_MAX_BODY_BYTES: ' 2048 ' }).maxBodyBytes).toBe(2048)
    for (const raw of ['-5', '0', 'abc', '1.5', '  ']) {
      expect(
        readServerConfig({ AI_SERVER_MAX_BODY_BYTES: raw }).maxBodyBytes,
        `AI_SERVER_MAX_BODY_BYTES=${JSON.stringify(raw)}`,
      ).toBe(DEFAULT_MAX_BODY_BYTES)
    }
    expect(readServerConfig({ PORT: '9000' }).port).toBe(9000)
  })

  it('向量缓存 LRU 条数上限：可配置，缺省/非法回落默认值', () => {
    // 多用户长跑必须默认有界：不配置也生效。
    expect(readServerConfig({}).cacheMaxEntries).toBe(DEFAULT_CACHE_MAX_ENTRIES)
    expect(readServerConfig({ AI_SERVER_CACHE_MAX_ENTRIES: '500' }).cacheMaxEntries).toBe(500)
    expect(readServerConfig({ AI_SERVER_CACHE_MAX_ENTRIES: ' 12 ' }).cacheMaxEntries).toBe(12)
    // 0/负数/非数字不产生「0 条上限」把缓存全清空的灾难配置，回落默认。
    for (const raw of ['0', '-1', 'abc', '1.5', '  ']) {
      expect(
        readServerConfig({ AI_SERVER_CACHE_MAX_ENTRIES: raw }).cacheMaxEntries,
        `AI_SERVER_CACHE_MAX_ENTRIES=${JSON.stringify(raw)}`,
      ).toBe(DEFAULT_CACHE_MAX_ENTRIES)
    }
  })

  it('PORT 写错直接拒绝启动并点名变量，而不是静默落到默认端口', () => {
    // 端口写错还悄悄用 8787，用户只会看到「服务没在预期的端口上」却查不出原因。
    expect(() => readServerConfig({ PORT: 'abc' })).toThrow(/PORT/)
    expect(() => readServerConfig({ PORT: '0' })).toThrow(/PORT/)
    expect(() => readServerConfig({ PORT: '65536' })).toThrow(/PORT/)
    expect(() => readServerConfig({ PORT: '3.5' })).toThrow(/PORT/)
    // 合法值照常生效；空白等同未设置。
    expect(readServerConfig({ PORT: ' 8080 ' }).port).toBe(8080)
    expect(readServerConfig({ PORT: '   ' }).port).toBe(DEFAULT_PORT)
  })

  it('空白字符串等同未设置（不会把 "  " 当成端点地址）', () => {
    const config = readServerConfig({ AI_API_URL: '   ', AI_MODEL: '', AI_SERVER_ORIGIN: '  ' })
    expect(config.settings.apiUrl).toBe('')
    expect(config.allowOrigin).toBe('*')
  })

  it('启动体检：缺端点/模型时点名缺哪个变量', () => {
    expect(missingConfigReasons(readServerConfig({}))).toEqual([
      'AI_API_URL（对话端点 Base URL）',
      'AI_MODEL（对话模型名）',
    ])
    expect(missingConfigReasons(readServerConfig({ AI_API_URL: 'https://a' }))).toEqual([
      'AI_MODEL（对话模型名）',
    ])
    // API Key 可以为空（本地 Ollama 等无鉴权端点），不算缺配置。
    expect(
      missingConfigReasons(readServerConfig({ AI_API_URL: 'https://a', AI_MODEL: 'm' })),
    ).toEqual([])
  })
})
