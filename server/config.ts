// 服务端配置：全部来自环境变量。模型 Key 只从这里流入，绝不写进代码、日志或响应体。
// 向量端点三项留空即继承对话端点——与扩展端同一套语义（复用 resolveEmbeddingEndpoint）。

import type { AiSettings } from '../modules/settings'
import { DEFAULT_SETTINGS } from '../modules/settings'

export const DEFAULT_PORT = 8787
export const DEFAULT_HOST = '127.0.0.1'
/** 字幕+弹幕全量上传，长视频能到几 MB；上限给足但要有，防无限请求体打爆内存。 */
export const DEFAULT_MAX_BODY_BYTES = 24 * 1024 * 1024
/**
 * 向量缓存 LRU 条数上限默认值（语料向量 + 各视频窗口条目合计）。多用户/长跑默认就必须有界：
 * 一条窗口向量是几十个浮点数组（百 KB 到 MB 级），不设上限时换视频/换模型只会越堆越多。
 */
export const DEFAULT_CACHE_MAX_ENTRIES = 200

export interface ServerConfig {
  /** 交给能力层的设置：mode 固定 local（服务端自己跑 RAG + 直连模型端点）。 */
  settings: AiSettings
  /** 转发鉴权 token；为空表示不鉴权（只适合本机/内网）。 */
  token: string
  allowOrigin: string
  maxBodyBytes: number
  port: number
  host: string
  /** 向量缓存落盘文件；为空则用内存缓存（重启后重算）。 */
  storageFile: string
  /** 向量缓存 LRU 条数上限（超出按最久未用驱逐）；恒为正整数。 */
  cacheMaxEntries: number
}

function envString(
  env: Record<string, string | undefined>,
  key: string,
  fallback = '',
): string {
  const value = env[key]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

function envInt(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const parsed = Number(env[key])
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback
}

/**
 * 条数类上限必须是显式正整数：写错回落默认可以接受，但绝不能把「0 条上限」当成合法配置——
 * 那会让每次请求都清空缓存重算向量，比不设上限更糟。
 */
function envPositiveInt(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
): number {
  const raw = env[key]
  if (raw === undefined || raw.trim() === '') return fallback
  const parsed = Number(raw.trim())
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * 端口必须显式合法：调优参数写错回落默认值还能接受，端口写错还静默落到 8787，
 * 用户只会看到「服务没在预期的端口上」却查不出原因。直接拒绝启动并点名变量。
 */
function envPort(env: Record<string, string | undefined>): number {
  const raw = env.PORT
  if (raw === undefined || raw.trim() === '') return DEFAULT_PORT
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`环境变量 PORT 无效：「${raw}」不是 1–65535 之间的整数`)
  }
  return parsed
}

export function readServerConfig(
  env: Record<string, string | undefined> = process.env,
): ServerConfig {
  return {
    settings: {
      ...DEFAULT_SETTINGS,
      apiUrl: envString(env, 'AI_API_URL'),
      model: envString(env, 'AI_MODEL'),
      apiKey: envString(env, 'AI_API_KEY'),
      embedBaseUrl: envString(env, 'AI_EMBED_BASE_URL'),
      embedModel: envString(env, 'AI_EMBED_MODEL'),
      embedKey: envString(env, 'AI_EMBED_API_KEY'),
      // 服务端永远跑本地管线：若照抄 mode=server，它会把请求转发给自己形成回环。
      mode: 'local',
      serverBaseUrl: '',
      serverToken: '',
      // 这两个开关是扩展端 UI 门禁，服务端不消费；给 true 只是保持形状完整。
      adSkipEnabled: true,
      panelEnabled: true,
    },
    token: envString(env, 'AI_SERVER_TOKEN'),
    allowOrigin: envString(env, 'AI_SERVER_ORIGIN', '*'),
    maxBodyBytes: envInt(env, 'AI_SERVER_MAX_BODY_BYTES', DEFAULT_MAX_BODY_BYTES),
    port: envPort(env),
    host: envString(env, 'AI_SERVER_HOST', DEFAULT_HOST),
    storageFile: envString(env, 'AI_SERVER_STORAGE_FILE'),
    cacheMaxEntries: envPositiveInt(env, 'AI_SERVER_CACHE_MAX_ENTRIES', DEFAULT_CACHE_MAX_ENTRIES),
  }
}

/** 启动前体检：缺什么直接说清变量名，而不是等第一个请求进来才报「还没配置端点」。 */
export function missingConfigReasons(config: ServerConfig): string[] {
  const reasons: string[] = []
  if (config.settings.apiUrl === '') reasons.push('AI_API_URL（对话端点 Base URL）')
  if (config.settings.model === '') reasons.push('AI_MODEL（对话模型名）')
  return reasons
}
