// 打包扩展冒烟的**纯判定层**：把「页面状态 → 通过/失败」从真实浏览器编排里拆出来，
// 让口径能在 `pnpm test` 里回归（spec 的 A 接缝），真机断言留给 `pnpm e2e:smoke`（B 接缝）。
//
// 判定口径（为什么这样定）：
// - 注入同时接受原生一体化（.bhx-marks）、回退浮层（.bh-marks/.bh-chapters）与影子宿主锚点
//   （WXT 的 bili-helper-anchor 自定义元素）三种形态：无广告/无章节的视频本就不会出现标记，
//   B 站改版时又只有回退形态，只认一种会把「功能没数据」误判成「扩展没加载」。
// - 控制台只把**本扩展**的 error 判失败。B 站页面自带的网络/风控 error 与被测扩展无关，
//   判红只会让冒烟在别人机器上随机失败（flaky），它们进证据不进门禁。
// - 设置页开关读回 storage 真值（不是读 UI aria-checked）：写链失败时界面可能已乐观回填，
//   只有 storage 里真的翻了才算生效。
// - 页面/网络不可用（风控、登录页、错误页、chrome-error）明确报环境不可用，不让它冒充通过，
//   也不冒充产品回归。
//
// 本文件是 .mjs（Node 直接跑，零依赖），类型声明在 smoke-assertions.d.mts。

import { createHash } from 'node:crypto'
import path from 'node:path'

/** 扩展自身的日志前缀：现役 `[bili-helper]`，历史变体 `[BiliHelper:...]` 一并算数。 */
const EXTENSION_LOG_PATTERN = /\bbili[-_ ]?helper\b/i

/** Chrome 未打包扩展的 id 规则：sha256(绝对路径) 前 32 位 hex，每位 0-f 映射到 a-p。 */
export function computeExtensionId(absolutePath) {
  if (!path.isAbsolute(absolutePath)) {
    throw new Error(`扩展 id 需要绝对路径（Chrome 按绝对路径算未打包扩展 id）：${absolutePath}`)
  }
  // Chrome 用加载时的目录路径算 id；把末尾斜杠等写法差异归一，避免同一个目录算出两个 id。
  const normalized = path.resolve(absolutePath)
  const hex = createHash('sha256').update(normalized).digest('hex').slice(0, 32)
  return hex.replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
}

/** 解析 `agent-browser --json` 的 stdout：命令偶尔在 JSON 前后混入 banner 行，取可解析的 JSON。 */
export function parseAgentJson(stdout) {
  const text = String(stdout ?? '').trim()
  if (!text) throw new Error('agent-browser 没有输出 JSON（命令可能失败）')
  try {
    return JSON.parse(text)
  } catch {
    // 整段不是 JSON：从后往前逐行试（banner 通常在前），再看首尾花括号包起来的片段。
  }
  const lines = text.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? ''
    if (!line.startsWith('{')) continue
    try {
      return JSON.parse(line)
    } catch {
      // 继续找下一行。
    }
  }
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1))
    } catch {
      // 落到统一报错。
    }
  }
  throw new Error(`无法从 agent-browser 输出解析 JSON：${text.slice(0, 200)}`)
}

/**
 * 打包产物完整性：manifest 显式引用的文件都必须存在。
 * 坏产物（例如构建中断导致 options.html 丢失）会让 Chrome 直接加载扩展失败，
 * 在浏览器侧只会表现为「打不开页面」——那会被误报成环境不可用；先于浏览器检查才能
 * 报成产品/构建问题（断言失败）。
 * @param {object} manifest 已解析的 manifest.json
 * @param {(relativePath: string) => boolean} fileExists 相对扩展目录的判断
 * @returns {string[]} 缺失文件（按发现顺序去重）
 */
export function findMissingManifestFiles(manifest, fileExists) {
  const missing = []
  const seen = new Set()
  const add = (file) => {
    if (typeof file !== 'string' || file === '') return
    if (seen.has(file)) return
    seen.add(file)
    if (!fileExists(file)) missing.push(file)
  }
  const record = manifest && typeof manifest === 'object' ? manifest : {}
  const background = record.background
  if (background && typeof background === 'object') add(background.service_worker)
  const action = record.action
  if (action && typeof action === 'object') add(action.default_popup)
  const optionsUi = record.options_ui
  if (optionsUi && typeof optionsUi === 'object') add(optionsUi.page)
  const icons = record.icons
  if (icons && typeof icons === 'object') for (const file of Object.values(icons)) add(file)
  if (Array.isArray(record.content_scripts)) {
    for (const entry of record.content_scripts) {
      if (!entry || typeof entry !== 'object') continue
      for (const file of Array.isArray(entry.js) ? entry.js : []) add(file)
      for (const file of Array.isArray(entry.css) ? entry.css : []) add(file)
    }
  }
  if (Array.isArray(record.web_accessible_resources)) {
    for (const entry of record.web_accessible_resources) {
      if (!entry || typeof entry !== 'object') continue
      for (const file of Array.isArray(entry.resources) ? entry.resources : []) add(file)
    }
  }
  return missing
}

/**
 * 视频页内容脚本注入判定。证据字段：
 * - anchor：WXT 影子宿主自定义元素（bili-helper-anchor / bili-helper-panel-anchor）是否存在；
 * - nativeMarks：原生进度条内 `.bhx-marks` 是否出现；
 * - fallbackMarks：影子层回退标记 `.bh-marks` / `.bh-chapters` 是否出现。
 */
export function judgeVideoInjection(evidence) {
  const { anchor = false, nativeMarks = false, fallbackMarks = false } = evidence ?? {}
  const mode = nativeMarks ? 'native' : fallbackMarks ? 'fallback' : anchor ? 'anchor' : null
  if (mode) return { ok: true, mode, failures: [] }
  return {
    ok: false,
    mode: null,
    failures: [
      '视频页未见内容脚本注入标记：.bhx-marks（原生一体化）、.bh-marks/.bh-chapters（回退浮层）、bili-helper-anchor（影子宿主）都缺失——扩展可能没加载，或内容脚本未匹配视频页。',
    ],
  }
}

/** 统一 console / pageerror 条目的文本形状。 */
function consoleText(entry) {
  if (typeof entry === 'string') return entry
  if (!entry || typeof entry !== 'object') return ''
  return String(entry.text ?? entry.message ?? '')
}

/** 控制台判定：本扩展的 error 才判失败，第三方 error 进 tolerated 证据。 */
export function judgeConsole(messages, pageErrors, extensionId) {
  const isOurs = (text) => EXTENSION_LOG_PATTERN.test(text) || (!!extensionId && text.includes(extensionId))
  const list = Array.isArray(messages) ? messages : []
  const rawPageErrors = Array.isArray(pageErrors) ? pageErrors : []

  const extensionErrors = list.filter((entry) => entry?.type === 'error' && isOurs(consoleText(entry)))
  const toleratedConsoleErrors = list.filter(
    (entry) => entry?.type === 'error' && !isOurs(consoleText(entry)),
  )
  const ourPageErrors = rawPageErrors
    .map((entry) => ({
      type: 'pageerror',
      text: consoleText(entry),
    }))
    .filter((entry) => isOurs(entry.text))

  return {
    ok: extensionErrors.length === 0 && ourPageErrors.length === 0,
    extensionErrors,
    toleratedConsoleErrors,
    pageErrors: ourPageErrors,
  }
}

/** 设置页开关判定：写前/写后从 storage 读回的 aiAssistantSettings，目标键必须真的翻到期望值。 */
export function judgeStorageToggle(before, after, key) {
  const beforeValue = before?.[key] === true
  const expected = !beforeValue
  const actual = after?.[key]
  const failures = []
  if (actual === undefined) {
    failures.push(`storage 里没有 ${key}：开关写链失败或键名对不上。`)
  } else if (actual !== expected) {
    failures.push(
      `storage.${key}=${String(actual)}，期望 ${String(expected)}：界面点了开关但 storage 没有生效。`,
    )
  }
  return { ok: failures.length === 0, expected, actual, failures }
}

/** AI 面板判定：宿主 → 影子 DOM → 可见面板壳 → 总结 tab → 骨架或「生成总结」按钮。 */
export function judgePanel(evidence) {
  const {
    hostPresent = false,
    shadowOpen = false,
    rootVisible = false,
    summaryTab = null,
    generateVisible = false,
    skeletonVisible = false,
  } = evidence ?? {}
  const failures = []
  if (!hostPresent) {
    failures.push('AI 面板宿主 .bili-helper-ai-panel-host 不存在：内容脚本未落位或面板未接线。')
  } else if (!shadowOpen) {
    failures.push('AI 面板影子 DOM 打不开：面板组件未挂载。')
  }
  if (!rootVisible) {
    failures.push('AI 面板不可见：右栏落位失败，或被全屏/总开关显隐 gate 隐藏。')
  }
  if (String(summaryTab ?? '').trim() !== '总结') {
    failures.push('面板「总结」tab 不可见：面板壳没有渲染出来。')
  }
  if (!generateVisible && !skeletonVisible) {
    failures.push('面板内既没有骨架也没有「生成总结」按钮：空壳面板不算通过。')
  }
  return { ok: failures.length === 0, failures }
}

/**
 * 页面/网络环境判定：风控、登录拦截、安全验证、错误页、chrome-error、空标题都算环境不可用。
 * 页面正常加载但找不到 video 属于产品回归，不能冒充环境问题。
 */
export function classifyEnvironment(probe) {
  const { videoPresent = false, url = '', title = '', bodyText = '' } = probe ?? {}
  if (videoPresent) return { unavailable: false, reason: null }

  const safeUrl = String(url)
  const safeTitle = String(title)
  if (!safeTitle.trim()) {
    return { unavailable: true, reason: '页面标题为空：页面未正常加载（网络/反爬），属于环境不可用。' }
  }
  const haystack = `${safeUrl}\n${safeTitle}\n${String(bodyText)}`
  const environmentSignal =
    /passport\.bilibili\.com|\/login|安全验证|验证码|访问异常|风控|error\.bilibili\.com|chrome-error:|\b404\b|页面不存在|ERR_[A-Z_]+/.test(
      haystack,
    )
  if (environmentSignal) {
    return {
      unavailable: true,
      reason: '页面停在登录/风控/错误页：网络或页面环境不可用，本次冒烟不算通过。',
    }
  }
  return { unavailable: false, reason: null }
}
